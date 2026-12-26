const assert = require("node:assert/strict");
const test = require("node:test");
const { getDatabaseConfig, loadMigrations } = require("../migrate");
const {
  createDeviceAssertionNonceCleanup,
  getMovementAccountIds,
  getServerConfig,
  mergeContactFlowCounterSnapshots,
  normalizeArgentinaPhone,
  parseUserAccountSettingKey,
  validateUserAccountSettingValue,
  validateCounterSnapshot
} = require("../server");

function withDatabaseEnvironment(values, callback) {
  const names = ["PGHOST", "PGPORT", "PGDATABASE", "PGUSER", "PGPASSWORD"];
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  for (const name of names) {
    if (Object.hasOwn(values, name)) process.env[name] = values[name];
    else delete process.env[name];
  }
  try {
    return callback();
  } finally {
    for (const name of names) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
  }
}

test("database configuration requires credentials and loopback only", () => {
  assert.throws(
    () => withDatabaseEnvironment({}, getDatabaseConfig),
    /Definí PGDATABASE, PGUSER y PGPASSWORD/
  );

  const config = withDatabaseEnvironment({
    PGHOST: "127.0.0.1",
    PGPORT: "5432",
    PGDATABASE: "bridgewpp",
    PGUSER: "bridgewpp_migrator",
    PGPASSWORD: "local-test-value"
  }, getDatabaseConfig);
  assert.equal(config.host, "127.0.0.1");
  assert.equal(config.database, "bridgewpp");

  assert.throws(
    () => withDatabaseEnvironment({
      PGHOST: "192.168.1.10",
      PGDATABASE: "bridgewpp",
      PGUSER: "bridgewpp_migrator",
      PGPASSWORD: "local-test-value"
    }, getDatabaseConfig),
    /solo admite una conexión a PostgreSQL local/
  );
});

test("coalesces expired device nonce cleanup during concurrent requests", async () => {
  let cleanupQueries = 0;
  const cleanup = createDeviceAssertionNonceCleanup({
    async query() {
      cleanupQueries++;
    }
  });

  await Promise.all(Array.from({ length: 25 }, () => cleanup()));
  await cleanup();

  assert.equal(cleanupQueries, 1);
});

test("retries expired device nonce cleanup after a database error", async () => {
  let cleanupQueries = 0;
  const cleanup = createDeviceAssertionNonceCleanup({
    async query() {
      cleanupQueries++;
      if (cleanupQueries === 1) throw new Error("database unavailable");
    }
  });

  await assert.rejects(cleanup(), /database unavailable/);
  await cleanup();

  assert.equal(cleanupQueries, 2);
});

