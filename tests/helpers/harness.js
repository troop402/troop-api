import http from 'node:http';

/**
 * Spins up an ephemeral HTTP server for the duration of `fn(baseUrl)` and
 * guarantees clean shutdown even on assertion failures.
 */
export async function withTestServer(app, fn) {
  const server = http.createServer(app);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    return await fn(baseUrl);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

/**
 * Temporarily applies environment variable overrides (`null` or `undefined` deletes
 * the key) and restores exact prior values in a `finally` block.
 */
export async function withEnv(overrides, fn) {
  const prev = new Map();
  for (const key of Object.keys(overrides || {})) {
    prev.set(key, Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : undefined);
    const val = overrides[key];
    if (val === undefined || val === null) {
      delete process.env[key];
    } else {
      process.env[key] = String(val);
    }
  }
  try {
    return await fn();
  } finally {
    for (const [key, val] of prev.entries()) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  }
}

/**
 * Temporarily monkey-patches methods on a storage/notifier object and restores
 * every original reference in a `finally` block.
 */
export async function withPatchedMethods(target, patches, fn) {
  const prev = new Map();
  for (const [key, replacement] of Object.entries(patches || {})) {
    prev.set(key, target[key]);
    target[key] = replacement;
  }
  try {
    return await fn();
  } finally {
    for (const [key, original] of prev.entries()) {
      target[key] = original;
    }
  }
}

/**
 * Builds an in-memory backing store matching `storage.js`'s public API surface
 * so API tests can assert exact persisted state and audit logs without touching disk.
 */
export function createMemoryStorageStub() {
  const files = new Map();
  const audits = new Map();
  const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

  const patches = {
    async readText(relPath) {
      const val = files.get(String(relPath));
      return typeof val === 'string' ? val : null;
    },
    async writeText(relPath, content) {
      files.set(String(relPath), String(content ?? ''));
      return { ok: true, mode: 'memory' };
    },
    async readJson(relPath) {
      const val = files.get(String(relPath));
      return val === undefined ? null : clone(val);
    },
    async writeJson(relPath, data) {
      files.set(String(relPath), clone(data));
      return { ok: true, mode: 'memory' };
    },
    async updateJson(relPath, mutatorFn) {
      const current = await patches.readJson(relPath);
      const next = await mutatorFn(current === null ? null : clone(current));
      if (next === undefined) {
        return { ok: true, skipped: true, value: current };
      }
      await patches.writeJson(relPath, next);
      return { ok: true, mode: 'memory', value: clone(next) };
    },
    async getCache(key) {
      return patches.readJson(`cache/${key}.json`);
    },
    async setCache(key, data) {
      return patches.writeJson(`cache/${key}.json`, data);
    },
    async getEventState(eventId) {
      const existing = await patches.readJson(`events/event-${eventId}-state.json`);
      return existing || { eventId: String(eventId), drivers: {}, updatedAt: null };
    },
    async saveEventState(eventId, state) {
      const next = { ...clone(state), eventId: String(eventId), updatedAt: new Date().toISOString() };
      files.set(`events/event-${eventId}-state.json`, next);
      return { ok: true, mode: 'memory' };
    },
    async updateEventState(eventId, mutatorFn) {
      const current = await patches.getEventState(eventId);
      const next = await mutatorFn(clone(current));
      if (next === undefined) {
        return { ok: true, skipped: true, value: current };
      }
      const saved = { ...clone(next), eventId: String(eventId), updatedAt: new Date().toISOString() };
      files.set(`events/event-${eventId}-state.json`, saved);
      return { ok: true, mode: 'memory', value: clone(saved) };
    },
    async listEventStateIds() {
      const ids = new Set();
      for (const key of files.keys()) {
        const m = String(key).match(/^events\/event-(\d+)-state\.json$/);
        if (m) ids.add(m[1]);
      }
      return ids;
    },
    async appendAuditEntry(eventId, entry) {
      const key = String(eventId);
      const list = audits.get(key) || [];
      const enriched = { id: `aud_test_${list.length + 1}`, timestamp: new Date().toISOString(), ...clone(entry) };
      list.push(enriched);
      audits.set(key, list);
      return { ok: true, entry: enriched };
    },
    async getAuditEntries(eventId, limit = 100) {
      const list = audits.get(String(eventId)) || [];
      return list.slice(-limit).map(clone);
    },
  };

  return { files, audits, patches };
}

/**
 * Generates a signed `twh_session` Cookie header for API tests.
 */
export function makeSessionCookie(createSignedToken, overrides = {}) {
  const rolePreset = overrides.rolePreset || 'admin';
  const baseUsers = {
    scout: {
      userId: 'scout1',
      name: 'Scout, Sam',
      displayName: 'Sam Scout',
      isAdult: false,
      capabilities: { canView: true, canDrive: false, canCoordinate: false, canAdmin: false },
      primaryRole: { key: 'scout', label: 'Scout', badgeClass: 'troop-role-scout' },
      authMethod: 'email_otp',
    },
    driver: {
      userId: 'driver1',
      name: 'Driver, Dana',
      displayName: 'Dana Driver',
      isAdult: true,
      capabilities: { canView: true, canDrive: true, canCoordinate: false, canAdmin: false },
      primaryRole: { key: 'driver', label: 'Driver', badgeClass: 'troop-role-driver' },
      authMethod: 'email_otp',
    },
    coordinator: {
      userId: 'coord1',
      name: 'Coord, Casey',
      displayName: 'Casey Coord',
      isAdult: true,
      capabilities: { canView: true, canDrive: true, canCoordinate: true, canAdmin: false },
      primaryRole: { key: 'coordinator', label: 'Coordinator', badgeClass: 'troop-role-coordinator' },
      authMethod: 'email_otp',
    },
    admin: {
      userId: 'admin1',
      name: 'Admin, Alex',
      displayName: 'Alex Admin',
      isAdult: true,
      capabilities: { canView: true, canDrive: true, canCoordinate: true, canAdmin: true },
      primaryRole: { key: 'admin', label: 'Site Admin', badgeClass: 'troop-role-admin' },
      authMethod: 'email_otp',
    },
  };
  const { rolePreset: _ignored, ...rest } = overrides;
  const payload = { ...(baseUsers[rolePreset] || baseUsers.admin), ...rest };
  return `twh_session=${encodeURIComponent(createSignedToken(payload))}`;
}
