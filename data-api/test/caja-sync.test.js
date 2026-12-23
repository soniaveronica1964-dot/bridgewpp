const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const test = require("node:test");

const syncScript = fs.readFileSync(
  path.join(__dirname, "..", "..", "caja-sync.js"),
  "utf8"
);

function createSync(settings, fetchImpl) {
  const storedValues = { cajaSyncSettings: settings };
  const context = vm.createContext({
    chrome: {
      storage: {
        local: {
          async get(key) {
            return { [key]: storedValues[key] };
          },
          async set(values) {
            Object.assign(storedValues, values);
          }
        }
      }
    },
    fetch: fetchImpl,
    URL,
    URLSearchParams,
    AbortController,
    setTimeout,
    clearTimeout,
    console
  });
  vm.runInContext(syncScript, context);
  return context.bridgeCajaSync;
}

function response(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return body == null ? "" : JSON.stringify(body);
    }
  };
}

function enabledSettings(overrides = {}) {
  return {
    syncBonuses: false,
    syncChips: false,
    environment: {
      supabaseUrl: "https://europe.example.supabase.co",
      anonKey: "public-test-key",
      boxId: "9",
      platforms: { ganamosId: "4", multipanelId: "5" }
    },
    ...overrides
  };
}

test("Caja sync does not call Supabase when its switch is off", async () => {
  let requests = 0;
  const sync = createSync(enabledSettings(), async () => {
    requests += 1;
    return response([]);
  });

  const result = await sync.syncAgentBalance({ platform: "ganamos", balance: 123 });

  assert.deepEqual({ ...result }, { ok: true, skipped: true });
  assert.equal(requests, 0);
});

test("Caja sync rejects a privileged Supabase secret key", async () => {
  let requests = 0;
  const settings = enabledSettings({
    syncChips: true,
    environment: {
      supabaseUrl: "https://europe.example.supabase.co",
      anonKey: "sb_secret_do_not_use",
      boxId: "9",
      platforms: { ganamosId: "4" }
    }
  });
  const sync = createSync(settings, async () => {
    requests += 1;
    return response([]);
  });

  await assert.rejects(
    sync.syncAgentBalance({ platform: "ganamos", balance: 123, observedAt: Date.now() }),
    /service_role/
  );
  assert.equal(requests, 0);
});

test("legacy Caja settings keep using the previously selected environment", async () => {
  const requestedOrigins = [];
  const sync = createSync({
    destination: "celta",
    syncBonuses: false,
    syncChips: true,
    environments: {
      europa: {
        supabaseUrl: "https://europe.example.supabase.co",
        anonKey: "public-europe-key",
        boxId: "9",
        platforms: { ganamosId: "4", multipanelId: "5" }
      },
      celta: {
        supabaseUrl: "https://celta.example.supabase.co",
        anonKey: "public-celta-key",
        boxId: "10",
        platforms: { ganamosId: "6", multipanelId: "7" }
      }
    }
  }, async (input) => {
    requestedOrigins.push(new URL(input).origin);
    return response([]);
  });

  await assert.rejects(sync.syncAgentBalance({
    platform: "ganamos",
    balance: 123,
    observedAt: Date.now()
  }), /No hay un turno abierto/);
  assert.deepEqual(requestedOrigins, ["https://celta.example.supabase.co"]);
});

test("agent balance updates the mapped platform on its currently open shift", async () => {
  const requests = [];
  const sync = createSync(enabledSettings({ syncChips: true }), async (input, init = {}) => {
    const url = new URL(input);
    const params = url.searchParams;
    requests.push({ path: `${url.pathname}${url.search}`, method: init.method || "GET", body: init.body });
    if (url.pathname.endsWith("/turnos")) {
      return response([{ id: 21, caja_id: 9, abierto: true }]);
    }
    if (url.pathname.endsWith("/fichas") && (!init.method || init.method === "GET")) {
      assert.equal(params.get("turno_id"), "eq.21");
      assert.equal(params.get("plataforma_id"), "eq.4");
      return response([{ id: 31, fichas_final: 100 }]);
    }
    if (url.pathname.endsWith("/fichas") && init.method === "PATCH") {
      return response([{ id: 31 }]);
    }
    throw new Error(`Unexpected request: ${url.pathname}`);
  });

  const result = await sync.syncAgentBalance({
    platform: "ganamos",
    balance: 123.45,
    observedAt: Date.now()
  });

  assert.deepEqual({ ...result }, { ok: true, updated: true });
  const update = requests.find((entry) => entry.method === "PATCH");
  assert.ok(update);
  assert.deepEqual(JSON.parse(update.body), { fichas_final: 123.45 });
});

test("bonus sync refuses to write when the selected box has no open shift", async () => {
  const methods = [];
  const sync = createSync(enabledSettings({ syncBonuses: true }), async (input, init = {}) => {
    const url = new URL(input);
    methods.push(init.method || "GET");
    if (url.pathname.endsWith("/turnos")) return response([]);
    throw new Error(`Unexpected request: ${url.pathname}`);
  });

  await assert.rejects(sync.syncBonus({
    syncId: "7e3cfafb-9e4a-4886-932f-7c82464e0052",
    value: 100,
    type: "granted"
  }), /No hay un turno abierto/);
  assert.deepEqual(methods, ["GET"]);
});

