import './helpers/isolate-env.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { app, createSignedToken } from '../server.js';
import { createStorage } from '../storage.js';
import { createSecretsVault } from '../secrets-vault.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let server;
let baseUrl;
const TROOP_KEY_HEADER = { 'x-troop-key': 'troop402-app-access' };
const viewerToken = createSignedToken({ role: 'viewer' });
const VIEWER_AUTH_HEADER = { 'Authorization': `Bearer ${viewerToken}` };
const coordinatorToken = createSignedToken({ role: 'coordinator' });
const COORD_AUTH_HEADER = {
  'Authorization': `Bearer ${coordinatorToken}`,
  'Content-Type': 'application/json',
};
const adminToken = createSignedToken({
  userId: 'test-admin',
  role: 'coordinator',
  roles: ['Site Administrator'],
  capabilities: { canView: true, canDrive: true, canCoordinate: true, canAdmin: true },
});
const ADMIN_AUTH_HEADER = {
  'Authorization': `Bearer ${adminToken}`,
  'Content-Type': 'application/json',
};

before(() => {
  server = app.listen(0);
  const { port } = server.address();
  baseUrl = `http://127.0.0.1:${port}`;
});

after(() => new Promise((resolve, reject) => {
  server.close((error) => (error ? reject(error) : resolve()));
}));

