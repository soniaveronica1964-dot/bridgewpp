(() => {
  const SETTINGS_KEY = "cajaSyncSettings";
  const BALANCE_TIMESTAMPS_KEY = "cajaSyncBalanceTimestamps";
  const SUPABASE_TIMEOUT_MS = 15_000;
  const inFlight = new Map();

  function parseId(value, label) {
    const id = Number(value);
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error(`${label} no está configurado correctamente.`);
    return id;
  }

  function validateCredentials(environment) {
    if (!environment || typeof environment !== "object") {
      throw new Error("Falta configurar la conexión de Supabase para Caja.");
    }
    let url;
    try {
      url = new URL(environment.supabaseUrl);
    } catch {
      throw new Error("La URL de Supabase configurada para Caja no es válida.");
    }
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
      (url.pathname !== "/" && url.pathname !== "")) {
      throw new Error("La URL de Supabase debe ser un origen HTTPS válido.");
    }
    if (typeof environment.anonKey !== "string" || !environment.anonKey.trim()) {
      throw new Error("Falta la clave pública de Supabase para Caja.");
    }
    const key = environment.anonKey.trim();
    if (/^sb_secret_/i.test(key)) {
      throw new Error("No se permite usar una clave service_role para sincronizar Caja.");
    }
    const tokenPayload = key.split(".")[1];
    if (tokenPayload) {
      try {
        const base64 = tokenPayload.replace(/-/g, "+").replace(/_/g, "/");
        const payload = JSON.parse(atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "=")));
        if (payload.role === "service_role") {
          throw new Error("No se permite usar una clave service_role para sincronizar Caja.");
        }
      } catch (error) {
        if (error.message.includes("service_role")) throw error;
      }
    }
    return { origin: url.origin, key };
  }

  async function getTarget(feature) {
    const stored = await chrome.storage.local.get(SETTINGS_KEY);
    const settings = stored[SETTINGS_KEY];
    if (!settings || settings[`sync${feature}`] !== true) return null;
    const legacyDestination = ["europa", "celta"].includes(settings.destination)
      ? settings.destination
      : "europa";
    const environment = settings.environment ||
      settings.environments?.[legacyDestination];
    const credentials = validateCredentials(environment);
    return {
      ...credentials,
      boxId: parseId(environment.boxId, "La caja"),
      environment
    };
  }

  async function request(target, path, { method = "GET", body, prefer } = {}) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), SUPABASE_TIMEOUT_MS);
    const headers = {
      apikey: target.key,
      Authorization: `Bearer ${target.key}`,
      Accept: "application/json"
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (prefer) headers.Prefer = prefer;
    let response;
    try {
      response = await fetch(new URL(path, `${target.origin}/`), {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal
      });
    } catch (error) {
      if (error?.name === "AbortError") {
        throw new Error("Supabase no respondió a tiempo; no repitas la operación financiera.");
      }
      throw new Error(`No se pudo conectar con Supabase: ${error.message || "error de red"}`);
    } finally {
      clearTimeout(timeout);
    }

    const text = await response.text();
    let result = null;
    if (text) {
      try {
        result = JSON.parse(text);
      } catch {
        throw new Error(`Supabase devolvió una respuesta inválida (HTTP ${response.status}).`);
      }
    }
    if (!response.ok) {
      const detail = typeof result?.message === "string"
        ? result.message
        : typeof result?.hint === "string"
          ? result.hint
          : `HTTP ${response.status}`;
      throw new Error(`Supabase rechazó la sincronización: ${detail}`);
    }
    return result;
  }

  async function getOpenShift(target) {
    const query = new URLSearchParams({
      select: "id,caja_id,abierto",
      caja_id: `eq.${target.boxId}`,
      abierto: "eq.true",
      limit: "2"
    });
    const shifts = await request(target, `/rest/v1/turnos?${query}`);
    if (!Array.isArray(shifts) || shifts.length !== 1) {
      throw new Error(shifts?.length === 0
        ? `No hay un turno abierto en la caja ${target.boxId}.`
        : "No se pudo identificar un único turno abierto para la caja seleccionada.");
    }
    return shifts[0];
  }

  async function writeAgentBalance(target, { platform, balance, observedAt }) {
    if (!Number.isSafeInteger(observedAt) || observedAt < 0) {
      throw new Error("La fecha de lectura del balance no es válida.");
    }
    if (!["ganamos", "multipanel"].includes(platform)) {
      throw new Error("La plataforma del balance no es válida.");
    }
    const amount = Number(balance);
    if (!Number.isFinite(amount) || amount < 0) {
      throw new Error("El balance global recibido no es válido.");
    }
    const mappedPlatformId = parseId(
      target.environment.platforms?.[`${platform}Id`],
      `La plataforma de Caja para ${platform}`
    );
    const timestampKey = `${target.origin}:${target.boxId}:${platform}`;
    const storedTimestamps = await chrome.storage.local.get(BALANCE_TIMESTAMPS_KEY);
    const timestamps = storedTimestamps[BALANCE_TIMESTAMPS_KEY] || {};
    const previousObservedAt = Number(timestamps[timestampKey]) || 0;
    if (observedAt < previousObservedAt) {
      return { ok: true, skipped: true, reason: "stale" };
    }
    const shift = await getOpenShift(target);
    const query = new URLSearchParams({
      select: "id,fichas_final",
      turno_id: `eq.${shift.id}`,
      plataforma_id: `eq.${mappedPlatformId}`,
      limit: "2"
    });
    const chips = await request(target, `/rest/v1/fichas?${query}`);
    if (!Array.isArray(chips) || chips.length !== 1) {
      throw new Error("No se encontró una única ficha para esa plataforma y turno.");
    }
    const currentValue = chips[0].fichas_final == null ? null : Number(chips[0].fichas_final);
    if (currentValue != null && Math.round(currentValue * 100) === Math.round(amount * 100)) {
      await chrome.storage.local.set({
        [BALANCE_TIMESTAMPS_KEY]: { ...timestamps, [timestampKey]: observedAt }
      });
      return { ok: true, skipped: true, reason: "unchanged" };
    }

    const currentShift = await getOpenShift(target);
    if (String(currentShift.id) !== String(shift.id)) {
      throw new Error("El turno cambió durante la sincronización; no se modificaron las fichas.");
    }
    const updateQuery = new URLSearchParams({
      id: `eq.${chips[0].id}`,
      turno_id: `eq.${shift.id}`,
      select: "id"
    });
    const updated = await request(target, `/rest/v1/fichas?${updateQuery}`, {
      method: "PATCH",
      body: { fichas_final: Math.round(amount * 100) / 100 },
      prefer: "return=representation"
    });
    if (!Array.isArray(updated) || updated.length !== 1) {
      throw new Error("Supabase no confirmó la actualización de fichas.");
    }
    await chrome.storage.local.set({
      [BALANCE_TIMESTAMPS_KEY]: { ...timestamps, [timestampKey]: observedAt }
    });
    return { ok: true, updated: true };
  }

  async function syncAgentBalance(data) {
    const target = await getTarget("Chips");
    if (!target) return { ok: true, skipped: true };
    const queueKey = `balance:${target.origin}:${target.boxId}:${data.platform}`;
    return serialize(queueKey, () => writeAgentBalance(target, data));
  }

  async function getOrCreateBonus(target, shiftId) {
    const query = new URLSearchParams({
      select: "id",
      turno_id: `eq.${shiftId}`,
      limit: "2"
    });
    const current = await request(target, `/rest/v1/bonos?${query}`);
    if (!Array.isArray(current) || current.length > 1) {
      throw new Error("No se pudo identificar el bono asociado al turno.");
    }
    if (current.length === 1) return current[0].id;

    const insertQuery = new URLSearchParams({ on_conflict: "turno_id" });
    const inserted = await request(target, `/rest/v1/bonos?${insertQuery}`, {
      method: "POST",
      body: {
        turno_id: shiftId,
        total_otorgado: 0,
        total_recuperado: 0,
        total_publicidad: 0,
        numero_bonos: 0
      },
      prefer: "resolution=ignore-duplicates,return=representation"
    });
    if (Array.isArray(inserted) && inserted.length === 1) return inserted[0].id;
    const afterInsert = await request(target, `/rest/v1/bonos?${query}`);
    if (!Array.isArray(afterInsert) || afterInsert.length !== 1) {
      throw new Error("No se pudo crear ni recuperar el bono del turno.");
    }
    return afterInsert[0].id;
  }

  async function recalculateBonusTotals(target, bonusId) {
    const query = new URLSearchParams({
      select: "valor,recuperado,es_publicidad",
      bono_id: `eq.${bonusId}`
    });
    const lines = await request(target, `/rest/v1/lineas_bonos?${query}`);
    if (!Array.isArray(lines)) throw new Error("No se pudieron recalcular los totales de bonos.");
    const totals = lines.reduce((result, line) => {
      const amount = Number(line.valor);
      if (!Number.isFinite(amount) || amount < 0) {
        throw new Error("Caja devolvió una línea de bono con un importe inválido.");
      }
      const cents = Math.round(amount * 100);
      if (line.recuperado) result.recovered += cents;
      else if (line.es_publicidad) result.publicity += cents;
      else result.granted += cents;
      return result;
    }, { granted: 0, recovered: 0, publicity: 0 });
    const queryUpdate = new URLSearchParams({ id: `eq.${bonusId}`, select: "id" });
    const updated = await request(target, `/rest/v1/bonos?${queryUpdate}`, {
      method: "PATCH",
      body: {
        total_otorgado: totals.granted / 100,
        total_recuperado: totals.recovered / 100,
        total_publicidad: totals.publicity / 100,
        numero_bonos: lines.length
      },
      prefer: "return=representation"
    });
    if (!Array.isArray(updated) || updated.length !== 1) {
      throw new Error("Supabase no confirmó el recálculo de totales de bonos.");
    }
  }

  async function writeBonus(target, shift, { syncId, value, type, platformOrigin, loadValue }) {
    if (typeof syncId !== "string" || !/^[0-9a-f-]{36}$/i.test(syncId)) {
      throw new Error("La referencia de sincronización del bono no es válida.");
    }
    if (!["granted", "recovered", "publicity"].includes(type)) {
      throw new Error("El tipo de bono no es válido.");
    }
    if (platformOrigin != null && ![1, 2].includes(platformOrigin)) {
      throw new Error("La plataforma de origen del bono no es válida.");
    }
    const amount = Number(value);
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new Error("El importe del bono debe ser mayor a cero.");
    }
    if (loadValue != null && (!Number.isFinite(Number(loadValue)) || Number(loadValue) <= 0)) {
      throw new Error("El importe de la carga del bono no es válido.");
    }
    const activeShift = await getOpenShift(target);
    if (String(activeShift.id) !== String(shift.id)) {
      throw new Error("El turno cambió durante la sincronización; no se creó la línea de bono.");
    }
    const bonusId = await getOrCreateBonus(target, shift.id);
    const marker = `BridgeWPP:${syncId}`;
    const existingQuery = new URLSearchParams({
      select: "id",
      bono_id: `eq.${bonusId}`,
      notas: `eq.${marker}`,
      limit: "2"
    });
    const existing = await request(target, `/rest/v1/lineas_bonos?${existingQuery}`);
    if (!Array.isArray(existing) || existing.length > 1) {
      throw new Error("No se pudo confirmar si esta línea de bono ya existe.");
    }
    if (existing.length === 0) {
      const currentShift = await getOpenShift(target);
      if (String(currentShift.id) !== String(shift.id)) {
        throw new Error("El turno cambió durante la sincronización; no se creó la línea de bono.");
      }
      await request(target, "/rest/v1/lineas_bonos", {
        method: "POST",
        body: {
          bono_id: bonusId,
          valor: Math.round(amount * 100) / 100,
          monto_carga: loadValue == null ? null : Math.round(Number(loadValue) * 100) / 100,
          recuperado: type === "recovered",
          es_publicidad: type === "publicity",
          plataforma_origen: platformOrigin ?? null,
          notas: marker
        },
        prefer: "return=minimal"
      });
    }
    await recalculateBonusTotals(target, bonusId);
    return { ok: true, duplicate: existing.length === 1 };
  }

  async function syncBonus(data) {
    const target = await getTarget("Bonuses");
    if (!target) return { ok: true, skipped: true };
    const shift = await getOpenShift(target);
    const queueKey = `bonuses:${target.origin}:${target.boxId}`;
    return serialize(queueKey, () => writeBonus(target, shift, data));
  }

  function serialize(key, operation) {
    const previous = inFlight.get(key) || Promise.resolve();
    const current = previous.catch(() => undefined).then(operation);
    inFlight.set(key, current);
    return current.finally(() => {
      if (inFlight.get(key) === current) inFlight.delete(key);
    });
  }

  function runOnce(key, operation) {
    if (inFlight.has(key)) return inFlight.get(key);
    const promise = Promise.resolve().then(operation);
    inFlight.set(key, promise);
    return promise.finally(() => {
      if (inFlight.get(key) === promise) inFlight.delete(key);
    });
  }

  globalThis.bridgeCajaSync = Object.freeze({
    syncAgentBalance: (data) => runOnce(
      `balance:${data.platform}`,
      () => syncAgentBalance(data)
    ),
    syncBonus: (data) => runOnce(
      `bonus:${data.syncId}`,
      () => syncBonus(data)
    )
  });
})();
