import './helpers/isolate-env.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { app, createSignedToken } from '../server.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let server;
let baseUrl;
const TROOP_KEY_HEADER = { 'x-troop-key': 'troop402-app-access' };
const coordinatorToken = createSignedToken({ role: 'coordinator' });
const COORD_AUTH_HEADER = {
  ...TROOP_KEY_HEADER,
  'Authorization': `Bearer ${coordinatorToken}`,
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
        headers: { ...TROOP_KEY_HEADER, 'content-type': 'application/json' },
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
        headers: TROOP_KEY_HEADER,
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
        headers: TROOP_KEY_HEADER,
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
      headers: TROOP_KEY_HEADER,
    });

    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {
      error: 'Valid numeric event ID is required.',
    });
  });

  it('rejects invalid event ID for carpool.xlsx endpoint with 400', async () => {
    const response = await fetch(`${baseUrl}/api/events/not-an-id/carpool.xlsx`, {
      headers: TROOP_KEY_HEADER,
    });

    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {
      error: 'Valid numeric event ID is required.',
    });
  });

  it('rejects invalid event ID for POST carpool.xlsx endpoint with 400', async () => {
    const response = await fetch(`${baseUrl}/api/events/not-an-id/carpool.xlsx`, {
      method: 'POST',
      headers: { ...TROOP_KEY_HEADER, 'Content-Type': 'application/json' },
      body: JSON.stringify({ toDrivers: [] }),
    });

    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {
      error: 'Valid numeric event ID is required.',
    });
  });

  it('rejects invalid event ID for tabular.xlsx endpoint with 400', async () => {
    const response = await fetch(`${baseUrl}/api/events/not-an-id/tabular.xlsx`, {
      headers: TROOP_KEY_HEADER,
    });

    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {
      error: 'Valid numeric event ID is required.',
    });
  });

  it('rejects invalid event ID for POST tabular.xlsx endpoint with 400', async () => {
    const response = await fetch(`${baseUrl}/api/events/not-an-id/tabular.xlsx`, {
      method: 'POST',
      headers: { ...TROOP_KEY_HEADER, 'Content-Type': 'application/json' },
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
      headers: TROOP_KEY_HEADER,
    });

    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {
      error: 'Valid numeric event ID is required.',
    });
  });

  it('redirects /carpool/:id to /carpool.html?id=:id', async () => {
    const response = await fetch(`${baseUrl}/carpool/1957`, { redirect: 'manual' });
    assert.equal(response.status, 302);
    assert.equal(response.headers.get('location'), '/carpool.html?id=1957');
  });

  it('redirects /coordinator/:id to /coordinator.html?id=:id', async () => {
    const response = await fetch(`${baseUrl}/coordinator/1957`, { redirect: 'manual' });
    assert.equal(response.status, 302);
    assert.equal(response.headers.get('location'), '/coordinator.html?id=1957');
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

  it('accepts valid viewer bearer token and legacy key parameters', async () => {
    // Valid viewer token reaches event handler
    const viewerToken = createSignedToken({ role: 'viewer' });
    const resBearer = await fetch(`${baseUrl}/api/events/not-an-id/carpool`, {
      headers: { 'Authorization': `Bearer ${viewerToken}` },
    });
    assert.equal(resBearer.status, 400);

    // Valid legacy header reaches event handler
    const resHeader = await fetch(`${baseUrl}/api/events/not-an-id/carpool`, {
      headers: { 'x-troop-key': 'troop402-app-access' },
    });
    assert.equal(resHeader.status, 400);

    // Valid legacy query param reaches event handler
    const resQuery = await fetch(`${baseUrl}/api/events/not-an-id/carpool?key=troop402-app-access`);
    assert.equal(resQuery.status, 400);

    // Valid token via ?token= query parameter reaches event handler
    const resQueryToken = await fetch(`${baseUrl}/api/events/not-an-id/carpool?token=${viewerToken}`);
    assert.equal(resQueryToken.status, 400);
  });

  it('handles viewer token exchange via POST /api/auth/token', async () => {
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
      body: JSON.stringify({ appKey: 'troop402-app-access' }),
    });
    assert.equal(resViewer.status, 200);
    const viewerData = await resViewer.json();
    assert.equal(viewerData.ok, true);
    assert.equal(viewerData.role, 'viewer');
    assert.equal(typeof viewerData.token, 'string');
  });

  it('retires coordinator-login/refresh endpoints and restricts TROOP_APP_KEY to read-only routes', async () => {
    for (const retiredRoute of ['/api/auth/coordinator-login', '/api/auth/refresh']) {
      const res = await fetch(`${baseUrl}${retiredRoute}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'any' }),
      });
      assert.equal(res.status, 404, `Retired endpoint ${retiredRoute} must return 404`);
    }

    // TROOP_APP_KEY is allowed on read-only viewer endpoints (e.g. /api/events), not blocked as 401/403
    const readRes = await fetch(`${baseUrl}/api/events`, { headers: TROOP_KEY_HEADER });
    assert.ok(readRes.status !== 401 && readRes.status !== 403, `Read-only /api/events should accept TROOP_APP_KEY, got ${readRes.status}`);

    // TROOP_APP_KEY MUST be rejected (401) on personal and mutating endpoints
    for (const [method, endpoint] of [
      ['GET', '/api/home'],
      ['GET', '/api/events/my-signups'],
      ['GET', '/api/events/my-summary'],
      ['POST', '/api/events/2050/family-attendance'],
      ['POST', '/api/notifications/dismiss'],
      ['POST', '/api/me/profile'],
      ['POST', '/api/me/profile/warmup'],
      ['POST', '/api/me/email-change-request'],
    ]) {
      const res = await fetch(`${baseUrl}${endpoint}`, {
        method,
        headers: { ...TROOP_KEY_HEADER, 'Content-Type': 'application/json' },
        body: method === 'POST' ? JSON.stringify({}) : undefined,
      });
      assert.equal(res.status, 401, `${method} ${endpoint} must reject TROOP_APP_KEY with 401`);
    }

    // Tokens minted via TROOP_APP_KEY (appKey exchange) must also be rejected on user-only routes
    const tokRes = await fetch(`${baseUrl}/api/auth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ appKey: 'troop402-app-access' }),
    });
    assert.equal(tokRes.status, 200);
    const { token: appKeyBearer } = await tokRes.json();
    const bearerHomeRes = await fetch(`${baseUrl}/api/home`, {
      headers: { Authorization: `Bearer ${appKeyBearer}` },
    });
    assert.equal(bearerHomeRes.status, 401, 'Bearer token minted via appKey must return 401 on /api/home');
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