describe('API smoke tests', () => {
  it('reports that the app is running', async () => {
    const response = await fetch(`${baseUrl}/healthz`);

    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'OK');
  });

  it('reports missing server credentials for export without contacting TroopWebHost', async () => {
    const environment = {
      TWH_TROOP_URL: process.env.TWH_TROOP_URL,
      TWH_USERNAME: process.env.TWH_USERNAME,
      TWH_PASSWORD: process.env.TWH_PASSWORD,
    };

    delete process.env.TWH_TROOP_URL;
    delete process.env.TWH_USERNAME;
    delete process.env.TWH_PASSWORD;

    let response;
    try {
      response = await fetch(`${baseUrl}/api/export-roster`, {
        method: 'POST',
        headers: ADMIN_AUTH_HEADER,
        body: JSON.stringify({}),
      });
    } finally {
      Object.assign(process.env, environment);
    }

    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), {
      error: 'TroopWebHost environment variables are not configured.',
    });
  });

  it('reports missing server credentials for roster summary', async () => {
    const environment = {
      TWH_TROOP_URL: process.env.TWH_TROOP_URL,
      TWH_USERNAME: process.env.TWH_USERNAME,
      TWH_PASSWORD: process.env.TWH_PASSWORD,
    };

    delete process.env.TWH_TROOP_URL;
    delete process.env.TWH_USERNAME;
    delete process.env.TWH_PASSWORD;

    let response;
    try {
      response = await fetch(`${baseUrl}/api/roster/summary`, {
        headers: VIEWER_AUTH_HEADER,
      });
    } finally {
      Object.assign(process.env, environment);
    }

    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), {
      error: 'TroopWebHost environment variables are not configured.',
    });
  });

  it('reports missing server credentials for upcoming events', async () => {
    const environment = {
      TWH_TROOP_URL: process.env.TWH_TROOP_URL,
      TWH_USERNAME: process.env.TWH_USERNAME,
      TWH_PASSWORD: process.env.TWH_PASSWORD,
    };

    delete process.env.TWH_TROOP_URL;
    delete process.env.TWH_USERNAME;
    delete process.env.TWH_PASSWORD;

    let response;
    try {
      response = await fetch(`${baseUrl}/api/events?days=30`, {
        headers: VIEWER_AUTH_HEADER,
      });
    } finally {
      Object.assign(process.env, environment);
    }

    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), {
      error: 'TroopWebHost environment variables are not configured.',
    });
  });

  it('rejects invalid event ID for carpool endpoint with 400', async () => {
    const response = await fetch(`${baseUrl}/api/events/not-an-id/carpool`, {
      headers: VIEWER_AUTH_HEADER,
    });

    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {
      error: 'Valid numeric event ID is required.',
    });
  });

  it('rejects invalid event ID for carpool.xlsx endpoint with 400', async () => {
    const response = await fetch(`${baseUrl}/api/events/not-an-id/carpool.xlsx`, {
      headers: COORD_AUTH_HEADER,
    });

    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {
      error: 'Valid numeric event ID is required.',
    });
  });

  it('rejects invalid event ID for POST carpool.xlsx endpoint with 400', async () => {
    const response = await fetch(`${baseUrl}/api/events/not-an-id/carpool.xlsx`, {
      method: 'POST',
      headers: COORD_AUTH_HEADER,
      body: JSON.stringify({ toDrivers: [] }),
    });

    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {
      error: 'Valid numeric event ID is required.',
    });
  });

  it('rejects invalid event ID for tabular.xlsx endpoint with 400', async () => {
    const response = await fetch(`${baseUrl}/api/events/not-an-id/tabular.xlsx`, {
      headers: COORD_AUTH_HEADER,
    });

    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {
      error: 'Valid numeric event ID is required.',
    });
  });

  it('rejects invalid event ID for POST tabular.xlsx endpoint with 400', async () => {
    const response = await fetch(`${baseUrl}/api/events/not-an-id/tabular.xlsx`, {
      method: 'POST',
      headers: COORD_AUTH_HEADER,
      body: JSON.stringify({ columns: ['trip_leg'] }),
    });

    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {
      error: 'Valid numeric event ID is required.',
    });
  });

  it('rejects invalid event ID for driver-update with 400', async () => {
    const response = await fetch(`${baseUrl}/api/events/not-an-id/driver-update`, {
      method: 'POST',
      headers: COORD_AUTH_HEADER,
      body: JSON.stringify({ driverName: 'Test, Driver' }),
    });

    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {
      error: 'Valid numeric event ID is required.',
    });
  });

  it('rejects missing driverId/driverName for driver-update with 400', async () => {
    const response = await fetch(`${baseUrl}/api/events/1957/driver-update`, {
      method: 'POST',
      headers: COORD_AUTH_HEADER,
      body: JSON.stringify({}),
    });

    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {
      error: 'driverId or driverName is required.',
    });
  });

  it('rejects driver comments exceeding 100 characters with 400', async () => {
    const longComment = 'This is a very long driver comment that is intentionally going to exceed the strict 100 char limit! (101)';
    assert.ok(longComment.length > 100);
    const response = await fetch(`${baseUrl}/api/events/1957/driver-update`, {
      method: 'POST',
      headers: COORD_AUTH_HEADER,
      body: JSON.stringify({
        driverName: 'Simone, Jason',
        updatedComment: longComment,
      }),
    });

    assert.equal(response.status, 400);
    const body = await response.json();
    assert.ok(body.error.includes('100-character maximum limit'));
  });

  it('rejects invalid event ID for warmup with 400', async () => {
    const response = await fetch(`${baseUrl}/api/events/not-an-id/warmup`, {
      method: 'POST',
      headers: COORD_AUTH_HEADER,
    });

    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {
      error: 'Valid numeric event ID is required.',
    });
  });

  it('rejects invalid event ID for twh-status with 400', async () => {
    const response = await fetch(`${baseUrl}/api/events/not-an-id/twh-status`, {
      headers: VIEWER_AUTH_HEADER,
    });

    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {
      error: 'Valid numeric event ID is required.',
    });
  });

  it('redirects /carpool/:id to /carpool?id=:id', async () => {
    const response = await fetch(`${baseUrl}/carpool/1957`, { redirect: 'manual' });
    assert.equal(response.status, 302);
    assert.equal(response.headers.get('location'), '/carpool?id=1957');
  });

  it('redirects /coordinator/:id to /coordinator?id=:id', async () => {
    const response = await fetch(`${baseUrl}/coordinator/1957`, { redirect: 'manual' });
    assert.equal(response.status, 302);
    assert.equal(response.headers.get('location'), '/coordinator?id=1957');
  });

  it('redirects /coordinator-mobile/:id to /coordinator-mobile?id=:id', async () => {
    const response = await fetch(`${baseUrl}/coordinator-mobile/1957`, { redirect: 'manual' });
    assert.equal(response.status, 302);
    assert.equal(response.headers.get('location'), '/coordinator-mobile?id=1957');
  });
});

