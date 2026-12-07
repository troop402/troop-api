import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { app, createSignedToken, verifySignedToken, COORDINATOR_IDLE_TIMEOUT_MS, COORDINATOR_MAX_SESSION_MS } from '../server.js';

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

  it('rejects missing driverName for driver-update with 400', async () => {
    const response = await fetch(`${baseUrl}/api/events/1957/driver-update`, {
      method: 'POST',
      headers: COORD_AUTH_HEADER,
      body: JSON.stringify({}),
    });

    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {
      error: 'driverName is required.',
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

  it('redirects /manager to /admin.html', async () => {
    const response = await fetch(`${baseUrl}/manager`, { redirect: 'manual' });
    assert.equal(response.status, 302);
    assert.equal(response.headers.get('location'), '/admin.html');
  });

  it('ensures all HTML frontend scripts compile with zero syntax errors', () => {
    const htmlFiles = [
      'public/index.html',
      'public/login.html',
      'public/setup.html',
      'public/style-guide.html',
      'public/driver.html',
      'public/admin.html',
      'public/manager.html',
      'public/coordinator.html',
      'public/carpool.html',
    ];
    for (const relPath of htmlFiles) {
      const fullPath = path.join(__dirname, '..', relPath);
      const content = fs.readFileSync(fullPath, 'utf8');
      const scripts = content.match(/<script(?![^>]*src=)[^>]*>([\s\S]*?)<\/script>/gi) || [];
      scripts.forEach((tag, idx) => {
        const code = tag.replace(/<script[^>]*>/i, '').replace(/<\/script>/i, '');
        assert.doesNotThrow(() => {
          new Function(code);
        }, `Syntax error in ${relPath} script tag #${idx}`);
      });
    }
    const jsFiles = ['public/shared/person-utils.js', 'public/shared/auth.js'];
    for (const relPath of jsFiles) {
      const fullPath = path.join(__dirname, '..', relPath);
      const code = fs.readFileSync(fullPath, 'utf8');
      assert.doesNotThrow(() => {
        new Function(code);
      }, `Syntax error in ${relPath}`);
    }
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

  it('handles token exchange via POST /api/auth/token', async () => {
    // Missing body
    const resMissing = await fetch(`${baseUrl}/api/auth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(resMissing.status, 400);
    assert.deepEqual(await resMissing.json(), { error: 'Either appKey or password is required.' });

    // Invalid app key
    const resBadKey = await fetch(`${baseUrl}/api/auth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ appKey: 'bad-key' }),
    });
    assert.equal(resBadKey.status, 401);

    // Valid app key -> viewer role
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

    // Valid coordinator password -> coordinator role
    const validPassword = process.env.COORDINATOR_PASSWORD;
    const resCoord = await fetch(`${baseUrl}/api/auth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: validPassword }),
    });
    assert.equal(resCoord.status, 200);
    const coordData = await resCoord.json();
    assert.equal(coordData.ok, true);
    assert.equal(coordData.role, 'coordinator');
    assert.equal(typeof coordData.token, 'string');
    assert.equal(coordData.expiresIn, Math.floor(COORDINATOR_IDLE_TIMEOUT_MS / 1000));
  });

  it('handles coordinator authentication flow via POST /api/auth/coordinator-login', async () => {
    const validPassword = process.env.COORDINATOR_PASSWORD;
    const resOk = await fetch(`${baseUrl}/api/auth/coordinator-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: validPassword }),
    });
    assert.equal(resOk.status, 200);
    const data = await resOk.json();
    assert.equal(data.ok, true);
    assert.equal(data.role, 'coordinator');
    assert.equal(typeof data.token, 'string');
    assert.equal(data.expiresIn, Math.floor(COORDINATOR_IDLE_TIMEOUT_MS / 1000));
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

  it('handles idle session refresh via POST /api/auth/refresh and enforces the 24-hour ceiling', async () => {
    // 1. Missing token
    const resNoToken = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    assert.equal(resNoToken.status, 401);
    assert.deepEqual(await resNoToken.json(), {
      error: 'Session token required for refresh.',
    });

    // 2. Expired token
    const expiredToken = createSignedToken({
      role: 'coordinator',
      exp: Date.now() - 5000,
      authAt: Date.now() - 60000,
    });
    const resExpired = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${expiredToken}`,
      },
    });
    assert.equal(resExpired.status, 401);
    assert.deepEqual(await resExpired.json(), {
      error: 'Invalid or expired session token. Please re-enter the coordinator password.',
    });

    // 3. Valid active token refreshes successfully, slides expiration forward, and preserves original authAt
    const originalAuthAt = Date.now() - 120000;
    const activeToken = createSignedToken({
      role: 'coordinator',
      exp: Date.now() + 60000,
      authAt: originalAuthAt,
    });
    const resRefresh = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${activeToken}`,
      },
    });
    assert.equal(resRefresh.status, 200);
    const refreshData = await resRefresh.json();
    assert.equal(refreshData.ok, true);
    assert.equal(refreshData.role, 'coordinator');
    assert.equal(refreshData.authAt, originalAuthAt);
    assert.equal(typeof refreshData.token, 'string');
    assert.equal(refreshData.expiresInMs, COORDINATOR_IDLE_TIMEOUT_MS);
    assert.ok(refreshData.expiresAt > Date.now());

    // Refreshed token is valid and carries original authAt
    const verifiedPayload = verifySignedToken(refreshData.token);
    assert.ok(verifiedPayload);
    assert.equal(verifiedPayload.role, 'coordinator');
    assert.equal(verifiedPayload.authAt, originalAuthAt);

    // 4. Token exceeding 24-hour absolute maximum session duration is rejected
    const cappedAuthAt = Date.now() - (COORDINATOR_MAX_SESSION_MS + 1000);
    const overCapToken = createSignedToken({
      role: 'coordinator',
      exp: Date.now() + 60000,
      authAt: cappedAuthAt,
    });
    const resOverCap = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${overCapToken}`,
      },
    });
    assert.equal(resOverCap.status, 401);

    // verifySignedToken also rejects tokens that exceeded max session duration
    assert.equal(verifySignedToken(overCapToken), null);
  });

  it('supports configurable coordinator idle timeout (default 25 minutes) and max session duration', async () => {
    assert.equal(COORDINATOR_IDLE_TIMEOUT_MS, 25 * 60 * 1000);
    assert.equal(COORDINATOR_MAX_SESSION_MS, 24 * 3600 * 1000);

    const validPassword = process.env.COORDINATOR_PASSWORD;
    const res = await fetch(`${baseUrl}/api/auth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: validPassword }),
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.idleTimeoutMs, 25 * 60 * 1000);
    assert.equal(data.expiresIn, 25 * 60);
    assert.equal(data.maxSessionMs, 24 * 3600 * 1000);
  });
});

