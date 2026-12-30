const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const test = require("node:test");
const {
  validateAgentBalanceThresholds: validateStoredAgentBalanceThresholds,
  validateStatusRedAlertIntervalSeconds: validateStoredStatusRedAlertIntervalSeconds
} = require("../server");

function createOptionsContext(storage, fetchImpl = fetch) {
  const elements = new Map();
  const handlers = new Map();
  let context;
  const makeElement = () => ({
    value: "",
    files: [],
    hidden: false,
    disabled: false,
    textContent: "",
    children: [],
    reportValidity() {
      return true;
    },
    setCustomValidity() {},
    addEventListener(event, callback) {
      handlers.set(`${this.selector}:${event}`, callback);
    },
    append(...children) {
      this.children.push(...children);
    },
    replaceChildren(...children) {
      this.children = children;
    },
    remove() {},
    click() {}
  });
  const document = {
    querySelector(selector) {
      if (!elements.has(selector)) {
        const element = makeElement();
        element.selector = selector;
        elements.set(selector, element);
      }
      return elements.get(selector);
    },
    createElement() {
      return makeElement();
    },
    body: { append() {} }
  };
  const mockStorageArea = {
    async get(keys) {
      const currentStorage = vm.runInContext("mockStorage", context);
      if (keys === null) return currentStorage;
      const selected = Array.isArray(keys) ? keys : [keys];
      return Object.fromEntries(
        selected.filter((key) => key in currentStorage).map((key) => [key, currentStorage[key]])
      );
    },
    async set(values) {
      Object.assign(vm.runInContext("mockStorage", context), values);
    }
  };
  const nativeProfile = {
    installationId: "33333333-3333-4333-8333-333333333333",
    apiOrigin: "",
    credential: "",
    deviceId: "",
    deviceProofKey: Buffer.alloc(32, 7).toString("base64")
  };
  const chrome = {
    runtime: {
      id: "a".repeat(32),
      async sendMessage(message) {
        if (message.type !== "DATA_PROFILE_SELECTOR_GET") {
          throw new Error("Unexpected runtime message");
        }
        const current = vm.runInContext("mockStorage", context);
        let profileSelector = current.dataProfileSelector;
        if (typeof profileSelector !== "string") {
          profileSelector = crypto.randomUUID();
          current.dataProfileSelector = profileSelector;
        }
        return { ok: true, profileSelector };
      },
      async sendNativeMessage(_host, message) {
        nativeProfile.profileSelector = message.profileSelector;
        if (message.command === "get") return { ok: true, ...nativeProfile };
        if (message.command === "store") {
          nativeProfile.apiOrigin = message.apiOrigin;
          nativeProfile.credential = message.credential;
          nativeProfile.deviceId = message.deviceId;
          return { ok: true };
        }
        if (message.command === "sign") {
          return {
            ok: true,
            deviceId: nativeProfile.deviceId,
            timestamp: Date.now(),
            nonce: "n".repeat(43),
            signature: "s".repeat(43)
          };
        }
        throw new Error("Unexpected native host command");
      }
    },
    permissions: { async request() { return true; } },
    storage: {
      local: mockStorageArea,
      session: mockStorageArea
    }
  };
  context = vm.createContext({
    AbortController,
    Blob,
    Buffer,
    TextDecoder,
    TextEncoder,
    URL,
    atob,
    btoa,
    chrome,
    console,
    crypto: crypto.webcrypto,
    document,
    fetch: fetchImpl,
    setTimeout,
    clearTimeout,
    window: {
      confirm: () => true,
      setTimeout,
      clearTimeout
    }
  });
  vm.runInContext(`mockStorage = JSON.parse(${JSON.stringify(JSON.stringify(storage))})`, context);
  context.stateStorage = {
    async get(keys = null) {
      const current = vm.runInContext("mockStorage", context);
      if (keys === null) return current;
      const selected = typeof keys === "string" ? [keys] :
        Array.isArray(keys) ? keys : Object.keys(keys);
      return Object.fromEntries(selected.filter((key) => key in current).map((key) => [key, current[key]]));
    },
    async set(values) {
      Object.assign(vm.runInContext("mockStorage", context), values);
    },
    async remove(keys) {
      for (const key of Array.isArray(keys) ? keys : [keys]) {
        delete vm.runInContext("mockStorage", context)[key];
      }
    },
    onChanged: { addListener() {}, removeListener() {} }
  };
  const source = fs.readFileSync(path.join(__dirname, "..", "..", "options.js"), "utf8");
  vm.runInContext(source, context, { filename: "options.js" });
  return { context, elements, handlers, nativeProfile };
}