describe('Authentication and authorization', () => {
  it('rejects read endpoints without token or key with 401', async () => {
    const resNoKey = await fetch(`${baseUrl}/api/events`);
    assert.equal(resNoKey.status, 401);
    assert.deepEqual(await resNoKey.json(), {
      error: 'Authentication token required.',
    });

    const resWrongKey = await fetch(`${baseUrl}/api/events`, {
      headers: { 'x-troop-key': 'incorrect-key' },
    });
    assert.equal(resWrongKey.status, 401);

    const resWrongQueryKey = await fetch(`${baseUrl}/api/events?key=incorrect-key`);
    assert.equal(resWrongQueryKey.status, 401);
  });

  it('accepts valid viewer bearer token and rejects legacy key and query-string token auth', async () => {
    // Valid viewer bearer token reaches event handler
    const resBearer = await fetch(`${baseUrl}/api/events/not-an-id/carpool`, {
      headers: { 'Authorization': `Bearer ${viewerToken}` },
    });
    assert.equal(resBearer.status, 400);

    // Legacy x-troop-key header and ?key= query param MUST be rejected on current endpoints
    const resHeader = await fetch(`${baseUrl}/api/events/not-an-id/carpool`, {
      headers: TROOP_KEY_HEADER,
    });
    assert.equal(resHeader.status, 401);

    const resQuery = await fetch(`${baseUrl}/api/events/not-an-id/carpool?key=troop402-app-access`);
    assert.equal(resQuery.status, 401);

    // ?token= query parameter auth MUST be rejected (use Authorization header or HttpOnly cookie)
    const resQueryToken = await fetch(`${baseUrl}/api/events/not-an-id/carpool?token=${viewerToken}`);
    assert.equal(resQueryToken.status, 401);
  });

  it('keeps POST /api/auth/token dormant (403) when TROOP_APP_KEY is unset and allows exchange only when configured', async () => {
    const prevKey = process.env.TROOP_APP_KEY;
    delete process.env.TROOP_APP_KEY;
    try {
      const resDisabled = await fetch(`${baseUrl}/api/auth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ appKey: 'troop402-app-access' }),
      });
      assert.equal(resDisabled.status, 403);

      process.env.TROOP_APP_KEY = 'explicit-test-app-key';
      const resMissing = await fetch(`${baseUrl}/api/auth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(resMissing.status, 400);
      assert.deepEqual(await resMissing.json(), { error: 'appKey is required.' });

      const resBadKey = await fetch(`${baseUrl}/api/auth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ appKey: 'bad-key' }),
      });
      assert.equal(resBadKey.status, 401);

      const resViewer = await fetch(`${baseUrl}/api/auth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ appKey: 'explicit-test-app-key' }),
      });
      assert.equal(resViewer.status, 200);
      const viewerData = await resViewer.json();
      assert.equal(viewerData.ok, true);
      assert.equal(viewerData.role, 'viewer');
      assert.equal(typeof viewerData.token, 'string');
    } finally {
      if (prevKey === undefined) delete process.env.TROOP_APP_KEY;
      else process.env.TROOP_APP_KEY = prevKey;
    }
  });

  it('retires legacy auth/reminder endpoints and enforces strict RBAC on export-roster, .xlsx, and pin routes', async () => {
    for (const [method, retiredRoute] of [
      ['POST', '/api/auth/coordinator-login'],
      ['POST', '/api/auth/refresh'],
      ['POST', '/api/auth/login/phone/start'],
      ['POST', '/api/auth/login/phone/select'],
      ['GET', '/api/reminders/preview'],
      ['POST', '/api/reminders/send'],
    ]) {
      const res = await fetch(`${baseUrl}${retiredRoute}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: method === 'POST' ? JSON.stringify({}) : undefined,
      });
      assert.equal(res.status, 404, `Retired endpoint ${method} ${retiredRoute} must return 404`);
    }

    // Current endpoints reject x-troop-key even when TROOP_APP_KEY is explicitly configured
    const prevKey = process.env.TROOP_APP_KEY;
    process.env.TROOP_APP_KEY = 'explicit-test-app-key';
    try {
      for (const [method, endpoint] of [
        ['GET', '/api/events'],
        ['GET', '/api/home'],
        ['GET', '/api/events/my-signups'],
        ['GET', '/api/events/my-summary'],
        ['POST', '/api/export-roster'],
        ['GET', '/api/events/1957/carpool.xlsx'],
        ['GET', '/api/events/1957/tabular.xlsx'],
        ['POST', '/api/events/2050/family-attendance'],
        ['POST', '/api/notifications/dismiss'],
        ['POST', '/api/me/profile'],
        ['POST', '/api/me/profile/warmup'],
        ['POST', '/api/me/email-change-request'],
      ]) {
        const res = await fetch(`${baseUrl}${endpoint}`, {
          method,
          headers: { 'x-troop-key': 'explicit-test-app-key', 'Content-Type': 'application/json' },
          body: method === 'POST' ? JSON.stringify({}) : undefined,
        });
        assert.equal(res.status, 401, `${method} ${endpoint} must reject TROOP_APP_KEY with 401`);
      }

      // Role checks: viewers cannot export roster or .xlsx; coordinators cannot export-roster or pin
      const viewerExport = await fetch(`${baseUrl}/api/export-roster`, { method: 'POST', headers: VIEWER_AUTH_HEADER });
      assert.equal(viewerExport.status, 403);
      const coordExport = await fetch(`${baseUrl}/api/export-roster`, { method: 'POST', headers: COORD_AUTH_HEADER });
      assert.equal(coordExport.status, 403);
      const viewerXlsx = await fetch(`${baseUrl}/api/events/not-an-id/carpool.xlsx`, { headers: VIEWER_AUTH_HEADER });
      assert.equal(viewerXlsx.status, 403);
      const viewerTabular = await fetch(`${baseUrl}/api/events/not-an-id/tabular.xlsx`, { headers: VIEWER_AUTH_HEADER });
      assert.equal(viewerTabular.status, 403);
      const coordPin = await fetch(`${baseUrl}/api/events/1957/pin`, {
        method: 'POST',
        headers: COORD_AUTH_HEADER,
        body: JSON.stringify({ pinned: true }),
      });
      assert.equal(coordPin.status, 403);
    } finally {
      if (prevKey === undefined) delete process.env.TROOP_APP_KEY;
      else process.env.TROOP_APP_KEY = prevKey;
    }
  });

  it('merges concurrent writes safely in storage.updateJson on GitHub 409 SHA conflicts', async () => {
    let remoteContent = JSON.stringify({ members: { a: { val: 1 } } });
    let remoteSha = 'sha-1';
    let putCount = 0;

    const fakeFetch = async (url, opts = {}) => {
      if (opts.method === 'GET') {
        return {
          ok: true,
          status: 200,
          headers: { get: () => `"etag-${remoteSha}"` },
          async json() {
            return { sha: remoteSha, content: Buffer.from(remoteContent, 'utf8').toString('base64') };
          },
        };
      }
      if (opts.method === 'PUT') {
        putCount += 1;
        const body = JSON.parse(opts.body);
        if (putCount === 1) {
          // Simulate concurrent writer adding member "b" before our first PUT lands
          remoteContent = JSON.stringify({ members: { a: { val: 1 }, b: { val: 2 } } });
          remoteSha = 'sha-2';
          return { ok: false, status: 409, async text() { return 'SHA conflict'; } };
        }
        assert.equal(body.sha, 'sha-2', 'Retry PUT must use latest remote SHA');
        remoteContent = Buffer.from(body.content, 'base64').toString('utf8');
        remoteSha = 'sha-3';
        return { ok: true, status: 200, async json() { return { content: { sha: remoteSha } }; } };
      }
      throw new Error(`Unexpected fetch ${opts.method} ${url}`);
    };

    const ghStorage = createStorage({
      dataDir: '',
      githubRepo: 'org/repo',
      githubToken: 'fake-token',
      fetchImpl: fakeFetch,
    });

    await ghStorage.updateJson('users/member-profiles.json', (doc) => {
      const next = doc || { members: {} };
      next.members.c = { val: 3 };
      return next;
    });

    const finalDoc = JSON.parse(remoteContent);
    assert.deepEqual(finalDoc.members, { a: { val: 1 }, b: { val: 2 }, c: { val: 3 } });
    assert.equal(putCount, 2);
  });

  it('encrypts vapidPrivateKey inside secrets-vault.js SECRET_KEYS', async () => {
    const mem = new Map();
    const fakeStorage = {
      async readJson(p) { return mem.has(p) ? JSON.parse(mem.get(p)) : null; },
      async writeJson(p, d) { mem.set(p, JSON.stringify(d)); return { ok: true }; },
    };
    const vault = createSecretsVault(fakeStorage, { APP_SECRETS_MASTER_KEY: 'test-master-key-0123456789abcdef0123456789abcdef' });
    const res = await vault.saveSecrets({ vapidPrivateKey: 'secret-vapid-priv-key' });
    assert.deepEqual(res.updatedKeys, ['vapidPrivateKey']);
    assert.ok(!String(mem.get('config/secrets.enc.json')).includes('secret-vapid-priv-key'));
    const dec = await vault.getAllDecryptedSecrets({ forceRefresh: true });
    assert.equal(dec.secrets.vapidPrivateKey, 'secret-vapid-priv-key');
  });

  it('protects driver-update with coordinator role requirements', async () => {
    // Missing token
    const resNoToken = await fetch(`${baseUrl}/api/events/1957/driver-update`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ driverName: 'Doe, John' }),
    });
    assert.equal(resNoToken.status, 401);
    assert.deepEqual(await resNoToken.json(), {
      error: 'Authentication token required.',
    });

    // Invalid token
    const resBadToken = await fetch(`${baseUrl}/api/events/1957/driver-update`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer invalid.fake.token',
      },
      body: JSON.stringify({ driverName: 'Doe, John' }),
    });
    assert.equal(resBadToken.status, 401);
    assert.deepEqual(await resBadToken.json(), {
      error: 'Invalid or expired session token.',
    });

    // Viewer role attempting driver-update is rejected with 403 Forbidden
    const viewerToken = createSignedToken({ role: 'viewer' });
    const resForbidden = await fetch(`${baseUrl}/api/events/1957/driver-update`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${viewerToken}`,
      },
      body: JSON.stringify({ driverName: 'Doe, John' }),
    });
    assert.equal(resForbidden.status, 403);
    assert.deepEqual(await resForbidden.json(), {
      error: 'Forbidden: Coordinator privileges required.',
    });

    // Valid coordinator token passes auth and proceeds to handler (invalid event ID -> 400)
    const validCoordToken = createSignedToken({ role: 'coordinator' });
    const resValidToken = await fetch(`${baseUrl}/api/events/not-an-id/driver-update`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${validCoordToken}`,
      },
      body: JSON.stringify({ driverName: 'Doe, John' }),
    });
    assert.equal(resValidToken.status, 400);
    assert.deepEqual(await resValidToken.json(), {
      error: 'Valid numeric event ID is required.',
    });
  });

  it('protects warmup with coordinator role requirements', async () => {
    const resNoToken = await fetch(`${baseUrl}/api/events/1957/warmup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    assert.equal(resNoToken.status, 401);

    const viewerToken = createSignedToken({ role: 'viewer' });
    const resForbidden = await fetch(`${baseUrl}/api/events/1957/warmup`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${viewerToken}`,
      },
    });
    assert.equal(resForbidden.status, 403);
    assert.deepEqual(await resForbidden.json(), {
      error: 'Forbidden: Coordinator privileges required.',
    });

    const validCoordToken = createSignedToken({ role: 'coordinator' });
    const resValidToken = await fetch(`${baseUrl}/api/events/not-an-id/warmup`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${validCoordToken}`,
      },
    });
    assert.equal(resValidToken.status, 400);
    assert.deepEqual(await resValidToken.json(), {
      error: 'Valid numeric event ID is required.',
    });
  });
});