test("loads unique versioned SQL migrations in numeric order", async () => {
  const migrations = await loadMigrations();
  assert.deepEqual(migrations.map(({ version, name }) => ({ version, name })), [
    { version: 1, name: "initial" },
    { version: 2, name: "runtime_state" },
    { version: 3, name: "device_proof" },
    { version: 4, name: "profile_remote_destinations" },
    { version: 5, name: "contact_flow_counted_at" },
    { version: 6, name: "profile_active_bonus" },
    { version: 7, name: "advertising_movements" },
    { version: 8, name: "contact_flow_event_counts" },
    { version: 9, name: "contact_flow_event_sources" },
    { version: 10, name: "stable_movement_accounts" },
    { version: 11, name: "completed_withdrawals" },
    { version: 12, name: "movement_transfer_lookup" }
  ]);
  assert.match(migrations[0].sql, /CREATE TABLE agent_movements/);
  assert.match(migrations[0].sql, /value_ciphertext BYTEA NOT NULL/);
  assert.match(migrations[1].sql, /CREATE TABLE extension_state_values/);
  assert.match(migrations[2].sql, /device_proof_ciphertext BYTEA/);
  assert.match(migrations[3].sql, /storage_key = 'remoteCreateDestinations'/);
  assert.match(migrations[3].sql, /PRIMARY KEY \(workspace_id, profile_id, destination_id\)/);
  assert.match(migrations[4].sql, /contact_flow_counted_numbers/);
  assert.match(migrations[4].sql, /counted_at_ms BIGINT NOT NULL/);
  assert.match(migrations[5].sql, /storage_key = 'activeBonusConfig'/);
  assert.match(migrations[5].sql, /setting_key = 'bridgeRole'/);
  assert.match(migrations[5].sql, /scope_type = 'profile'/);
  assert.match(migrations[6].sql, /ADD COLUMN is_advertising BOOLEAN NOT NULL DEFAULT FALSE/);
  assert.match(migrations[7].sql, /CREATE TABLE contact_flow_count_events/);
  assert.match(migrations[7].sql, /CREATE TABLE contact_flow_adjustment_events/);
  assert.match(migrations[8].sql, /ADD COLUMN source_profile_id UUID REFERENCES extension_profiles/);
  assert.match(migrations[9].sql, /ADD COLUMN account_ids TEXT\[\] NOT NULL DEFAULT '\{\}'/);
  assert.match(migrations[9].sql, /jsonb_build_object\('accountIds'/);
  assert.match(migrations[10].sql, /CREATE TABLE completed_withdrawals/);
  assert.match(migrations[10].sql, /FOREIGN KEY \(source_profile_id, workspace_id\)/);
  assert.match(migrations[10].sql, /completed_withdrawals_by_creation/);
  assert.match(migrations[11].sql, /agent_movements_exchange_transfer_lookup/);
  assert.match(migrations[11].sql, /legacy_record_json->>'sourceMovementKey'/);
  assert.match(migrations[11].sql, /legacy_record_json->>'transferType' = 'last-deposit'/);
});

test("normalizes common Argentine mobile formats to one WhatsApp number", () => {
  assert.equal(normalizeArgentinaPhone("+54 9 11 2345-6789"), "5491123456789");
  assert.equal(normalizeArgentinaPhone("011 15 2345-6789"), "5491123456789");
  assert.equal(normalizeArgentinaPhone("11 15 2345 6789"), "5491123456789");
  assert.equal(normalizeArgentinaPhone("0111511111111"), "5491111111111");
});

test("derives stable platform account IDs from a WhatsApp contact phone", () => {
  const contactKey = JSON.stringify({
    usernames: { ganamos: "old-name", multipanel: "another-name" },
    phone: "5491112345678"
  });

  assert.deepEqual(getMovementAccountIds({
    contactKey,
    operation: "deposit",
    platform: "ganamos"
  }), ["ganamos:5491112345678"]);
  assert.deepEqual(getMovementAccountIds({
    contactKey,
    operation: "exchange",
    fromPlatform: "ganamos",
    toPlatform: "multipanel"
  }), ["ganamos:5491112345678", "multipanel:5491112345678"]);
  assert.deepEqual(getMovementAccountIds({
    contactKey: "legacy-without-phone",
    operation: "deposit",
    platform: "ganamos"
  }), []);
});

test("validates workspace user-setting keys and values by platform account", () => {
  const key = "userSetting:userWithdrawalLimit:ganamos:nawe7500f";
  assert.deepEqual(parseUserAccountSettingKey(key), {
    setting: "userWithdrawalLimit",
    platform: "ganamos",
    username: "nawe7500f"
  });
  assert.equal(validateUserAccountSettingValue(key, 150000), true);
  assert.equal(validateUserAccountSettingValue(key, -1), false);
  assert.equal(
    validateUserAccountSettingValue(
      "userSetting:userBonusDisabled:multipanel:nawe7500y",
      true
    ),
    true
  );
  assert.equal(
    validateUserAccountSettingValue(
      "userSetting:userBonusDisabled:multipanel:nawe7500y",
      "true"
    ),
    false
  );
  assert.equal(
    validateUserAccountSettingValue(
      "userSetting:userBlocked:multipanel:nawe7500y",
      true
    ),
    true
  );
  assert.equal(
    validateUserAccountSettingValue(
      "userSetting:userBlocked:multipanel:nawe7500y",
      "true"
    ),
    false
  );
  const accumulatedBonusKey =
    "userSetting:userAccumulatedBonus:ganamos:nawe7500f";
  assert.equal(validateUserAccountSettingValue(accumulatedBonusKey, {
    amount: 3500,
    pending: null
  }), true);
  assert.equal(validateUserAccountSettingValue(accumulatedBonusKey, {
    amount: 3500,
    pending: {
      id: "33333333-3333-4333-8333-333333333333",
      operation: "deposit",
      previousAmount: 3500,
      nextAmount: 5500,
      startedAt: Date.now()
    }
  }), true);
  assert.equal(validateUserAccountSettingValue(accumulatedBonusKey, {
    amount: -1,
    pending: null
  }), false);
  assert.equal(validateUserAccountSettingValue(accumulatedBonusKey, {
    amount: 3500,
    pending: {
      id: "not-a-uuid",
      operation: "deposit",
      previousAmount: 3500,
      nextAmount: 5500,
      startedAt: Date.now()
    }
  }), false);
  assert.equal(
    parseUserAccountSettingKey("userSetting:unknown:ganamos:nawe7500f"),
    null
  );
});

test("validates timestamped contact-flow numbers and keeps legacy number strings usable", () => {
  const now = Date.now();
  const snapshot = validateCounterSnapshot({
    arrived: 2,
    countedNumbers: [
      { number: "5491111111111", countedAt: now - 1000 },
      "5491222222222",
      { number: "invalid", countedAt: now }
    ],
    panels: [{
      id: "panel-1",
      keyword: "sale",
      destinationId: "remote-1",
      countedNumbers: [{ number: "5491333333333", countedAt: now - 2000 }]
    }]
  });

  assert.equal(snapshot.countedNumbers.length, 2);
  assert.deepEqual(snapshot.countedNumbers[0], {
    number: "5491111111111",
    countedAt: now - 1000
  });
  assert.equal(snapshot.countedNumbers[1].number, "5491222222222");
  assert.ok(Number.isSafeInteger(snapshot.countedNumbers[1].countedAt));
  assert.deepEqual(snapshot.panels[0].countedNumbers, [{
    number: "5491333333333",
    countedAt: now - 2000
  }]);
});

test("keeps manual counter operations and validates their target and generation", () => {
  const snapshot = validateCounterSnapshot({
    adjustmentOperations: [
      {
        id: "550e8400-e29b-41d4-a716-446655440000",
        target: "arrived",
        delta: -2,
        generation: 3
      },
      {
        id: "550e8400-e29b-41d4-a716-446655440001",
        target: "destination:remote-1",
        delta: 4,
        generation: 3
      },
      {
        id: "invalid",
        target: "arrived",
        delta: 1,
        generation: 3
      }
    ],
    resetOperations: [{
      id: "550e8400-e29b-41d4-a716-446655440002",
      clearCountedNumbers: true
    }]
  });

  assert.deepEqual(snapshot.adjustmentOperations, [
    {
      id: "550e8400-e29b-41d4-a716-446655440000",
      target: "arrived",
      delta: -2,
      generation: 3
    },
    {
      id: "550e8400-e29b-41d4-a716-446655440001",
      target: "destination:remote-1",
      delta: 4,
      generation: 3
    }
  ]);
  assert.deepEqual(snapshot.resetOperations, [{
    id: "550e8400-e29b-41d4-a716-446655440002",
    clearCountedNumbers: true
  }]);
});

test("merges stale contact-flow snapshots without changing server totals", () => {
  const now = Date.now();
  const countedAtElevenHoursAgo = now - 11 * 60 * 60 * 1000;
  const current = {
    arrived: 10,
    derived: { "remote-1": 4 },
    countedNumbers: [{ number: "5491111111111", countedAt: countedAtElevenHoursAgo }],
    panels: [{
      id: "panel-1",
      keyword: "sale",
      destinationId: "remote-1",
      count: 4,
      countedNumbers: [{ number: "5491222222222", countedAt: countedAtElevenHoursAgo }]
    }]
  };
  const first = {
    arrived: 11,
    derived: { "remote-1": 5 },
    countedNumbers: [
      ...current.countedNumbers,
      { number: "5491333333333", countedAt: now - 500 }
    ],
    panels: [{
      ...current.panels[0],
      count: 5,
      countedNumbers: [
        ...current.panels[0].countedNumbers,
        { number: "5491444444444", countedAt: now - 500 }
      ]
    }]
  };
  const concurrent = {
    arrived: 11,
    derived: { "remote-1": 5 },
    countedNumbers: [
      ...current.countedNumbers,
      { number: "5491555555555", countedAt: now - 250 }
    ],
    panels: [{
      ...current.panels[0],
      count: 5,
      countedNumbers: [
        ...current.panels[0].countedNumbers,
        { number: "5491666666666", countedAt: now - 250 }
      ]
    }]
  };
  const afterFirst = mergeContactFlowCounterSnapshots(current, first, now);
  const merged = mergeContactFlowCounterSnapshots(afterFirst, concurrent, now);

  assert.equal(merged.arrived, 10);
  assert.equal(merged.derived["remote-1"], 4);
  assert.equal(merged.panels[0].count, 4);
  assert.deepEqual(
    merged.countedNumbers.map(({ number }) => number).sort(),
    ["5491111111111", "5491333333333", "5491555555555"].sort()
  );
  const repeatedNumber = mergeContactFlowCounterSnapshots(
    merged,
    {
      ...concurrent,
      countedNumbers: [
        ...current.countedNumbers,
        { number: "5491555555555", countedAt: now }
      ],
      panels: [{
        ...concurrent.panels[0],
        countedNumbers: [
          ...current.panels[0].countedNumbers,
          { number: "5491666666666", countedAt: now }
        ]
      }]
    },
    now
  );
  assert.equal(repeatedNumber.arrived, merged.arrived);
  assert.equal(repeatedNumber.derived["remote-1"], merged.derived["remote-1"]);
  assert.equal(repeatedNumber.panels[0].count, merged.panels[0].count);
});

test("expires arrival and panel deduplication markers after twelve hours", () => {
  const now = Date.now();
  const twelveHours = 12 * 60 * 60 * 1000;
  const current = {
    arrived: 2,
    countedNumbers: [
      { number: "5491111111111", countedAt: now - twelveHours + 1 },
      { number: "5491222222222", countedAt: now - twelveHours }
    ],
    panels: [{
      id: "panel-1",
      keyword: "sale",
      destinationId: "remote-1",
      count: 2,
      countedNumbers: [
        { number: "5491333333333", countedAt: now - twelveHours + 1 },
        { number: "5491444444444", countedAt: now - twelveHours }
      ]
    }]
  };

  const merged = mergeContactFlowCounterSnapshots(current, current, now);

  assert.deepEqual(merged.countedNumbers, [{
    number: "5491111111111",
    countedAt: now - twelveHours + 1
  }]);
  assert.deepEqual(merged.panels[0].countedNumbers, [{
    number: "5491333333333",
    countedAt: now - twelveHours + 1
  }]);
});

test("ignores pre-reset markers from stale snapshots and honors a clear-all reset", () => {
  const now = Date.now();
  const current = {
    arrived: 12,
    generation: 2,
    generationStartedAt: now - 1000,
    countedNumbers: [{ number: "5491111111111", countedAt: now - 500 }],
    panels: [{
      id: "panel-1",
      keyword: "sale",
      destinationId: "remote-1",
      count: 4,
      countedNumbers: [{ number: "5491222222222", countedAt: now - 500 }]
    }]
  };
  const stale = {
    arrived: 11,
    generation: 1,
    generationStartedAt: 0,
    countedNumbers: [
      { number: "5491333333333", countedAt: now - 2000 },
      { number: "5491444444444", countedAt: now - 250 }
    ],
    panels: [{
      ...current.panels[0],
      countedNumbers: [
        { number: "5491555555555", countedAt: now - 2000 },
        { number: "5491666666666", countedAt: now - 250 }
      ]
    }]
  };
  const merged = mergeContactFlowCounterSnapshots(current, stale, now);
  assert.deepEqual(
    merged.countedNumbers.map(({ number }) => number).sort(),
    ["5491111111111", "5491444444444"].sort()
  );
  assert.deepEqual(
    merged.panels[0].countedNumbers.map(({ number }) => number).sort(),
    ["5491222222222", "5491666666666"].sort()
  );

  const reset = mergeContactFlowCounterSnapshots(
    current,
    {
      ...stale,
      countedNumbers: [],
      panels: [{ ...stale.panels[0], countedNumbers: [] }],
      resetOperations: [{
        id: "550e8400-e29b-41d4-a716-446655440003",
        clearCountedNumbers: true
      }]
    },
    now
  );
  assert.deepEqual(reset.countedNumbers, []);
  assert.deepEqual(reset.panels[0].countedNumbers, []);
});

test("API permits only explicit private interface binding", () => {
  const names = [
    "DATA_API_HOST", "DATA_ENCRYPTION_KEY", "DATA_ALLOWED_EXTENSION_IDS",
    "DATA_TLS_CERT_FILE", "DATA_TLS_KEY_FILE", "DATA_WORKSPACE_ID"
  ];
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  try {
    process.env.DATA_API_HOST = "192.168.1.20";
    for (const name of names.slice(1)) delete process.env[name];
    assert.throws(() => getServerConfig(), /Falta la variable de entorno DATA_ENCRYPTION_KEY/);
    process.env.DATA_API_HOST = "0.0.0.0";
    assert.throws(
      () => getServerConfig(),
      /dirección de loopback o privada específica/
    );
    process.env.DATA_API_HOST = "203.0.113.20";
    assert.throws(
      () => getServerConfig(),
      /dirección de loopback o privada específica/
    );
  } finally {
    for (const name of names) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
  }
});