test("bonus sync inserts one categorized line and recalculates Caja totals", async () => {
  const lines = [];
  let inserts = 0;
  let storedTotals = null;
  const sync = createSync(enabledSettings({ syncBonuses: true }), async (input, init = {}) => {
    const url = new URL(input);
    const params = url.searchParams;
    const method = init.method || "GET";
    if (url.pathname.endsWith("/turnos")) {
      return response([{ id: 21, caja_id: 9, abierto: true }]);
    }
    if (url.pathname.endsWith("/bonos") && method === "GET") {
      return response([{ id: 41 }]);
    }
    if (url.pathname.endsWith("/lineas_bonos") && method === "GET") {
      if (params.has("notas")) {
        const noteFilter = params.get("notas").replace(/^eq\./, "");
        return response(lines.filter((line) => line.notas === noteFilter)
          .map(({ id }) => ({ id })));
      }
      return response(lines.map(({ valor, recuperado, es_publicidad }) => ({
        valor,
        recuperado,
        es_publicidad
      })));
    }
    if (url.pathname.endsWith("/lineas_bonos") && method === "POST") {
      inserts += 1;
      lines.push({ id: 51, ...JSON.parse(init.body) });
      return response(null, 201);
    }
    if (url.pathname.endsWith("/bonos") && method === "PATCH") {
      storedTotals = JSON.parse(init.body);
      return response([{ id: 41 }]);
    }
    throw new Error(`Unexpected request: ${method} ${url.pathname}`);
  });
  const event = {
    syncId: "7e3cfafb-9e4a-4886-932f-7c82464e0052",
    value: 3000,
    loadValue: 10000,
    type: "publicity",
    platformOrigin: 2
  };

  const first = await sync.syncBonus(event);
  const second = await sync.syncBonus(event);

  assert.deepEqual({ ...first }, { ok: true, duplicate: false });
  assert.deepEqual({ ...second }, { ok: true, duplicate: true });
  assert.equal(inserts, 1);
  assert.equal(lines[0].valor, 3000);
  assert.equal(lines[0].monto_carga, 10000);
  assert.equal(lines[0].recuperado, false);
  assert.equal(lines[0].es_publicidad, true);
  assert.equal(lines[0].plataforma_origen, 2);
  assert.equal(lines[0].notas, `BridgeWPP:${event.syncId}`);
  assert.deepEqual(storedTotals, {
    total_otorgado: 0,
    total_recuperado: 0,
    total_publicidad: 3000,
    numero_bonos: 1
  });
});

test("bonus sync stores a withdrawal amount as a negative load value", async () => {
  let insertedLine = null;
  const sync = createSync(enabledSettings({ syncBonuses: true }), async (input, init = {}) => {
    const url = new URL(input);
    const params = url.searchParams;
    const method = init.method || "GET";
    if (url.pathname.endsWith("/turnos")) {
      return response([{ id: 21, caja_id: 9, abierto: true }]);
    }
    if (url.pathname.endsWith("/bonos") && method === "GET") {
      return response([{ id: 41 }]);
    }
    if (url.pathname.endsWith("/lineas_bonos") && method === "GET") {
      if (params.has("notas")) return response([]);
      return response([]);
    }
    if (url.pathname.endsWith("/lineas_bonos") && method === "POST") {
      insertedLine = JSON.parse(init.body);
      return response(null, 201);
    }
    if (url.pathname.endsWith("/bonos") && method === "PATCH") {
      return response([{ id: 41 }]);
    }
    throw new Error(`Unexpected request: ${method} ${url.pathname}`);
  });

  const result = await sync.syncBonus({
    syncId: "8db53160-4311-4c9d-b2ad-3e5c7641de9b",
    value: 1500,
    loadValue: -5000,
    type: "recovered",
    platformOrigin: 1
  });

  assert.deepEqual({ ...result }, { ok: true, duplicate: false });
  assert.equal(insertedLine.monto_carga, -5000);
  assert.equal(insertedLine.recuperado, true);
});

test("bonus sync stores zero for a bonus regularization", async () => {
  let insertedLine = null;
  const sync = createSync(enabledSettings({ syncBonuses: true }), async (input, init = {}) => {
    const url = new URL(input);
    const params = url.searchParams;
    const method = init.method || "GET";
    if (url.pathname.endsWith("/turnos")) {
      return response([{ id: 21, caja_id: 9, abierto: true }]);
    }
    if (url.pathname.endsWith("/bonos") && method === "GET") {
      return response([{ id: 41 }]);
    }
    if (url.pathname.endsWith("/lineas_bonos") && method === "GET") {
      if (params.has("notas")) return response([]);
      return response([]);
    }
    if (url.pathname.endsWith("/lineas_bonos") && method === "POST") {
      insertedLine = JSON.parse(init.body);
      return response(null, 201);
    }
    if (url.pathname.endsWith("/bonos") && method === "PATCH") {
      return response([{ id: 41 }]);
    }
    throw new Error(`Unexpected request: ${method} ${url.pathname}`);
  });

  const result = await sync.syncBonus({
    syncId: "571745f4-015a-4636-97af-b33ddf8b09c2",
    value: 600,
    loadValue: 0,
    type: "granted",
    platformOrigin: 1
  });

  assert.deepEqual({ ...result }, { ok: true, duplicate: false });
  assert.equal(insertedLine.monto_carga, 0);
  assert.equal(insertedLine.valor, 600);
});