describe('Driver comment parsing unit test', () => {
  it('correctly matches scouts and adult passengers, and calculates open seats', async () => {
    const { parseDriverComments } = await import('../server.js');

    const drivers = [
      {
        name: 'Ayers, Elena',
        attending: 'Y',
        seats: 4,
        comment: 'driving myself, Gwyneth, Allison Annis, Rachael Schonfeld',
      },
      {
        name: 'Tzortzis, Heather',
        attending: 'Y',
        seats: 5,
        comment: 'Heather, Chris & Alina and 2 more',
      },
      {
        name: 'Hoover, Brad',
        attending: 'Y',
        seats: 4,
        comment: '',
      },
    ];

    const scouts = [
      { name: 'Annis, Allison', patrol: 'Gator' },
      { name: 'Ayers, Gwyneth', patrol: 'Dragon' },
      { name: 'Schonfeld, Rachael', patrol: 'Dragon' },
      { name: 'Tzortzis, Alina', patrol: 'Falcon' },
      { name: 'Smith, John', patrol: 'Gator' },
    ];

    const adults = [
      { name: 'Ayers, Elena', leadership: 'Committee Chair' },
      { name: 'Tzortzis, Heather', leadership: 'Scoutmaster' },
      { name: 'Tzortzis, Chris', leadership: 'Assistant Scoutmaster' },
      { name: 'Hoover, Brad', leadership: 'Committee Member' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);

    assert.equal(result.adultRidersCount, 1); // Chris Tzortzis is riding
    assert.equal(result.assignedScoutsCount, 4); // Allison, Gwyneth, Rachael, Alina

    // Check Elena's vehicle (4 seatbelts - 1 driver - 3 scouts = 0 open seats)
    const elena = result.enrichedDrivers.find((d) => d.name === 'Ayers, Elena');
    assert.equal(elena.claimedScouts.length, 3);
    assert.equal(elena.openSeats, 0);

    // Check Heather's vehicle with explicit "and 2 more"
    const heather = result.enrichedDrivers.find((d) => d.name === 'Tzortzis, Heather');
    assert.equal(heather.claimedScouts.length, 1);
    assert.equal(heather.claimedAdults.length, 1);
    assert.equal(heather.openSeats, 2);

    // Check Brad's vehicle (4 seatbelts - 1 driver = 3 available passenger seats)
    const brad = result.enrichedDrivers.find((d) => d.name === 'Hoover, Brad');
    assert.equal(brad.openSeats, 3);

    // Check scout ride status
    const allison = result.enrichedScouts.find((s) => s.name === 'Annis, Allison');
    assert.equal(allison.assignedDriver, 'Ayers, Elena');
    assert.equal(allison.rideStatus, 'confirmed');

    const john = result.enrichedScouts.find((s) => s.name === 'Smith, John');
    assert.equal(john.assignedDriver, null);
    assert.equal(john.rideStatus, 'unassigned');
  });

  it('detects first-name collisions, refuses blind assignments, and logs clarificationsNeeded', async () => {
    const { parseDriverComments } = await import('../server.js');

    const drivers = [
      {
        name: 'Clayshulte, Alison',
        attending: 'Y',
        seats: 5,
        comment: 'Alison, Anya, Mila, and 2 open spots',
      },
    ];

    const scouts = [
      { name: 'Lavrinets, Anya', patrol: 'Dragon' },
      { name: 'Patath, Anya', patrol: 'Gator' },
      { name: 'Lavrinets, Mila', patrol: 'Dragon' },
      { name: 'Robinson, Mila', patrol: 'Falcon' },
    ];

    const adults = [
      { name: 'Clayshulte, Alison', leadership: 'Committee Member' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);

    // Collision should refuse blind assignment
    assert.equal(result.assignedScoutsCount, 0);
    assert.equal(result.clarificationsNeeded.length, 2);

    const anyaClarification = result.clarificationsNeeded.find((c) => c.token === 'anya');
    assert.ok(anyaClarification);
    assert.equal(anyaClarification.driverName, 'Clayshulte, Alison');
    assert.equal(anyaClarification.candidates.length, 2);
    assert.ok(anyaClarification.candidates.includes('Anya Lavrinets'));
    assert.ok(anyaClarification.candidates.includes('Anya Patath'));

    const anya1 = result.enrichedScouts.find((s) => s.name === 'Lavrinets, Anya');
    assert.equal(anya1.assignedDriver, null);
    assert.equal(anya1.rideStatus, 'ambiguous');
    assert.match(anya1.rideNote, /Clayshulte, Alison/);

    const mila1 = result.enrichedScouts.find((s) => s.name === 'Robinson, Mila');
    assert.equal(mila1.assignedDriver, null);
    assert.equal(mila1.rideStatus, 'ambiguous');

    const driver = result.enrichedDrivers[0];
    assert.equal(driver.ambiguousNotes.length, 2);
    assert.equal(driver.claimedScouts.length, 0);
    // Open seats should honor explicit note "and 2 open spots"
    assert.equal(driver.openSeats, 2);
  });

  it('resolves family matches and full-name disambiguation when multiple scouts share first names', async () => {
    const { parseDriverComments } = await import('../server.js');

    const drivers = [
      {
        name: 'Renno, Amanda',
        attending: 'Y',
        seats: 4,
        comment: 'Driving Mackenzie',
      },
      {
        name: 'Polcari, Emily',
        attending: 'Y',
        seats: 4,
        comment: 'Emily, Maddie Curran',
      },
    ];

    const scouts = [
      { name: 'Renno, Mackenzie', patrol: 'Falcon' },
      { name: 'Stern, MacKenzie', patrol: 'Dragon' },
      { name: 'Curran, Maddie', patrol: 'Gator' },
      { name: 'Keeler-Hodgets, Maddie', patrol: 'Falcon' },
    ];

    const adults = [
      { name: 'Renno, Amanda', leadership: 'Adult' },
      { name: 'Polcari, Emily', leadership: 'Adult' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);

    // Mackenzie Renno resolved via family match with driver Amanda Renno
    const macRenno = result.enrichedScouts.find((s) => s.name === 'Renno, Mackenzie');
    assert.equal(macRenno.assignedDriver, 'Renno, Amanda');
    assert.equal(macRenno.rideStatus, 'family_match');

    // MacKenzie Stern left unassigned and NOT ambiguous (since driver matched family)
    const macStern = result.enrichedScouts.find((s) => s.name === 'Stern, MacKenzie');
    assert.equal(macStern.assignedDriver, null);
    assert.equal(macStern.rideStatus, 'unassigned');

    // Maddie Curran resolved via full-name match in comment
    const maddieCurran = result.enrichedScouts.find((s) => s.name === 'Curran, Maddie');
    assert.equal(maddieCurran.assignedDriver, 'Polcari, Emily');
    assert.equal(maddieCurran.rideStatus, 'confirmed');

    // Maddie Keeler-Hodgets left unassigned
    const maddieKH = result.enrichedScouts.find((s) => s.name === 'Keeler-Hodgets, Maddie');
    assert.equal(maddieKH.assignedDriver, null);
    assert.equal(maddieKH.rideStatus, 'unassigned');

    // No clarifications needed because both were successfully resolved
    assert.equal(result.clarificationsNeeded.length, 0);
  });

  it('prioritizes authoritative connected scouts over surnames when disambiguating ambiguous rider first names', async () => {
    const { parseDriverComments } = await import('../server.js');

    const drivers = [
      {
        name: 'Chan, Eunice',
        attending: 'Y',
        seats: 4,
        comment: 'Taking Calista',
        relatedScouts: [
          { name: 'Ruan, Calista', displayName: 'Calista Ruan', relationship: 'Parent' },
        ],
      },
      {
        name: 'Hoover, Brad',
        attending: 'Y',
        seats: 4,
        comment: 'Driving Elina',
        relatedScouts: [
          { name: 'Goudarzi, Elina', displayName: 'Elina Goudarzi', relationship: 'Parent' },
        ],
      },
    ];

    const scouts = [
      { name: 'Ruan, Calista', patrol: 'Falcon' },
      { name: 'Smith, Calista', patrol: 'Dragon' },
    ];

    const adults = [
      { name: 'Chan, Eunice', leadership: 'Adult' },
      { name: 'Hoover, Brad', leadership: 'Adult' },
    ];

    const rosterMembers = [
      { name: 'Goudarzi, Elina', isAdult: false, patrol: 'Falcon' },
    ];

    const result = parseDriverComments(drivers, scouts, adults, rosterMembers);

    // Calista Ruan resolved via authoritative relationship with driver Eunice Chan despite different surnames
    const calistaRuan = result.enrichedScouts.find((s) => s.name === 'Ruan, Calista');
    assert.equal(calistaRuan.assignedDriver, 'Chan, Eunice');
    assert.equal(calistaRuan.rideStatus, 'family_match');

    // Calista Smith left unassigned and NOT flagged as ambiguous collision for Eunice
    const calistaSmith = result.enrichedScouts.find((s) => s.name === 'Smith, Calista');
    assert.equal(calistaSmith.assignedDriver, null);
    assert.equal(calistaSmith.rideStatus, 'unassigned');

    // Elina Goudarzi resolved as non-attending roster scout for Brad Hoover despite different surnames
    const driverHoover = result.enrichedDrivers.find((d) => d.name === 'Hoover, Brad');
    const elinaClaim = driverHoover.claimedScouts.find((s) => s.name === 'Elina Goudarzi' || s.originalName === 'Goudarzi, Elina');
    assert.ok(elinaClaim, 'Elina Goudarzi should be matched to Brad Hoover');
    assert.equal(elinaClaim.notAttending, true);

    // No clarifications needed because both were successfully resolved via official connections
    assert.equal(result.clarificationsNeeded.length, 0);
  });

  it('resolves adult nicknames, prevents token re-use, and handles capacity', async () => {
    const { parseDriverComments } = await import('../server.js');

    const drivers = [
      {
        name: 'Renno, Amanda',
        attending: 'Y',
        seats: 4,
        comment: 'Amanda, Tom, Emily, Mackenzie',
      },
    ];

    const scouts = [
      { name: 'Renno, Emily', patrol: 'Gator' },
      { name: 'Renno, Mackenzie', patrol: 'Falcon' },
    ];

    const adults = [
      { name: 'Renno, Amanda', leadership: 'Adult' },
      { name: 'Renno, Thomas', leadership: 'Adult' },
      { name: 'Polcari, Emily', leadership: 'Adult' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);

    const driver = result.enrichedDrivers[0];
    assert.equal(driver.claimedScouts.length, 2);
    assert.equal(driver.claimedAdults.length, 1);
    assert.equal(driver.claimedAdults[0], 'Thomas Renno');
    // Emily token was consumed by Emily Renno, so Emily Polcari was not claimed
    assert.ok(!driver.claimedAdults.includes('Emily Polcari'));
    // 4 seatbelts total - 1 driver - 2 scouts - 1 adult = 0 open seats
    assert.equal(driver.openSeats, 0);
  });

  it('intelligently parses discrete TO and FROM structured driver comments with split capacities and riders', async () => {
    const { parseDriverComments } = await import('../server.js');

    const drivers = [
      {
        name: 'Knudson, BJ',
        attending: 'Y',
        seats: 4,
        drivingToFrom: 'Both',
        comment: 'TO (3 seats): Taking Iris Knudson, Julia Parsons. FROM (1 seats): Taking Julia Parsons. Arriving late Friday.',
      },
    ];

    const scouts = [
      { name: 'Knudson, Iris', patrol: 'Dragon' },
      { name: 'Parsons, Julia', patrol: 'Falcon' },
      { name: 'Lavrinets, Anya', patrol: 'Dragon' },
    ];

    const adults = [
      { name: 'Knudson, BJ', leadership: 'Adult' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);

    const driver = result.enrichedDrivers[0];
    assert.equal(driver.toSeats, 3);
    assert.equal(driver.fromSeats, 1);
    assert.equal(driver.cleanNote, 'Arriving late Friday.');

    assert.equal(driver.claimedScoutsTo.length, 2);
    assert.ok(driver.claimedScoutsTo.some((s) => s.name === 'Iris Knudson'));
    assert.ok(driver.claimedScoutsTo.some((s) => s.name === 'Julia Parsons'));

    assert.equal(driver.claimedScoutsFrom.length, 1);
    assert.equal(driver.claimedScoutsFrom[0].name, 'Julia Parsons');

    const iris = result.enrichedScouts.find((s) => s.name === 'Knudson, Iris');
    assert.equal(iris.assignedDriverTo, 'Knudson, BJ');
    assert.equal(iris.assignedDriverFrom, null);
    assert.equal(iris.rideDirection, 'To');

    const julia = result.enrichedScouts.find((s) => s.name === 'Parsons, Julia');
    assert.equal(julia.assignedDriverTo, 'Knudson, BJ');
    assert.equal(julia.assignedDriverFrom, 'Knudson, BJ');
    assert.equal(julia.rideDirection, 'Both');

    const anya = result.enrichedScouts.find((s) => s.name === 'Lavrinets, Anya');
    assert.equal(anya.assignedDriverTo, null);
    assert.equal(anya.assignedDriverFrom, null);
    assert.equal(anya.rideDirection, 'None');
  });

  it('parses compact Both (seats) comments and preserves custom notes', async () => {
    const { parseDriverComments } = await import('../server.js');

    const drivers = [
      {
        name: 'Simone, Jason',
        attending: 'Y',
        seats: 3,
        drivingToFrom: 'Both',
        comment: 'Both (2): Iris Knudson, Julia Parsons. Leaving at 6am.',
      },
    ];

    const scouts = [
      { name: 'Knudson, Iris', patrol: 'Dragon' },
      { name: 'Parsons, Julia', patrol: 'Falcon' },
    ];

    const adults = [
      { name: 'Simone, Jason', leadership: 'Adult' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);
    const driver = result.enrichedDrivers[0];
    assert.equal(driver.toSeats, 2);
    assert.equal(driver.fromSeats, 2);
    assert.equal(driver.cleanNote, 'Leaving at 6am.');
    assert.equal(driver.claimedScoutsTo.length, 2);
    assert.equal(driver.claimedScoutsFrom.length, 2);
  });

  it('parses factored Both (seats) with discrete TO/FROM additions', async () => {
    const { parseDriverComments } = await import('../server.js');

    const drivers = [
      {
        name: 'Simone, Jason',
        attending: 'Y',
        seats: 4,
        drivingToFrom: 'Both',
        comment: 'Both (4): Iris Knudson. TO: Julia Parsons. Arriving Friday night.',
      },
    ];

    const scouts = [
      { name: 'Knudson, Iris', patrol: 'Dragon' },
      { name: 'Parsons, Julia', patrol: 'Falcon' },
    ];

    const adults = [
      { name: 'Simone, Jason', leadership: 'Adult' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);
    const driver = result.enrichedDrivers[0];
    assert.equal(driver.toSeats, 4);
    assert.equal(driver.fromSeats, 4);
    assert.equal(driver.cleanNote, 'Arriving Friday night.');
    // Iris rode both ways (from Both block), Julia rode TO only (from TO block)
    assert.equal(driver.claimedScoutsTo.length, 2);
    assert.equal(driver.claimedScoutsFrom.length, 1);
    assert.equal(driver.claimedScoutsFrom[0].name, 'Iris Knudson');
  });

  it('parses compact discrete TO and FROM comments without the word Taking', async () => {
    const { parseDriverComments } = await import('../server.js');

    const drivers = [
      {
        name: 'Simone, Jason',
        attending: 'Y',
        seats: 4,
        drivingToFrom: 'Both',
        comment: 'TO (1): Iris Knudson. FROM (2): Julia Parsons. Departing Sunday morning.',
      },
    ];

    const scouts = [
      { name: 'Knudson, Iris', patrol: 'Dragon' },
      { name: 'Parsons, Julia', patrol: 'Falcon' },
    ];

    const adults = [
      { name: 'Simone, Jason', leadership: 'Adult' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);
    const driver = result.enrichedDrivers[0];
    assert.equal(driver.toSeats, 1);
    assert.equal(driver.fromSeats, 2);
    assert.equal(driver.cleanNote, 'Departing Sunday morning.');
    assert.equal(driver.claimedScoutsTo.length, 1);
    assert.equal(driver.claimedScoutsTo[0].name, 'Iris Knudson');
    assert.equal(driver.claimedScoutsFrom.length, 1);
    assert.equal(driver.claimedScoutsFrom[0].name, 'Julia Parsons');
  });

  it('parses freeform leg prefix and extracts clean note for complex driver comments', async () => {
    const { parseDriverComments } = await import('../server.js');

    const drivers = [
      {
        name: 'Simone, Jason',
        attending: 'Y',
        seats: 3,
        drivingToFrom: 'Both',
        comment: 'TO: Myself and Elianna only, One avaliable seat on return. Departing Sunday morning.',
      },
    ];

    const scouts = [
      { name: 'Simone, Elianna', patrol: 'Sun Bear' },
    ];

    const adults = [
      { name: 'Simone, Jason', leadership: 'Adult' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);
    const driver = result.enrichedDrivers[0];
    assert.equal(driver.claimedScoutsTo.length, 1);
    assert.equal(driver.claimedScoutsTo[0].name, 'Elianna Simone');
  });

  it('matches scouts formatted as First L. with surname initials and uppercase BOTH', async () => {
    const { parseDriverComments } = await import('../server.js');

    const drivers = [
      {
        name: 'Knudson, BJ',
        attending: 'Y',
        seats: 4,
        drivingToFrom: 'Both',
        comment: 'BOTH (4): Iris K., Julia P. Arriving Friday night.',
      },
    ];

    const scouts = [
      { name: 'Knudson, Iris', patrol: 'Dragon' },
      { name: 'Parsons, Julia', patrol: 'Falcon' },
    ];

    const adults = [
      { name: 'Knudson, BJ', leadership: 'Adult' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);
    const driver = result.enrichedDrivers[0];
    assert.equal(driver.toSeats, 4);
    assert.equal(driver.fromSeats, 4);
    assert.equal(driver.cleanNote, 'Arriving Friday night.');
    assert.equal(driver.claimedScoutsTo.length, 2);
    assert.ok(driver.claimedScoutsTo.some((s) => s.name === 'Iris Knudson'));
    assert.ok(driver.claimedScoutsTo.some((s) => s.name === 'Julia Parsons'));
  });

  it('disambiguates duplicate first names using last initial (First L.)', async () => {
    const { parseDriverComments } = await import('../server.js');

    const drivers = [
      {
        name: 'Leader, Dan',
        attending: 'Y',
        seats: 4,
        drivingToFrom: 'Both',
        comment: 'BOTH (4): Emily P., Emily R.',
      },
    ];

    const scouts = [
      { name: 'Polcari, Emily', patrol: 'Dragon' },
      { name: 'Renno, Emily', patrol: 'Falcon' },
    ];

    const adults = [
      { name: 'Leader, Dan', leadership: 'Adult' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);
    const driver = result.enrichedDrivers[0];
    assert.equal(driver.claimedScoutsTo.length, 2);
    assert.ok(driver.claimedScoutsTo.some((s) => s.name === 'Emily Polcari'));
    assert.ok(driver.claimedScoutsTo.some((s) => s.name === 'Emily Renno'));
    assert.equal(result.clarificationsNeeded.length, 0);
  });

  it('detects ambiguity when multiple scouts share the same first name and same last initial', async () => {
    const { parseDriverComments } = await import('../server.js');

    const drivers = [
      {
        name: 'Leader, Dan',
        attending: 'Y',
        seats: 4,
        drivingToFrom: 'Both',
        comment: 'BOTH (4): Emily P.',
      },
    ];

    const scouts = [
      { name: 'Polcari, Emily', patrol: 'Dragon' },
      { name: 'Patterson, Emily', patrol: 'Falcon' },
    ];

    const adults = [
      { name: 'Leader, Dan', leadership: 'Adult' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);
    const driver = result.enrichedDrivers[0];
    assert.equal(driver.claimedScoutsTo.length, 0);
    assert.equal(result.clarificationsNeeded.length, 1);
    assert.ok(result.clarificationsNeeded[0].token.includes('Emily P'));
  });

  it('matches scouts formatted as First L (without period) with surname initials', async () => {
    const { parseDriverComments } = await import('../server.js');

    const drivers = [
      {
        name: 'Knudson, BJ',
        attending: 'Y',
        seats: 4,
        drivingToFrom: 'Both',
        comment: 'BOTH (4): Iris K, Julia P. Arriving Friday night.',
      },
    ];

    const scouts = [
      { name: 'Knudson, Iris', patrol: 'Dragon' },
      { name: 'Parsons, Julia', patrol: 'Falcon' },
    ];

    const adults = [
      { name: 'Knudson, BJ', leadership: 'Adult' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);
    const driver = result.enrichedDrivers[0];
    assert.equal(driver.toSeats, 4);
    assert.equal(driver.fromSeats, 4);
    assert.equal(driver.cleanNote, 'Arriving Friday night.');
    assert.equal(driver.claimedScoutsTo.length, 2);
    assert.ok(driver.claimedScoutsTo.some((s) => s.name === 'Iris Knudson'));
    assert.ok(driver.claimedScoutsTo.some((s) => s.name === 'Julia Parsons'));
  });

  it('accurately detects functional equivalence between driver comments to prevent false conflicts', async () => {
    const { areCommentsFunctionallyEquivalent, normalizeCommentForComparison } = await import('../server.js');

    // Identical comments
    const c1 = 'TO (1): Elianna S.. FROM (2): Elianna S.. One available seat on return. Departing Sunday morning';
    const c2 = 'TO (1): Elianna S.. FROM (2): Elianna S.. One available seat on return. Departing Sunday morning';
    assert.ok(areCommentsFunctionallyEquivalent(c1, c2));

    // Double-dot vs single-dot and trailing period differences
    const c3 = 'TO (1): Elianna S. FROM (2): Elianna S. One available seat on return. Departing Sunday morning.';
    assert.ok(areCommentsFunctionallyEquivalent(c1, c3));

    // Surname initial with period vs without period (Iris K. vs Iris K)
    const cWithDot = 'BOTH (2): Iris K., Julia P. Arriving Friday night.';
    const cWithoutDot = 'BOTH (2): Iris K, Julia P. Arriving Friday night.';
    assert.ok(areCommentsFunctionallyEquivalent(cWithDot, cWithoutDot));

    // Case difference in leg prefixes (Both vs BOTH) and extra spaces
    const c4 = 'both (2): Iris K., Julia P.   Arriving Friday night.';
    const c5 = 'BOTH (2): Iris K., Julia P. Arriving Friday night';
    assert.ok(areCommentsFunctionallyEquivalent(c4, c5));

    // Genuine difference in seat counts
    const diffSeats = 'BOTH (3): Iris K., Julia P. Arriving Friday night';
    assert.ok(!areCommentsFunctionallyEquivalent(c4, diffSeats));

    // Genuine difference in riders
    const diffRiders = 'BOTH (2): Iris K., Anya L. Arriving Friday night';
    assert.ok(!areCommentsFunctionallyEquivalent(c4, diffRiders));

    // Genuine difference in driver note
    const diffNote = 'BOTH (2): Iris K., Julia P. Leaving Saturday morning';
    assert.ok(!areCommentsFunctionallyEquivalent(c4, diffNote));
  });

  it('prioritizes exact primary TWH names over nicknames and prevents token re-use (Emily Polcari & Maddie Curran)', async () => {
    const { parseDriverComments } = await import('../server.js');

    const drivers = [
      {
        name: 'Polcari, Emily',
        attending: 'Y',
        seats: 3,
        drivingToFrom: 'Both',
        comment: 'Driving Keira, Maddie Curran, and Katie Kidd',
      },
    ];

    const scouts = [
      { name: 'Polcari, Keira', patrol: 'Dragon' },
      { name: 'Curran, Maddie', patrol: 'Dragon' },
      { name: 'Kidd, Katie', patrol: 'Dragon' },
      { name: 'Watkins, Madison', patrol: 'Falcon' },
      { name: 'Wong, Madison', patrol: 'Falcon' },
    ];

    const adults = [
      { name: 'Polcari, Emily', leadership: 'Adult' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);
    const driver = result.enrichedDrivers[0];

    // Only Keira, Maddie Curran, and Katie Kidd should be claimed
    assert.equal(driver.claimedScouts.length, 3);
    assert.ok(driver.claimedScouts.some((s) => s.name === 'Maddie Curran'));
    assert.ok(driver.claimedScouts.some((s) => s.name === 'Katie Kidd'));
    assert.ok(driver.claimedScouts.some((s) => s.name === 'Keira Polcari'));

    // Neither Madison Watkins nor Madison Wong should be claimed
    assert.ok(!driver.claimedScouts.some((s) => s.name.includes('Madison')));
    assert.ok(!driver.claimedScouts.some((s) => s.name.includes('Watkins')));
    assert.ok(!driver.claimedScouts.some((s) => s.name.includes('Wong')));

    // No clarifications needed
    assert.equal(result.clarificationsNeeded.length, 0);
  });

  it('guarantees exact primary TWH name always matches even if another scout has that name as a nickname', async () => {
    const { parseDriverComments } = await import('../server.js');

    const drivers = [
      {
        name: 'Driver, Bob',
        attending: 'Y',
        seats: 3,
        drivingToFrom: 'Both',
        comment: 'Taking Maddie',
      },
    ];

    const scouts = [
      { name: 'Curran, Maddie', patrol: 'Dragon' },
      { name: 'Watkins, Madison', patrol: 'Falcon' }, // Has nickname "Maddie"
    ];

    const adults = [
      { name: 'Driver, Bob', leadership: 'Adult' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);
    const driver = result.enrichedDrivers[0];

    // Primary name "Maddie" on Curran, Maddie MUST win over secondary nickname on Watkins, Madison
    assert.equal(driver.claimedScouts.length, 1);
    assert.equal(driver.claimedScouts[0].name, 'Maddie Curran');
    assert.equal(result.clarificationsNeeded.length, 0);
  });

  it('matches Maddy as a nickname alias for Maddie in driver comments (Steve Spiker comment)', async () => {
    const { parseDriverComments } = await import('../server.js');

    const drivers = [
      {
        name: 'Spiker, Steve',
        attending: 'N',
        seats: 4,
        drivingToFrom: 'Both',
        comment: 'Taking Lucy, Maddy Spiker plus my fam no spare seats',
      },
    ];

    const scouts = [
      { name: 'Spiker, Maddie', patrol: 'Dragon' },
      { name: 'Ayers, Lucy', patrol: 'Falcon' },
    ];

    const adults = [
      { name: 'Spiker, Steve', leadership: 'Adult' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);
    const driver = result.enrichedDrivers[0];

    // Both Lucy Ayers and Maddie Spiker should be claimed
    assert.equal(driver.claimedScouts.length, 2);
    const claimedNames = driver.claimedScouts.map((s) => s.name);
    assert.ok(claimedNames.includes('Lucy Ayers'));
    assert.ok(claimedNames.includes('Maddie Spiker'));
    assert.equal(result.clarificationsNeeded.length, 0);
  });

  it('detects duplicate rider claims when multiple drivers claim the same scout on a trip leg (Penny Campos)', async () => {
    const { parseDriverComments } = await import('../server.js');

    const drivers = [
      {
        name: 'Driver, Alice',
        attending: 'Y',
        seats: 3,
        drivingToFrom: 'Both',
        comment: 'Taking Penny Campos',
      },
      {
        name: 'Driver, Bob',
        attending: 'Y',
        seats: 3,
        drivingToFrom: 'Both',
        comment: 'Taking Penny Campos',
      },
    ];

    const scouts = [
      { name: 'Campos, Penny', patrol: 'Dragon' },
    ];

    const adults = [
      { name: 'Driver, Alice', leadership: 'Adult' },
      { name: 'Driver, Bob', leadership: 'Adult' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);

    // Duplicate should be consolidated per scout combining TO and FROM legs
    assert.ok(result.duplicateRiderClaims);
    assert.equal(result.duplicateRiderClaims.length, 1); // Consolidated across both legs
    const claim = result.duplicateRiderClaims[0];
    assert.equal(claim.scoutName, 'Campos, Penny');
    assert.equal(claim.direction, 'Both');
    assert.deepEqual(claim.drivers, ['Driver, Alice', 'Driver, Bob']);
    assert.deepEqual(claim.driversTo, ['Driver, Alice', 'Driver, Bob']);
    assert.deepEqual(claim.driversFrom, ['Driver, Alice', 'Driver, Bob']);

    // Scout status should indicate duplicate
    const penny = result.enrichedScouts.find((s) => s.name === 'Campos, Penny');
    assert.ok(penny);
    assert.equal(penny.rideStatus, 'duplicate');
    assert.equal(penny.isDuplicate, true);
  });

  it('strictly preserves the original comment order of riders instead of sorting alphabetically', async () => {
    const { parseDriverComments } = await import('../server.js');

    const drivers = [
      {
        name: 'Polcari, Emily',
        attending: 'Y',
        seats: 4,
        drivingToFrom: 'Both',
        comment: 'Driving Keira, Maddie Curran, and Katie Kidd',
      },
      {
        name: 'Hoover, Brad',
        attending: 'Y',
        seats: 4,
        drivingToFrom: 'Both',
        comment: 'Taking Thomas (adult), and Owen',
      },
    ];

    const scouts = [
      { name: 'Curran, Maddie', patrol: 'Dragon' },
      { name: 'Kidd, Katie', patrol: 'Falcon' },
      { name: 'Polcari, Keira', patrol: 'Dragon' },
      { name: 'Ayers, Owen', patrol: 'Falcon' },
    ];

    const adults = [
      { name: 'Polcari, Emily', leadership: 'Committee Chair' },
      { name: 'Hoover, Brad', leadership: 'Adult' },
      { name: 'Renno, Thomas', leadership: 'Adult' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);
    const emily = result.enrichedDrivers.find((d) => d.name === 'Polcari, Emily');

    // Keira (index 8), Maddie Curran (index 15), Katie Kidd (index 34)
    // Must NOT be sorted alphabetically (Curran, Kidd, Polcari)
    assert.equal(emily.claimedScouts.length, 3);
    assert.equal(emily.claimedScouts[0].name, 'Keira Polcari');
    assert.equal(emily.claimedScouts[1].name, 'Maddie Curran');
    assert.equal(emily.claimedScouts[2].name, 'Katie Kidd');

    assert.equal(emily.claimedRidersTo.length, 3);
    assert.equal(emily.claimedRidersTo[0].name, 'Keira Polcari');
    assert.equal(emily.claimedRidersTo[1].name, 'Maddie Curran');
    assert.equal(emily.claimedRidersTo[2].name, 'Katie Kidd');

    // Brad Hoover: adult Thomas mentioned before scout Owen
    const brad = result.enrichedDrivers.find((d) => d.name === 'Hoover, Brad');
    assert.equal(brad.claimedRidersTo.length, 2);
    assert.equal(brad.claimedRidersTo[0].name, 'Thomas Renno');
    assert.equal(brad.claimedRidersTo[0].type, 'adult');
    assert.equal(brad.claimedRidersTo[1].name, 'Owen Ayers');
    assert.equal(brad.claimedRidersTo[1].type, 'scout');
  });

  it('correctly matches compound surname with minor typo and discrete TO/FROM split without ambiguity (David Carrico & Morgan Di Pasqualucci)', async () => {
    const { parseDriverComments } = await import('../server.js');

    const drivers = [
      {
        name: 'Carrico, David',
        attending: 'Y',
        seats: 5,
        drivingToFrom: 'Both',
        comment: 'Returning sunday evening. TO: Sarah Carrico, Morgan Di Pasqulucci, Wendy Dong. FROM (Sunday): Open.',
      },
    ];

    const scouts = [
      { name: 'Carrico, Sarah', patrol: 'Dragon' },
      { name: 'Di Pasqualucci, Morgan', patrol: 'Falcon' },
      { name: 'Murray, Morgan', patrol: 'Dragon' },
      { name: 'Dong, Wendy', patrol: 'Falcon' },
    ];

    const adults = [
      { name: 'Carrico, David', leadership: 'Adult' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);
    const driver = result.enrichedDrivers[0];

    assert.equal(driver.cleanNote, 'Returning sunday evening');
    assert.equal(driver.claimedScoutsTo.length, 3);
    assert.equal(driver.claimedScoutsFrom.length, 0);

    const toNames = driver.claimedScoutsTo.map((s) => s.name);
    assert.ok(toNames.includes('Sarah Carrico'));
    assert.ok(toNames.includes('Morgan Di Pasqualucci'));
    assert.ok(toNames.includes('Wendy Dong'));

    // Zero ambiguity / clarifications needed
    assert.equal(result.clarificationsNeeded.length, 0);

    // Scout direction check
    const morgan = result.enrichedScouts.find((s) => s.name === 'Di Pasqualucci, Morgan');
    assert.equal(morgan.rideDirection, 'To');
    assert.equal(morgan.assignedDriverTo, 'Carrico, David');
    assert.equal(morgan.assignedDriverFrom, null);
    assert.equal(morgan.assignedDriver, 'Carrico, David');

    const sarah = result.enrichedScouts.find((s) => s.name === 'Carrico, Sarah');
    assert.equal(sarah.rideDirection, 'To');
    assert.equal(sarah.assignedDriverTo, 'Carrico, David');
    assert.equal(sarah.assignedDriverFrom, null);
  });

  it('correctly matches scout who shares first name with driver in full name comment (Olivia Nelson & Olivia Eng)', async () => {
    const { parseDriverComments } = await import('../server.js');

    const drivers = [
      {
        name: 'Nelson, Olivia',
        attending: 'Y',
        seats: 2,
        drivingToFrom: 'Both',
        comment: 'Driving myself, Matilda Nelson and Olivia Eng (TBD on space for others)',
      },
    ];

    const scouts = [
      { name: 'Nelson, Matilda', patrol: 'Dragon' },
      { name: 'Eng, Olivia', patrol: 'Falcon' },
    ];

    const adults = [
      { name: 'Nelson, Olivia', leadership: 'Adult' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);
    const driver = result.enrichedDrivers[0];

    assert.equal(driver.claimedScouts.length, 2);
    const claimed = driver.claimedScouts.map((s) => s.name);
    assert.ok(claimed.includes('Matilda Nelson'));
    assert.ok(claimed.includes('Olivia Eng'));
    assert.equal(result.clarificationsNeeded.length, 0);

    const oliviaScout = result.enrichedScouts.find((s) => s.name === 'Eng, Olivia');
    assert.equal(oliviaScout.assignedDriver, 'Nelson, Olivia');
    assert.equal(oliviaScout.rideStatus, 'confirmed');

    const matildaScout = result.enrichedScouts.find((s) => s.name === 'Nelson, Matilda');
    assert.equal(matildaScout.assignedDriver, 'Nelson, Olivia');
  });

  it('handles Scott Fukayama comment by matching confirmed scouts and flagging nickname surname as ambiguous (Ren Routt -> Adeline Routt)', async () => {
    const { parseDriverComments } = await import('../server.js');

    const drivers = [
      {
        name: 'Fukayama, Scott',
        attending: 'Y',
        seats: 4,
        drivingToFrom: 'Both',
        comment: 'Driving myself, Saya, and Ibuki Trickey, Ren Routt',
      },
    ];

    const scouts = [
      { name: 'Fukayama, Saya', patrol: 'Dragon' },
      { name: 'Trickey, Ibuki', patrol: 'Falcon' },
      { name: 'Routt, Adeline', patrol: 'Dragon' },
    ];

    const adults = [
      { name: 'Fukayama, Scott', leadership: 'Adult' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);
    const driver = result.enrichedDrivers[0];

    // Saya Fukayama & Ibuki Trickey confirmed
    assert.equal(driver.claimedScouts.length, 2);
    const names = driver.claimedScouts.map((s) => s.name);
    assert.ok(names.includes('Saya Fukayama'));
    assert.ok(names.includes('Ibuki Trickey'));

    // Ren Routt flagged as ambiguous
    assert.equal(driver.ambiguousNotes.length, 1);
    const amb = driver.ambiguousNotes[0];
    assert.equal(amb.token, 'Ren Routt');
    assert.ok(amb.candidates.includes('Adeline Routt'));

    // Original comment order preserved in claimedRidersTo
    assert.equal(driver.claimedRidersTo.length, 3);
    assert.equal(driver.claimedRidersTo[0].name, 'Saya Fukayama');
    assert.equal(driver.claimedRidersTo[1].name, 'Ibuki Trickey');
    assert.equal(driver.claimedRidersTo[2].token, 'Ren Routt');
  });

  it('parses Stephen Robinson comment as unified with driver self-token and explicit 0 available', async () => {
    const { parseDriverComments } = await import('../server.js');

    const drivers = [
      {
        name: 'Robinson, Stephen',
        attending: 'Y',
        seats: 2,
        drivingToFrom: 'Both',
        comment: 'TO and FROM (2 seats, driver and Mila, rest for family, 0 available)',
      },
    ];

    const scouts = [
      { name: 'Robinson, Mila', patrol: 'Falcon' },
    ];

    const adults = [
      { name: 'Robinson, Stephen', leadership: 'Adult' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);
    const driver = result.enrichedDrivers[0];

    // Mila Robinson confirmed for both legs
    assert.equal(driver.claimedScouts.length, 1);
    assert.equal(driver.claimedScouts[0].name, 'Mila Robinson');
    assert.equal(driver.claimedScoutsTo.length, 1);
    assert.equal(driver.claimedScoutsFrom.length, 1);

    // Capacity and open seats
    assert.equal(driver.toSeats, 1);
    assert.equal(driver.fromSeats, 1);
    assert.equal(driver.openSeats, 0);

    const mila = result.enrichedScouts.find((s) => s.name === 'Robinson, Mila');
    assert.equal(mila.assignedDriver, 'Robinson, Stephen');
    assert.ok(['confirmed', 'unique_first', 'family_match'].includes(mila.rideStatus));
  });

  it('parses Heather Tzortzis comment with non-attending roster members (Chris & Alina Tzortzis)', async () => {
    const { parseDriverComments } = await import('../server.js');

    const drivers = [
      {
        name: 'Tzortzis, Heather',
        attending: 'Y',
        seats: 3,
        drivingToFrom: 'Both',
        comment: 'Heather, Chris & Alina',
      },
    ];

    // Neither Chris nor Alina is in the event attendees
    const scouts = [
      { name: 'Annis, Allison', patrol: 'Falcon' },
    ];

    const adults = [
      { name: 'Tzortzis, Heather', leadership: 'Scoutmaster' },
    ];

    const rosterMembers = [
      { name: 'Tzortzis, Heather', isAdult: true, patrol: '' },
      { name: 'Tzortzis, Chris', isAdult: true, patrol: '' },
      { name: 'Tzortzis, Alina', isAdult: false, patrol: 'Falcon' },
    ];

    const result = parseDriverComments(drivers, scouts, adults, rosterMembers);
    const driver = result.enrichedDrivers[0];

    // Chris Tzortzis matched as adult rider
    assert.equal(driver.claimedAdults.length, 1);
    assert.equal(driver.claimedAdults[0], 'Chris Tzortzis');

    // Alina Tzortzis matched as non-attending scout rider
    assert.equal(driver.claimedScouts.length, 1);
    assert.equal(driver.claimedScouts[0].name, 'Alina Tzortzis');
    assert.equal(driver.claimedScouts[0].notAttending, true);

    // Enriched scouts should include Alina tagged as Not Attending
    const alina = result.enrichedScouts.find((s) => s.name === 'Tzortzis, Alina');
    assert.ok(alina);
    assert.equal(alina.attending, 'N');
    assert.equal(alina.assignedDriver, 'Tzortzis, Heather');
    assert.equal(alina.rideNote, 'Not Attending');
  });

  it('parses Trent Watkins comment preserving Alice Henderson and flagging repeated Madison as ambiguous', async () => {
    const { parseDriverComments } = await import('../server.js');

    const drivers = [
      {
        name: 'Watkins, Trent',
        attending: 'Y',
        seats: 5,
        drivingToFrom: 'Both',
        comment: 'BOTH (4): Madison W.. Madison, Alice Henderson',
      },
    ];

    const scouts = [
      { name: 'Watkins, Madison', patrol: 'Dragon' },
      { name: 'Henderson, Alice', patrol: 'Falcon' },
      { name: 'Curran, Maddie', patrol: 'Gator' },
    ];

    const adults = [
      { name: 'Watkins, Trent', leadership: 'Adult' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);
    const driver = result.enrichedDrivers[0];

    assert.equal(driver.toSeats, 4);
    assert.equal(driver.fromSeats, 4);

    // Both Madison Watkins and Alice Henderson confirmed
    assert.equal(driver.claimedScoutsTo.length, 2);
    const toNames = driver.claimedScoutsTo.map((s) => s.name);
    assert.ok(toNames.includes('Madison Watkins'));
    assert.ok(toNames.includes('Alice Henderson'));

    // Repeated Madison flagged as ambiguous
    assert.equal(driver.ambiguousNotes.length, 1);
    assert.equal(driver.ambiguousNotes[0].token, 'Madison');
    assert.ok(driver.ambiguousNotes[0].candidates.includes('Madison Watkins'));

    // Order in claimedRidersTo strictly preserved
    assert.equal(driver.claimedRidersTo.length, 3);
    assert.equal(driver.claimedRidersTo[0].name, 'Madison Watkins');
    assert.equal(driver.claimedRidersTo[1].token, 'Madison');
    assert.equal(driver.claimedRidersTo[2].name, 'Alice Henderson');

    const alice = result.enrichedScouts.find((s) => s.name === 'Henderson, Alice');
    assert.equal(alice.assignedDriver, 'Watkins, Trent');
    assert.equal(alice.rideStatus, 'confirmed');
  });

  it('buildNameDictionary generates deterministic First L compact names without periods and handles compound surnames and disambiguation', async () => {
    const { buildNameDictionary } = await import('../server.js');

    const members = [
      { name: 'Haney, Aubrey P' },
      { name: 'Di Pasqualucci, Morgan' },
      { name: 'Carrico, Sarah' },
      { name: 'Chen, Sarah' },
      { name: 'Parsons, Julia' },
      { name: 'Renno, Thomas', isAdult: true },
    ];

    const dict = buildNameDictionary(members);

    // Aubrey P Haney -> Aubrey H (no period, middle initial ignored)
    const aubrey = dict.get('Haney, Aubrey P');
    assert.ok(aubrey);
    assert.equal(aubrey.compactName, 'Aubrey H');
    assert.equal(aubrey.displayName, 'Aubrey Haney');

    // Morgan Di Pasqualucci -> Morgan D (single initial D, compound surname)
    const morgan = dict.get('Di Pasqualucci, Morgan');
    assert.ok(morgan);
    assert.equal(morgan.compactName, 'Morgan D');
    assert.equal(morgan.displayName, 'Morgan Di Pasqualucci');

    // Julia Parsons -> Julia P (unique)
    const julia = dict.get('Parsons, Julia');
    assert.ok(julia);
    assert.equal(julia.compactName, 'Julia P');

    // Sarah Carrico and Sarah Chen -> collision on "Sarah C" -> disambiguate to full names
    const sarahCarrico = dict.get('Carrico, Sarah');
    const sarahChen = dict.get('Chen, Sarah');
    assert.ok(sarahCarrico);
    assert.ok(sarahChen);
    assert.equal(sarahCarrico.compactName, 'Sarah Carrico');
    assert.equal(sarahChen.compactName, 'Sarah Chen');

    // Thomas Renno has 'Tom' in tokens
    const tom = dict.get('Renno, Thomas');
    assert.ok(tom);
    assert.ok(tom.tokens.includes('Tom'));
  });

  it('parses Steve Spiker comment with non-attending roster scout using nickname (Madeline -> Maddy Spiker)', async () => {
    const { parseDriverComments } = await import('../server.js');

    const drivers = [
      {
        name: 'Spiker, Steve',
        attending: 'Y',
        seats: 4,
        drivingToFrom: 'Both',
        comment: 'taking both his kids, Lucy and Madeline',
      },
    ];

    const scouts = []; // Neither Lucy nor Maddy is registered on the campout

    const adults = [
      { name: 'Spiker, Steve', leadership: 'Adult' },
    ];

    const rosterMembers = [
      { name: 'Spiker, Steve', isAdult: true, patrol: '' },
      { name: 'Spiker, Lucy', isAdult: false, patrol: 'Falcon' },
      { name: 'Spiker, Maddy', isAdult: false, patrol: 'Dragon' },
    ];

    const result = parseDriverComments(drivers, scouts, adults, rosterMembers);
    const driver = result.enrichedDrivers[0];

    // Both Lucy Spiker and Maddy Spiker (via nickname Madeline) should be matched as confirmed non-attending scouts
    assert.equal(driver.claimedScouts.length, 2);
    const names = driver.claimedScouts.map((s) => s.name);
    assert.ok(names.includes('Lucy Spiker'));
    assert.ok(names.includes('Maddy Spiker'));
    assert.ok(driver.claimedScouts.every((s) => s.notAttending === true));
    assert.equal(driver.cleanNote, '');
  });

  it('prevents driver surname from becoming cleanNote when driver enters full name with typo or relative (Christina Polk & Jason Simone)', async () => {
    const { parseDriverComments } = await import('../server.js');

    const drivers = [
      {
        name: 'Polk, Christina',
        attending: 'Y',
        seats: 4,
        drivingToFrom: 'Both',
        comment: 'Christana polk , Megan polk',
      },
      {
        name: 'Simone, Jason',
        attending: 'Y',
        seats: 4,
        drivingToFrom: 'Both',
        comment: 'Elianna Simone',
      },
    ];

    const scouts = [
      { name: 'Polk, Megan', patrol: 'Falcon' },
      { name: 'Simone, Elianna', patrol: 'Dragon' },
    ];

    const adults = [
      { name: 'Polk, Christina', leadership: 'Adult' },
      { name: 'Simone, Jason', leadership: 'Adult' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);
    const polkDriver = result.enrichedDrivers.find((d) => d.name === 'Polk, Christina');
    const simoneDriver = result.enrichedDrivers.find((d) => d.name === 'Simone, Jason');

    // Megan Polk claimed, cleanNote should NOT contain "polk"
    assert.equal(polkDriver.claimedScouts.length, 1);
    assert.equal(polkDriver.claimedScouts[0].name, 'Megan Polk');
    assert.equal(polkDriver.cleanNote, '');

    // Elianna Simone claimed, cleanNote should NOT contain "simone"
    assert.equal(simoneDriver.claimedScouts.length, 1);
    assert.equal(simoneDriver.claimedScouts[0].name, 'Elianna Simone');
    assert.equal(simoneDriver.cleanNote, '');
  });
});

describe('Carpool Excel export unit test', () => {
  it('generates an Excel workbook with proper sections, headers, and pre-filled slots', async () => {
    const { buildCarpoolWorkbook } = await import('../excel-export.js');

    const mockData = {
      meta: {
        title: 'Mt. Lassen Campout',
        start: '10/10/2026 5:00 PM',
        end: '10/12/2026 11:00 AM',
        location: 'Mt. Lassen State Park',
      },
      stats: {
        totalDrivers: 2,
        totalSeatsOffered: 7,
        totalAttendingScouts: 5,
        assignedScoutsCount: 3,
        unassignedScoutsCount: 2,
        seatBalance: 2,
        adultRidersCount: 0,
      },
      drivers: [
        {
          name: 'Knudson, BJ',
          phone: '925-899-7663',
          seats: 4,
          comment: 'driving Iris, Julia',
          claimedScouts: [{ name: 'Iris Knudson' }, { name: 'Julia Parsons' }],
          drivingToFrom: 'Both',
          attending: 'Y',
        },
        {
          name: 'Bronson, Darren',
          phone: '415-722-4453',
          seats: 1,
          comment: 'leave Saturday night',
          claimedScouts: [{ name: 'Kyla Bronson' }],
          drivingToFrom: 'From',
          attending: 'Y',
        },
      ],
      scouts: [
        { name: 'Iris Knudson', patrol: 'Dragon', assignedDriver: 'Knudson, BJ', rideStatus: 'confirmed' },
        { name: 'Julia Parsons', patrol: 'Dragon', assignedDriver: 'Knudson, BJ', rideStatus: 'confirmed' },
        { name: 'Kyla Bronson', patrol: 'Falcon', assignedDriver: 'Bronson, Darren', rideStatus: 'confirmed' },
        { name: 'Charlie Brown', patrol: 'Gator', assignedDriver: null, rideStatus: 'unassigned' },
        { name: 'Lucy van Pelt', patrol: 'Gator', assignedDriver: null, rideStatus: 'unassigned' },
      ],
    };

    const workbook = await buildCarpoolWorkbook(mockData);
    assert.ok(workbook);

    // Verify all 4 sheets are present
    const carpoolSheet = workbook.getWorksheet('Carpool');
    const summarySheet = workbook.getWorksheet('Summary');
    const scoutSheet = workbook.getWorksheet('Scout roster');
    const adultSheet = workbook.getWorksheet('Adult roster');

    assert.ok(carpoolSheet, 'Carpool sheet should exist');
    assert.ok(summarySheet, 'Summary sheet should exist');
    assert.ok(scoutSheet, 'Scout roster sheet should exist');
    assert.ok(adultSheet, 'Adult roster sheet should exist');

    // Verify title and metadata
    assert.equal(carpoolSheet.getCell('A1').value, 'T402G carpool sheet');
    assert.equal(carpoolSheet.getCell('B2').value, 'Mt. Lassen Campout');

    // Verify BJ Knudson available passenger seats = 3 (4 total minus 1 driver)
    assert.equal(carpoolSheet.getCell('C27').value, 3);
    assert.equal(carpoolSheet.getCell('A27').value, 'Knudson, BJ');

    // Verify Data Validation dropdown on scout seat cell E27
    assert.equal(carpoolSheet.getCell('E27').dataValidation?.type, 'list');
    assert.ok(carpoolSheet.getCell('E27').dataValidation?.formulae[0].includes("'Scout roster'"));

    // Verify real math KPI formulas
    assert.equal(carpoolSheet.getCell('E6').value.formula, 'COUNTA(E27:M27)');
    assert.equal(carpoolSheet.getCell('E7').value.formula, 'E2-E6');
    assert.equal(carpoolSheet.getCell('E8').value.formula, 'SUM(C27:C27)-E2');

    // Verify boolean availability formula in column N (seat 1)
    assert.equal(carpoolSheet.getCell('N27').value.formula, 'IF($C27<N$25, FALSE, TRUE)');
    assert.equal(carpoolSheet.getCell('N27').value.result, true);

    // Verify Summary sheet has formulas referencing rosters and Carpool
    assert.ok(summarySheet.getCell('A2').value.formula.includes("'Scout roster'!A2"));
    assert.ok(summarySheet.getCell('B2').value.formula.includes("COUNTIF(Carpool!"));

    // Verify buffer generation
    const buffer = await workbook.xlsx.writeBuffer();
    assert.ok(buffer.length > 5000);
  });

  it('generates workbook with custom state and live coordinator edits', async () => {
    const { buildCarpoolWorkbook } = await import('../excel-export.js');

    const mockData = {
      meta: { title: 'Campout Test' },
      stats: {},
      drivers: [],
      scouts: [],
    };

    const customState = {
      toDrivers: [
        {
          name: 'Leader, Jane',
          phone: '925-555-1234',
          seats: 4,
          comment: 'leaving at 7am',
          riders: ['Scout, One', 'Scout, Two'],
        },
      ],
      fromDrivers: [],
      unassignedScouts: [{ name: 'Scout, Three', patrol: 'Dragon' }],
    };

    const workbook = await buildCarpoolWorkbook(mockData, null, customState);
    assert.ok(workbook);

    const sheet = workbook.getWorksheet('Carpool');
    assert.equal(sheet.getCell('A27').value, 'Leader, Jane');
    assert.equal(sheet.getCell('C27').value, 4);
    assert.equal(sheet.getCell('E27').value, 'Scout, One');
    assert.equal(sheet.getCell('F27').value, 'Scout, Two');
    // Open seat ready for coordinator
    assert.equal(sheet.getCell('G27').value, null);
  });
});

describe('Scout and roster enrichment unit test', () => {
  it('extracts swim test, BSA registration, and medical dates in computeRosterSummary', async () => {
    const { computeRosterSummary } = await import('../server.js');

    const csvContent = [
      'Adult,Name,Patrol,Cell Phone,Swim Level,Swim Date,BSA ID,BSA Registration Ends,Medical Part A,Medical Part B,Medical Part C',
      'N,"Annis, Allison",Gator,925-555-0101,Swimmer,8/23/2026,141713280,8/31/2027,8/17/2026,8/17/2026,4/17/2026',
      'Y,"Ayers, Elena",,925-555-0102,,,141553648,3/31/2027,,,',
    ].join('\n');

    const summary = computeRosterSummary(Buffer.from(csvContent, 'utf8'));
    assert.equal(summary.totalMembers, 2);
    assert.equal(summary.scoutsCount, 1);
    assert.equal(summary.adultsCount, 1);

    const scout = summary.membersByName.get('annis, allison');
    assert.ok(scout);
    assert.equal(scout.swimLevel, 'Swimmer');
    assert.equal(scout.swimDate, '8/23/2026');
    assert.equal(scout.bsaId, '141713280');
    assert.equal(scout.bsaRegistrationEnds, '8/31/2027');
    assert.equal(scout.medicalPartA, '8/17/2026');
    assert.equal(scout.medicalPartC, '4/17/2026');
  });

  it('preserves scout attendance comments and enriched fields through parseDriverComments', async () => {
    const { parseDriverComments } = await import('../server.js');

    const drivers = [
      {
        name: 'Ayers, Elena',
        attending: 'Y',
        seats: 4,
        comment: 'driving Gwyneth',
      },
    ];

    const scouts = [
      {
        name: 'Ayers, Gwyneth',
        patrol: 'Sun Bear',
        comment: 'Leaving early at noon',
        permissionGiven: 'Yes',
        medicalNeeded: 'A B',
        bsaRegistered: 'Current',
        bsaId: '141553648',
        swimTest: 'Swimmer',
        swimDate: '6/26/2026',
      },
    ];

    const adults = [{ name: 'Ayers, Elena', leadership: 'Adult' }];

    const result = parseDriverComments(drivers, scouts, adults);
    const enriched = result.enrichedScouts.find((s) => s.name === 'Ayers, Gwyneth');
    assert.ok(enriched);
    assert.equal(enriched.comment, 'Leaving early at noon');
    assert.equal(enriched.medicalNeeded, 'A B');
    assert.equal(enriched.bsaRegistered, 'Current');
    assert.equal(enriched.swimTest, 'Swimmer');
    assert.equal(enriched.swimDate, '6/26/2026');
    assert.equal(enriched.assignedDriver, 'Ayers, Elena');
  });

  it('extracts detailed contact, address, and name fields in computeRosterSummary for family linking', async () => {
    const { computeRosterSummary } = await import('../server.js');

    const csvContent = [
      'Adult,Name,FIrst Name,Last Name,Spouse,Address,Mailing Address Line 1,City,Cell Phone,Home Phone,Email,Email #2',
      'Y,"Chan, Eunice",Eunice,Chan,,"629 Appaloosa Dr Walnut Creek, CA",629 Appaloosa Dr,Walnut Creek,,(626) 230-9518,eunice@test.com,',
      'N,"Ruan, Calista",Calista,Ruan,,,"629 Appaloosa Dr",Walnut Creek,(626) 230-9518,,calistaruan@test.com,',
      'Y,"Hoover, Brad",Brad,Hoover,,,,,"(510) 229 9312",,bhooves78@test.com,',
      'N,"Hoover, Miyako",Miyako,Hoover,,,,,"(510) 229 9312",,bhooves78@test.com,',
    ].join('\n');

    const summary = computeRosterSummary(Buffer.from(csvContent, 'utf8'));
    assert.equal(summary.totalMembers, 4);
    assert.equal(summary.adultsCount, 2);
    assert.equal(summary.scoutsCount, 2);

    const eunice = summary.membersByName.get('chan, eunice');
    assert.ok(eunice);
    assert.equal(eunice.lastName, 'Chan');
    assert.equal(eunice.homePhone, '(626) 230-9518');
    assert.equal(eunice.city, 'Walnut Creek');

    const calista = summary.membersByName.get('ruan, calista');
    assert.ok(calista);
    assert.equal(calista.lastName, 'Ruan');
    assert.equal(calista.mailingAddress, '629 Appaloosa Dr');

    const brad = summary.membersByName.get('hoover, brad');
    assert.ok(brad);
    assert.equal(brad.cellPhone, '(510) 229-9312');
    assert.equal(brad.email, 'bhooves78@test.com');
  });

  it('correctly maps bidirectional relationships using official TroopWebHost cross-reference reports', async () => {
    const { computeRosterSummary } = await import('../server.js');

    const rosterCsv = [
      'Adult,Name,FIrst Name,Last Name,Cell Phone,Home Phone,Email,Patrol,Rank,Age,Grade',
      'Y,"Chan, Eunice",Eunice,Chan,,(626) 230-9518,eunicecchan@gmail.com,,,',
      'N,"Ruan, Calista",Calista,Ruan,,,,Owl,Life,15,10',
      'Y,"Hoover, Brad",Brad,Hoover,(510) 229-9312,,bhooves78@gmail.com,,,',
      'N,"Hoover, Miyako",Miyako,Hoover,,,,Owlet,Scout,12,7',
      'N,"Goudarzi, Elina",Elina,Goudarzi,,,,Falcon,Star,13,8',
      'Y,"Yousefi, Fatemeh",Fatemeh,Yousefi,(949) 886-4197,,f.yousefi5@gmail.com,,,',
      'Y,"Shafer, Cindy",Cynthia,Shafer,,(510) 823-9677,cmshafer@yahoo.com,,,',
      'N,"Schonfeld, Rachael",Rachael,Schonfeld,,,,Athena,Life,15,10',
    ].join('\n');

    // 52053: Scout Parent Cross Reference With Contact Info
    const crossRef52053 = [
      'Scout,Parent/Guardian,Relationship,"Parent\'s Phone","Parent\'s E-Mail"',
      '"Ruan, Calista","Chan, Eunice",Parent,"H: (626) 230-9518",eunicecchan@gmail.com',
      '"Hoover, Miyako","Hoover, Brad",Parent,"C: (510) 229-9312",bhooves78@gmail.com',
      '"Goudarzi, Elina","Yousefi, Fatemeh",Parent,"(949) 886-4197",f.yousefi5@gmail.com',
      '"Schonfeld, Rachael","Shafer, Cynthia ""Cindy""",Parent,"H: (510) 823-9677",cmshafer@yahoo.com',
    ].join('\n');

    // 52055: Parent Scout Cross Reference
    const crossRef52055 = [
      'Parent/Guardian,Scout,Relationship',
      '"Chan, Eunice","Ruan, Calista",Parent',
      '"Hoover, Brad","Hoover, Miyako",Parent',
      '"Yousefi, Fatemeh","Goudarzi, Elina",Parent',
      '"Shafer, Cynthia ""Cindy""","Schonfeld, Rachael",Parent',
    ].join('\n');

    const summary = computeRosterSummary(
      Buffer.from(rosterCsv, 'utf8'),
      Buffer.from(crossRef52053, 'utf8'),
      Buffer.from(crossRef52055, 'utf8'),
    );

    assert.ok(summary.crossRef);
    const { scoutToParents, adultToScouts } = summary.crossRef;

    // Check Eunice Chan -> Calista Ruan
    const euniceScouts = adultToScouts.get('eunice chan');
    assert.ok(euniceScouts);
    assert.equal(euniceScouts.length, 1);
    assert.equal(euniceScouts[0].name, 'Ruan, Calista');
    assert.equal(euniceScouts[0].patrol, 'Owl');
    assert.equal(euniceScouts[0].rank, 'Life');
    assert.equal(euniceScouts[0].age, '15');
    assert.equal(euniceScouts[0].grade, '10');

    // Check Calista Ruan -> Eunice Chan
    const calistaParents = scoutToParents.get('calista ruan');
    assert.ok(calistaParents);
    assert.equal(calistaParents.length, 1);
    assert.equal(calistaParents[0].name, 'Chan, Eunice');
    assert.equal(calistaParents[0].email, 'eunicecchan@gmail.com');
    assert.equal(calistaParents[0].phone, '(626) 230-9518');

    // Check Brad Hoover -> Miyako Hoover
    const bradScouts = adultToScouts.get('brad hoover');
    assert.ok(bradScouts);
    assert.equal(bradScouts.length, 1);
    assert.equal(bradScouts[0].name, 'Hoover, Miyako');
    assert.equal(bradScouts[0].patrol, 'Owlet');

    // Check Elina Goudarzi -> Fatemeh Yousefi
    const elinaParents = scoutToParents.get('elina goudarzi');
    assert.ok(elinaParents);
    assert.equal(elinaParents.length, 1);
    assert.equal(elinaParents[0].name, 'Yousefi, Fatemeh');
    assert.equal(elinaParents[0].phone, '(949) 886-4197');

    // Check Cindy Shafer -> Rachael Schonfeld with nickname and quotes
    const cindyScouts = adultToScouts.get('cindy shafer');
    assert.ok(cindyScouts, 'Cindy Shafer should resolve Rachael Schonfeld');
    assert.equal(cindyScouts.length, 1);
    assert.equal(cindyScouts[0].name, 'Schonfeld, Rachael');
    assert.equal(cindyScouts[0].displayName, 'Rachael Schonfeld');

    // Check Rachael Schonfeld -> Cindy Shafer
    const rachaelParents = scoutToParents.get('rachael schonfeld');
    assert.ok(rachaelParents, 'Rachael Schonfeld should resolve Cindy Shafer');
    assert.equal(rachaelParents.length, 1);
    assert.equal(rachaelParents[0].phone, '(510) 823-9677');
  });

  it('safely deduplicates contact info and emergency contacts without erroneous merges', async () => {
    const { cleanAndDedupePhones, areExactSamePersonName } = await import('../server.js');

    // Consolidates identical Home and Cell numbers
    assert.equal(cleanAndDedupePhones('H: (408) 660-5499 C: (408) 660-5499'), '(408) 660-5499');
    assert.equal(cleanAndDedupePhones('H: 4155356600 C: (415) 535 6600'), '(415) 535-6600');

    // Preserves distinct numbers
    assert.equal(
      cleanAndDedupePhones('H: 9253309224 C: (925) 239-6610 W: 9252396610'),
      '(925) 330-9224 / (925) 239-6610'
    );
    assert.equal(
      cleanAndDedupePhones('(415) 722-4453', '415-722-5925'),
      '(415) 722-4453 / (415) 722-5925'
    );

    // Exact same person names in different order match
    assert.ok(areExactSamePersonName('Adams, Melanie', 'Melanie Adams'));
    assert.ok(areExactSamePersonName('Aguillon, Tammy', 'Tammy aguillon'));
    assert.ok(areExactSamePersonName('Ayers, Elena', 'Elena Ayers'));
    assert.ok(areExactSamePersonName('Bronson, Darren', 'Darren Bronson'));

    // Nicknames vs full names are conservatively NOT merged to prevent incorrect assumptions
    assert.equal(areExactSamePersonName('Anderson, Kimberly', 'Kim Anderson'), false);
    assert.equal(areExactSamePersonName('Bronson, Jacqueline', 'Jackie Bronson'), false);
    assert.equal(areExactSamePersonName('Anderson, Charles', 'Chuck Anderson'), false);
    assert.equal(areExactSamePersonName('Aguillon, Tammy', 'armando aguillon'), false);
  });
});

describe('Tabular Cartesian Excel export unit test', () => {
  const sampleCarpoolData = {
    eventId: '1957',
    meta: {
      id: '1957',
      title: 'Lassen Volcanic Campout',
      location: 'Manzanita Lake Campground',
      start: '10/02/2026 7:00 AM',
      end: '10/04/2026 3:00 PM',
    },
    drivers: [
      {
        name: 'Clayshulte, Alison',
        phone: '925-555-0199',
        seats: 4, // 3 passenger seats
        attending: 'Y',
        drivingToFrom: 'Both',
        comment: 'Taking Anya and Evelyn',
        registeredVehicle: 'Subaru Outback 2022',
        claimedScoutsTo: ['Lavrinets, Anya', 'Adams, Evelyn'],
        claimedScoutsFrom: ['Lavrinets, Anya', 'Adams, Evelyn'],
        isCompliant: true,
      },
      {
        name: 'Kersten, David',
        phone: '925-555-0188',
        seats: 3, // 2 passenger seats
        attending: 'Y',
        drivingToFrom: 'To',
        comment: 'Driving TO only',
        registeredVehicle: 'Ford F-150',
        claimedScoutsTo: ['Kersten, Luke'],
        claimedScoutsFrom: [],
        isCompliant: false,
      },
    ],
    scouts: [
      {
        name: 'Lavrinets, Anya',
        patrol: 'Sun Bear',
        permissionGiven: 'Yes',
        medicalNeeded: 'None',
        parentNames: 'Olga Lavrinets',
        parentPhone: '925-555-1111',
        age: '13',
        grade: '8',
      },
      {
        name: 'Adams, Evelyn',
        patrol: 'Sun Bear',
        permissionGiven: 'Yes',
        medicalNeeded: 'A B',
        parentNames: 'Melanie Adams',
        parentPhone: '925-555-2222',
        age: '12',
        grade: '7',
      },
      {
        name: 'Kersten, Luke',
        patrol: 'Gator',
        permissionGiven: 'Yes',
        medicalNeeded: 'None',
        parentNames: 'David Kersten',
        parentPhone: '925-555-0188',
        age: '14',
        grade: '9',
      },
      {
        name: 'Unassigned, Sam',
        patrol: 'Gator',
        permissionGiven: 'No',
        medicalNeeded: 'B',
        parentNames: 'Alex Unassigned',
        parentPhone: '925-555-3333',
        age: '11',
        grade: '6',
      },
    ],
    adults: [],
  };

  it('generates a tabular Excel workbook with standard default columns (excluding comments)', async () => {
    const { buildTabularWorkbook, STANDARD_TABULAR_COLUMNS } = await import('../excel-export.js');
    const workbook = await buildTabularWorkbook(sampleCarpoolData, null, null, {
      columns: STANDARD_TABULAR_COLUMNS,
      splitTripLegs: true,
      includeOpenSeats: true,
      includeUnassigned: true,
    });

    const sheet = workbook.getWorksheet('Carpool Tabular');
    assert.ok(sheet, 'Should create Carpool Tabular worksheet');

    // Headers in row 1
    const row1 = sheet.getRow(1);
    assert.equal(row1.getCell(1).value, 'Trip Leg');
    assert.equal(row1.getCell(2).value, 'Driver Name');
    assert.equal(row1.getCell(STANDARD_TABULAR_COLUMNS.length).value, 'Medical Forms Needed');

    // Verify comments are not in standard columns
    const headerValues = [];
    row1.eachCell(cell => headerValues.push(cell.value));
    assert.ok(!headerValues.includes('Driver Comment'), 'Standard default must not include Driver Comment');
    assert.ok(!headerValues.includes('Rider Attendance Comment'), 'Standard default must not include Rider Attendance Comment');
  });

  it('generates discrete TO and FROM rows when splitTripLegs is true', async () => {
    const { buildTabularWorkbook } = await import('../excel-export.js');
    const workbook = await buildTabularWorkbook(sampleCarpoolData, null, null, {
      splitTripLegs: true,
      includeOpenSeats: true,
      includeUnassigned: true,
    });

    const sheet = workbook.getWorksheet('Carpool Tabular');
    const tripLegColIdx = 1; // Trip Leg is first column in default

    const tripLegs = [];
    sheet.eachRow((row, rowNumber) => {
      if (rowNumber > 1) {
        tripLegs.push(row.getCell(tripLegColIdx).value);
      }
    });

    assert.ok(tripLegs.includes('TO'), 'Should have TO rows');
    assert.ok(tripLegs.includes('FROM'), 'Should have FROM rows');
    assert.ok(!tripLegs.includes('Both'), 'Should not have "Both" rows when splitTripLegs is true');
  });

  it('coalesces identical rides into "Both" when splitTripLegs is false', async () => {
    const { buildTabularWorkbook } = await import('../excel-export.js');
    const workbook = await buildTabularWorkbook(sampleCarpoolData, null, null, {
      splitTripLegs: false,
      includeOpenSeats: true,
      includeUnassigned: true,
    });

    const sheet = workbook.getWorksheet('Carpool Tabular');
    const tripLegs = [];
    sheet.eachRow((row, rowNumber) => {
      if (rowNumber > 1) {
        tripLegs.push(row.getCell(1).value);
      }
    });

    assert.ok(tripLegs.includes('Both'), 'Should have "Both" rows when splitTripLegs is false');
    assert.ok(tripLegs.includes('TO only'), 'Should have "TO only" for Kersten David who only drives TO');
  });

  it('generates open seat rows and unassigned scout rows', async () => {
    const { buildTabularWorkbook } = await import('../excel-export.js');
    const workbook = await buildTabularWorkbook(sampleCarpoolData, null, null, {
      columns: ['trip_leg', 'adult_name', 'rider_name'],
      splitTripLegs: true,
      includeOpenSeats: true,
      includeUnassigned: true,
    });

    const sheet = workbook.getWorksheet('Carpool Tabular');
    const riderNames = [];
    const driverNames = [];

    sheet.eachRow((row, rowNumber) => {
      if (rowNumber > 1) {
        driverNames.push(row.getCell(2).value);
        riderNames.push(row.getCell(3).value);
      }
    });

    assert.ok(riderNames.includes('[Open Seat]'), 'Should contain [Open Seat] rows for unused capacity');
    assert.ok(driverNames.includes('(Unassigned)'), 'Should contain (Unassigned) rows for unassigned scouts');
    assert.ok(riderNames.some(r => r && r.includes('Unassigned, Sam')), 'Sam Unassigned should appear in unassigned rows');
  });

  it('applies custom working state from coordinator page', async () => {
    const { buildTabularWorkbook } = await import('../excel-export.js');

    const customState = {
      title: 'Custom Lassen 2026',
      toDrivers: [
        {
          name: 'Clayshulte, Alison',
          seats: 3,
          riders: [{ name: 'Custom, ScoutA', type: 'scout' }],
        },
      ],
      fromDrivers: [
        {
          name: 'Clayshulte, Alison',
          seats: 3,
          riders: [{ name: 'Custom, ScoutA', type: 'scout' }],
        },
      ],
      unassignedScouts: [],
    };

    const workbook = await buildTabularWorkbook(sampleCarpoolData, null, customState, {
      columns: ['trip_leg', 'adult_name', 'rider_name'],
      splitTripLegs: false,
      includeOpenSeats: false,
      includeUnassigned: false,
    });

    const sheet = workbook.getWorksheet('Carpool Tabular');
    const riderNames = [];
    sheet.eachRow((row, rowNumber) => {
      if (rowNumber > 1) {
        riderNames.push(row.getCell(3).value);
      }
    });

    assert.ok(riderNames.includes('Custom, ScoutA'), 'Should export riders from customState');
  });

  it('resolves scout attributes on driver rows and prevents duplicate unassigned rows when names use "First Last"', async () => {
    const { buildTabularWorkbook } = await import('../excel-export.js');

    const testCarpool = {
      meta: { title: 'Lassen Volcanic 2026' },
      drivers: [
        {
          name: 'Clayshulte, Alison',
          attending: 'Y',
          seats: 4,
          drivingToFrom: 'Both',
          // Driver comment parsing yields First Last or objects with originalName
          claimedScoutsTo: [
            { name: 'Anya Lavrinets', originalName: 'Lavrinets, Anya', status: 'confirmed' },
            { name: 'Evelyn Adams', originalName: 'Adams, Evelyn', status: 'confirmed' },
          ],
          claimedScoutsFrom: [
            { name: 'Anya Lavrinets', originalName: 'Lavrinets, Anya', status: 'confirmed' },
            { name: 'Evelyn Adams', originalName: 'Adams, Evelyn', status: 'confirmed' },
          ],
        },
      ],
      scouts: [
        {
          name: 'Lavrinets, Anya',
          patrol: 'Sun Bear',
          parentNames: 'Olga Lavrinets',
          parentPhone: '925-555-1111',
          age: '13',
          grade: '8',
          rank: 'First Class',
        },
        {
          name: 'Adams, Evelyn',
          patrol: 'Sun Bear',
          parentNames: 'Melanie Adams',
          parentPhone: '925-555-2222',
          age: '12',
          grade: '7',
          rank: 'Second Class',
        },
        {
          name: 'Unassigned, Sam',
          patrol: 'Gator',
          parentNames: 'Alex Unassigned',
          parentPhone: '925-555-3333',
          age: '11',
          grade: '6',
          rank: 'Scout',
        },
      ],
      adults: [],
    };

    const workbook = await buildTabularWorkbook(testCarpool, null, null, {
      columns: [
        'trip_leg',
        'adult_name',
        'rider_name',
        'rider_patrol',
        'rider_parent_names',
        'rider_parent_phone',
        'rider_age',
        'rider_grade',
        'rider_rank',
      ],
      splitTripLegs: true,
      includeOpenSeats: true,
      includeUnassigned: true,
    });

    const sheet = workbook.getWorksheet('Carpool Tabular');
    const rows = [];
    sheet.eachRow((row, rowNumber) => {
      if (rowNumber > 1) {
        rows.push({
          leg: row.getCell(1).value,
          driver: row.getCell(2).value,
          rider: row.getCell(3).value,
          patrol: row.getCell(4).value,
          parentNames: row.getCell(5).value,
          parentPhone: row.getCell(6).value,
          age: row.getCell(7).value,
          grade: row.getCell(8).value,
          rank: row.getCell(9).value,
        });
      }
    });

    // 1. Check Anya on driver row
    const anyaDriverRow = rows.find(r => r.driver && r.driver.includes('Clayshulte') && r.rider.includes('Lavrinets, Anya'));
    assert.ok(anyaDriverRow, 'Anya Lavrinets must appear on a driver row');
    assert.equal(anyaDriverRow.patrol, 'Sun Bear', 'Patrol must be populated on driver row');
    assert.equal(anyaDriverRow.parentNames, 'Olga Lavrinets', 'Parent names must be populated on driver row');
    assert.equal(anyaDriverRow.parentPhone, '925-555-1111', 'Parent phone must be populated on driver row');
    assert.equal(anyaDriverRow.age, '13', 'Age must be populated on driver row');
    assert.equal(anyaDriverRow.grade, '8', 'Grade must be populated on driver row');
    assert.equal(anyaDriverRow.rank, 'First Class', 'Rank must be populated on driver row');

    // 2. Check Evelyn on driver row
    const evelynDriverRow = rows.find(r => r.driver && r.driver.includes('Clayshulte') && r.rider.includes('Adams, Evelyn'));
    assert.ok(evelynDriverRow, 'Evelyn Adams must appear on a driver row');
    assert.equal(evelynDriverRow.patrol, 'Sun Bear');
    assert.equal(evelynDriverRow.parentNames, 'Melanie Adams');

    // 3. Check unassigned rows
    const unassignedRows = rows.filter(r => r.driver === '(Unassigned)');
    assert.equal(unassignedRows.length, 2, 'Should have exactly 2 unassigned rows (1 for TO, 1 for FROM for Sam Unassigned)');
    unassignedRows.forEach(ur => {
      assert.ok(ur.rider.includes('Unassigned, Sam'), 'Only Sam Unassigned should appear in unassigned rows');
      assert.ok(!ur.rider.includes('Lavrinets'), 'Assigned scout Anya Lavrinets must NOT appear in unassigned rows');
      assert.ok(!ur.rider.includes('Adams'), 'Assigned scout Evelyn Adams must NOT appear in unassigned rows');
    });
  });
});

describe('Milestone 1: Persistent storage, TWH 45973/46073 security maps & audit logging', () => {
  it('supports fs, memory, github (with SHA conflict retry), and hybrid bootstrap + Pull/Push conflict detection in storage.js', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { createStorage } = await import('../storage.js');

    // 1. Memory (stateless fallback) mode
    const memStore = createStorage({ dataDir: '', githubRepo: '', githubToken: '' });
    assert.equal(memStore.mode, 'memory');
    await memStore.setCache('roster-bundle', { cachedAt: '2026-11-30T00:00:00Z', count: 42 });
    const memCached = await memStore.getCache('roster-bundle');
    assert.equal(memCached.count, 42);
    await memStore.appendAuditEntry('1985', { entryType: 'change', summary: 'Test change' });
    const memAudit = await memStore.getAuditEntries('1985');
    assert.equal(memAudit.length, 1);
    assert.equal(memStore.getAuditPath('1985'), 'audit/audit-event-1985.jsonl');
    assert.equal(memStore.getEventStatePath('1985'), 'events/event-1985-state.json');

    // 2. Local Disk (fs) mode
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'troop-api-storage-test-'));
    try {
      const fsStore = createStorage({ dataDir: tmpDir, githubRepo: '', githubToken: '' });
      assert.equal(fsStore.mode, 'fs');
      await fsStore.setCache('roster-bundle', { hello: 'disk' });
      await fsStore.saveEventState('1985', { drivers: { 'Tsukroff, Brandon': { gearCapacity: 'Large' } } });
      await fsStore.appendAuditEntry('1985', {
        entryType: 'change',
        actor: { userId: 'KMcguire', displayName: 'Kim McGuire' },
        driver: { name: 'Tsukroff, Brandon', displayName: 'Brandon Tsukroff' },
        summary: 'Updated seats',
      });
      await fsStore.appendAuditEntry('1985', {
        entryType: 'state_snapshot',
        reason: 'baseline',
        drivers: {},
      });

      assert.ok(fs.existsSync(path.join(tmpDir, 'cache/roster-bundle.json')));
      assert.ok(fs.existsSync(path.join(tmpDir, 'events/event-1985-state.json')));
      assert.ok(fs.existsSync(path.join(tmpDir, 'audit/audit-event-1985.jsonl')));

      const evState = await fsStore.getEventState('1985');
      assert.equal(evState.drivers['Tsukroff, Brandon'].gearCapacity, 'Large');

      const allAudit = await fsStore.getAuditEntries('1985');
      assert.equal(allAudit.length, 2);
      const onlyChanges = await fsStore.getAuditEntries('1985', { entryType: 'change' });
      assert.equal(onlyChanges.length, 1);
      assert.equal(onlyChanges[0].actor.userId, 'KMcguire');

      // 3. Mocked GitHub mode with 409 SHA conflict retry on concurrent append
      const remoteFiles = new Map();
      let shaCounter = 1;
      let forceFirstPutConflict = true;

      const mockFetch = async (url, init = {}) => {
        const u = new URL(url);
        const match = u.pathname.match(/\/repos\/[^/]+\/[^/]+\/contents\/(.*)$/);
        const relPath = decodeURIComponent(match[1]);

        if ((init.method || 'GET') === 'GET') {
          // Directory listing for cache / events / audit
          if (!relPath.includes('.')) {
            const list = [];
            for (const [k, v] of remoteFiles.entries()) {
              if (k.startsWith(`${relPath}/`)) {
                list.push({
                  type: 'file',
                  path: k,
                  name: path.basename(k),
                  sha: v.sha,
                  size: Buffer.byteLength(v.content || '', 'utf8'),
                });
              }
            }
            return {
              ok: true,
              status: 200,
              json: async () => list,
              text: async () => JSON.stringify(list),
            };
          }
          const found = remoteFiles.get(relPath);
          if (!found) {
            return { ok: false, status: 404, text: async () => 'Not Found' };
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({
              sha: found.sha,
              content: Buffer.from(found.content, 'utf8').toString('base64'),
            }),
            text: async () => '',
          };
        }

        if (init.method === 'PUT') {
          const body = JSON.parse(init.body);
          const decoded = Buffer.from(body.content, 'base64').toString('utf8');
          if (forceFirstPutConflict && relPath.includes('audit-event-1985.jsonl')) {
            forceFirstPutConflict = false;
            // Simulate another coordinator writing concurrently right before our PUT
            remoteFiles.set(relPath, {
              sha: `sha_${++shaCounter}`,
              content: `${JSON.stringify({ id: 'concurrent_1', entryType: 'change', summary: 'Other coordinator edit' })}\n`,
            });
            return { ok: false, status: 409, text: async () => 'SHA mismatch' };
          }
          const newSha = `sha_${++shaCounter}`;
          remoteFiles.set(relPath, { sha: newSha, content: decoded });
          return {
            ok: true,
            status: 200,
            json: async () => ({ content: { sha: newSha } }),
            text: async () => '',
          };
        }

        return { ok: false, status: 500, text: async () => 'Unexpected' };
      };

      const ghStore = createStorage({
        dataDir: '',
        githubRepo: 'troop402/troop-api-data',
        githubToken: 'test-token',
        fetchImpl: mockFetch,
      });
      assert.equal(ghStore.mode, 'github');

      await ghStore.appendAuditEntry('1985', { entryType: 'change', summary: 'Our edit after retry' });
      const ghEntries = await ghStore.getAuditEntries('1985');
      assert.equal(ghEntries.length, 2, 'Concurrent audit entry must be preserved after 409 SHA retry');
      assert.equal(ghEntries[0].summary, 'Other coordinator edit');
      assert.equal(ghEntries[1].summary, 'Our edit after retry');

      const ghAuditFiles = await ghStore.listFiles('audit');
      assert.equal(ghAuditFiles.length, 1);
      assert.ok(ghAuditFiles[0].bytes > 0, 'GitHub mode listFiles must preserve real byte sizes (not 0 B)');

      // 4. Hybrid mode: auto-bootstrap + Pull + Push SHA conflict detection
      const hybridDir = fs.mkdtempSync(path.join(os.tmpdir(), 'troop-api-hybrid-test-'));
      try {
        const hybridStore = createStorage({
          dataDir: hybridDir,
          githubRepo: 'troop402/troop-api-data',
          githubToken: 'test-token',
          fetchImpl: mockFetch,
        });
        assert.equal(hybridStore.mode, 'hybrid');

        // Auto-bootstrap when local folder is empty
        const bootstrapped = await hybridStore.getAuditEntries('1985');
        assert.equal(bootstrapped.length, 2, 'Hybrid mode should bootstrap missing file from GitHub');

        // Explicit pull records remote SHA
        const pullRes = await hybridStore.pullFromGithub();
        assert.equal(pullRes.ok, true);
        assert.equal(pullRes.pulled.length, 1);

        // Clean push succeeds
        await hybridStore.appendAuditEntry('1985', { entryType: 'change', summary: 'Local dev edit' });
        const pushOk = await hybridStore.pushToGithub('audit/audit-event-1985.jsonl');
        assert.equal(pushOk.ok, true);

        // Simulate remote edit on production after our last sync -> push MUST detect SHA conflict
        const curRemote = remoteFiles.get('audit/audit-event-1985.jsonl');
        remoteFiles.set('audit/audit-event-1985.jsonl', {
          sha: 'sha_remote_changed_999',
          content: `${curRemote.content}{"entryType":"change","summary":"Live prod edit"}\n`,
        });

        const pushConflict = await hybridStore.pushToGithub('audit/audit-event-1985.jsonl');
        assert.equal(pushConflict.ok, false);
        assert.equal(pushConflict.conflict, true);
        assert.equal(pushConflict.remoteSha, 'sha_remote_changed_999');

        // Force push overrides conflict when explicitly requested
        const pushForced = await hybridStore.pushToGithub('audit/audit-event-1985.jsonl', { force: true });
        assert.equal(pushForced.ok, true);
      } finally {
        fs.rmSync(hybridDir, { recursive: true, force: true });
      }

      // 5. Dev hybrid configLocalOnly isolation vs. Production validateVaultContent safeguard
      remoteFiles.set('config/app-settings.json', {
        sha: 'sha_cfg_1',
        content: JSON.stringify({ eventHorizonDays: 99, twhUsername: 'prod_svc' }),
      });
      remoteFiles.set('config/secrets.enc.json', {
        sha: 'sha_sec_1',
        content: JSON.stringify({ secrets: { twhPassword: { alg: 'aes-256-gcm', iv: 'bad', tag: 'bad', ciphertext: 'bad' } } }),
      });

      const devDir = fs.mkdtempSync(path.join(os.tmpdir(), 'troop-api-dev-iso-'));
      try {
        const devStore = createStorage({
          dataDir: devDir,
          githubRepo: 'troop402/troop-api-data',
          githubToken: 'test-token',
          isProduction: false,
          fetchImpl: mockFetch,
        });
        assert.equal(devStore.getStatus().configLocalOnly, true);
        assert.equal(await devStore.readJson('config/app-settings.json'), null, 'Dev hybrid must not bootstrap config from GitHub');

        const devPull = await devStore.pullFromGithub();
        assert.equal(devPull.ok, true);
        assert.equal(devPull.skippedConfig, true);
        assert.equal(devPull.pulled.some((p) => p.path.startsWith('config/')), false);
        assert.equal(devPull.pulled.some((p) => p.path.startsWith('audit/')), true);

        const explicitCfgPull = await devStore.pullFromGithub(['config/app-settings.json']);
        assert.equal(explicitCfgPull.ok, false);
        assert.equal(explicitCfgPull.configLocalOnly, true);

        await devStore.writeJson('config/app-settings.json', { eventHorizonDays: 120 });
        await devStore.writeJson('config/secrets.enc.json', { secrets: { twhPassword: { dummy: true } } });
        const devPushCfg = await devStore.pushToGithub('config/app-settings.json');
        const devPushSec = await devStore.pushToGithub('config/secrets.enc.json');
        assert.equal(devPushCfg.ok, false);
        assert.equal(devPushCfg.configLocalOnly, true);
        assert.equal(devPushSec.ok, false);
        assert.equal(devPushSec.configLocalOnly, true);

        await devStore.appendAuditEntry('2026', { entryType: 'change', summary: 'Dev audit sync allowed' });
        const devPushAudit = await devStore.pushToGithub('audit/audit-event-2026.jsonl');
        assert.equal(devPushAudit.ok, true);
      } finally {
        fs.rmSync(devDir, { recursive: true, force: true });
      }

      const prodDir = fs.mkdtempSync(path.join(os.tmpdir(), 'troop-api-prod-iso-'));
      try {
        const prodStore = createStorage({
          dataDir: prodDir,
          githubRepo: 'troop402/troop-api-data',
          githubToken: 'test-token',
          isProduction: true,
          validateVaultContent: (raw) => !raw.includes('"bad"'),
          fetchImpl: mockFetch,
        });
        assert.equal(prodStore.getStatus().configLocalOnly, false);
        assert.equal(await prodStore.readJson('config/secrets.enc.json'), null, 'Mismatched-key remote vault must not overwrite local');
        const prodCfg = await prodStore.readJson('config/app-settings.json');
        assert.equal(prodCfg.twhUsername, 'prod_svc');

        const prodPull = await prodStore.pullFromGithub();
        assert.equal(prodPull.ok, true);
        assert.equal(prodPull.skippedConfig, false);
        assert.ok(prodPull.skipped.some((s) => s.path === 'config/secrets.enc.json' && s.reason === 'master_key_mismatch'));
        assert.ok(prodPull.pulled.some((p) => p.path === 'config/app-settings.json'));
      } finally {
        fs.rmSync(prodDir, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('ingests TWH 45973 & 46073 CSVs, resolves quoted nicknames, and enforces Maintain Events capability gating', async () => {
    const { computeRosterSummary, resolveUserCapabilities } = await import('../server.js');

    const rosterCsv = [
      'Adult,Name,Cell Phone,Home Phone,Email,Leadership,Patrol',
      'Y,"McGuire, Kim",(925) 555-1001,,kim@example.com,Committee Member,',
      'Y,"Renno, Amanda",(925) 555-1002,,amanda@example.com,,',
      'Y,"Shafer, Cindy",(925) 555-1003,,cindy@example.com,ASM,',
      'Y,"Bronson, Darren",,(415) 555-2000,darren@example.com,,',
      'Y,"Bronson, Jacqueline",,(415) 555-2000,jackie@example.com,,',
      'N,"Renno, Mackenzie",(925) 555-1002,,mac@example.com,,Falcon',
      'Y,"Admin, Super",(925) 555-9999,,admin@example.com,,',
    ].join('\n');

    const userPerm45973Csv = [
      'User Name,User ID,Role,Role Description',
      '"McGuire, Kim",KMcguire,Adult,A parent or adult leader',
      '"McGuire, Kim",KMcguire,Adult Leader,An adult in a leadership position',
      '"McGuire, Kim",KMcguire,Event Planner,Create and maintain upcoming events',
      '"Renno, Amanda",ARenno,Adult,A parent or adult leader',
      '"Renno, Amanda",ARenno,Event Planner,Create and maintain upcoming events',
      '"Shafer, Cynthia ""Cindy""",CShafer,Adult,A parent or adult leader',
      '"Shafer, Cynthia ""Cindy""",CShafer,ASM Leader,Access to all tasks',
      '"Bronson, Darren",DBronson,Adult,A parent or adult leader',
      '"Bronson, Jacqueline",JBronson,Adult,A parent or adult leader',
      '"Renno, Mackenzie",MRenno,Scout,A Boy Scout',
      '"Renno, Mackenzie",MRenno,Scout Leader,Leader of scouts',
      '"Admin, Super",SAdmin,Adult,A parent or adult leader',
      '"Admin, Super",SAdmin,Site Administrator,Sets security for the web site',
    ].join('\n');

    const taskRole46073Csv = [
      'Authorized Task,Task Description,Role,Role Description',
      'Maintain Events,Maintain troop events,ASM Leader,Access to all tasks',
      'Maintain Events,Maintain troop events,Event Planner,Create and maintain upcoming events',
      'Sign Myself Up For Events,Sign self up,Adult,A parent or adult leader',
      'Sign Myself Up For Events,Sign self up,ASM Leader,Access to all tasks',
      'Sign Myself Up For Events,Sign self up,Scout,A Boy Scout',
      'Sign Myself Up For Events,Sign self up,Scout Leader,Leader of scouts',
    ].join('\n');

    const summary = computeRosterSummary(
      Buffer.from(rosterCsv, 'utf8'),
      null,
      null,
      Buffer.from(userPerm45973Csv, 'utf8'),
      Buffer.from(taskRole46073Csv, 'utf8'),
    );

    const { security } = summary;
    assert.ok(security, 'summary.security must be present');

    // Quoted nickname user links cleanly to roster record "Shafer, Cindy"
    const cindy = security.usersByUserId.get('cshafer');
    assert.ok(cindy);
    assert.equal(cindy.linkedToRoster, true);
    assert.equal(cindy.name, 'Shafer, Cindy');
    assert.deepEqual(cindy.phones, ['9255551003']);

    // Shared home phone indexes both spouses cleanly
    const bronsonMatches = security.usersByPhone.get('4155552000');
    assert.equal(bronsonMatches.length, 2);

    // Capability checks strictly driven by TWH Task "Maintain Events"
    const kimCaps = resolveUserCapabilities(security.usersByUserId.get('kmcguire'), security);
    assert.deepEqual(kimCaps, { canView: true, canDrive: true, canCoordinate: true, canAdmin: false });

    const amandaCaps = resolveUserCapabilities(security.usersByUserId.get('arenno'), security);
    assert.deepEqual(amandaCaps, { canView: true, canDrive: true, canCoordinate: true, canAdmin: false });

    const cindyCaps = resolveUserCapabilities(cindy, security);
    assert.deepEqual(cindyCaps, { canView: true, canDrive: true, canCoordinate: true, canAdmin: false });

    const darrenCaps = resolveUserCapabilities(security.usersByUserId.get('dbronson'), security);
    assert.deepEqual(darrenCaps, { canView: true, canDrive: true, canCoordinate: false, canAdmin: false });

    const macCaps = resolveUserCapabilities(security.usersByUserId.get('mrenno'), security);
    assert.deepEqual(macCaps, { canView: true, canDrive: false, canCoordinate: false, canAdmin: false });

    const adminCaps = resolveUserCapabilities(security.usersByUserId.get('sadmin'), security);
    assert.deepEqual(adminCaps, { canView: true, canDrive: true, canCoordinate: false, canAdmin: true });
  });

  it('builds structured audit change entries and records deduplicated state_snapshot checkpoints', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { createStorage } = await import('../storage.js');
    const { buildDriverAuditChangeEntry, maybeRecordEventStateSnapshot } = await import('../server.js');

    const entry = buildDriverAuditChangeEntry({
      eventId: '1985',
      actor: { userId: 'KMcguire', name: 'McGuire, Kim', displayName: 'Kim McGuire' },
      driverName: 'Tsukroff, Brandon',
      before: { comment: 'Driving Piper', seats: 4, drivingToFrom: 'Both' },
      after: { comment: 'Driving Piper & Maddie', seats: 5, drivingToFrom: 'Both' },
      source: 'coordinator',
    });

    assert.equal(entry.entryType, 'change');
    assert.equal(entry.actor.userId, 'KMcguire');
    assert.equal(entry.driver.displayName, 'Brandon Tsukroff');
    assert.equal(entry.changes.length, 2);
    assert.ok(entry.summary.includes('Kim McGuire'));
    assert.equal(entry.snapshot.before.comment, 'Driving Piper');
    assert.equal(entry.snapshot.after.comment, 'Driving Piper & Maddie');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'troop-api-audit-test-'));
    try {
      const store = createStorage({ dataDir: tmpDir, githubRepo: '', githubToken: '' });
      const driversV1 = [
        { name: 'Tsukroff, Brandon', comment: 'Driving Piper', seats: 4, drivingToFrom: 'Both', attending: 'Y' },
      ];
      const snap1 = await maybeRecordEventStateSnapshot('9991', driversV1, null, store);
      assert.ok(snap1);
      assert.equal(snap1.entryType, 'state_snapshot');
      assert.equal(snap1.reason, 'baseline');

      // Identical state must NOT write duplicate snapshot
      const snapDup = await maybeRecordEventStateSnapshot('9991', driversV1, null, store);
      assert.equal(snapDup, null);

      // Changed TWH state writes external_twh_change snapshot
      const driversV2 = [
        { name: 'Tsukroff, Brandon', comment: 'Driving Piper & Maddie', seats: 4, drivingToFrom: 'Both', attending: 'Y' },
      ];
      const snap2 = await maybeRecordEventStateSnapshot('9991', driversV2, null, store);
      assert.ok(snap2);
      assert.equal(snap2.reason, 'external_twh_change');

      const all = await store.getAuditEntries('9991');
      assert.equal(all.length, 2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Milestone 2: Global auth gate, HttpOnly cookie sessions, demo login & capability enforcement', () => {
  let server;
  let baseUrl;
  const origDemoFlag = process.env.ENABLE_DEMO_LOGIN;

  before(async () => {
    const { app } = await import('../server.js');
    server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    if (origDemoFlag === undefined) delete process.env.ENABLE_DEMO_LOGIN;
    else process.env.ENABLE_DEMO_LOGIN = origDemoFlag;
    await new Promise((resolve) => server.close(resolve));
  });

  it('redirects unauthenticated HTML requests to /login with returnTo while allowing /healthz, /login, and /shared/*', async () => {
    const health = await fetch(`${baseUrl}/healthz`);
    assert.equal(health.status, 200);

    const loginPage = await fetch(`${baseUrl}/login`);
    assert.equal(loginPage.status, 200);

    const sharedJs = await fetch(`${baseUrl}/shared/auth.js`);
    assert.equal(sharedJs.status, 200);

    const rootRes = await fetch(`${baseUrl}/`, { redirect: 'manual' });
    assert.equal(rootRes.status, 302);
    assert.equal(rootRes.headers.get('location'), '/login?returnTo=%2F');

    const carpoolRes = await fetch(`${baseUrl}/carpool.html?id=1985`, { redirect: 'manual' });
    assert.equal(carpoolRes.status, 302);
    assert.equal(carpoolRes.headers.get('location'), '/login?returnTo=%2Fcarpool.html%3Fid%3D1985');

    const apiMe = await fetch(`${baseUrl}/api/auth/me`);
    assert.equal(apiMe.status, 401);
  });

  it('enforces ENABLE_DEMO_LOGIN flag, issues HttpOnly cookie, enforces 403 Access Denied for scouts, and allows coordinators', async () => {
    delete process.env.ENABLE_DEMO_LOGIN;
    const disabledRes = await fetch(`${baseUrl}/api/auth/login/demo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ preset: 'coordinator' }),
    });
    assert.equal(disabledRes.status, 403);

    process.env.ENABLE_DEMO_LOGIN = 'true';

    // 1. Login as Demo Scout (canView only)
    const scoutLogin = await fetch(`${baseUrl}/api/auth/login/demo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ preset: 'scout' }),
    });
    assert.equal(scoutLogin.status, 200);
    const scoutSetCookie = scoutLogin.headers.get('set-cookie') || '';
    assert.ok(scoutSetCookie.includes('twh_session='), 'Must set twh_session cookie');
    assert.ok(scoutSetCookie.includes('HttpOnly'), 'Cookie must be HttpOnly');
    const scoutCookie = scoutSetCookie.split(';')[0];

    // Scout can view / and /carpool.html, but gets clean 403 on /coordinator.html, /manager.html, and /api/storage/status
    const scoutHome = await fetch(`${baseUrl}/`, { headers: { Cookie: scoutCookie }, redirect: 'manual' });
    assert.equal(scoutHome.status, 200);

    const scoutCarpool = await fetch(`${baseUrl}/carpool.html?id=1985`, { headers: { Cookie: scoutCookie }, redirect: 'manual' });
    assert.equal(scoutCarpool.status, 200);

    const scoutCoord = await fetch(`${baseUrl}/coordinator.html?id=1985`, { headers: { Cookie: scoutCookie }, redirect: 'manual' });
    assert.equal(scoutCoord.status, 403);
    const deniedHtml = await scoutCoord.text();
    assert.ok(deniedHtml.includes('Access Denied') && deniedHtml.includes('/shared/auth.js'));

    const scoutMgr = await fetch(`${baseUrl}/manager.html`, { headers: { Cookie: scoutCookie }, redirect: 'manual' });
    assert.equal(scoutMgr.status, 403);

    const scoutStorageApi = await fetch(`${baseUrl}/api/storage/status`, { headers: { Cookie: scoutCookie } });
    assert.equal(scoutStorageApi.status, 403);

    // 2. Login as Demo Coordinator (canCoordinate)
    const coordLogin = await fetch(`${baseUrl}/api/auth/login/demo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ preset: 'coordinator' }),
    });
    assert.equal(coordLogin.status, 200);
    const coordCookie = (coordLogin.headers.get('set-cookie') || '').split(';')[0];

    const meRes = await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: coordCookie } });
    assert.equal(meRes.status, 200);
    const meJson = await meRes.json();
    assert.equal(meJson.authenticated, true);
    assert.equal(meJson.user.displayName, 'Demo Coordinator');
    assert.equal(meJson.user.capabilities.canCoordinate, true);

    const coordPage = await fetch(`${baseUrl}/coordinator.html?id=1985`, { headers: { Cookie: coordCookie }, redirect: 'manual' });
    assert.equal(coordPage.status, 200);

    const coordStorage = await fetch(`${baseUrl}/api/storage/status`, { headers: { Cookie: coordCookie } });
    assert.equal(coordStorage.status, 200);

    // 3. Logout clears HttpOnly cookie
    const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, { method: 'POST', headers: { Cookie: coordCookie } });
    assert.equal(logoutRes.status, 200);
    const clearedCookie = logoutRes.headers.get('set-cookie') || '';
    assert.ok(clearedCookie.includes('Max-Age=0'));
  });

  it('supports Site Admin View-As role preview and coordinator persistent event carpool-setting overrides', async () => {
    process.env.ENABLE_DEMO_LOGIN = 'true';

    // Login as Demo Admin
    const adminLogin = await fetch(`${baseUrl}/api/auth/login/demo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ preset: 'admin' }),
    });
    assert.equal(adminLogin.status, 200);
    const adminCookie = (adminLogin.headers.get('set-cookie') || '').split(';')[0];

    // Switch preview role to General User (viewer)
    const switchRes = await fetch(`${baseUrl}/api/auth/preview-role`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ role: 'viewer' }),
    });
    assert.equal(switchRes.status, 200);
    const previewCookie = (switchRes.headers.get('set-cookie') || '').split(';')[0];

    // While previewing as viewer, /coordinator.html returns 403 and /api/events/999999/carpool-setting returns 403
    const previewCoordPage = await fetch(`${baseUrl}/coordinator.html?id=1985`, { headers: { Cookie: previewCookie }, redirect: 'manual' });
    assert.equal(previewCoordPage.status, 403);
    const previewToggle = await fetch(`${baseUrl}/api/events/999999/carpool-setting`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: previewCookie },
      body: JSON.stringify({ carpoolEnabled: false }),
    });
    assert.equal(previewToggle.status, 403);

    // /api/auth/me still reports isRealAdmin=true & previewRole='viewer' so Exit Preview works
    const previewMe = await (await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: previewCookie } })).json();
    assert.equal(previewMe.user.isRealAdmin, true);
    assert.equal(previewMe.user.previewRole, 'viewer');
    assert.equal(previewMe.user.capabilities.canCoordinate, false);

    // Exit preview back to Site Admin
    const exitRes = await fetch(`${baseUrl}/api/auth/preview-role`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: previewCookie },
      body: JSON.stringify({ role: 'admin' }),
    });
    assert.equal(exitRes.status, 200);
    const restoredCookie = (exitRes.headers.get('set-cookie') || '').split(';')[0];

    // Now carpool-setting persists cleanly (false then reset to null so we leave storage clean)
    const disableRes = await fetch(`${baseUrl}/api/events/999999/carpool-setting`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: restoredCookie },
      body: JSON.stringify({ carpoolEnabled: false }),
    });
    assert.equal(disableRes.status, 200);
    const disableJson = await disableRes.json();
    assert.equal(disableJson.carpoolOverride, false);

    const resetRes = await fetch(`${baseUrl}/api/events/999999/carpool-setting`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: restoredCookie },
      body: JSON.stringify({ carpoolEnabled: null }),
    });
    assert.equal(resetRes.status, 200);
    const resetJson = await resetRes.json();
    assert.equal(resetJson.carpoolOverride, null);
  });
});

describe('Style Guide & Section 12 Contract Guardrails', () => {
  const publicDir = path.join(__dirname, '..', 'public');
  const uiCss = fs.readFileSync(path.join(publicDir, 'shared', 'ui.css'), 'utf8');
  const styleGuideHtml = fs.readFileSync(path.join(publicDir, 'style-guide.html'), 'utf8');
  const allHtmlFiles = fs.readdirSync(publicDir).filter((f) => f.endsWith('.html') && f !== 'wireframe.html');
  const authenticatedHtmlFiles = allHtmlFiles.filter((f) => f !== 'login.html' && f !== 'setup.html');

  it('requires every authenticated HTML page to load the shared shell and contain zero hardcoded app keys', () => {
    for (const file of authenticatedHtmlFiles) {
      const content = fs.readFileSync(path.join(publicDir, file), 'utf8');
      assert.ok(content.includes('/shared/ui.css'), `${file} must include /shared/ui.css`);
      assert.ok(content.includes('/shared/person-utils.js'), `${file} must include /shared/person-utils.js`);
      assert.ok(content.includes('/shared/auth.js'), `${file} must include /shared/auth.js`);
      assert.ok(!content.includes('DEFAULT_TROOP_APP_KEY'), `${file} must not hardcode DEFAULT_TROOP_APP_KEY`);
    }
  });

  it('prevents unscoped bare header { CSS rules that could bleed into #t402GlobalAuthBar', () => {
    for (const file of allHtmlFiles) {
      const content = fs.readFileSync(path.join(publicDir, file), 'utf8');
      const styleBlocks = [...content.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]).join('\n');
      for (const line of styleBlocks.split('\n')) {
        const trimmed = line.trim();
        assert.ok(
          !/^header\s*\{/.test(trimmed),
          `${file} contains bare "header {" CSS rule that collides with #t402GlobalAuthBar — use "header:not(.t402-auth-bar) {" or a class`,
        );
      }
    }
  });

  it('enforces Style-Guide-First parity: every .t402-btn-* and .t402-card-* class used on app pages must exist in ui.css and style-guide.html', () => {
    for (const file of authenticatedHtmlFiles) {
      if (file === 'style-guide.html') continue;
      const content = fs.readFileSync(path.join(publicDir, file), 'utf8');
      const matches = new Set(content.match(/\bt402-(?:btn|card)-[a-z0-9-]+\b/g) || []);
      for (const cls of matches) {
        assert.ok(
          uiCss.includes(`.${cls}`),
          `${file} uses .${cls} which is not defined in public/shared/ui.css`,
        );
        assert.ok(
          styleGuideHtml.includes(cls),
          `${file} uses .${cls} which is not showcased in public/style-guide.html (Style-Guide-First Rule 12.1.4)`,
        );
      }
    }
  });

  it('forbids hover-blocking inline background/color styles on .t402-btn elements', () => {
    for (const file of allHtmlFiles) {
      const content = fs.readFileSync(path.join(publicDir, file), 'utf8');
      const tags = content.match(/<(?:button|a)\b[^>]*\bt402-btn\b[^>]*>/gi) || [];
      for (const tag of tags) {
        const styleMatch = tag.match(/\bstyle\s*=\s*"([^"]*)"/i);
        if (styleMatch) {
          const styleVal = styleMatch[1];
          assert.ok(
            !/(?:^|;)\s*(?:background|background-color|color)\s*:/i.test(styleVal),
            `${file} has inline color/background style on a .t402-btn element (blocks :hover): ${tag}`,
          );
        }
      }
    }
  });

  it('enforces canonical server-computed isCarpoolCandidate filtering on event list pages', () => {
    for (const file of ['index.html', 'admin.html']) {
      const content = fs.readFileSync(path.join(publicDir, file), 'utf8');
      assert.ok(
        content.includes('isCarpoolCandidate'),
        `${file} must filter carpool events using server-computed isCarpoolCandidate`,
      );
    }
  });
});

describe('Milestone 3: Driver Self-Service, Notifications, Audit Drawer & Admin Console', () => {
  it('formats compact <=100-char TWH comments for unified, split TO/FROM, single-leg, and long lists', async () => {
    const { formatDriverSelfServiceComment } = await import('../server.js');

    const unified = formatDriverSelfServiceComment({
      toRiders: ['Simone, Elena', 'Ayers, Gwyneth'],
      fromRiders: ['Elena Simone', 'Gwyneth Ayers'],
      drivingToFrom: 'To and From',
    });
    assert.equal(unified, 'Elena Simone, Gwyneth Ayers');
    assert.ok(unified.length <= 100);

    const split = formatDriverSelfServiceComment({
      toRiders: ['Simone, Elena', 'Ayers, Gwyneth'],
      fromRiders: ['Simone, Elena'],
      drivingToFrom: 'To and From',
    });
    assert.equal(split, 'TO: Elena Simone, Gwyneth Ayers | FROM: Elena Simone');
    assert.ok(split.length <= 100);

    const notDriving = formatDriverSelfServiceComment({
      toRiders: ['Simone, Elena'],
      fromRiders: ['Simone, Elena'],
      drivingToFrom: 'Not Driving',
      shortNote: 'Cannot drive this trip',
    });
    assert.equal(notDriving, 'Cannot drive this trip');

    const huge = formatDriverSelfServiceComment({
      toRiders: [
        'Alexander, Christopher', 'Bartholomew, Maximilian', 'Cunningham, Elizabeth',
        'Fitzgerald, Genevieve', 'Montgomery, Penelope', 'Washington, Alexandria',
      ],
      fromRiders: ['Alexander, Christopher'],
      drivingToFrom: 'To and From',
      shortNote: 'Leaving 5pm sharp from Scout House',
    });
    assert.ok(huge.length <= 100, `Expected <=100 chars, got ${huge.length}: ${huge}`);

    // Split TO/FROM seat capacities (e.g., Lassen: 1 seat TO, 2 seats FROM) round-trip cleanly through parser
    const { parseDriverComments } = await import('../server.js');
    const splitSeatsComment = formatDriverSelfServiceComment({
      toRiders: ['Simone, Elena'],
      fromRiders: ['Simone, Elena'],
      toSeats: 1,
      fromSeats: 2,
      drivingToFrom: 'To and From',
    });
    assert.equal(splitSeatsComment, 'TO (1): Elena Simone. FROM (2): Elena Simone.');
    const parsed = parseDriverComments(
      [{ name: 'Simone, Jason', attending: 'Y', seats: 3, drivingToFrom: 'Both', comment: splitSeatsComment }],
      [{ name: 'Simone, Elena', patrol: 'Sun Bear', attending: 'Y' }],
      [],
      [],
    );
    assert.equal(parsed.enrichedDrivers[0].toSeats, 1);
    assert.equal(parsed.enrichedDrivers[0].fromSeats, 2);
    assert.equal(parsed.enrichedDrivers[0].openSeatsTo, 0);
    assert.equal(parsed.enrichedDrivers[0].openSeatsFrom, 1);
  });

  it('detects TO and FROM rider conflicts against other drivers while ignoring self', async () => {
    const { detectDriverRiderConflicts } = await import('../server.js');

    const existingDrivers = [
      {
        name: 'Simone, Jason',
        assignedScoutsTo: [{ name: 'Simone, Elena' }],
        assignedScoutsFrom: [{ name: 'Simone, Elena' }],
      },
      {
        name: 'Tsukroff, Brandon',
        assignedScoutsTo: [{ name: 'Campos, Penny' }],
        assignedScoutsFrom: [{ name: 'Campos, Penny' }, { name: 'Ayers, Gwyneth' }],
      },
    ];

    const conflicts = detectDriverRiderConflicts({
      driverName: 'Jason Simone',
      toRiders: ['Elena Simone', 'Penny Campos'],
      fromRiders: ['Elena Simone', 'Gwyneth Ayers'],
      existingDrivers,
    });

    assert.equal(conflicts.length, 2);
    assert.ok(conflicts.some((c) => c.riderName === 'Penny Campos' && c.leg === 'TO' && c.previousDriver === 'Tsukroff, Brandon'));
    assert.ok(conflicts.some((c) => c.riderName === 'Gwyneth Ayers' && c.leg === 'FROM' && c.previousDriver === 'Tsukroff, Brandon'));
  });

  it('supports Resend HTTPS, Gmail/SMTP, explicit EMAIL_PROVIDER override, and graceful in-app fallback in notifications.js', async () => {
    const { createNotifier } = await import('../notifications.js');

    // 1. In-app fallback when no email env vars are configured
    const fallbackNotifier = createNotifier({});
    assert.equal(fallbackNotifier.getStatus().provider, 'in-app');
    assert.equal(fallbackNotifier.getStatus().emailEnabled, false);
    const fbRes = await fallbackNotifier.notifyConflict({
      eventId: '2175',
      eventTitle: 'Spring Campout',
      actor: { name: 'Jason Simone' },
      conflicts: [{ riderName: 'Penny Campos', leg: 'TO', previousDriver: 'Brandon Tsukroff' }],
    });
    assert.equal(fbRes.delivered, false);
    assert.equal(fbRes.provider, 'in-app');

    // 2. Resend HTTPS API transport
    let capturedResendReq = null;
    const resendNotifier = createNotifier(
      {
        RESEND_API_KEY: 're_test_123',
        EMAIL_FROM: 'Troop 402 <carpool@troop402.org>',
        NOTIFY_COORDINATOR_EMAILS: 'coord@troop402.org',
      },
      {
        fetch: async (url, init) => {
          capturedResendReq = { url, init, body: JSON.parse(init.body) };
          return { ok: true, status: 200, json: async () => ({ id: 'resend_msg_42' }) };
        },
      },
    );
    assert.equal(resendNotifier.getStatus().provider, 'resend');
    const resendRes = await resendNotifier.notifyConflict({
      eventId: '2175',
      eventTitle: 'Spring Campout',
      actor: { name: 'Jason Simone' },
      conflicts: [{ riderName: 'Penny Campos', leg: 'TO', previousDriver: 'Brandon Tsukroff' }],
      appBaseUrl: 'https://troop402-api.onrender.com',
    });
    assert.equal(resendRes.delivered, true);
    assert.equal(resendRes.provider, 'resend');
    assert.equal(resendRes.messageId, 'resend_msg_42');
    assert.equal(capturedResendReq.url, 'https://api.resend.com/emails');
    assert.deepEqual(capturedResendReq.body.to, ['coord@troop402.org']);
    assert.ok(capturedResendReq.body.subject.startsWith('[Troop 402 API]'));
    assert.equal(capturedResendReq.body.headers['In-Reply-To'], '<thread-event-2175@troop402.org>');
    assert.equal(capturedResendReq.body.headers.References, '<thread-event-2175@troop402.org>');
    assert.ok(capturedResendReq.body.headers['Thread-Topic'].includes('2175'));
    assert.ok(capturedResendReq.body.html.includes('Penny Campos'));

    // 3. Gmail App Password / SMTP transport + explicit override when both are set
    let capturedSmtpCfg = null;
    let capturedMailOpts = null;
    const smtpNotifier = createNotifier(
      {
        EMAIL_PROVIDER: 'smtp',
        RESEND_API_KEY: 're_ignored_because_override',
        GMAIL_USER: 'troop402@gmail.com',
        GMAIL_APP_PASSWORD: 'abcd efgh ijkl mnop',
        NOTIFY_COORDINATOR_EMAILS: 'coord@troop402.org',
      },
      {
        createTransport: (cfg) => {
          capturedSmtpCfg = cfg;
          return {
            sendMail: async (opts) => {
              capturedMailOpts = opts;
              return { messageId: '<smtp-99@gmail.com>' };
            },
          };
        },
      },
    );
    assert.equal(smtpNotifier.getStatus().provider, 'smtp');
    const smtpRes = await smtpNotifier.notifyConflict({
      eventId: '2175',
      actor: { name: 'Jason Simone' },
      conflicts: [{ riderName: 'Penny Campos', leg: 'FROM', previousDriver: 'Brandon Tsukroff' }],
    });
    assert.equal(smtpRes.delivered, true);
    assert.equal(smtpRes.provider, 'smtp');
    assert.equal(capturedSmtpCfg.host, 'smtp.gmail.com');
    assert.equal(capturedSmtpCfg.port, 465);
    assert.equal(capturedSmtpCfg.secure, true);
    assert.equal(capturedSmtpCfg.connectionTimeout, 10_000);
    assert.equal(capturedSmtpCfg.greetingTimeout, 10_000);
    assert.equal(capturedSmtpCfg.socketTimeout, 15_000);
    assert.ok(capturedMailOpts.subject.startsWith('[Troop 402 API]'));
    assert.equal(capturedMailOpts.inReplyTo, '<thread-event-2175@gmail.com>');
    assert.equal(capturedMailOpts.references, '<thread-event-2175@gmail.com>');
    assert.ok(capturedMailOpts.headers['Thread-Topic'].includes('2175'));
    assert.ok(capturedMailOpts.text.includes('Penny Campos'));

    // 4. verifyConnection() + fail-fast timeout hint for blocked SMTP ports
    const smtpVerifyOk = await createNotifier(
      { EMAIL_PROVIDER: 'smtp', GMAIL_USER: 'troop402@gmail.com', GMAIL_APP_PASSWORD: 'app-pw' },
      { createTransport: () => ({ verify: async () => true, sendMail: async () => ({}) }) },
    ).verifyConnection();
    assert.equal(smtpVerifyOk.ok, true);
    assert.equal(smtpVerifyOk.provider, 'smtp');

    const timeoutNotifier = createNotifier(
      { EMAIL_PROVIDER: 'smtp', GMAIL_USER: 'troop402@gmail.com', GMAIL_APP_PASSWORD: 'app-pw' },
      {
        createTransport: () => ({
          verify: async () => {
            const err = new Error('Connection timeout');
            err.code = 'ETIMEDOUT';
            throw err;
          },
          sendMail: async () => {
            const err = new Error('Connection timeout');
            err.code = 'ETIMEDOUT';
            throw err;
          },
        }),
      },
    );
    const smtpTimeoutVerify = await timeoutNotifier.verifyConnection();
    assert.equal(smtpTimeoutVerify.ok, false);
    assert.match(smtpTimeoutVerify.error, /port \(such as 2525\)|HTTPS email API/i);

    const resendRestrictedVerify = await createNotifier(
      { RESEND_API_KEY: 're_send_only' },
      {
        fetch: async () => ({
          ok: false,
          status: 401,
          json: async () => ({ message: 'This API key is restricted to only send emails.' }),
        }),
      },
    ).verifyConnection();
    assert.equal(resendRestrictedVerify.ok, true);
    assert.equal(resendRestrictedVerify.provider, 'resend');
  });

  it('enforces self-scoping on /api/events/:id/my-driver-update, gates /admin & /manager to Site Admin, and exposes admin overview/audit', async () => {
    const http = await import('node:http');
    const { app, cache, createSignedToken } = await import('../server.js');
    const prevRosterSummary = cache.rosterSummary;
    const prevRosterBuffer = cache.rosterBuffer;
    const prevRosterTs = cache.rosterTimestamp;
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const makeCookie = (payload) => `twh_session=${encodeURIComponent(createSignedToken(payload))}`;

      const scoutCookie = makeCookie({
        userId: 'scout1',
        name: 'Elena Simone',
        authMethod: 'demo',
        capabilities: { canView: true, canDrive: false, canCoordinate: false, canAdmin: false },
      });
      const driverCookie = makeCookie({
        userId: 'driver1',
        name: 'Jason Simone',
        authMethod: 'demo',
        capabilities: { canView: true, canDrive: true, canCoordinate: false, canAdmin: false },
      });
      const coordCookie = makeCookie({
        userId: 'coord1',
        name: 'Kim McGuire',
        authMethod: 'demo',
        capabilities: { canView: true, canDrive: true, canCoordinate: true, canAdmin: false },
      });
      const adminCookie = makeCookie({
        userId: 'admin1',
        name: 'Jason Simone',
        authMethod: 'demo',
        capabilities: { canView: true, canDrive: true, canCoordinate: true, canAdmin: true },
      });

      // 1. Scout cannot call /api/events/2175/my-driver-update (403)
      const scoutRes = await fetch(`${baseUrl}/api/events/2175/my-driver-update`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: scoutCookie },
        body: JSON.stringify({ passengerSeats: 2 }),
      });
      assert.equal(scoutRes.status, 403);

      // 2. Driver cannot edit a DIFFERENT driver's entry (strict self-scoping -> 403)
      const otherDriverRes = await fetch(`${baseUrl}/api/events/2175/my-driver-update`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: driverCookie },
        body: JSON.stringify({ driverName: 'Tsukroff, Brandon', passengerSeats: 3 }),
      });
      assert.equal(otherDriverRes.status, 403);
      const otherDriverJson = await otherDriverRes.json();
      assert.ok(otherDriverJson.error.includes('scoped strictly'));

      // 3. Coordinator is blocked from /admin.html, /manager.html, and /api/admin/* (403)
      for (const p of ['/admin.html', '/manager.html', '/api/admin/overview', '/api/admin/audit']) {
        const res = await fetch(`${baseUrl}${p}`, { headers: { Cookie: coordCookie }, redirect: 'manual' });
        assert.equal(res.status, 403, `Coordinator should get 403 on ${p}, got ${res.status}`);
      }

      // 4. Site Admin gets 302 redirect on /manager and /manager.html -> /admin.html, and 200 on /admin.html
      for (const p of ['/manager', '/manager.html']) {
        const res = await fetch(`${baseUrl}${p}`, { headers: { Cookie: adminCookie }, redirect: 'manual' });
        assert.equal(res.status, 302, `Admin should get 302 redirect on ${p}`);
        assert.equal(res.headers.get('location'), '/admin.html');
      }
      const adminPageRes = await fetch(`${baseUrl}/admin.html`, { headers: { Cookie: adminCookie } });
      assert.equal(adminPageRes.status, 200);

      // 5. Site Admin gets structured JSON from /api/admin/overview and /api/admin/audit
      const ovRes = await fetch(`${baseUrl}/api/admin/overview`, { headers: { Cookie: adminCookie } });
      assert.equal(ovRes.status, 200);
      const ovJson = await ovRes.json();
      assert.ok(ovJson.storage && ovJson.storage.mode);
      assert.ok(ovJson.notifications && ovJson.notifications.provider);
      assert.ok(ovJson.rosterCache);

      const audRes = await fetch(`${baseUrl}/api/admin/audit`, { headers: { Cookie: adminCookie } });
      assert.equal(audRes.status, 200);
      const audJson = await audRes.json();
      assert.ok(Array.isArray(audJson.files));
      assert.ok(Array.isArray(audJson.entries));
    } finally {
      cache.rosterSummary = prevRosterSummary;
      cache.rosterBuffer = prevRosterBuffer;
      cache.rosterTimestamp = prevRosterTs;
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('documents email and storage deployment setup guides in docs/ and links them from README.md', () => {
    const rootDir = path.join(__dirname, '..');
    const readme = fs.readFileSync(path.join(rootDir, 'README.md'), 'utf8');
    const emailDoc = fs.readFileSync(path.join(rootDir, 'docs', 'EMAIL_SETUP.md'), 'utf8');
    assert.ok(readme.includes('docs/STORAGE_SETUP.md'), 'README.md must link to docs/STORAGE_SETUP.md');
    assert.ok(readme.includes('docs/EMAIL_SETUP.md'), 'README.md must link to docs/EMAIL_SETUP.md');
    assert.ok(emailDoc.includes('RESEND_API_KEY'), 'EMAIL_SETUP.md must document Resend');
    assert.ok(emailDoc.includes('GMAIL_APP_PASSWORD'), 'EMAIL_SETUP.md must document Gmail SMTP');
  });

  it('preserves seats and riders across TWH (Both/To/From) and wizard (To and From/To Only/From Only) drivingToFrom labels', async () => {
    const { parseDriverComments } = await import('../server.js');
    const scouts = [
      { name: 'Simone, Elianna', attending: 'Y', patrol: 'Eagles' },
      { name: 'Avery, Gwyneth', attending: 'Y', patrol: 'Eagles' },
    ];
    const drivers = [
      { name: 'Simone, Jason', seats: 4, drivingToFrom: 'To and From', attending: 'Y', comment: 'Elianna Simone' },
      { name: 'Driver, Two', seats: 3, drivingToFrom: 'To Only', attending: 'Y', comment: 'Gwyneth Avery' },
      { name: 'Driver, Three', seats: 5, drivingToFrom: 'From', attending: 'Y', comment: '' },
    ];
    const parsed = parseDriverComments(drivers, scouts, [], scouts);
    const d1 = parsed.enrichedDrivers.find((d) => d.name === 'Simone, Jason');
    const d2 = parsed.enrichedDrivers.find((d) => d.name === 'Driver, Two');
    const d3 = parsed.enrichedDrivers.find((d) => d.name === 'Driver, Three');

    assert.equal(d1.toSeats, 3, 'To and From must preserve TO passenger seats');
    assert.equal(d1.fromSeats, 3, 'To and From must preserve FROM passenger seats');
    assert.equal(d1.claimedRidersTo.length, 1, 'To and From must preserve TO riders');
    assert.equal(d1.claimedRidersFrom.length, 1, 'To and From must preserve FROM riders');

    assert.equal(d2.toSeats, 2, 'To Only must preserve TO seats');
    assert.equal(d2.fromSeats, 0, 'To Only must set FROM seats to 0');
    assert.equal(d2.claimedRidersTo.length, 1);
    assert.equal(d2.claimedRidersFrom.length, 0);

    assert.equal(d3.toSeats, 0, 'From must set TO seats to 0');
    assert.equal(d3.fromSeats, 4, 'From must preserve FROM seats');
  });

  it('serializes TWH-only driver data and TWH + default sidecar into identical canonical myCar objects', async () => {
    const { buildCanonicalMyCarSummary } = await import('../server.js');
    const eventMeta = { start: '01/16/27 5:30 PM', end: '01/16/27 11:59 PM' };
    const nameMap = { 'Simone, Elianna': { compact: 'Elianna S.' } };
    const twhDriver = {
      name: 'Simone, Jason',
      attending: 'Y',
      drivingToFrom: 'Both',
      seats: 4,
      toSeats: 3,
      fromSeats: 3,
      claimedRidersTo: [{ name: 'Simone, Elianna', type: 'scout' }],
      claimedRidersFrom: [{ name: 'Simone, Elianna', type: 'scout' }],
      openSeatsTo: 2,
      openSeatsFrom: 2,
      cleanNote: 'Leaving right on time',
    };
    const defaultSidecar = {
      driverName: 'Simone, Jason',
      attending: 'Y',
      drivingToFrom: 'To and From',
      toSeats: 3,
      fromSeats: 3,
      toRiders: ['Simone, Elianna'],
      fromRiders: ['Simone, Elianna'],
      departureToTime: '01/16/27 5:30 PM',
      departureToPlace: 'Scout Cabin',
      departureFromTime: '01/16/27 11:59 PM',
      departureFromPlace: 'Scout Cabin',
      cargoNotes: '',
      extendedNotes: 'Leaving right on time',
    };

    const fromTwhOnly = buildCanonicalMyCarSummary({
      myDriver: twhDriver,
      myAdult: null,
      mySidecar: null,
      eventMeta,
      nameMap,
    });
    const fromTwhPlusDefaultSidecar = buildCanonicalMyCarSummary({
      myDriver: twhDriver,
      myAdult: null,
      mySidecar: defaultSidecar,
      eventMeta,
      nameMap,
    });

    assert.deepStrictEqual(
      fromTwhOnly,
      fromTwhPlusDefaultSidecar,
      'TWH-only and TWH + default sidecar must serialize to identical canonical myCar objects',
    );
    assert.equal(fromTwhOnly.myCar.departureToTime, '01/16/27 5:30 PM');
    assert.equal(fromTwhOnly.myCar.departureFromTime, '01/16/27 11:59 PM');
    assert.equal(fromTwhOnly.myCar.departureToPlace, 'Scout Cabin');
    assert.equal(fromTwhOnly.myCar.departureFromPlace, 'Scout Cabin');
  });
});

describe('Event loading (59976), empty-CSV session safety, and Admin App Settings', () => {
  it('parsePlannedParticipationCsv handles UTF-8 BOM empty col-0, 6-month events, punctuation normalization, and avoids false matches on recurring events', async () => {
    const { parsePlannedParticipationCsv } = await import('../server.js');
    const csvText = [
      '\uFEFF,Participant,Date,Event',
      'Adult,"Simone, Jason",06/20/27,Summer Camp',
      'Scout,"Simone, Elianna",06/20/27,Summer Camp',
      'Adult,"Simone, Jason",01/16/27,"Rocknasium - Davis!"',
      'Scout,"Simone, Elianna",03/10/27,"Troop Meeting"',
      'Adult,"Simone, Jason",05/02/27,Unique Campout',
    ].join('\r\n');

    const eventsList = [
      { id: '2300', title: 'Summer Camp', start: '06/20/27 8:00 AM' },
      { id: '2175', title: 'Rocknasium Davis', start: '01/16/27 5:30 PM' },
      { id: '2101', title: 'Troop Meeting', start: '02/03/27 7:00 PM' },
      { id: '2102', title: 'Troop Meeting', start: '02/10/27 7:00 PM' },
      { id: '2250', title: 'Unique Campout', start: '05/03/27 5:00 PM' },
    ];

    const parsed = parsePlannedParticipationCsv(csvText, eventsList);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.rows.length, 5);

    const summerAdult = parsed.rows.find((r) => r.kind === 'Adult' && r.participant === 'Simone, Jason' && r.title === 'Summer Camp');
    const summerScout = parsed.rows.find((r) => r.kind === 'Scout' && r.participant === 'Simone, Elianna' && r.title === 'Summer Camp');
    assert.deepEqual(summerAdult?.eventIds, ['2300']);
    assert.deepEqual(summerScout?.eventIds, ['2300']);

    const rockRow = parsed.rows.find((r) => r.title === 'Rocknasium - Davis!');
    assert.deepEqual(rockRow?.eventIds, ['2175']);

    const meetingRow = parsed.rows.find((r) => r.title === 'Troop Meeting');
    assert.deepEqual(meetingRow?.eventIds, [], 'Unmatched date for recurring title must not match other dates');

    const uniqueRow = parsed.rows.find((r) => r.title === 'Unique Campout');
    assert.deepEqual(uniqueRow?.eventIds, ['2250'], 'Unique event title should match even if date differs slightly');
  });

  it('enforces Site Admin RBAC on /api/admin/settings, clamps values, persists changes, writes audit log, and resets to defaults', async () => {
    const http = await import('node:http');
    const { app, storage, createSignedToken, resetAppSettingsCache, DEFAULT_APP_SETTINGS } = await import('../server.js');

    const origReadJson = storage.readJson;
    const origWriteJson = storage.writeJson;
    const origAppendAudit = storage.appendAuditEntry;
    const memJson = new Map();
    const auditLogs = [];

    storage.readJson = async (relPath) => (memJson.has(relPath) ? memJson.get(relPath) : null);
    storage.writeJson = async (relPath, value) => {
      memJson.set(relPath, JSON.parse(JSON.stringify(value)));
      return { ok: true };
    };
    storage.appendAuditEntry = async (eventId, entry) => {
      auditLogs.push({ eventId, ...entry });
      return { ok: true, entry };
    };
    resetAppSettingsCache();

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const makeCookie = (payload) => `twh_session=${encodeURIComponent(createSignedToken(payload))}`;
      const coordCookie = makeCookie({
        userId: 'coord1',
        name: 'Kim McGuire',
        authMethod: 'demo',
        capabilities: { canView: true, canDrive: true, canCoordinate: true, canAdmin: false },
      });
      const adminCookie = makeCookie({
        userId: 'admin1',
        name: 'Jason Simone',
        authMethod: 'demo',
        capabilities: { canView: true, canDrive: true, canCoordinate: true, canAdmin: true },
      });

      // Coordinator must receive 403 on GET & POST /api/admin/settings
      const coordGet = await fetch(`${baseUrl}/api/admin/settings`, { headers: { Cookie: coordCookie } });
      assert.equal(coordGet.status, 403);
      const coordPost = await fetch(`${baseUrl}/api/admin/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: coordCookie },
        body: JSON.stringify({ settings: { eventHorizonDays: 90 } }),
      });
      assert.equal(coordPost.status, 403);

      // Admin GET returns defaults initially
      const getDefRes = await fetch(`${baseUrl}/api/admin/settings`, { headers: { Cookie: adminCookie } });
      assert.equal(getDefRes.status, 200);
      const getDefJson = await getDefRes.json();
      assert.equal(getDefJson.settings.eventHorizonDays, 180);
      assert.equal(getDefJson.settings.pastEventGraceDays, 3);
      assert.equal(getDefJson.settings.futureParticipationMenuItemId, 59976);

      // Admin POST clamps out-of-bounds values, persists, and logs audit entry
      const postRes = await fetch(`${baseUrl}/api/admin/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          settings: {
            eventHorizonDays: 999,
            pastEventGraceDays: -5,
            defaultDepartureLocation: 'Church Lot',
            coordinatorNotifyEmails: 'coord@example.com',
          },
        }),
      });
      assert.equal(postRes.status, 200);
      const postJson = await postRes.json();
      assert.equal(postJson.settings.eventHorizonDays, 365);
      assert.equal(postJson.settings.pastEventGraceDays, 0);
      assert.equal(postJson.settings.defaultDepartureLocation, 'Church Lot');
      assert.equal(postJson.settings.coordinatorNotifyEmails, 'coord@example.com');

      const upperPostRes = await fetch(`${baseUrl}/api/admin/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ settings: { pastEventGraceDays: 99 } }),
      });
      assert.equal(upperPostRes.status, 200);
      const upperPostJson = await upperPostRes.json();
      assert.equal(upperPostJson.settings.pastEventGraceDays, 30);

      // Force reload from mocked persistent storage to prove persistence across cache resets
      resetAppSettingsCache();
      const getPersistedRes = await fetch(`${baseUrl}/api/admin/settings`, { headers: { Cookie: adminCookie } });
      assert.equal(getPersistedRes.status, 200);
      const getPersistedJson = await getPersistedRes.json();
      assert.equal(getPersistedJson.settings.eventHorizonDays, 365);
      assert.equal(getPersistedJson.settings.defaultDepartureLocation, 'Church Lot');

      const settingAudit = auditLogs.find((a) => a.action === 'app_settings_update');
      assert.ok(settingAudit, 'Audit entry with action=app_settings_update must be recorded');
      assert.equal(settingAudit.entryType, 'setting');

      // Reset to defaults
      const resetRes = await fetch(`${baseUrl}/api/admin/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ reset: true }),
      });
      assert.equal(resetRes.status, 200);
      const resetJson = await resetRes.json();
      assert.equal(resetJson.settings.eventHorizonDays, DEFAULT_APP_SETTINGS.eventHorizonDays);
      assert.equal(resetJson.settings.defaultDepartureLocation, DEFAULT_APP_SETTINGS.defaultDepartureLocation);
    } finally {
      storage.readJson = origReadJson;
      storage.writeJson = origWriteJson;
      storage.appendAuditEntry = origAppendAudit;
      resetAppSettingsCache();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('fetchEventSectionCsvWithStatus distinguishes empty 200 CSV from HTML auth-expired redirects', async () => {
    const { fetchEventSectionCsvWithStatus } = await import('../server.js');

    const emptyCsvRes = await fetchEventSectionCsvWithStatus({
      client: {
        get: async () => ({
          statusCode: 200,
          headers: { 'content-type': 'text/plain; charset=utf-8' },
          body: Buffer.from(''),
        }),
      },
      loginUrl: 'https://www.troopwebhost.org/FormLogin.aspx',
      rootUrl: 'https://www.troopwebhost.org',
      eventId: '2300',
      sectionId: '1',
    });
    assert.deepEqual(emptyCsvRes, { text: '', authExpired: false });

    const htmlAuthRes = await fetchEventSectionCsvWithStatus({
      client: {
        get: async () => ({
          statusCode: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body: Buffer.from('<html>Login</html>'),
        }),
      },
      loginUrl: 'https://www.troopwebhost.org/FormLogin.aspx',
      rootUrl: 'https://www.troopwebhost.org',
      eventId: '2300',
      sectionId: '1',
    });
    assert.deepEqual(htmlAuthRes, { text: '', authExpired: true });
  });
});