test("options exporter reads profile state and verifies an encrypted archive", async () => {
  const sourceData = {
    ganamosSuffix: "f",
    futureSetting: { preserved: true },
    "agentMovement:1760000000000:test": { operation: "withdrawal", amount: 12.5 }
  };
  const { context } = createOptionsContext(sourceData);
  assert.equal(
    vm.runInContext('getDataApiOrigin("https://127.0.0.1:3443")', context),
    "https://127.0.0.1:3443"
  );
  assert.equal(
    vm.runInContext('getDataApiOrigin("https://192.168.1.20:3443")', context),
    "https://192.168.1.20:3443"
  );
  const passphrase = "frase-de-prueba-larga-y-segura";
  const backup = await vm.runInContext(
    `createEncryptedProfileBackup(${JSON.stringify(passphrase)})`,
    context
  );
  const archiveText = await backup.blob.text();
  context.testFile = {
    size: Buffer.byteLength(archiveText),
    text: async () => archiveText
  };
  const imported = await vm.runInContext(
    `decryptAndValidateProfileArchive(testFile, ${JSON.stringify(passphrase)})`,
    context
  );
  const plainImported = JSON.parse(JSON.stringify(imported));
  assert.equal(plainImported.keyCount, 3);
  assert.equal(plainImported.movementCount, 1);
  assert.equal(plainImported.entries[1].key, "futureSetting");
  assert.equal(plainImported.entries[1].value.preserved, true);
  await assert.rejects(
    vm.runInContext(
      `decryptAndValidateProfileArchive(testFile, "otra-frase-incorrecta-y-larga")`,
      context
    ),
    /No se pudo autenticar el respaldo/
  );
});

test("legacy suffix options normalize comma-separated letters and reject conflicts", () => {
  const { context } = createOptionsContext({});
  assert.equal(
    vm.runInContext('normalizeLegacySuffixes(" R, x ", "Ganamos")', context),
    "r, x"
  );
  assert.equal(
    vm.runInContext('normalizeLegacySuffixes(" ", "MultiPanel")', context),
    ""
  );
  assert.throws(
    () => vm.runInContext('normalizeLegacySuffixes("r, r", "Ganamos")', context),
    /No repitas letras antiguas/
  );
  assert.throws(
    () => vm.runInContext('normalizeLegacySuffixes("r x", "Ganamos")', context),
    /separadas por comas/
  );
  assert.throws(
    () => vm.runInContext('validateLegacySuffixes("f", "y", "r, x", "x")', context),
    /no repetirse/
  );
});