describe('Encrypted Vault, First-Run Setup Wizard & 6-Digit Email Login', () => {
  it('encrypts/decrypts vault & enc:v1: env secrets with AES-256-GCM + browser Web Crypto interop and masks owner emails', async () => {
    const {
      generateMasterKey,
      encryptSecret,
      decryptSecret,
      encryptEnvValue,
      decryptEnvValue,
      inspectEncryptedEnvVar,
      maskEmail,
      createSecretsVault,
    } = await import('../secrets-vault.js');
    const { createStorage } = await import('../storage.js');

    const keyA = generateMasterKey();
    const keyB = generateMasterKey();
    assert.equal(keyA.length, 64);

    const enc1 = encryptSecret('super-secret-smtp-pass-9876', keyA);
    const enc2 = encryptSecret('super-secret-smtp-pass-9876', keyA);
    assert.equal(enc1.alg, 'aes-256-gcm');
    assert.notEqual(enc1.iv, enc2.iv, 'Each encryption must use a fresh random IV');
    assert.notEqual(enc1.ciphertext, enc2.ciphertext);
    assert.equal(decryptSecret(enc1, keyA), 'super-secret-smtp-pass-9876');
    assert.throws(() => decryptSecret(enc1, keyB), 'Wrong master key must fail GCM authentication');

    // Single-string enc:v1: env encryption + strict inspection
    const envEnc1 = encryptEnvValue('github_pat_secret_123', keyA);
    const envEnc2 = encryptEnvValue('github_pat_secret_123', keyA);
    assert.ok(envEnc1.startsWith('enc:v1:'));
    assert.notEqual(envEnc1, envEnc2);
    assert.equal(decryptEnvValue(envEnc1, keyA), 'github_pat_secret_123');
    assert.throws(() => decryptEnvValue(envEnc1, keyB));

    assert.deepEqual(inspectEncryptedEnvVar('', keyA, { strict: true }), { status: 'missing', value: '' });
    assert.deepEqual(inspectEncryptedEnvVar('plaintext_pat_123', keyA, { strict: true }), { status: 'plaintext_rejected', value: '' });
    assert.deepEqual(inspectEncryptedEnvVar('plaintext_pat_123', keyA, { strict: false }), { status: 'ok', value: 'plaintext_pat_123' });
    assert.deepEqual(inspectEncryptedEnvVar(envEnc1, keyA, { strict: true }), { status: 'ok', value: 'github_pat_secret_123' });
    assert.deepEqual(inspectEncryptedEnvVar(envEnc1, keyB, { strict: true }), { status: 'decrypt_failed', value: '' });
    assert.deepEqual(inspectEncryptedEnvVar(envEnc1, '', { strict: true }), { status: 'decrypt_failed', value: '' });

    // Web Crypto API byte-for-byte interop (matches /setup client-side encryptor)
    const subtle = globalThis.crypto.subtle;
    const textEnc = new TextEncoder();
    const ikm = await subtle.importKey('raw', textEnc.encode(keyA), 'HKDF', false, ['deriveKey']);
    const aesKey = await subtle.deriveKey(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: textEnc.encode('troop402-secrets-vault-v1'),
        info: textEnc.encode('aes-256-gcm-key'),
      },
      ikm,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt'],
    );
    const webIv = globalThis.crypto.getRandomValues(new Uint8Array(12));
    const webCtTag = new Uint8Array(await subtle.encrypt(
      { name: 'AES-GCM', iv: webIv },
      aesKey,
      textEnc.encode('smtp-browser-secret-402'),
    ));
    const webPacked = Buffer.concat([Buffer.from(webIv), Buffer.from(webCtTag)]);
    const browserEncStr = `enc:v1:${webPacked.toString('base64')}`;
    assert.equal(decryptEnvValue(browserEncStr, keyA), 'smtp-browser-secret-402');

    // Owner email masking
    assert.equal(maskEmail('jason@troop402.org'), 'j***n@troop402.org');
    assert.equal(maskEmail('ab@example.com'), 'a***@example.com');
    assert.equal(maskEmail('not-an-email'), '');

    const memStore = createStorage({ dataDir: '', githubRepo: '', githubToken: '' });
    const mockEnv = { APP_SECRETS_MASTER_KEY: keyA };
    const vault = createSecretsVault(memStore, mockEnv);

    await vault.saveSecrets({ smtpPass: 'my-gmail-app-password' }, { actor: { displayName: 'Tester' } });
    const pubStatus = await vault.getPublicStatus();
    assert.equal(pubStatus.masterKeyConfigured, true);
    assert.equal(pubStatus.secrets.smtpPass.stored, true);
    assert.equal(pubStatus.secrets.smtpPass.hint, '••••word');
    assert.ok(!JSON.stringify(pubStatus).includes('my-gmail-app-password'), 'Public status must never leak plaintext secret');

    const dec = await vault.getAllDecryptedSecrets();
    assert.equal(dec.secrets.smtpPass, 'my-gmail-app-password');
    assert.deepEqual(dec.decryptErrors, []);
  });

  it('enforces 2-phase /setup gate (strict enc:v1:, partial progress, inline OWNER_EMAIL verify, and setup lock)', async () => {
    const http = await import('node:http');
    const { generateMasterKey, encryptEnvValue } = await import('../secrets-vault.js');
    const {
      app,
      storage,
      notifier,
      secretsVault,
      resetAppSettingsCache,
      resetAuthRateLimits,
    } = await import('../server.js');

    const origEnv = {
      FORCE_SETUP_MODE: process.env.FORCE_SETUP_MODE,
      APP_SECRETS_MASTER_KEY: process.env.APP_SECRETS_MASTER_KEY,
      OWNER_EMAIL: process.env.OWNER_EMAIL,
      RESEND_API_KEY: process.env.RESEND_API_KEY,
      SMTP_HOST: process.env.SMTP_HOST,
      SMTP_PASS: process.env.SMTP_PASS,
      GMAIL_USER: process.env.GMAIL_USER,
      GMAIL_APP_PASSWORD: process.env.GMAIL_APP_PASSWORD,
      DATA_DIR: process.env.DATA_DIR,
      GITHUB_DATA_REPO: process.env.GITHUB_DATA_REPO,
      GITHUB_DATA_TOKEN: process.env.GITHUB_DATA_TOKEN,
      TWH_TROOP_URL: process.env.TWH_TROOP_URL,
      TWH_USERNAME: process.env.TWH_USERNAME,
      TWH_PASSWORD: process.env.TWH_PASSWORD,
    };
    const origReadJson = storage.readJson;
    const origWriteJson = storage.writeJson;
    const origAppendAudit = storage.appendAuditEntry;
    const origSendEmail = notifier.sendEmail;
    const origVerifyConn = notifier.verifyConnection;
    const memJson = new Map();
    const auditLogs = [];
    const sentEmails = [];

    storage.readJson = async (p) => (memJson.has(p) ? memJson.get(p) : null);
    storage.writeJson = async (p, v) => {
      memJson.set(p, JSON.parse(JSON.stringify(v)));
      return { ok: true };
    };
    storage.appendAuditEntry = async (evId, entry) => {
      auditLogs.push({ evId, ...entry });
      return { ok: true, entry };
    };
    notifier.sendEmail = async (opts) => {
      sentEmails.push(opts);
      return { delivered: true, provider: 'resend', recipients: [opts.to] };
    };
    notifier.verifyConnection = async () => ({ ok: true, provider: 'resend', message: 'Connected to Resend HTTPS API.' });

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      process.env.FORCE_SETUP_MODE = 'true';
      delete process.env.APP_SECRETS_MASTER_KEY;
      delete process.env.OWNER_EMAIL;
      delete process.env.RESEND_API_KEY;
      delete process.env.SMTP_HOST;
      delete process.env.SMTP_PASS;
      delete process.env.GMAIL_USER;
      delete process.env.GMAIL_APP_PASSWORD;
      delete process.env.DATA_DIR;
      delete process.env.GITHUB_DATA_REPO;
      delete process.env.GITHUB_DATA_TOKEN;
      delete process.env.TWH_TROOP_URL;
      delete process.env.TWH_USERNAME;
      delete process.env.TWH_PASSWORD;
      resetAppSettingsCache();
      resetAuthRateLimits();

      // 1. All Phase 1 vars missing -> / redirects to /setup, /api/events 503 phase1_env, /healthz 200, /setup 200
      assert.equal((await fetch(`${baseUrl}/healthz`)).status, 200);
      assert.equal((await fetch(`${baseUrl}/setup`)).status, 200);

      const rootRedir = await fetch(`${baseUrl}/`, { redirect: 'manual' });
      assert.equal(rootRedir.status, 302);
      assert.equal(rootRedir.headers.get('location'), '/setup');

      const apiBlocked = await fetch(`${baseUrl}/api/events`);
      assert.equal(apiBlocked.status, 503);
      const apiBlockedJson = await apiBlocked.json();
      assert.equal(apiBlockedJson.setupRequired, true);
      assert.equal(apiBlockedJson.stage, 'phase1_env');

      const emailTestPhase1 = await fetch(`${baseUrl}/api/setup/email/test`, { method: 'POST' });
      assert.equal(emailTestPhase1.status, 400);

      const genRes = await fetch(`${baseUrl}/api/setup/generate-key`);
      assert.equal(genRes.status, 200);
      const { key: generatedKey } = await genRes.json();
      assert.equal(generatedKey.length, 64);

      // 2. Partial progress: only Master Key set -> masterKey.ok === true, other 3 false
      process.env.APP_SECRETS_MASTER_KEY = generatedKey;
      const partialRes = await fetch(`${baseUrl}/api/setup/status`);
      assert.equal(partialRes.status, 200);
      const partialJson = await partialRes.json();
      assert.equal(partialJson.stage, 'phase1_env');
      assert.equal(partialJson.phase1Ready, false);
      assert.equal(partialJson.checks.masterKey.ok, true);
      assert.equal(partialJson.checks.ownerEmail.ok, false);
      assert.equal(partialJson.checks.email.ok, false);
      assert.equal(partialJson.checks.storage.ok, false);

      // 3. Plaintext RESEND_API_KEY and plaintext GITHUB_DATA_TOKEN are strictly rejected
      process.env.OWNER_EMAIL = 'owner@troop402.test';
      process.env.RESEND_API_KEY = 're_plaintext_rejected';
      process.env.GITHUB_DATA_REPO = 'troop402/troop-api-data';
      process.env.GITHUB_DATA_TOKEN = 'github_pat_plaintext_rejected';

      const plainStatus = await (await fetch(`${baseUrl}/api/setup/status`)).json();
      assert.equal(plainStatus.phase1Ready, false);
      assert.equal(plainStatus.checks.ownerEmail.ok, true);
      assert.equal(plainStatus.checks.ownerEmail.maskedEmail, 'o***r@troop402.test');
      assert.equal(plainStatus.checks.email.ok, false);
      assert.equal(plainStatus.checks.email.status, 'plaintext_rejected');
      assert.equal(plainStatus.checks.storage.ok, false);
      assert.equal(plainStatus.checks.storage.status, 'plaintext_rejected');

      // Wrong-key enc:v1:... fails decrypt check
      const otherKey = generateMasterKey();
      process.env.GITHUB_DATA_TOKEN = encryptEnvValue('github_pat_real', otherKey);
      const wrongKeyStatus = await (await fetch(`${baseUrl}/api/setup/status`)).json();
      assert.equal(wrongKeyStatus.checks.storage.status, 'decrypt_failed');

      // 4. Encrypt via /api/setup/encrypt-env using server key -> Phase 2 unlocks!
      const encEmailRes = await fetch(`${baseUrl}/api/setup/encrypt-env`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ value: 're_valid_api_key', useServerKey: true }),
      });
      assert.equal(encEmailRes.status, 200);
      const { encrypted: encResend } = await encEmailRes.json();
      assert.ok(encResend.startsWith('enc:v1:'));

      const encGhRes = await fetch(`${baseUrl}/api/setup/encrypt-env`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ value: 'github_pat_valid', useServerKey: true }),
      });
      assert.equal(encGhRes.status, 200);
      const { encrypted: encGhToken } = await encGhRes.json();

      process.env.RESEND_API_KEY = encResend;
      process.env.GITHUB_DATA_TOKEN = encGhToken;
      resetAppSettingsCache();

      // Plaintext TWH_* env vars must NOT satisfy twhConfigured or prefill /api/setup/status
      process.env.TWH_TROOP_URL = 'https://www.troopwebhost.org/IgnoredEnv/';
      process.env.TWH_USERNAME = 'ignored_env_user';
      process.env.TWH_PASSWORD = 'ignored_env_plaintext_password';
      resetAppSettingsCache();

      const phase2Status = await (await fetch(`${baseUrl}/api/setup/status`)).json();
      assert.equal(phase2Status.phase1Ready, true);
      assert.equal(phase2Status.stage, 'phase2_verify_and_config');
      assert.equal(phase2Status.ownerVerified, false);
      assert.equal(phase2Status.twhConfigured, false);
      assert.equal(phase2Status.twhPasswordStored, false);
      assert.equal(phase2Status.defaults.twhTroopUrl, '');

      // TWH test & save blocked (401) before OWNER_EMAIL verified
      const unauthTwhTest = await fetch(`${baseUrl}/api/setup/twh/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ twhTroopUrl: 'https://www.troopwebhost.org/Troop402lafayette/', twhUsername: 'u', twhPassword: 'p' }),
      });
      assert.equal(unauthTwhTest.status, 401);

      const unauthTwh = await fetch(`${baseUrl}/api/setup/twh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ twhTroopUrl: 'https://www.troopwebhost.org/Troop402lafayette/', twhUsername: 'u', twhPassword: 'p', skipTest: true }),
      });
      assert.equal(unauthTwh.status, 401);

      // 5. Phase 2.1: Test Email Connection succeeds/fails cleanly; mismatched email rejected (403); OWNER_EMAIL verifies
      const emailTestOk = await fetch(`${baseUrl}/api/setup/email/test`, { method: 'POST' });
      assert.equal(emailTestOk.status, 200);
      assert.equal((await emailTestOk.json()).ok, true);

      notifier.verifyConnection = async () => ({ ok: false, provider: 'smtp', error: 'Connection timeout' });
      const emailTestFail = await fetch(`${baseUrl}/api/setup/email/test`, { method: 'POST' });
      assert.equal(emailTestFail.status, 400);
      assert.equal((await emailTestFail.json()).ok, false);
      notifier.verifyConnection = async () => ({ ok: true, provider: 'resend', message: 'Connected' });

      const mismatchStart = await fetch(`${baseUrl}/api/setup/owner-email/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'not-owner@troop402.test' }),
      });
      assert.equal(mismatchStart.status, 403);

      const ownerStart = await fetch(`${baseUrl}/api/setup/owner-email/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'owner@troop402.test' }),
      });
      assert.equal(ownerStart.status, 200);
      assert.equal(sentEmails.length, 1);
      const ownerCode = sentEmails[0].text.match(/\b(\d{6})\b/)[1];

      const ownerVerify = await fetch(`${baseUrl}/api/setup/owner-email/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'owner@troop402.test', code: ownerCode }),
      });
      assert.equal(ownerVerify.status, 200);
      const ownerVerifyJson = await ownerVerify.json();
      assert.equal(ownerVerifyJson.ownerVerified, true);
      assert.equal(ownerVerifyJson.user.authMethod, 'owner_email');
      assert.equal(ownerVerifyJson.user.capabilities.canAdmin, true);
      const ownerCookies = ownerVerify.headers.getSetCookie ? ownerVerify.headers.getSetCookie() : [ownerVerify.headers.get('set-cookie')];
      const ownerCookieHeader = ownerCookies.map((c) => c.split(';')[0]).join('; ');
      assert.ok(ownerCookieHeader.includes('twh_session='));

      // 6. TWH test-only validation (missing fields -> 400), save-still-succeeds when test fails, then complete -> Admin Settings
      const missingTwhTest = await fetch(`${baseUrl}/api/setup/twh/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: ownerCookieHeader },
        body: JSON.stringify({ twhTroopUrl: 'https://www.troopwebhost.org/Troop402lafayette/' }),
      });
      assert.equal(missingTwhTest.status, 400);

      const twhSaveWithFailingTest = await fetch(`${baseUrl}/api/setup/twh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: ownerCookieHeader },
        body: JSON.stringify({
          twhTroopUrl: 'http://127.0.0.1:9/twh/',
          twhUsername: 'serviceuser',
          twhPassword: 'service-twh-password',
        }),
      });
      assert.equal(twhSaveWithFailingTest.status, 200);
      const twhSaveFailJson = await twhSaveWithFailingTest.json();
      assert.equal(twhSaveFailJson.saved, true);
      assert.equal(twhSaveFailJson.connected, false);
      assert.equal(twhSaveFailJson.twhConfigured, true);
      assert.ok(typeof twhSaveFailJson.testError === 'string' && twhSaveFailJson.testError.length > 0);

      const twhRes = await fetch(`${baseUrl}/api/setup/twh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: ownerCookieHeader },
        body: JSON.stringify({
          twhTroopUrl: 'https://www.troopwebhost.org/Troop402lafayette/',
          twhUsername: 'serviceuser',
          twhPassword: 'service-twh-password',
          skipTest: true,
        }),
      });
      assert.equal(twhRes.status, 200);

      const completeRes = await fetch(`${baseUrl}/api/setup/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: ownerCookieHeader },
        body: '{}',
      });
      assert.equal(completeRes.status, 200);
      const completeJson = await completeRes.json();
      assert.equal(completeJson.redirectTo, '/admin.html?tab=settings&welcome=1');

      const lockedSetupPage = await fetch(`${baseUrl}/setup`, { redirect: 'manual' });
      assert.equal(lockedSetupPage.status, 302);
      const lockedComplete = await fetch(`${baseUrl}/api/setup/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: ownerCookieHeader },
        body: '{}',
      });
      assert.equal(lockedComplete.status, 403);
      const lockedEncrypt = await fetch(`${baseUrl}/api/setup/encrypt-env`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ value: 'secret', useServerKey: true }),
      });
      assert.equal(lockedEncrypt.status, 403);
      const lockedEmailTest = await fetch(`${baseUrl}/api/setup/email/test`, { method: 'POST' });
      assert.equal(lockedEmailTest.status, 403);

      const removedAdminLogin = await fetch(`${baseUrl}/api/auth/login/admin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'pw' }),
      });
      assert.equal(removedAdminLogin.status, 404);
      assert.ok(secretsVault);
    } finally {
      storage.readJson = origReadJson;
      storage.writeJson = origWriteJson;
      storage.appendAuditEntry = origAppendAudit;
      notifier.sendEmail = origSendEmail;
      notifier.verifyConnection = origVerifyConn;
      for (const [k, v] of Object.entries(origEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      resetAppSettingsCache();
      resetAuthRateLimits();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('supports 6-digit Email Code login (Email & Email #2), shared-email picker proof enforcement, disabled phone login, and encrypted Admin secret redaction', async () => {
    const http = await import('node:http');
    const {
      app,
      storage,
      notifier,
      cache,
      createSignedToken,
      computeSecurityMaps,
      resetAppSettingsCache,
      resetAuthRateLimits,
    } = await import('../server.js');

    const { encryptEnvValue } = await import('../secrets-vault.js');
    const origEnvResend = process.env.RESEND_API_KEY;
    const origEnvOwner = process.env.OWNER_EMAIL;
    const origGetCache = storage.getCache;
    const origReadJson = storage.readJson;
    const origWriteJson = storage.writeJson;
    const origAppendAudit = storage.appendAuditEntry;
    const origSendEmail = notifier.sendEmail;
    const prevRosterSummary = cache.rosterSummary;
    const prevRosterBuffer = cache.rosterBuffer;
    const prevRosterTs = cache.rosterTimestamp;
    cache.rosterSummary = null;
    cache.rosterBuffer = null;
    cache.rosterTimestamp = 0;

    const memJson = new Map();
    const auditLogs = [];
    const sentEmails = [];

    const mockRosterCsv = [
      'Name,Adult,Patrol,Email,"Email #2","Cell Phone"',
      '"Simone, Jason",Y,,jason@troop402.test,family@troop402.test,925-555-1001',
      '"Simone, Elianna",N,Eagles,family@troop402.test,,925-555-1002',
      '"McGuire, Kim",Y,,kim@troop402.test,,925-555-2001',
    ].join('\n');
    const mock45973Csv = [
      '"User Name","User ID",Role,"Role Description"',
      '"Simone, Jason",jsimone,Adult,"Adult"',
      '"Simone, Jason",jsimone,"Event Planner","Coordinator"',
      '"Simone, Elianna",esimone,Scout,"Scout"',
      '"McGuire, Kim",kmcguire,"Site Administrator","Admin"',
    ].join('\n');
    const mock46073Csv = [
      '"Authorized Task","Task Description",Role,"Role Description"',
      '"Maintain Events","","Event Planner","Coordinator"',
      '"Sign Myself Up For Events","",Adult,"Adult"',
    ].join('\n');

    // Verify computeSecurityMaps indexes Email and Email #2 directly
    const mockMembersByName = new Map([
      ['simone, jason', { name: 'Simone, Jason', isAdult: true, email: 'jason@troop402.test', email2: 'family@troop402.test' }],
      ['simone, elianna', { name: 'Simone, Elianna', isAdult: false, email: 'family@troop402.test', email2: '' }],
    ]);
    const secCheck = computeSecurityMaps(mock45973Csv, mock46073Csv, mockMembersByName);
    assert.equal(secCheck.usersByEmail.get('jason@troop402.test')?.length, 1);
    assert.equal(secCheck.usersByEmail.get('family@troop402.test')?.length, 2);

    storage.getCache = async (key) => (key === 'roster-bundle' ? {
      cachedAt: new Date().toISOString(),
      rosterCsv: mockRosterCsv,
      userPerm45973Csv: mock45973Csv,
      taskRole46073Csv: mock46073Csv,
    } : null);
    storage.readJson = async (p) => (memJson.has(p) ? memJson.get(p) : null);
    storage.writeJson = async (p, v) => {
      memJson.set(p, JSON.parse(JSON.stringify(v)));
      return { ok: true };
    };
    storage.appendAuditEntry = async (evId, entry) => {
      auditLogs.push({ evId, ...entry });
      return { ok: true, entry };
    };
    notifier.sendEmail = async (opts) => {
      sentEmails.push(opts);
      return { delivered: true, provider: 'resend', recipients: [opts.to] };
    };
    notifier.verifyConnection = async () => ({ ok: true, provider: 'resend', message: 'Connected to Resend HTTPS API.' });
    process.env.RESEND_API_KEY = encryptEnvValue('re_test_email_login_key', process.env.APP_SECRETS_MASTER_KEY);
    resetAppSettingsCache();
    resetAuthRateLimits();

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // 1. Phone login disabled by default (403), auth config advertises email + twh (no hasBootstrapAdmin)
      const cfgRes = await fetch(`${baseUrl}/api/auth/config`);
      assert.equal(cfgRes.status, 200);
      const cfgJson = await cfgRes.json();
      assert.equal(cfgJson.enableEmailLogin, true);
      assert.equal(cfgJson.enablePhoneLogin, false);
      assert.equal(cfgJson.hasBootstrapAdmin, undefined);

      const phoneBlocked = await fetch(`${baseUrl}/api/auth/login/phone/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: '925-555-1001' }),
      });
      assert.equal(phoneBlocked.status, 403);

      // 2. Unknown email -> clear 404 without sending email
      const unknownRes = await fetch(`${baseUrl}/api/auth/login/email/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'nobody@troop402.test' }),
      });
      assert.equal(unknownRes.status, 404);
      assert.equal(sentEmails.length, 0);

      // 3. Single-account email flow: start -> wrong code rejected -> valid code succeeds -> replay rejected
      const startSingle = await fetch(`${baseUrl}/api/auth/login/email/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'kim@troop402.test' }),
      });
      assert.equal(startSingle.status, 200);
      assert.equal(sentEmails.length, 1);
      assert.match(sentEmails[0].subject, /^Security Code: \d{6}$/);
      assert.equal(sentEmails[0].threadKey, 'login');
      const singleCode = sentEmails[0].text.match(/\b(\d{6})\b/)[1];
      assert.ok(sentEmails[0].text.includes('Troop 402 API') && sentEmails[0].text.includes('OTP') && !sentEmails[0].text.includes('Carpool'));
      assert.ok(sentEmails[0].html.includes(`>${singleCode}<`), 'OTP code must render as one contiguous 6-digit block');
      assert.ok(sentEmails[0].html.includes('Troop 402 API') && sentEmails[0].html.includes('OTP') && !sentEmails[0].html.includes('Carpool'));

      const wrongCodeRes = await fetch(`${baseUrl}/api/auth/login/email/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'kim@troop402.test', code: '000000' }),
      });
      assert.equal(wrongCodeRes.status, 401);

      const validVerify = await fetch(`${baseUrl}/api/auth/login/email/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'kim@troop402.test', code: singleCode }),
      });
      assert.equal(validVerify.status, 200);
      const validVerifyJson = await validVerify.json();
      assert.equal(validVerifyJson.status, 'authenticated');
      assert.equal(validVerifyJson.user.userId, 'kmcguire');
      const setCookieStr = (validVerify.headers.getSetCookie ? validVerify.headers.getSetCookie().join('; ') : validVerify.headers.get('set-cookie')) || '';
      assert.ok(setCookieStr.includes('twh_session='));

      // Replay must fail
      const replayRes = await fetch(`${baseUrl}/api/auth/login/email/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'kim@troop402.test', code: singleCode }),
      });
      assert.equal(replayRes.status, 401);

      // 4. Shared email (via Email #2 + Scout Email) returns disambiguate + verified twh_email_pick proof
      const startShared = await fetch(`${baseUrl}/api/auth/login/email/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'family@troop402.test' }),
      });
      assert.equal(startShared.status, 200);
      const sharedCode = sentEmails[sentEmails.length - 1].text.match(/\b(\d{6})\b/)[1];

      // /select without proof cookie must return 401
      const noProofSelect = await fetch(`${baseUrl}/api/auth/login/email/select`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: 'jsimone' }),
      });
      assert.equal(noProofSelect.status, 401);

      const verifyShared = await fetch(`${baseUrl}/api/auth/login/email/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'family@troop402.test', code: sharedCode }),
      });
      assert.equal(verifyShared.status, 200);
      const sharedJson = await verifyShared.json();
      assert.equal(sharedJson.status, 'disambiguate');
      assert.equal(sharedJson.matches.length, 2);
      const pickCookies = verifyShared.headers.getSetCookie ? verifyShared.headers.getSetCookie() : [verifyShared.headers.get('set-cookie')];
      const pickCookieHeader = pickCookies.map((c) => c.split(';')[0]).join('; ');

      // Selecting an account NOT linked to verified email fails with 403
      const hijackSelect = await fetch(`${baseUrl}/api/auth/login/email/select`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: pickCookieHeader },
        body: JSON.stringify({ userId: 'kmcguire' }),
      });
      assert.equal(hijackSelect.status, 403);

      // Selecting legitimate account succeeds and issues twh_session
      const goodSelect = await fetch(`${baseUrl}/api/auth/login/email/select`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: pickCookieHeader },
        body: JSON.stringify({ userId: 'esimone' }),
      });
      assert.equal(goodSelect.status, 200);
      const goodSelectJson = await goodSelect.json();
      assert.equal(goodSelectJson.user.userId, 'esimone');
      const finalCookies = (goodSelect.headers.getSetCookie ? goodSelect.headers.getSetCookie().join('; ') : goodSelect.headers.get('set-cookie')) || '';
      assert.ok(finalCookies.includes('twh_session='), 'Selection must set twh_session cookie');

      // 5. Saving encrypted SMTP secret via Admin Settings updates notifier & redacts audit log
      const adminCookie = `twh_session=${encodeURIComponent(createSignedToken({
        userId: 'kmcguire',
        name: 'McGuire, Kim',
        authMethod: 'demo',
        capabilities: { canView: true, canDrive: true, canCoordinate: true, canAdmin: true },
      }))}`;
      const secretPost = await fetch(`${baseUrl}/api/admin/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          settings: {
            emailProvider: 'smtp',
            smtpHost: 'smtp.example.com',
            smtpPort: 587,
            smtpSecure: 'false',
            smtpUser: 'troop@example.com',
            carpoolExcludeLocations: 'CABIN, ANNEX',
            carpoolExcludeEventTypes: 'Information Only, Holiday, Banquet',
            enablePhoneLogin: true,
          },
          secrets: {
            smtpPass: 'super-secret-smtp-value-9999',
          },
        }),
      });
      assert.equal(secretPost.status, 200);
      const secretPostJson = await secretPost.json();
      assert.equal(secretPostJson.emailStatus.provider, 'smtp');
      assert.equal(secretPostJson.secretsStatus.secrets.smtpPass.stored, true);
      assert.equal(secretPostJson.settings.carpoolExcludeLocations, 'CABIN, ANNEX');
      assert.equal(secretPostJson.settings.carpoolExcludeEventTypes, 'Information Only, Holiday, Banquet');
      assert.equal(secretPostJson.settings.enablePhoneLogin, true);
      assert.ok(!JSON.stringify(secretPostJson).includes('super-secret-smtp-value-9999'));
      assert.ok(!JSON.stringify(auditLogs).includes('super-secret-smtp-value-9999'), 'Audit logs must never include plaintext secrets');
      const secAudit = auditLogs.find((a) => a.action === 'app_secrets_update');
      assert.ok(secAudit && secAudit.updatedSecrets.includes('smtpPass'));

      // Enabling phone login in Admin Settings unlocks phone login API
      const phoneAllowed = await fetch(`${baseUrl}/api/auth/login/phone/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: '925-555-1001' }),
      });
      assert.equal(phoneAllowed.status, 200);

      // 6. OWNER_EMAIL signs in as Site Admin via 6-digit email code even when NOT on TWH roster
      process.env.OWNER_EMAIL = 'recovery-owner@troop402.test';
      const ownerStart = await fetch(`${baseUrl}/api/auth/login/email/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'recovery-owner@troop402.test' }),
      });
      assert.equal(ownerStart.status, 200);
      const ownerLoginCode = sentEmails[sentEmails.length - 1].text.match(/\b(\d{6})\b/)[1];
      const ownerVerify = await fetch(`${baseUrl}/api/auth/login/email/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'recovery-owner@troop402.test', code: ownerLoginCode }),
      });
      assert.equal(ownerVerify.status, 200);
      const ownerVerifyJson = await ownerVerify.json();
      assert.equal(ownerVerifyJson.status, 'authenticated');
      assert.equal(ownerVerifyJson.user.authMethod, 'owner_email');
      assert.equal(ownerVerifyJson.user.capabilities.canAdmin, true);
    } finally {
      storage.getCache = origGetCache;
      storage.readJson = origReadJson;
      storage.writeJson = origWriteJson;
      storage.appendAuditEntry = origAppendAudit;
      notifier.sendEmail = origSendEmail;
      cache.rosterSummary = prevRosterSummary;
      cache.rosterBuffer = prevRosterBuffer;
      cache.rosterTimestamp = prevRosterTs;
      if (origEnvResend === undefined) delete process.env.RESEND_API_KEY;
      else process.env.RESEND_API_KEY = origEnvResend;
      if (origEnvOwner === undefined) delete process.env.OWNER_EMAIL;
      else process.env.OWNER_EMAIL = origEnvOwner;
      resetAppSettingsCache();
      resetAuthRateLimits();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('serves owl emoji favicon, PWA manifest, and icons without auth redirects and enforces single-column Admin Settings tooltips', async () => {
    const publicDir = path.join(__dirname, '..', 'public');
    const htmlPages = [
      'index.html',
      'login.html',
      'setup.html',
      'admin.html',
      'driver.html',
      'carpool.html',
      'coordinator.html',
      'manager.html',
      'style-guide.html',
    ];
    for (const file of htmlPages) {
      const html = fs.readFileSync(path.join(publicDir, file), 'utf8');
      assert.ok(html.includes('/favicon.svg'), `${file} must include /favicon.svg`);
      assert.ok(html.includes('/icons/apple-touch-icon.png'), `${file} must include /icons/apple-touch-icon.png`);
      assert.ok(html.includes('/manifest.webmanifest'), `${file} must include /manifest.webmanifest`);
    }

    const adminHtml = fs.readFileSync(path.join(publicDir, 'admin.html'), 'utf8');
    assert.ok(adminHtml.includes("Why can't I change these?"), 'admin.html must pluralize read-only explainer link');
    assert.ok(!adminHtml.includes('Why? ↗'), 'admin.html must not repeat per-card Why links');
    assert.ok(!adminHtml.includes('resetSettingsBtn'), 'admin.html must not render resetSettingsBtn');
    assert.ok(!adminHtml.includes('admin-settings-grid'), 'admin.html settings sections must stack one setting per line');
    assert.ok(adminHtml.includes('t402-info-btn') && adminHtml.includes('t402-tooltip'), 'admin.html settings must render (i) info tooltips');
    assert.ok(adminHtml.includes('devConfigLocalBanner') && adminHtml.includes('storageDevConfigNotice') && adminHtml.includes('configLocalOnly'), 'admin.html must surface local-only config isolation notices in dev');
    assert.ok(!adminHtml.includes('tab-notifications'), 'admin.html must remove standalone Notifications tab');
    assert.ok(!adminHtml.includes('clearTwhPassword') && !adminHtml.includes('clearResendApiKey') && !adminHtml.includes('clearSmtpPass'), 'admin.html must remove Clear stored secret checkboxes');
    assert.ok(adminHtml.includes('settingPastEventGraceDays'), 'admin.html must configure grace period in days');
    assert.ok(adminHtml.includes('refreshAllCachesBtn'), 'admin.html must provide Clear & Refresh All Caches control');
    assert.ok(adminHtml.includes('id="testAdminEmailConnBtn"') && adminHtml.includes('adminEmailSmtpFields'), 'admin.html must include Test Email Connection and provider-grouped Email/SMTP fields');
    assert.ok(adminHtml.includes('❌ No Carpool'), 'admin.html must use ❌ No Carpool');
    assert.ok(!adminHtml.includes('🎨 Style Guide'), 'admin.html hero must omit redundant Style Guide button');
    assert.ok(adminHtml.indexOf('admin-settings-section" data-settings-section="advanced"') > 0 && adminHtml.indexOf('id="hostEnvReadOnlyBox"') > adminHtml.indexOf('data-settings-section="advanced"'), 'admin.html must place hostEnvReadOnlyBox at bottom of Settings');
    const authJs = fs.readFileSync(path.join(publicDir, 'shared', 'auth.js'), 'utf8');
    assert.ok(authJs.includes('🦉 <span>Troop 402</span>') && !authJs.includes('t402-brand-suffix'), 'auth.js header brand must be 🦉 Troop 402');
    for (const f of ['index.html', 'coordinator.html', 'manager.html', 'style-guide.html']) {
      const content = fs.readFileSync(path.join(publicDir, f), 'utf8');
      assert.ok(content.includes('❌ No Carpool'), `${f} must use ❌ No Carpool`);
    }
    const setupHtml = fs.readFileSync(path.join(publicDir, 'setup.html'), 'utf8');
    assert.ok(setupHtml.includes('id="testSetupEmailBtn"'), 'setup.html must provide Test Email Connection button');
    const dockerfile = fs.readFileSync(path.join(__dirname, '..', 'Dockerfile'), 'utf8');
    assert.ok(dockerfile.includes('ENV NODE_ENV=production') && dockerfile.includes('EXPOSE 8080'));
    assert.ok(fs.existsSync(path.join(__dirname, '..', '.dockerignore')));
    for (const sec of ['general', 'auth', 'twh', 'email', 'advanced']) {
      assert.ok(adminHtml.includes(`data-save-section="${sec}"`), `admin.html missing save button for section "${sec}"`);
    }

    const { app } = await import('../server.js');
    const origForceSetup = process.env.FORCE_SETUP_MODE;
    const server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const publicPwaPaths = [
        '/favicon.svg',
        '/favicon.ico',
        '/apple-touch-icon.png',
        '/manifest.webmanifest',
        '/icons/favicon-32x32.png',
        '/icons/icon-192.png',
        '/icons/icon-512.png',
        '/icons/icon-maskable-192.png',
        '/icons/icon-maskable-512.png',
        '/icons/apple-touch-icon.png',
      ];
      for (const assetPath of publicPwaPaths) {
        const res = await fetch(`${baseUrl}${assetPath}`, { redirect: 'manual' });
        assert.equal(res.status, 200, `${assetPath} must return 200 without auth redirect`);
      }

      process.env.FORCE_SETUP_MODE = 'true';
      for (const assetPath of ['/favicon.svg', '/manifest.webmanifest', '/icons/apple-touch-icon.png']) {
        const setupRes = await fetch(`${baseUrl}${assetPath}`, { redirect: 'manual' });
        assert.equal(setupRes.status, 200, `${assetPath} must return 200 during setup mode`);
      }

      const manifestRes = await fetch(`${baseUrl}/manifest.webmanifest`, { redirect: 'manual' });
      assert.match(manifestRes.headers.get('content-type') || '', /application\/manifest\+json/i);
      const manifest = await manifestRes.json();
      assert.equal(manifest.id, '/');
      assert.equal(manifest.display, 'standalone');
      assert.ok(Array.isArray(manifest.icons) && manifest.icons.some((i) => i.purpose === 'any'));
      assert.ok(manifest.icons.some((i) => i.purpose === 'maskable'));
    } finally {
      if (origForceSetup === undefined) delete process.env.FORCE_SETUP_MODE;
      else process.env.FORCE_SETUP_MODE = origForceSetup;
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('computes accurate roster KPI/missing contacts, exposes safe SMTP envDefaults, prunes via cache.events, and clears caches on demand', async () => {
    const { createNotifier } = await import('../notifications.js');
    const secretVal = 'secret-gmail-app-password-xyz';
    const testNotifier = createNotifier({
      GMAIL_USER: 'troop402@gmail.com',
      GMAIL_APP_PASSWORD: secretVal,
      EMAIL_FROM: 'Troop 402 <troop402@gmail.com>',
      NOTIFY_COORDINATOR_EMAILS: 'coord1@example.com, coord2@example.com',
    });
    const st = testNotifier.getStatus();
    assert.equal(st.provider, 'smtp');
    assert.equal(st.smtpHost, 'smtp.gmail.com');
    assert.equal(st.smtpPort, 465);
    assert.equal(st.smtpUser, 'troop402@gmail.com');
    assert.equal(st.envDefaults.smtpHost, 'smtp.gmail.com');
    assert.equal(st.envDefaults.smtpPort, 465);
    assert.equal(st.envDefaults.smtpSecure, 'true');
    assert.equal(st.envDefaults.smtpUser, 'troop402@gmail.com');
    assert.equal(st.envDefaults.hasEnvSmtpPass, true);
    assert.equal(st.envDefaults.envSmtpPassVar, 'GMAIL_APP_PASSWORD');
    assert.ok(!JSON.stringify(st).includes(secretVal), 'notifier.getStatus() must never expose secret passwords');

    const {
      app,
      storage,
      notifier,
      cache,
      cachedEventForms,
      createSignedToken,
    } = await import('../server.js');

    const origGetCache = storage.getCache;
    const origReadJson = storage.readJson;
    const origWriteJson = storage.writeJson;
    const origAppendAudit = storage.appendAuditEntry;
    const origVerifyConn = notifier.verifyConnection;
    const prevRosterSummary = cache.rosterSummary;
    const prevRosterBuffer = cache.rosterBuffer;
    const prevRosterTs = cache.rosterTimestamp;
    const prevEvents = cache.events;
    const prevEventsTs = cache.eventsTimestamp;
    const prevTraining = cache.adultTrainingMap;
    const prevTrainingTs = cache.adultTrainingTimestamp;

    const savedFiles = new Map();
    savedFiles.set('events/event-settings.json', {
      9001: { carpoolEnabled: false, updatedAt: '2026-01-01T00:00:00Z' }, // past / not in upcoming cache.events
      1985: { carpoolEnabled: true, updatedAt: '2026-12-01T00:00:00Z' }, // present in upcoming cache.events
    });

    const rosterCsv = [
      '"Name","Adult","Cell Phone","Email","Patrol","Leadership"',
      '"McGuire, Kim","Y","925-555-1111","kim@example.com","","Scoutmaster"',
      '"Driver, Dan","Y","925-555-2222","","","",""', // missing email
      '"Scout, NoPhone","N","","scout@example.com","Owls",""', // missing phone
      '"Scout, Complete","N","925-555-3333","complete@example.com","Owls","PL"',
    ].join('\n');
    const perm45973 = [
      '"User Name","User ID","Role","Role Description"',
      '"McGuire, Kim","kmcguire","Site Administrator","Admin"',
      '"Driver, Dan","ddriver","Adult","Adult"',
    ].join('\n');
    const task46073 = [
      '"Authorized Task","Task Description","Role","Role Description"',
      '"Sign Myself Up For Events","Sign up","Adult","Adult"',
      '"Unrelated Task XYZ","Irrelevant","Adult","Adult"',
    ].join('\n');

    cache.rosterSummary = null;
    cache.rosterBuffer = null;
    cache.rosterTimestamp = 0;
    cache.events = [{ id: '1985', title: 'Año Nuevo Campout', start: '12/12/2026' }];
    cache.eventsTimestamp = Date.now();
    cache.adultTrainingMap = new Map([['mcguire, kim', { active: true }]]);
    cache.adultTrainingTimestamp = Date.now();
    cache.carpoolByEventId.set('1985', { data: {}, timestamp: Date.now() });
    cachedEventForms.set('1985', { eventId: '1985', fetchedAt: Date.now() });

    storage.getCache = async (key) => (key === 'roster-bundle' ? {
      cachedAt: '2026-12-07T00:00:00Z',
      rosterCsv,
      userPerm45973Csv: perm45973,
      taskRole46073Csv: task46073,
    } : null);
    storage.readJson = async (relPath) => savedFiles.get(relPath) || null;
    storage.writeJson = async (relPath, val) => { savedFiles.set(relPath, val); };
    storage.appendAuditEntry = async () => {};

    const server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const adminCookie = `twh_session=${encodeURIComponent(createSignedToken({
        userId: 'kmcguire',
        name: 'McGuire, Kim',
        authMethod: 'demo',
        capabilities: { canView: true, canDrive: true, canCoordinate: true, canAdmin: true },
      }))}`;

      const ovRes = await fetch(`${baseUrl}/api/admin/overview`, { headers: { Cookie: adminCookie } });
      assert.equal(ovRes.status, 200);
      const ov = await ovRes.json();

      assert.equal(ov.rosterCache.totalMembers, 4);
      assert.equal(ov.rosterCache.adultsCount, 2);
      assert.equal(ov.rosterCache.scoutsCount, 2);
      assert.equal(ov.rosterCache.linkedTwhUsers, 2);
      assert.equal(ov.rosterCache.missingEmail, 1);
      assert.equal(ov.rosterCache.missingPhone, 1);
      assert.deepEqual(ov.rosterCache.roleCounts, { admin: 1, coordinator: 0, driver: 1, viewer: 2 });
      assert.equal(ov.rosterCache.taskSample, undefined, 'taskSample must be removed');
      assert.equal(ov.rosterCache.missingContactMembers.length, 2);
      assert.equal(ov.eventSettings.totalOverrides, 2);
      assert.equal(ov.eventSettings.prunableCount, 1);
      assert.ok(ov.caches && ov.caches.warmedFormsCount >= 1);

      const pruneRes = await fetch(`${baseUrl}/api/admin/event-settings/prune`, {
        method: 'POST',
        headers: { Cookie: adminCookie },
      });
      assert.equal(pruneRes.status, 200);
      const pruneJson = await pruneRes.json();
      assert.equal(pruneJson.prunedCount, 1);
      assert.deepEqual(pruneJson.prunedEventIds, ['9001']);
      assert.equal(pruneJson.remainingCount, 1);

      const refreshRes = await fetch(`${baseUrl}/api/admin/caches/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ reload: false }),
      });
      assert.equal(refreshRes.status, 200);
      const refreshJson = await refreshRes.json();
      assert.equal(refreshJson.ok, true);
      assert.equal(cache.events, null);
      assert.equal(cache.adultTrainingMap, null);
      assert.equal(cache.carpoolByEventId.size, 0);
      assert.equal(cachedEventForms.size, 0);
      assert.equal(refreshJson.caches.eventsCachedAt, null);
      assert.equal(refreshJson.caches.adultTrainingCachedAt, null);
      assert.equal(refreshJson.caches.warmedFormsCount, 0);

      // Admin email connectivity test (POST /api/admin/email/test): RBAC + 200/400 passthrough
      const coordCookie = `twh_session=${encodeURIComponent(createSignedToken({
        userId: 'coord1',
        name: 'Coordinator, One',
        authMethod: 'demo',
        capabilities: { canView: true, canDrive: true, canCoordinate: true, canAdmin: false },
      }))}`;
      const coordEmailTest = await fetch(`${baseUrl}/api/admin/email/test`, {
        method: 'POST',
        headers: { Cookie: coordCookie },
      });
      assert.equal(coordEmailTest.status, 403);

      notifier.verifyConnection = async () => ({ ok: true, provider: 'smtp', message: 'Connected cleanly to smtp.gmail.com:465.' });
      const adminEmailOk = await fetch(`${baseUrl}/api/admin/email/test`, {
        method: 'POST',
        headers: { Cookie: adminCookie },
      });
      assert.equal(adminEmailOk.status, 200);
      const adminEmailOkJson = await adminEmailOk.json();
      assert.equal(adminEmailOkJson.ok, true);
      assert.equal(adminEmailOkJson.provider, 'smtp');

      notifier.verifyConnection = async () => ({ ok: false, provider: 'smtp', error: 'Invalid credentials' });
      const adminEmailFail = await fetch(`${baseUrl}/api/admin/email/test`, {
        method: 'POST',
        headers: { Cookie: adminCookie },
      });
      assert.equal(adminEmailFail.status, 400);
      const adminEmailFailJson = await adminEmailFail.json();
      assert.equal(adminEmailFailJson.ok, false);
    } finally {
      storage.getCache = origGetCache;
      storage.readJson = origReadJson;
      storage.writeJson = origWriteJson;
      storage.appendAuditEntry = origAppendAudit;
      notifier.verifyConnection = origVerifyConn;
      cache.rosterSummary = prevRosterSummary;
      cache.rosterBuffer = prevRosterBuffer;
      cache.rosterTimestamp = prevRosterTs;
      cache.events = prevEvents;
      cache.eventsTimestamp = prevEventsTs;
      cache.adultTrainingMap = prevTraining;
      cache.adultTrainingTimestamp = prevTrainingTs;
      cache.carpoolByEventId.clear();
      cachedEventForms.clear();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});