test("platform availability defaults to both platforms and allows Caja to map only active platforms", async () => {
  const defaults = createOptionsContext({});
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(defaults.elements.get("#ganamosEnabled").checked, true);
  assert.equal(defaults.elements.get("#multiPanelEnabled").checked, true);

  const { context, elements, handlers } = createOptionsContext({
    enabledPlatforms: { ganamos: true, multipanel: false }
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(elements.get("#ganamosEnabled").checked, true);
  assert.equal(elements.get("#multiPanelEnabled").checked, false);
  assert.throws(
    () => vm.runInContext(
      'validateEnabledPlatforms({ ganamos: false, multipanel: false })',
      context
    ),
    /Dejá al menos una plataforma habilitada/
  );

  elements.get("#role").value = "standalone";
  elements.get("#ganamosUserId").value = "38175478";
  elements.get("#ganamosSuffix").value = "f";
  elements.get("#multiPanelSuffix").value = "y";
  elements.get("#defaultWithdrawalLimit").value = "150000";
  elements.get("#statusRedAlertIntervalSeconds").value = "0";
  await handlers.get("#settings:submit")({ preventDefault() {} });
  assert.deepEqual(JSON.parse(vm.runInContext(
    "JSON.stringify(mockStorage.enabledPlatforms)",
    context
  )), { ganamos: true, multipanel: false });

  vm.runInContext(`updateCajaSyncStatus(${JSON.stringify({
    syncBonuses: false,
    syncChips: true,
    environment: {
      supabaseUrl: "https://caja.example",
      anonKey: "public-key",
      boxId: 1,
      platforms: { ganamosId: 2, multipanelId: null }
    }
  })})`, context);
  assert.match(elements.get("#cajaSyncStatus").textContent, /habilitada para esta conexión/);
});

test("agent balance alert thresholds load, save, and reject unordered values", async () => {
  const { context, elements, handlers } = createOptionsContext({
    agentBalanceThresholds: {
      ganamos: { yellow: 1000, orange: 500, red: 100 },
      multipanel: { yellow: 2000, orange: 1000, red: 250 }
    }
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(elements.get("#ganamosBalanceYellow").value, "1000");
  assert.equal(elements.get("#multiPanelBalanceRed").value, "250");

  for (const selector of [
    "#ganamosBalanceYellow", "#ganamosBalanceOrange", "#ganamosBalanceRed",
    "#multiPanelBalanceYellow", "#multiPanelBalanceOrange", "#multiPanelBalanceRed"
  ]) {
    elements.get(selector).value = "0";
  }
  elements.get("#ganamosBalanceYellow").value = "3000";
  elements.get("#ganamosBalanceOrange").value = "1500";
  elements.get("#ganamosBalanceRed").value = "500";
  elements.get("#multiPanelBalanceYellow").value = "4000";
  elements.get("#multiPanelBalanceOrange").value = "2000";
  elements.get("#multiPanelBalanceRed").value = "1000";
  elements.get("#role").value = "standalone";
  elements.get("#ganamosUserId").value = "38175478";
  elements.get("#ganamosSuffix").value = "f";
  elements.get("#multiPanelSuffix").value = "y";
  elements.get("#defaultWithdrawalLimit").value = "150000";
  await handlers.get("#settings:submit")({ preventDefault() {} });

  const saved = JSON.parse(vm.runInContext(
    "JSON.stringify(mockStorage.agentBalanceThresholds)",
    context
  ));
  assert.deepEqual(saved, {
    ganamos: { yellow: 3000, orange: 1500, red: 500 },
    multipanel: { yellow: 4000, orange: 2000, red: 1000 }
  });

  elements.get("#ganamosBalanceOrange").value = "3500";
  await handlers.get("#settings:submit")({ preventDefault() {} });
  assert.match(elements.get("#status").textContent, /amarillo debe ser mayor/);
});

test("red status reminder interval loads, saves zero, and rejects invalid values", async () => {
  const defaults = createOptionsContext({});
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(defaults.elements.get("#statusRedAlertIntervalSeconds").value, "0");

  const { context, elements, handlers } = createOptionsContext({
    statusRedAlertIntervalSeconds: 30
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(elements.get("#statusRedAlertIntervalSeconds").value, "30");

  elements.get("#role").value = "standalone";
  elements.get("#ganamosUserId").value = "38175478";
  elements.get("#ganamosSuffix").value = "f";
  elements.get("#multiPanelSuffix").value = "y";
  elements.get("#defaultWithdrawalLimit").value = "150000";
  elements.get("#statusRedAlertIntervalSeconds").value = "0";
  await handlers.get("#settings:submit")({ preventDefault() {} });
  assert.equal(
    vm.runInContext("mockStorage.statusRedAlertIntervalSeconds", context),
    0
  );

  elements.get("#statusRedAlertIntervalSeconds").value = "1.5";
  await handlers.get("#settings:submit")({ preventDefault() {} });
  assert.match(elements.get("#status").textContent, /entero de segundos/);
  assert.equal(
    vm.runInContext("mockStorage.statusRedAlertIntervalSeconds", context),
    0
  );
});

test("profile API threshold validation allows disabled thresholds and rejects invalid ordering", () => {
  assert.equal(validateStoredAgentBalanceThresholds({
    ganamos: { yellow: 0, orange: 0, red: 0 },
    multipanel: { yellow: 300, orange: 200, red: 100 }
  }), true);
  assert.equal(validateStoredAgentBalanceThresholds({
    ganamos: { yellow: 100, orange: 200, red: 50 },
    multipanel: { yellow: 300, orange: 200, red: 100 }
  }), false);
  assert.equal(validateStoredAgentBalanceThresholds({
    ganamos: { yellow: 100, orange: 50, red: 10 },
    multipanel: { yellow: 300, orange: 200, red: "100" }
  }), false);
});

test("profile API validates red status reminder intervals", () => {
  assert.equal(validateStoredStatusRedAlertIntervalSeconds(0), true);
  assert.equal(validateStoredStatusRedAlertIntervalSeconds(300), true);
  assert.equal(validateStoredStatusRedAlertIntervalSeconds(-1), false);
  assert.equal(validateStoredStatusRedAlertIntervalSeconds(1.5), false);
});

test("saving the single Caja connection migrates the previously selected environment", async () => {
  const environments = Object.fromEntries(["europa", "celta"].map((name, index) => {
    const boxId = index + 1;
    return [name, {
      supabaseUrl: `https://${name}.supabase.co`,
      anonKey: `anon-${name}`,
      boxId,
      boxName: `Caja ${name}`,
      platforms: {
        ganamosId: boxId * 10,
        ganamosName: "Ganamos",
        multipanelId: boxId * 10 + 1,
        multipanelName: "MultiPanel"
      }
    }];
  }));
  const { context, elements, handlers } = createOptionsContext({
    cajaSyncSettings: {
      destination: "celta",
      syncBonuses: false,
      syncChips: false,
      environments
    }
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const saved = environments.celta;
  const box = elements.get("#cajaBox");
  box.value = String(saved.boxId);
  box.options = [{ value: String(saved.boxId), textContent: `${saved.boxName} (ID ${saved.boxId})` }];
  for (const [suffix, platformId, platformName] of [
    ["Ganamos", saved.platforms.ganamosId, "Ganamos"],
    ["MultiPanel", saved.platforms.multipanelId, "MultiPanel"]
  ]) {
    const platform = elements.get(`#caja${suffix}`);
    platform.value = String(platformId);
    platform.selectedOptions = [{ textContent: `${platformName} (ID ${platformId})` }];
  }

  await handlers.get("#cajaSyncSettings:submit")({ preventDefault() {} });

  const updated = JSON.parse(JSON.stringify(
    vm.runInContext("mockStorage.cajaSyncSettings", context)
  ));
  assert.equal(updated.syncBonuses, false);
  assert.equal(updated.syncChips, false);
  assert.equal(updated.environment.anonKey, "anon-celta");
  assert.equal(updated.environment.boxId, String(saved.boxId));
  assert.equal("destination" in updated, false);
  assert.equal("environments" in updated, false);
});

test("options can enroll a new empty profile without importing a backup", async () => {
  const serverId = "11111111-1111-4111-8111-111111111111";
  const workspaceId = "22222222-2222-4222-8222-222222222222";
  const token = "T".repeat(43);
  const requests = [];
  const fetchMock = async (url, options = {}) => {
    const parsed = new URL(url);
    const method = options.method || "GET";
    const body = options.body ? JSON.parse(options.body) : undefined;
    requests.push({ route: parsed.pathname, method, body });
    let responseBody;
    if (parsed.pathname === "/health") {
      responseBody = { status: "healthy", apiVersion: 1, schemaVersion: 11 };
    } else if (parsed.pathname === "/v1/server-info") {
      responseBody = { serverId, workspaceId, tls: true, apiVersion: 1, schemaVersion: 11 };
    } else if (parsed.pathname === "/v1/enroll") {
      responseBody = {
        credential: token,
        identity: { serverId, workspaceId, profileId: "profile-id", deviceId: "device-id" }
      };
    } else if (parsed.pathname === "/v1/identity") {
      responseBody = { serverId, workspaceId, profileId: "profile-id", deviceId: "device-id" };
    } else {
      throw new Error(`Unexpected API request: ${method} ${parsed.pathname}`);
    }
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify(responseBody);
      }
    };
  };
  const { elements, handlers, nativeProfile } = createOptionsContext({}, fetchMock);
  elements.get("#dataApiOrigin").value = "https://localhost:3443";
  elements.get("#dataDeviceName").value = "PC principal";
  elements.get("#dataEnrollmentCode").value = "codigo-temporal";

  await handlers.get("#enrollEmptyProfile:click")();

  assert.deepEqual(requests.map(({ route }) => route), [
    "/health",
    "/v1/server-info",
    "/v1/enroll",
    "/v1/identity"
  ]);
  assert.equal(requests[2].body.deviceName, "PC principal");
  assert.equal(requests[2].body.code, "codigo-temporal");
  assert.equal(nativeProfile.apiOrigin, "https://localhost:3443");
  assert.equal(nativeProfile.credential, token);
  assert.equal(nativeProfile.deviceId, "device-id");
  assert.equal(elements.get("#dataEnrollmentCode").value, "");
  assert.match(elements.get("#emptyEnrollmentStatus").textContent, /Perfil vacío enrolado/);
  assert.equal(elements.get("#importFile").files.length, 0);
});

test("reconnect updates a saved API origin only when server and device identity match", async () => {
  const serverId = "11111111-1111-4111-8111-111111111111";
  const workspaceId = "22222222-2222-4222-8222-222222222222";
  const deviceId = "33333333-3333-4333-8333-333333333333";
  const token = "T".repeat(43);
  const requests = [];
  const fetchMock = async (url) => {
    const parsed = new URL(url);
    requests.push(parsed.pathname);
    let responseBody;
    if (parsed.pathname === "/health") {
      responseBody = { status: "healthy", apiVersion: 1, schemaVersion: 11 };
    } else if (parsed.pathname === "/v1/server-info") {
      responseBody = { serverId, workspaceId, tls: true, apiVersion: 1, schemaVersion: 11 };
    } else if (parsed.pathname === "/v1/identity") {
      responseBody = { serverId, workspaceId, deviceId };
    } else {
      throw new Error(`Unexpected API request: ${parsed.pathname}`);
    }
    return { ok: true, status: 200, async text() { return JSON.stringify(responseBody); } };
  };
  const { elements, handlers, nativeProfile } = createOptionsContext({}, fetchMock);
  nativeProfile.apiOrigin = "https://192.168.1.18:3443";
  nativeProfile.credential = token;
  nativeProfile.deviceId = deviceId;
  elements.get("#dataApiOrigin").value = "https://192.168.100.82:3443";

  await handlers.get("#reconnectDataApi:click")();

  assert.equal(nativeProfile.apiOrigin, "https://192.168.100.82:3443");
  assert.equal(nativeProfile.credential, token);
  assert.deepEqual(requests, ["/health", "/v1/server-info", "/v1/identity"]);
  assert.match(elements.get("#connectionStatus").textContent, /Conexión actualizada/);

  const otherServerFetch = async (url) => {
    const parsed = new URL(url);
    const responseBody = parsed.pathname === "/health"
      ? { status: "healthy", apiVersion: 1, schemaVersion: 11 }
      : parsed.pathname === "/v1/server-info"
        ? {
          serverId: "44444444-4444-4444-8444-444444444444",
          workspaceId,
          tls: true,
          apiVersion: 1,
          schemaVersion: 11
        }
        : { serverId, workspaceId, deviceId };
    return { ok: true, status: 200, async text() { return JSON.stringify(responseBody); } };
  };
  const other = createOptionsContext({}, otherServerFetch);
  other.nativeProfile.apiOrigin = "https://192.168.1.18:3443";
  other.nativeProfile.credential = token;
  other.nativeProfile.deviceId = deviceId;
  other.elements.get("#dataApiOrigin").value = "https://192.168.100.82:3443";

  await other.handlers.get("#reconnectDataApi:click")();

  assert.equal(other.nativeProfile.apiOrigin, "https://192.168.1.18:3443");
  assert.match(other.elements.get("#connectionStatus").textContent, /No se pudo actualizar la conexión/);

  const otherDeviceFetch = async (url) => {
    const parsed = new URL(url);
    const responseBody = parsed.pathname === "/health"
      ? { status: "healthy", apiVersion: 1, schemaVersion: 11 }
      : parsed.pathname === "/v1/server-info"
        ? { serverId, workspaceId, tls: true, apiVersion: 1, schemaVersion: 11 }
        : {
          serverId,
          workspaceId,
          deviceId: "55555555-5555-4555-8555-555555555555"
        };
    return { ok: true, status: 200, async text() { return JSON.stringify(responseBody); } };
  };
  const wrongDevice = createOptionsContext({}, otherDeviceFetch);
  wrongDevice.nativeProfile.apiOrigin = "https://192.168.1.18:3443";
  wrongDevice.nativeProfile.credential = token;
  wrongDevice.nativeProfile.deviceId = deviceId;
  wrongDevice.elements.get("#dataApiOrigin").value = "https://192.168.100.82:3443";

  await wrongDevice.handlers.get("#reconnectDataApi:click")();

  assert.equal(wrongDevice.nativeProfile.apiOrigin, "https://192.168.1.18:3443");
  assert.match(wrongDevice.elements.get("#connectionStatus").textContent, /no se cambió el origen de API/);
});

test("options UI stages, previews, confirms, and resumes an import without exposing the passphrase", async () => {
  const storage = {
    ganamosSuffix: "f",
    futureSetting: { preserved: true },
    "agentMovement:1760000000000:test": { operation: "withdrawal", amount: 12.5 }
  };
  const extensionId = "a".repeat(32);
  const serverId = "11111111-1111-4111-8111-111111111111";
  const workspaceId = "22222222-2222-4222-8222-222222222222";
  const token = "T".repeat(43);
  const report = {
    target: {
      serverId,
      workspaceId,
      profileId: "profile-id",
      deviceId: "device-id"
    },
    keyCount: 3,
    movementCount: 1,
    unknownKeyCount: 1,
    conflicts: {
      profileSettings: 0,
      profileSecrets: 0,
      movements: 0,
      legacyKeys: 0
    },
    sharedData: { choices: ["initialize_shared"] }
  };
  const requests = [];
  let committed = false;
  const committedReport = {
    keyCount: 3,
    movementCount: 1,
    preservedUnknownKeys: 1,
    sharedData: "initialized"
  };
  const fetchMock = async (url, options) => {
    const parsed = new URL(url);
    const method = options.method || "GET";
    const body = options.body ? JSON.parse(options.body) : undefined;
    requests.push({ route: parsed.pathname, method, body, headers: options.headers });
    let status = 200;
    let responseBody;
    if (parsed.pathname === "/health") {
      responseBody = { status: "healthy", apiVersion: 1, schemaVersion: 11 };
    } else if (parsed.pathname === "/v1/server-info") {
      responseBody = { serverId, workspaceId, tls: true, apiVersion: 1, schemaVersion: 11 };
    } else if (parsed.pathname === "/v1/enroll") {
      responseBody = {
        credential: token,
        identity: { serverId, workspaceId, profileId: "profile-id", deviceId: "device-id" }
      };
    } else if (parsed.pathname === "/v1/identity") {
      responseBody = { serverId, workspaceId, profileId: "profile-id", deviceId: "device-id" };
    } else if (parsed.pathname.startsWith("/v1/migrations/") && method === "GET" && committed) {
      responseBody = { status: "committed", report: committedReport };
    } else if (parsed.pathname.startsWith("/v1/migrations/") && method === "GET") {
      status = 404;
      responseBody = { code: "migration_not_found", error: "No existe la migración." };
    } else if (parsed.pathname.startsWith("/v1/migrations/") && method === "DELETE") {
      responseBody = { discarded: true };
    } else if (parsed.pathname.startsWith("/v1/migrations/") && parsed.pathname.endsWith("/entries")) {
      responseBody = { accepted: body.entries.length };
    } else if (parsed.pathname.startsWith("/v1/migrations/") && parsed.pathname.endsWith("/validate")) {
      responseBody = { status: "validated", report };
    } else if (parsed.pathname.startsWith("/v1/migrations/") && parsed.pathname.endsWith("/commit")) {
      committed = true;
      responseBody = {
        status: "committed",
        report: committedReport
      };
    } else if (parsed.pathname.startsWith("/v1/migrations/")) {
      responseBody = { status: "staging" };
    } else {
      throw new Error(`Unexpected API request: ${method} ${parsed.pathname}`);
    }
    return {
      ok: status >= 200 && status < 300,
      status,
      async text() {
        return JSON.stringify(responseBody);
      }
    };
  };
  const { context, elements, handlers, nativeProfile } = createOptionsContext(storage, fetchMock);
  const passphrase = "otra-frase-de-prueba-larga-y-segura";
  const backup = await vm.runInContext(
    `createEncryptedProfileBackup(${JSON.stringify(passphrase)})`,
    context
  );
  const archiveText = await backup.blob.text();
  elements.get("#dataApiOrigin").value = "https://127.0.0.1:3443";
  elements.get("#importFile").files = [{
    size: Buffer.byteLength(archiveText),
    text: async () => archiveText
  }];
  elements.get("#importPassphrase").value = passphrase;
  elements.get("#dataDeviceName").value = "PC principal / Perfil A";
  elements.get("#dataEnrollmentCode").value = "código-temporal-de-prueba";
  await handlers.get("#importForm:submit")({ preventDefault() {} });

  assert.equal(elements.get("#importPreview").hidden, false);
  assert.match(elements.get("#importStatus").textContent, /Vista previa lista/);
  assert.equal(elements.get("#commitImport").hidden, false);
  assert.equal(requests.some(({ route }) => route.endsWith("/entries")), true);
  assert.equal(requests.some(({ route }) => route.endsWith("/validate")), true);
  const leakedPassphraseRoutes = requests
    .filter(({ headers }) => JSON.stringify(headers).includes(passphrase))
    .map(({ route }) => route);
  assert.deepEqual(leakedPassphraseRoutes, []);
  assert.equal(nativeProfile.apiOrigin, "https://127.0.0.1:3443");
  assert.equal(nativeProfile.credential, token);
  assert.equal(nativeProfile.deviceId, "device-id");
  assert.match(nativeProfile.profileSelector, /^[0-9a-f-]{36}$/);
  assert.equal(
    vm.runInContext("mockStorage.dataProfileSelector", context),
    nativeProfile.profileSelector
  );
  assert.equal(JSON.stringify(vm.runInContext("mockStorage", context)).includes(passphrase), false);
  assert.equal(elements.get("#dataEnrollmentCode").value, "");
  assert.equal(elements.get("#discardImport").hidden, false);

  await handlers.get("#discardImport:click")();
  assert.match(elements.get("#importStatus").textContent, /Staging descartado/);
  assert.equal(elements.get("#importPreview").hidden, true);
  elements.get("#importPassphrase").value = passphrase;
  await handlers.get("#importForm:submit")({ preventDefault() {} });

  elements.get("#sharedDataDecision").value = "initialize_shared";
  await handlers.get("#commitImport:click")();
  assert.match(elements.get("#importStatus").textContent, /Importación confirmada/);
  assert.equal(elements.get("#commitImport").hidden, true);
  const commitRequest = requests.find(({ route }) => route.endsWith("/commit"));
  assert.equal(commitRequest.body.confirm, true);
  assert.equal(commitRequest.body.sharedDataDecision, "initialize_shared");

  elements.get("#importPassphrase").value = passphrase;
  const entriesRequestsBeforeRecovery = requests.filter(({ route }) => route.endsWith("/entries")).length;
  await handlers.get("#importForm:submit")({ preventDefault() {} });
  assert.match(elements.get("#importStatus").textContent, /ya se había importado/);
  assert.equal(elements.get("#commitImport").hidden, true);
  assert.equal(
    requests.filter(({ route }) => route.endsWith("/entries")).length,
    entriesRequestsBeforeRecovery
  );
});
