import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { app, createSignedToken, verifySignedToken } from '../server.js';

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

  it('ensures all HTML frontend scripts compile with zero syntax errors', () => {
    const htmlFiles = [
      'public/index.html',
      'public/events.html',
      'public/faq.html',
      'public/seatbelt-law.html',
      'public/login.html',
      'public/setup.html',
      'public/style-guide.html',
      'public/driver.html',
      'public/admin.html',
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

describe('Driver comment parsing unit test', () => {
  it('correctly matches scouts and adult passengers, and calculates open seats', async () => {
    const { parseDriverComments } = await import('../server.js');

    const drivers = [
      {
        name: 'Alden, Beth',
        attending: 'Y',
        seats: 4,
        comment: 'driving myself, Chloe, Claire Abbott, Rachel Sloan',
      },
      {
        name: 'Baker, Dana',
        attending: 'Y',
        seats: 5,
        comment: 'Dana, Chris & Nora and 2 more',
      },
      {
        name: 'Cooper, Paul',
        attending: 'Y',
        seats: 4,
        comment: '',
      },
    ];

    const scouts = [
      { name: 'Abbott, Claire', patrol: 'Gator' },
      { name: 'Alden, Chloe', patrol: 'Dragon' },
      { name: 'Sloan, Rachel', patrol: 'Dragon' },
      { name: 'Baker, Nora', patrol: 'Falcon' },
      { name: 'Smith, John', patrol: 'Gator' },
    ];

    const adults = [
      { name: 'Alden, Beth', leadership: 'Committee Chair' },
      { name: 'Baker, Dana', leadership: 'Scoutmaster' },
      { name: 'Baker, Chris', leadership: 'Assistant Scoutmaster' },
      { name: 'Cooper, Paul', leadership: 'Committee Member' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);

    assert.equal(result.adultRidersCount, 1); // Chris Baker is riding
    assert.equal(result.assignedScoutsCount, 4); // Claire, Chloe, Rachel, Nora

    // Check Beth's vehicle (4 seatbelts - 1 driver - 3 scouts = 0 open seats)
    const beth = result.enrichedDrivers.find((d) => d.name === 'Alden, Beth');
    assert.equal(beth.claimedScouts.length, 3);
    assert.equal(beth.openSeats, 0);

    // Check Dana's vehicle with explicit "and 2 more"
    const dana = result.enrichedDrivers.find((d) => d.name === 'Baker, Dana');
    assert.equal(dana.claimedScouts.length, 1);
    assert.equal(dana.claimedAdults.length, 1);
    assert.equal(dana.openSeats, 2);

    // Check Paul's vehicle (4 seatbelts - 1 driver = 3 available passenger seats)
    const paul = result.enrichedDrivers.find((d) => d.name === 'Cooper, Paul');
    assert.equal(paul.openSeats, 3);

    // Check scout ride status
    const claire = result.enrichedScouts.find((s) => s.name === 'Abbott, Claire');
    assert.equal(claire.assignedDriver, 'Alden, Beth');
    assert.equal(claire.rideStatus, 'confirmed');

    const john = result.enrichedScouts.find((s) => s.name === 'Smith, John');
    assert.equal(john.assignedDriver, null);
    assert.equal(john.rideStatus, 'unassigned');
  });

  it('detects first-name collisions, refuses blind assignments, and logs clarificationsNeeded', async () => {
    const { parseDriverComments } = await import('../server.js');

    const drivers = [
      {
        name: 'Clark, Diane',
        attending: 'Y',
        seats: 5,
        comment: 'Diane, Maya, Zoe, and 2 open spots',
      },
    ];

    const scouts = [
      { name: 'Larson, Maya', patrol: 'Dragon' },
      { name: 'Patel, Maya', patrol: 'Gator' },
      { name: 'Larson, Zoe', patrol: 'Dragon' },
      { name: 'Ross, Zoe', patrol: 'Falcon' },
    ];

    const adults = [
      { name: 'Clark, Diane', leadership: 'Committee Member' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);

    // Collision should refuse blind assignment
    assert.equal(result.assignedScoutsCount, 0);
    assert.equal(result.clarificationsNeeded.length, 2);

    const mayaClarification = result.clarificationsNeeded.find((c) => c.token === 'maya');
    assert.ok(mayaClarification);
    assert.equal(mayaClarification.driverName, 'Clark, Diane');
    assert.equal(mayaClarification.candidates.length, 2);
    assert.ok(mayaClarification.candidates.includes('Maya Larson'));
    assert.ok(mayaClarification.candidates.includes('Maya Patel'));

    const maya1 = result.enrichedScouts.find((s) => s.name === 'Larson, Maya');
    assert.equal(maya1.assignedDriver, null);
    assert.equal(maya1.rideStatus, 'ambiguous');
    assert.match(maya1.rideNote, /Clark, Diane/);

    const zoe1 = result.enrichedScouts.find((s) => s.name === 'Ross, Zoe');
    assert.equal(zoe1.assignedDriver, null);
    assert.equal(zoe1.rideStatus, 'ambiguous');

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
        name: 'Reed, Valerie',
        attending: 'Y',
        seats: 4,
        comment: 'Driving Jordan',
      },
      {
        name: 'Parker, Hannah',
        attending: 'Y',
        seats: 4,
        comment: 'Hannah, Maddie Carter',
      },
    ];

    const scouts = [
      { name: 'Reed, Jordan', patrol: 'Falcon' },
      { name: 'Stone, JorDan', patrol: 'Dragon' },
      { name: 'Carter, Maddie', patrol: 'Gator' },
      { name: 'Klein, Maddie', patrol: 'Falcon' },
    ];

    const adults = [
      { name: 'Reed, Valerie', leadership: 'Adult' },
      { name: 'Parker, Hannah', leadership: 'Adult' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);

    // Jordan Reed resolved via family match with driver Valerie Reed
    const jordanReed = result.enrichedScouts.find((s) => s.name === 'Reed, Jordan');
    assert.equal(jordanReed.assignedDriver, 'Reed, Valerie');
    assert.equal(jordanReed.rideStatus, 'family_match');

    // JorDan Stone left unassigned and NOT ambiguous (since driver matched family)
    const jordanStone = result.enrichedScouts.find((s) => s.name === 'Stone, JorDan');
    assert.equal(jordanStone.assignedDriver, null);
    assert.equal(jordanStone.rideStatus, 'unassigned');

    // Maddie Carter resolved via full-name match in comment
    const maddieCarter = result.enrichedScouts.find((s) => s.name === 'Carter, Maddie');
    assert.equal(maddieCarter.assignedDriver, 'Parker, Hannah');
    assert.equal(maddieCarter.rideStatus, 'confirmed');

    // Maddie Klein left unassigned
    const maddieKlein = result.enrichedScouts.find((s) => s.name === 'Klein, Maddie');
    assert.equal(maddieKlein.assignedDriver, null);
    assert.equal(maddieKlein.rideStatus, 'unassigned');

    // No clarifications needed because both were successfully resolved
    assert.equal(result.clarificationsNeeded.length, 0);
  });

  it('prioritizes authoritative connected scouts over surnames when disambiguating ambiguous rider first names', async () => {
    const { parseDriverComments } = await import('../server.js');

    const drivers = [
      {
        name: 'Lin, Grace',
        attending: 'Y',
        seats: 4,
        comment: 'Taking Kira',
        relatedScouts: [
          { name: 'Roy, Kira', displayName: 'Kira Roy', relationship: 'Parent' },
        ],
      },
      {
        name: 'Cooper, Paul',
        attending: 'Y',
        seats: 4,
        comment: 'Driving Farah',
        relatedScouts: [
          { name: 'Grant, Farah', displayName: 'Farah Grant', relationship: 'Parent' },
        ],
      },
    ];

    const scouts = [
      { name: 'Roy, Kira', patrol: 'Falcon' },
      { name: 'Smith, Kira', patrol: 'Dragon' },
    ];

    const adults = [
      { name: 'Lin, Grace', leadership: 'Adult' },
      { name: 'Cooper, Paul', leadership: 'Adult' },
    ];

    const rosterMembers = [
      { name: 'Grant, Farah', isAdult: false, patrol: 'Falcon' },
    ];

    const result = parseDriverComments(drivers, scouts, adults, rosterMembers);

    // Kira Roy resolved via authoritative relationship with driver Grace Lin despite different surnames
    const kiraRoy = result.enrichedScouts.find((s) => s.name === 'Roy, Kira');
    assert.equal(kiraRoy.assignedDriver, 'Lin, Grace');
    assert.equal(kiraRoy.rideStatus, 'family_match');

    // Kira Smith left unassigned and NOT flagged as ambiguous collision for Grace
    const kiraSmith = result.enrichedScouts.find((s) => s.name === 'Smith, Kira');
    assert.equal(kiraSmith.assignedDriver, null);
    assert.equal(kiraSmith.rideStatus, 'unassigned');

    // Farah Grant resolved as non-attending roster scout for Paul Cooper despite different surnames
    const driverCooper = result.enrichedDrivers.find((d) => d.name === 'Cooper, Paul');
    const farahClaim = driverCooper.claimedScouts.find((s) => s.name === 'Farah Grant' || s.originalName === 'Grant, Farah');
    assert.ok(farahClaim, 'Farah Grant should be matched to Paul Cooper');
    assert.equal(farahClaim.notAttending, true);

    // No clarifications needed because both were successfully resolved via official connections
    assert.equal(result.clarificationsNeeded.length, 0);
  });

  it('resolves adult nicknames, prevents token re-use, and handles capacity', async () => {
    const { parseDriverComments } = await import('../server.js');

    const drivers = [
      {
        name: 'Reed, Valerie',
        attending: 'Y',
        seats: 4,
        comment: 'Valerie, Tom, Hannah, Jordan',
      },
    ];

    const scouts = [
      { name: 'Reed, Hannah', patrol: 'Gator' },
      { name: 'Reed, Jordan', patrol: 'Falcon' },
    ];

    const adults = [
      { name: 'Reed, Valerie', leadership: 'Adult' },
      { name: 'Reed, Thomas', leadership: 'Adult' },
      { name: 'Parker, Hannah', leadership: 'Adult' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);

    const driver = result.enrichedDrivers[0];
    assert.equal(driver.claimedScouts.length, 2);
    assert.equal(driver.claimedAdults.length, 1);
    assert.equal(driver.claimedAdults[0], 'Thomas Reed');
    // Hannah token was consumed by Hannah Reed, so Hannah Parker was not claimed
    assert.ok(!driver.claimedAdults.includes('Hannah Parker'));
    // 4 seatbelts total - 1 driver - 2 scouts - 1 adult = 0 open seats
    assert.equal(driver.openSeats, 0);
  });

  it('intelligently parses discrete TO and FROM structured driver comments with split capacities and riders', async () => {
    const { parseDriverComments } = await import('../server.js');

    const drivers = [
      {
        name: 'Keller, Sam',
        attending: 'Y',
        seats: 4,
        drivingToFrom: 'Both',
        comment: 'TO (3 seats): Taking Iris Keller, Julia Palmer. FROM (1 seats): Taking Julia Palmer. Arriving late Friday.',
      },
    ];

    const scouts = [
      { name: 'Keller, Iris', patrol: 'Dragon' },
      { name: 'Palmer, Julia', patrol: 'Falcon' },
      { name: 'Larson, Maya', patrol: 'Dragon' },
    ];

    const adults = [
      { name: 'Keller, Sam', leadership: 'Adult' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);

    const driver = result.enrichedDrivers[0];
    assert.equal(driver.toSeats, 3);
    assert.equal(driver.fromSeats, 1);
    assert.equal(driver.cleanNote, 'Arriving late Friday.');

    assert.equal(driver.claimedScoutsTo.length, 2);
    assert.ok(driver.claimedScoutsTo.some((s) => s.name === 'Iris Keller'));
    assert.ok(driver.claimedScoutsTo.some((s) => s.name === 'Julia Palmer'));

    assert.equal(driver.claimedScoutsFrom.length, 1);
    assert.equal(driver.claimedScoutsFrom[0].name, 'Julia Palmer');

    const iris = result.enrichedScouts.find((s) => s.name === 'Keller, Iris');
    assert.equal(iris.assignedDriverTo, 'Keller, Sam');
    assert.equal(iris.assignedDriverFrom, null);
    assert.equal(iris.rideDirection, 'To');

    const julia = result.enrichedScouts.find((s) => s.name === 'Palmer, Julia');
    assert.equal(julia.assignedDriverTo, 'Keller, Sam');
    assert.equal(julia.assignedDriverFrom, 'Keller, Sam');
    assert.equal(julia.rideDirection, 'Both');

    const maya = result.enrichedScouts.find((s) => s.name === 'Larson, Maya');
    assert.equal(maya.assignedDriverTo, null);
    assert.equal(maya.assignedDriverFrom, null);
    assert.equal(maya.rideDirection, 'None');
  });

  it('parses compact Both (seats) comments and preserves custom notes', async () => {
    const { parseDriverComments } = await import('../server.js');

    const drivers = [
      {
        name: 'Simone, Jason',
        attending: 'Y',
        seats: 3,
        drivingToFrom: 'Both',
        comment: 'Both (2): Iris Keller, Julia Palmer. Leaving at 6am.',
      },
    ];

    const scouts = [
      { name: 'Keller, Iris', patrol: 'Dragon' },
      { name: 'Palmer, Julia', patrol: 'Falcon' },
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
        comment: 'Both (4): Iris Keller. TO: Julia Palmer. Arriving Friday night.',
      },
    ];

    const scouts = [
      { name: 'Keller, Iris', patrol: 'Dragon' },
      { name: 'Palmer, Julia', patrol: 'Falcon' },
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
    assert.equal(driver.claimedScoutsFrom[0].name, 'Iris Keller');
  });

  it('parses compact discrete TO and FROM comments without the word Taking', async () => {
    const { parseDriverComments } = await import('../server.js');

    const drivers = [
      {
        name: 'Simone, Jason',
        attending: 'Y',
        seats: 4,
        drivingToFrom: 'Both',
        comment: 'TO (1): Iris Keller. FROM (2): Julia Palmer. Departing Sunday morning.',
      },
    ];

    const scouts = [
      { name: 'Keller, Iris', patrol: 'Dragon' },
      { name: 'Palmer, Julia', patrol: 'Falcon' },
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
    assert.equal(driver.claimedScoutsTo[0].name, 'Iris Keller');
    assert.equal(driver.claimedScoutsFrom.length, 1);
    assert.equal(driver.claimedScoutsFrom[0].name, 'Julia Palmer');
  });

  it('parses freeform leg prefix and extracts clean note for complex driver comments', async () => {
    const { parseDriverComments } = await import('../server.js');

    const drivers = [
      {
        name: 'Simone, Jason',
        attending: 'Y',
        seats: 3,
        drivingToFrom: 'Both',
        comment: 'TO: Myself and Riley only, One avaliable seat on return. Departing Sunday morning.',
      },
    ];

    const scouts = [
      { name: 'Simone, Riley', patrol: 'Sun Bear' },
    ];

    const adults = [
      { name: 'Simone, Jason', leadership: 'Adult' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);
    const driver = result.enrichedDrivers[0];
    assert.equal(driver.claimedScoutsTo.length, 1);
    assert.equal(driver.claimedScoutsTo[0].name, 'Riley Simone');
  });

  it('matches and disambiguates First L. / First L surname initials and rejects same-initial ambiguity', async () => {
    const { parseDriverComments } = await import('../server.js');

    const withPeriod = parseDriverComments(
      [{ name: 'Keller, Sam', attending: 'Y', seats: 4, drivingToFrom: 'Both', comment: 'BOTH (4): Iris K., Julia P. Arriving Friday night.' }],
      [{ name: 'Keller, Iris', patrol: 'Dragon' }, { name: 'Palmer, Julia', patrol: 'Falcon' }],
      [{ name: 'Keller, Sam', leadership: 'Adult' }],
    );
    const d1 = withPeriod.enrichedDrivers[0];
    assert.equal(d1.toSeats, 4);
    assert.equal(d1.fromSeats, 4);
    assert.equal(d1.cleanNote, 'Arriving Friday night.');
    assert.equal(d1.claimedScoutsTo.length, 2);
    assert.ok(d1.claimedScoutsTo.some((s) => s.name === 'Iris Keller'));
    assert.ok(d1.claimedScoutsTo.some((s) => s.name === 'Julia Palmer'));

    const withoutPeriod = parseDriverComments(
      [{ name: 'Keller, Sam', attending: 'Y', seats: 4, drivingToFrom: 'Both', comment: 'BOTH (4): Iris K, Julia P. Arriving Friday night.' }],
      [{ name: 'Keller, Iris', patrol: 'Dragon' }, { name: 'Palmer, Julia', patrol: 'Falcon' }],
      [{ name: 'Keller, Sam', leadership: 'Adult' }],
    );
    const d2 = withoutPeriod.enrichedDrivers[0];
    assert.equal(d2.claimedScoutsTo.length, 2);
    assert.ok(d2.claimedScoutsTo.some((s) => s.name === 'Iris Keller'));
    assert.ok(d2.claimedScoutsTo.some((s) => s.name === 'Julia Palmer'));

    const disambiguated = parseDriverComments(
      [{ name: 'Leader, Dan', attending: 'Y', seats: 4, drivingToFrom: 'Both', comment: 'BOTH (4): Hannah P., Hannah R.' }],
      [{ name: 'Parker, Hannah', patrol: 'Dragon' }, { name: 'Reed, Hannah', patrol: 'Falcon' }],
      [{ name: 'Leader, Dan', leadership: 'Adult' }],
    );
    assert.equal(disambiguated.enrichedDrivers[0].claimedScoutsTo.length, 2);
    assert.ok(disambiguated.enrichedDrivers[0].claimedScoutsTo.some((s) => s.name === 'Hannah Parker'));
    assert.ok(disambiguated.enrichedDrivers[0].claimedScoutsTo.some((s) => s.name === 'Hannah Reed'));
    assert.equal(disambiguated.clarificationsNeeded.length, 0);

    const ambiguous = parseDriverComments(
      [{ name: 'Leader, Dan', attending: 'Y', seats: 4, drivingToFrom: 'Both', comment: 'BOTH (4): Hannah P.' }],
      [{ name: 'Parker, Hannah', patrol: 'Dragon' }, { name: 'Patterson, Hannah', patrol: 'Falcon' }],
      [{ name: 'Leader, Dan', leadership: 'Adult' }],
    );
    assert.equal(ambiguous.enrichedDrivers[0].claimedScoutsTo.length, 0);
    assert.equal(ambiguous.clarificationsNeeded.length, 1);
    assert.ok(ambiguous.clarificationsNeeded[0].token.includes('Hannah P'));
  });

  it('accurately detects functional equivalence between driver comments to prevent false conflicts', async () => {
    const { areCommentsFunctionallyEquivalent, normalizeCommentForComparison } = await import('../server.js');

    // Identical comments
    const c1 = 'TO (1): Riley S.. FROM (2): Riley S.. One available seat on return. Departing Sunday morning';
    const c2 = 'TO (1): Riley S.. FROM (2): Riley S.. One available seat on return. Departing Sunday morning';
    assert.ok(areCommentsFunctionallyEquivalent(c1, c2));

    // Double-dot vs single-dot and trailing period differences
    const c3 = 'TO (1): Riley S. FROM (2): Riley S. One available seat on return. Departing Sunday morning.';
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

  it('prioritizes exact primary TWH names over nicknames even with nickname competition and prevents token re-use', async () => {
    const { parseDriverComments } = await import('../server.js');

    const result = parseDriverComments(
      [{ name: 'Parker, Hannah', attending: 'Y', seats: 3, drivingToFrom: 'Both', comment: 'Driving Tessa, Maddie Carter, and Chloe King' }],
      [
        { name: 'Parker, Tessa', patrol: 'Dragon' },
        { name: 'Carter, Maddie', patrol: 'Dragon' },
        { name: 'King, Chloe', patrol: 'Dragon' },
        { name: 'Walker, Madison', patrol: 'Falcon' },
        { name: 'Wong, Madison', patrol: 'Falcon' },
      ],
      [{ name: 'Parker, Hannah', leadership: 'Adult' }],
    );
    const driver = result.enrichedDrivers[0];
    assert.equal(driver.claimedScouts.length, 3);
    assert.ok(driver.claimedScouts.some((s) => s.name === 'Maddie Carter'));
    assert.ok(driver.claimedScouts.some((s) => s.name === 'Chloe King'));
    assert.ok(driver.claimedScouts.some((s) => s.name === 'Tessa Parker'));
    assert.ok(!driver.claimedScouts.some((s) => s.name.includes('Madison')));
    assert.equal(result.clarificationsNeeded.length, 0);

    // Primary name "Maddie" on Carter, Maddie MUST win over secondary nickname on Walker, Madison
    const direct = parseDriverComments(
      [{ name: 'Driver, Bob', attending: 'Y', seats: 3, drivingToFrom: 'Both', comment: 'Taking Maddie' }],
      [{ name: 'Carter, Maddie', patrol: 'Dragon' }, { name: 'Walker, Madison', patrol: 'Falcon' }],
      [{ name: 'Driver, Bob', leadership: 'Adult' }],
    );
    assert.equal(direct.enrichedDrivers[0].claimedScouts.length, 1);
    assert.equal(direct.enrichedDrivers[0].claimedScouts[0].name, 'Maddie Carter');
    assert.equal(direct.clarificationsNeeded.length, 0);
  });

  it('matches Maddy as a nickname alias for Maddie for attending and non-attending scouts', async () => {
    const { parseDriverComments } = await import('../server.js');

    const attendingResult = parseDriverComments(
      [{ name: 'Sawyer, Steve', attending: 'N', seats: 4, drivingToFrom: 'Both', comment: 'Taking Lucy, Maddy Sawyer plus my fam no spare seats' }],
      [{ name: 'Sawyer, Maddie', patrol: 'Dragon' }, { name: 'Alden, Lucy', patrol: 'Falcon' }],
      [{ name: 'Sawyer, Steve', leadership: 'Adult' }],
    );
    const attendingNames = attendingResult.enrichedDrivers[0].claimedScouts.map((s) => s.name);
    assert.equal(attendingNames.length, 2);
    assert.ok(attendingNames.includes('Lucy Alden'));
    assert.ok(attendingNames.includes('Maddy Sawyer') || attendingNames.includes('Maddie Sawyer'));
    assert.equal(attendingResult.clarificationsNeeded.length, 0);

    // Non-attending roster scouts via nickname (Madeline -> Maddy Sawyer)
    const rosterResult = parseDriverComments(
      [{ name: 'Sawyer, Steve', attending: 'Y', seats: 4, drivingToFrom: 'Both', comment: 'taking both his kids, Lucy and Madeline' }],
      [],
      [{ name: 'Sawyer, Steve', leadership: 'Adult' }],
      [
        { name: 'Sawyer, Steve', isAdult: true, patrol: '' },
        { name: 'Sawyer, Lucy', isAdult: false, patrol: 'Falcon' },
        { name: 'Sawyer, Maddy', isAdult: false, patrol: 'Dragon' },
      ],
    );
    const rosterDriver = rosterResult.enrichedDrivers[0];
    assert.equal(rosterDriver.claimedScouts.length, 2);
    const nonAttendingNames = rosterDriver.claimedScouts.map((s) => s.name);
    assert.ok(nonAttendingNames.includes('Lucy Sawyer'));
    assert.ok(nonAttendingNames.includes('Maddy Sawyer'));
    assert.ok(rosterDriver.claimedScouts.every((s) => s.notAttending === true));
    assert.equal(rosterDriver.cleanNote, '');
  });

  it('detects duplicate rider claims when multiple drivers claim the same scout on a trip leg (Penny Collins)', async () => {
    const { parseDriverComments } = await import('../server.js');

    const drivers = [
      {
        name: 'Driver, Alice',
        attending: 'Y',
        seats: 3,
        drivingToFrom: 'Both',
        comment: 'Taking Penny Collins',
      },
      {
        name: 'Driver, Bob',
        attending: 'Y',
        seats: 3,
        drivingToFrom: 'Both',
        comment: 'Taking Penny Collins',
      },
    ];

    const scouts = [
      { name: 'Collins, Penny', patrol: 'Dragon' },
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
    assert.equal(claim.scoutName, 'Collins, Penny');
    assert.equal(claim.direction, 'Both');
    assert.deepEqual(claim.drivers, ['Driver, Alice', 'Driver, Bob']);
    assert.deepEqual(claim.driversTo, ['Driver, Alice', 'Driver, Bob']);
    assert.deepEqual(claim.driversFrom, ['Driver, Alice', 'Driver, Bob']);

    // Scout status should indicate duplicate
    const penny = result.enrichedScouts.find((s) => s.name === 'Collins, Penny');
    assert.ok(penny);
    assert.equal(penny.rideStatus, 'duplicate');
    assert.equal(penny.isDuplicate, true);
  });

  it('strictly preserves the original comment order of riders instead of sorting alphabetically', async () => {
    const { parseDriverComments } = await import('../server.js');

    const drivers = [
      {
        name: 'Parker, Hannah',
        attending: 'Y',
        seats: 4,
        drivingToFrom: 'Both',
        comment: 'Driving Tessa, Maddie Carter, and Chloe King',
      },
      {
        name: 'Cooper, Paul',
        attending: 'Y',
        seats: 4,
        drivingToFrom: 'Both',
        comment: 'Taking Thomas (adult), and Owen',
      },
    ];

    const scouts = [
      { name: 'Carter, Maddie', patrol: 'Dragon' },
      { name: 'King, Chloe', patrol: 'Falcon' },
      { name: 'Parker, Tessa', patrol: 'Dragon' },
      { name: 'Alden, Owen', patrol: 'Falcon' },
    ];

    const adults = [
      { name: 'Parker, Hannah', leadership: 'Committee Chair' },
      { name: 'Cooper, Paul', leadership: 'Adult' },
      { name: 'Reed, Thomas', leadership: 'Adult' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);
    const hannah = result.enrichedDrivers.find((d) => d.name === 'Parker, Hannah');

    // Tessa (index 8), Maddie Carter (index 15), Chloe King (index 34)
    // Must NOT be sorted alphabetically (Carter, King, Parker)
    assert.equal(hannah.claimedScouts.length, 3);
    assert.equal(hannah.claimedScouts[0].name, 'Tessa Parker');
    assert.equal(hannah.claimedScouts[1].name, 'Maddie Carter');
    assert.equal(hannah.claimedScouts[2].name, 'Chloe King');

    assert.equal(hannah.claimedRidersTo.length, 3);
    assert.equal(hannah.claimedRidersTo[0].name, 'Tessa Parker');
    assert.equal(hannah.claimedRidersTo[1].name, 'Maddie Carter');
    assert.equal(hannah.claimedRidersTo[2].name, 'Chloe King');

    // Paul Cooper: adult Thomas mentioned before scout Owen
    const paul = result.enrichedDrivers.find((d) => d.name === 'Cooper, Paul');
    assert.equal(paul.claimedRidersTo.length, 2);
    assert.equal(paul.claimedRidersTo[0].name, 'Thomas Reed');
    assert.equal(paul.claimedRidersTo[0].type, 'adult');
    assert.equal(paul.claimedRidersTo[1].name, 'Owen Alden');
    assert.equal(paul.claimedRidersTo[1].type, 'scout');
  });

  it('correctly matches compound surname with minor typo and discrete TO/FROM split without ambiguity (David Carter & Morgan Di Silvestro)', async () => {
    const { parseDriverComments } = await import('../server.js');

    const drivers = [
      {
        name: 'Carter, David',
        attending: 'Y',
        seats: 5,
        drivingToFrom: 'Both',
        comment: 'Returning sunday evening. TO: Sarah Carter, Morgan Di Silvestri, Wendy Dunn. FROM (Sunday): Open.',
      },
    ];

    const scouts = [
      { name: 'Carter, Sarah', patrol: 'Dragon' },
      { name: 'Di Silvestro, Morgan', patrol: 'Falcon' },
      { name: 'Miller, Morgan', patrol: 'Dragon' },
      { name: 'Dunn, Wendy', patrol: 'Falcon' },
    ];

    const adults = [
      { name: 'Carter, David', leadership: 'Adult' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);
    const driver = result.enrichedDrivers[0];

    assert.equal(driver.cleanNote, 'Returning sunday evening');
    assert.equal(driver.claimedScoutsTo.length, 3);
    assert.equal(driver.claimedScoutsFrom.length, 0);

    const toNames = driver.claimedScoutsTo.map((s) => s.name);
    assert.ok(toNames.includes('Sarah Carter'));
    assert.ok(toNames.includes('Morgan Di Silvestro'));
    assert.ok(toNames.includes('Wendy Dunn'));

    // Zero ambiguity / clarifications needed
    assert.equal(result.clarificationsNeeded.length, 0);

    // Scout direction check
    const morgan = result.enrichedScouts.find((s) => s.name === 'Di Silvestro, Morgan');
    assert.equal(morgan.rideDirection, 'To');
    assert.equal(morgan.assignedDriverTo, 'Carter, David');
    assert.equal(morgan.assignedDriverFrom, null);
    assert.equal(morgan.assignedDriver, 'Carter, David');

    const sarah = result.enrichedScouts.find((s) => s.name === 'Carter, Sarah');
    assert.equal(sarah.rideDirection, 'To');
    assert.equal(sarah.assignedDriverTo, 'Carter, David');
    assert.equal(sarah.assignedDriverFrom, null);
  });

  it('correctly matches scout who shares first name with driver in full name comment (Olivia Norris & Olivia Ellis)', async () => {
    const { parseDriverComments } = await import('../server.js');

    const drivers = [
      {
        name: 'Norris, Olivia',
        attending: 'Y',
        seats: 2,
        drivingToFrom: 'Both',
        comment: 'Driving myself, Matilda Norris and Olivia Ellis (TBD on space for others)',
      },
    ];

    const scouts = [
      { name: 'Norris, Matilda', patrol: 'Dragon' },
      { name: 'Ellis, Olivia', patrol: 'Falcon' },
    ];

    const adults = [
      { name: 'Norris, Olivia', leadership: 'Adult' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);
    const driver = result.enrichedDrivers[0];

    assert.equal(driver.claimedScouts.length, 2);
    const claimed = driver.claimedScouts.map((s) => s.name);
    assert.ok(claimed.includes('Matilda Norris'));
    assert.ok(claimed.includes('Olivia Ellis'));
    assert.equal(result.clarificationsNeeded.length, 0);

    const oliviaScout = result.enrichedScouts.find((s) => s.name === 'Ellis, Olivia');
    assert.equal(oliviaScout.assignedDriver, 'Norris, Olivia');
    assert.equal(oliviaScout.rideStatus, 'confirmed');

    const matildaScout = result.enrichedScouts.find((s) => s.name === 'Norris, Matilda');
    assert.equal(matildaScout.assignedDriver, 'Norris, Olivia');
  });

  it('handles Ken Fujimoto comment by matching confirmed scouts and flagging nickname surname as ambiguous (Ren Russell -> Adeline Russell)', async () => {
    const { parseDriverComments } = await import('../server.js');

    const drivers = [
      {
        name: 'Fujimoto, Ken',
        attending: 'Y',
        seats: 4,
        drivingToFrom: 'Both',
        comment: 'Driving myself, Hana, and Yuki Takahashi, Ren Russell',
      },
    ];

    const scouts = [
      { name: 'Fujimoto, Hana', patrol: 'Dragon' },
      { name: 'Takahashi, Yuki', patrol: 'Falcon' },
      { name: 'Russell, Adeline', patrol: 'Dragon' },
    ];

    const adults = [
      { name: 'Fujimoto, Ken', leadership: 'Adult' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);
    const driver = result.enrichedDrivers[0];

    // Hana Fujimoto & Yuki Takahashi confirmed
    assert.equal(driver.claimedScouts.length, 2);
    const names = driver.claimedScouts.map((s) => s.name);
    assert.ok(names.includes('Hana Fujimoto'));
    assert.ok(names.includes('Yuki Takahashi'));

    // Ren Russell flagged as ambiguous
    assert.equal(driver.ambiguousNotes.length, 1);
    const amb = driver.ambiguousNotes[0];
    assert.equal(amb.token, 'Ren Russell');
    assert.ok(amb.candidates.includes('Adeline Russell'));

    // Original comment order preserved in claimedRidersTo
    assert.equal(driver.claimedRidersTo.length, 3);
    assert.equal(driver.claimedRidersTo[0].name, 'Hana Fujimoto');
    assert.equal(driver.claimedRidersTo[1].name, 'Yuki Takahashi');
    assert.equal(driver.claimedRidersTo[2].token, 'Ren Russell');
  });

  it('parses Stephen Rogers comment as unified with driver self-token and explicit 0 available', async () => {
    const { parseDriverComments } = await import('../server.js');

    const drivers = [
      {
        name: 'Rogers, Stephen',
        attending: 'Y',
        seats: 2,
        drivingToFrom: 'Both',
        comment: 'TO and FROM (2 seats, driver and Zoe, rest for family, 0 available)',
      },
    ];

    const scouts = [
      { name: 'Rogers, Zoe', patrol: 'Falcon' },
    ];

    const adults = [
      { name: 'Rogers, Stephen', leadership: 'Adult' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);
    const driver = result.enrichedDrivers[0];

    // Zoe Rogers confirmed for both legs
    assert.equal(driver.claimedScouts.length, 1);
    assert.equal(driver.claimedScouts[0].name, 'Zoe Rogers');
    assert.equal(driver.claimedScoutsTo.length, 1);
    assert.equal(driver.claimedScoutsFrom.length, 1);

    // Capacity and open seats
    assert.equal(driver.toSeats, 1);
    assert.equal(driver.fromSeats, 1);
    assert.equal(driver.openSeats, 0);

    const zoe = result.enrichedScouts.find((s) => s.name === 'Rogers, Zoe');
    assert.equal(zoe.assignedDriver, 'Rogers, Stephen');
    assert.ok(['confirmed', 'unique_first', 'family_match'].includes(zoe.rideStatus));
  });

  it('parses Dana Baker comment with non-attending roster members (Chris & Nora Baker)', async () => {
    const { parseDriverComments } = await import('../server.js');

    const drivers = [
      {
        name: 'Baker, Dana',
        attending: 'Y',
        seats: 3,
        drivingToFrom: 'Both',
        comment: 'Dana, Chris & Nora',
      },
    ];

    // Neither Chris nor Nora is in the event attendees
    const scouts = [
      { name: 'Abbott, Claire', patrol: 'Falcon' },
    ];

    const adults = [
      { name: 'Baker, Dana', leadership: 'Scoutmaster' },
    ];

    const rosterMembers = [
      { name: 'Baker, Dana', isAdult: true, patrol: '' },
      { name: 'Baker, Chris', isAdult: true, patrol: '' },
      { name: 'Baker, Nora', isAdult: false, patrol: 'Falcon' },
    ];

    const result = parseDriverComments(drivers, scouts, adults, rosterMembers);
    const driver = result.enrichedDrivers[0];

    // Chris Baker matched as adult rider
    assert.equal(driver.claimedAdults.length, 1);
    assert.equal(driver.claimedAdults[0], 'Chris Baker');

    // Nora Baker matched as non-attending scout rider
    assert.equal(driver.claimedScouts.length, 1);
    assert.equal(driver.claimedScouts[0].name, 'Nora Baker');
    assert.equal(driver.claimedScouts[0].notAttending, true);

    // Enriched scouts should include Nora tagged as Not Attending
    const nora = result.enrichedScouts.find((s) => s.name === 'Baker, Nora');
    assert.ok(nora);
    assert.equal(nora.attending, 'N');
    assert.equal(nora.assignedDriver, 'Baker, Dana');
    assert.equal(nora.rideNote, 'Not Attending');
  });

  it('parses Todd Walker comment preserving Alice Harlan and flagging repeated Madison as ambiguous', async () => {
    const { parseDriverComments } = await import('../server.js');

    const drivers = [
      {
        name: 'Walker, Todd',
        attending: 'Y',
        seats: 5,
        drivingToFrom: 'Both',
        comment: 'BOTH (4): Madison W.. Madison, Alice Harlan',
      },
    ];

    const scouts = [
      { name: 'Walker, Madison', patrol: 'Dragon' },
      { name: 'Harlan, Alice', patrol: 'Falcon' },
      { name: 'Carter, Maddie', patrol: 'Gator' },
    ];

    const adults = [
      { name: 'Walker, Todd', leadership: 'Adult' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);
    const driver = result.enrichedDrivers[0];

    assert.equal(driver.toSeats, 4);
    assert.equal(driver.fromSeats, 4);

    // Both Madison Walker and Alice Harlan confirmed
    assert.equal(driver.claimedScoutsTo.length, 2);
    const toNames = driver.claimedScoutsTo.map((s) => s.name);
    assert.ok(toNames.includes('Madison Walker'));
    assert.ok(toNames.includes('Alice Harlan'));

    // Repeated Madison flagged as ambiguous
    assert.equal(driver.ambiguousNotes.length, 1);
    assert.equal(driver.ambiguousNotes[0].token, 'Madison');
    assert.ok(driver.ambiguousNotes[0].candidates.includes('Madison Walker'));

    // Order in claimedRidersTo strictly preserved
    assert.equal(driver.claimedRidersTo.length, 3);
    assert.equal(driver.claimedRidersTo[0].name, 'Madison Walker');
    assert.equal(driver.claimedRidersTo[1].token, 'Madison');
    assert.equal(driver.claimedRidersTo[2].name, 'Alice Harlan');

    const alice = result.enrichedScouts.find((s) => s.name === 'Harlan, Alice');
    assert.equal(alice.assignedDriver, 'Walker, Todd');
    assert.equal(alice.rideStatus, 'confirmed');
  });

  it('buildNameDictionary generates deterministic First L compact names without periods and handles compound surnames and disambiguation', async () => {
    const { buildNameDictionary } = await import('../server.js');

    const members = [
      { name: 'Hayes, Aubrey P' },
      { name: 'Di Silvestro, Morgan' },
      { name: 'Carter, Sarah' },
      { name: 'Chen, Sarah' },
      { name: 'Palmer, Julia' },
      { name: 'Reed, Thomas', isAdult: true },
    ];

    const dict = buildNameDictionary(members);

    // Aubrey P Hayes -> Aubrey H (no period, middle initial ignored)
    const aubrey = dict.get('Hayes, Aubrey P');
    assert.ok(aubrey);
    assert.equal(aubrey.compactName, 'Aubrey H');
    assert.equal(aubrey.displayName, 'Aubrey Hayes');

    // Morgan Di Silvestro -> Morgan D (single initial D, compound surname)
    const morgan = dict.get('Di Silvestro, Morgan');
    assert.ok(morgan);
    assert.equal(morgan.compactName, 'Morgan D');
    assert.equal(morgan.displayName, 'Morgan Di Silvestro');

    // Julia Palmer -> Julia P (unique)
    const julia = dict.get('Palmer, Julia');
    assert.ok(julia);
    assert.equal(julia.compactName, 'Julia P');

    // Sarah Carter and Sarah Chen -> collision on "Sarah C" -> disambiguate to full names
    const sarahCarter = dict.get('Carter, Sarah');
    const sarahChen = dict.get('Chen, Sarah');
    assert.ok(sarahCarter);
    assert.ok(sarahChen);
    assert.equal(sarahCarter.compactName, 'Sarah Carter');
    assert.equal(sarahChen.compactName, 'Sarah Chen');

    // Thomas Reed has 'Tom' in tokens
    const tom = dict.get('Reed, Thomas');
    assert.ok(tom);
    assert.ok(tom.tokens.includes('Tom'));
  });

  it('prevents driver surname from becoming cleanNote when driver enters full name with typo or relative (Christina Price & Jason Simone)', async () => {
    const { parseDriverComments } = await import('../server.js');

    const drivers = [
      {
        name: 'Price, Christina',
        attending: 'Y',
        seats: 4,
        drivingToFrom: 'Both',
        comment: 'Christana price , Megan price',
      },
      {
        name: 'Simone, Jason',
        attending: 'Y',
        seats: 4,
        drivingToFrom: 'Both',
        comment: 'Riley Simone',
      },
    ];

    const scouts = [
      { name: 'Price, Megan', patrol: 'Falcon' },
      { name: 'Simone, Riley', patrol: 'Dragon' },
    ];

    const adults = [
      { name: 'Price, Christina', leadership: 'Adult' },
      { name: 'Simone, Jason', leadership: 'Adult' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);
    const priceDriver = result.enrichedDrivers.find((d) => d.name === 'Price, Christina');
    const simoneDriver = result.enrichedDrivers.find((d) => d.name === 'Simone, Jason');

    // Megan Price claimed, cleanNote should NOT contain "price"
    assert.equal(priceDriver.claimedScouts.length, 1);
    assert.equal(priceDriver.claimedScouts[0].name, 'Megan Price');
    assert.equal(priceDriver.cleanNote, '');

    // Riley Simone claimed, cleanNote should NOT contain "simone"
    assert.equal(simoneDriver.claimedScouts.length, 1);
    assert.equal(simoneDriver.claimedScouts[0].name, 'Riley Simone');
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
          name: 'Keller, Sam',
          phone: '925-555-0191',
          seats: 4,
          comment: 'driving Iris, Julia',
          claimedScouts: [{ name: 'Iris Keller' }, { name: 'Julia Palmer' }],
          drivingToFrom: 'Both',
          attending: 'Y',
        },
        {
          name: 'Bennett, Darren',
          phone: '925-555-0192',
          seats: 1,
          comment: 'leave Saturday night',
          claimedScouts: [{ name: 'Kyla Bennett' }],
          drivingToFrom: 'From',
          attending: 'Y',
        },
      ],
      scouts: [
        { name: 'Iris Keller', patrol: 'Dragon', assignedDriver: 'Keller, Sam', rideStatus: 'confirmed' },
        { name: 'Julia Palmer', patrol: 'Dragon', assignedDriver: 'Keller, Sam', rideStatus: 'confirmed' },
        { name: 'Kyla Bennett', patrol: 'Falcon', assignedDriver: 'Bennett, Darren', rideStatus: 'confirmed' },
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

    // Verify Sam Keller available passenger seats = 3 (4 total minus 1 driver)
    assert.equal(carpoolSheet.getCell('C27').value, 3);
    assert.equal(carpoolSheet.getCell('A27').value, 'Keller, Sam');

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
      'N,"Abbott, Claire",Gator,925-555-0101,Swimmer,8/23/2026,900000101,8/31/2027,8/17/2026,8/17/2026,4/17/2026',
      'Y,"Alden, Beth",,925-555-0102,,,900000102,3/31/2027,,,',
    ].join('\n');

    const summary = computeRosterSummary(Buffer.from(csvContent, 'utf8'));
    assert.equal(summary.totalMembers, 2);
    assert.equal(summary.scoutsCount, 1);
    assert.equal(summary.adultsCount, 1);

    const scout = summary.membersByName.get('abbott, claire');
    assert.ok(scout);
    assert.equal(scout.swimLevel, 'Swimmer');
    assert.equal(scout.swimDate, '8/23/2026');
    assert.equal(scout.bsaId, '900000101');
    assert.equal(scout.bsaRegistrationEnds, '8/31/2027');
    assert.equal(scout.medicalPartA, '8/17/2026');
    assert.equal(scout.medicalPartC, '4/17/2026');
  });

  it('preserves scout attendance comments and enriched fields through parseDriverComments', async () => {
    const { parseDriverComments } = await import('../server.js');

    const drivers = [
      {
        name: 'Alden, Beth',
        attending: 'Y',
        seats: 4,
        comment: 'driving Chloe',
      },
    ];

    const scouts = [
      {
        name: 'Alden, Chloe',
        patrol: 'Sun Bear',
        comment: 'Leaving early at noon',
        permissionGiven: 'Yes',
        medicalNeeded: 'A B',
        bsaRegistered: 'Current',
        bsaId: '900000102',
        swimTest: 'Swimmer',
        swimDate: '6/26/2026',
      },
    ];

    const adults = [{ name: 'Alden, Beth', leadership: 'Adult' }];

    const result = parseDriverComments(drivers, scouts, adults);
    const enriched = result.enrichedScouts.find((s) => s.name === 'Alden, Chloe');
    assert.ok(enriched);
    assert.equal(enriched.comment, 'Leaving early at noon');
    assert.equal(enriched.medicalNeeded, 'A B');
    assert.equal(enriched.bsaRegistered, 'Current');
    assert.equal(enriched.swimTest, 'Swimmer');
    assert.equal(enriched.swimDate, '6/26/2026');
    assert.equal(enriched.assignedDriver, 'Alden, Beth');
  });

  it('extracts detailed contact, address, and name fields in computeRosterSummary for family linking', async () => {
    const { computeRosterSummary } = await import('../server.js');

    const csvContent = [
      'Adult,Name,FIrst Name,Last Name,Spouse,Address,Mailing Address Line 1,City,Cell Phone,Home Phone,Email,Email #2',
      'Y,"Lin, Grace",Grace,Lin,,"123 Oak Lane Anytown, CA",123 Oak Lane,Anytown,,(925) 555-0111,glin@example.com,',
      'N,"Roy, Kira",Kira,Roy,,,"123 Oak Lane",Anytown,(925) 555-0111,,kroy@example.com,',
      'Y,"Cooper, Paul",Paul,Cooper,,,,,"(925) 555 0112",,pcooper@example.com,',
      'N,"Cooper, Nina",Nina,Cooper,,,,,"(925) 555 0112",,pcooper@example.com,',
    ].join('\n');

    const summary = computeRosterSummary(Buffer.from(csvContent, 'utf8'));
    assert.equal(summary.totalMembers, 4);
    assert.equal(summary.adultsCount, 2);
    assert.equal(summary.scoutsCount, 2);

    const grace = summary.membersByName.get('lin, grace');
    assert.ok(grace);
    assert.equal(grace.lastName, 'Lin');
    assert.equal(grace.homePhone, '(925) 555-0111');
    assert.equal(grace.city, 'Anytown');

    const kira = summary.membersByName.get('roy, kira');
    assert.ok(kira);
    assert.equal(kira.lastName, 'Roy');
    assert.equal(kira.mailingAddress, '123 Oak Lane');

    const paul = summary.membersByName.get('cooper, paul');
    assert.ok(paul);
    assert.equal(paul.cellPhone, '(925) 555-0112');
    assert.equal(paul.email, 'pcooper@example.com');
  });

  it('correctly maps bidirectional relationships using official TroopWebHost cross-reference reports', async () => {
    const { computeRosterSummary } = await import('../server.js');

    const rosterCsv = [
      'Adult,Name,FIrst Name,Last Name,Cell Phone,Home Phone,Email,Patrol,Rank,Age,Grade',
      'Y,"Lin, Grace",Grace,Lin,,(925) 555-0111,glin@example.com,,,',
      'N,"Roy, Kira",Kira,Roy,,,,Owl,Life,15,10',
      'Y,"Cooper, Paul",Paul,Cooper,(925) 555-0112,,pcooper@example.com,,,',
      'N,"Cooper, Nina",Nina,Cooper,,,,Owlet,Scout,12,7',
      'N,"Grant, Farah",Farah,Grant,,,,Falcon,Star,13,8',
      'Y,"Young, Nadia",Nadia,Young,(925) 555-0113,,nyoung@example.com,,,',
      'Y,"Sutton, Cindy",Cynthia,Sutton,,(925) 555-0114,csutton@example.com,,,',
      'N,"Sloan, Tessa",Tessa,Sloan,,,,Athena,Life,15,10',
    ].join('\n');

    // 52053: Scout Parent Cross Reference With Contact Info
    const crossRef52053 = [
      'Scout,Parent/Guardian,Relationship,"Parent\'s Phone","Parent\'s E-Mail"',
      '"Roy, Kira","Lin, Grace",Parent,"H: (925) 555-0111",glin@example.com',
      '"Cooper, Nina","Cooper, Paul",Parent,"C: (925) 555-0112",pcooper@example.com',
      '"Grant, Farah","Young, Nadia",Parent,"(925) 555-0113",nyoung@example.com',
      '"Sloan, Tessa","Sutton, Cynthia ""Cindy""",Parent,"H: (925) 555-0114",csutton@example.com',
    ].join('\n');

    // 52055: Parent Scout Cross Reference
    const crossRef52055 = [
      'Parent/Guardian,Scout,Relationship',
      '"Lin, Grace","Roy, Kira",Parent',
      '"Cooper, Paul","Cooper, Nina",Parent',
      '"Young, Nadia","Grant, Farah",Parent',
      '"Sutton, Cynthia ""Cindy""","Sloan, Tessa",Parent',
    ].join('\n');

    const summary = computeRosterSummary(
      Buffer.from(rosterCsv, 'utf8'),
      Buffer.from(crossRef52053, 'utf8'),
      Buffer.from(crossRef52055, 'utf8'),
    );

    assert.ok(summary.crossRef);
    const { scoutToParents, adultToScouts } = summary.crossRef;

    // Check Grace Lin -> Kira Roy
    const graceScouts = adultToScouts.get('grace lin');
    assert.ok(graceScouts);
    assert.equal(graceScouts.length, 1);
    assert.equal(graceScouts[0].name, 'Roy, Kira');
    assert.equal(graceScouts[0].patrol, 'Owl');
    assert.equal(graceScouts[0].rank, 'Life');
    assert.equal(graceScouts[0].age, '15');
    assert.equal(graceScouts[0].grade, '10');

    // Check Kira Roy -> Grace Lin
    const kiraParents = scoutToParents.get('kira roy');
    assert.ok(kiraParents);
    assert.equal(kiraParents.length, 1);
    assert.equal(kiraParents[0].name, 'Lin, Grace');
    assert.equal(kiraParents[0].email, 'glin@example.com');
    assert.equal(kiraParents[0].phone, '(925) 555-0111');

    // Check Paul Cooper -> Nina Cooper
    const paulScouts = adultToScouts.get('paul cooper');
    assert.ok(paulScouts);
    assert.equal(paulScouts.length, 1);
    assert.equal(paulScouts[0].name, 'Cooper, Nina');
    assert.equal(paulScouts[0].patrol, 'Owlet');

    // Check Farah Grant -> Nadia Young
    const farahParents = scoutToParents.get('farah grant');
    assert.ok(farahParents);
    assert.equal(farahParents.length, 1);
    assert.equal(farahParents[0].name, 'Young, Nadia');
    assert.equal(farahParents[0].phone, '(925) 555-0113');

    // Check Cindy Sutton -> Tessa Sloan with nickname and quotes
    const cindyScouts = adultToScouts.get('cindy sutton');
    assert.ok(cindyScouts, 'Cindy Sutton should resolve Tessa Sloan');
    assert.equal(cindyScouts.length, 1);
    assert.equal(cindyScouts[0].name, 'Sloan, Tessa');
    assert.equal(cindyScouts[0].displayName, 'Tessa Sloan');

    // Check Tessa Sloan -> Cindy Sutton
    const tessaParents = scoutToParents.get('tessa sloan');
    assert.ok(tessaParents, 'Tessa Sloan should resolve Cindy Sutton');
    assert.equal(tessaParents.length, 1);
    assert.equal(tessaParents[0].phone, '(925) 555-0114');
  });

  it('excludes Left Unit rows, keeps role-aware parent/scout links and security mappings, dedupes Email #2, and avoids duplicate Excel roster rows', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const { computeRosterSummary, resolveRosterMemberByIdentity } = await import('../server.js');
    const { buildCarpoolWorkbook } = await import('../excel-export.js');

    const rosterCsv = [
      'Adult,Name,FIrst Name,Preferred Name,Last Name,Left Unit,Patrol,BSA ID,Cell Phone,Home Phone,Email,Email #2',
      'Y,"Shafer, Cindy",Cindy,,Shafer,5/01/2023,,,(510) 555-0100,,old@example.com,',
      'Y,"Shafer, Cindy",Cynthia,Cindy,Shafer,,Great Horned Owl,14297843,(510) 555-0199,,cmshafer@example.com,cmshafer@example.com',
      'N,"Wolinski, Claire",Claire,,Wolinski,10/01/2025,Owlet Patrol (F),140000001,,,former@example.com,',
      'Y,"Diaz, Isabel",Isabel,,Diaz,,,141907868,(619) 555-0101,,family@example.com,FAMILY@example.com',
      'N,"Diaz, Izzy",Isabel,Izzy,Diaz,,Tiki (F),141907869,(619) 555-0102,,izzy@example.com,',
      'Y,"Schonfeld, Stuart",Stuart,,Schonfeld,,,14197091,,(310) 555-0103,schstu@example.com,schstu@example.com',
      'N,"Skillern, Anna W",Anna,,Skillern,,Athena Patrol (F),141999999,(925) 555-0104,,anna@example.com,alt@example.com',
    ].join('\n');

    const crossRef52053 = [
      'Scout,Parent/Guardian,Relationship,"Parent\'s Phone","Parent\'s E-Mail"',
      '"Diaz, Isabel ""Izzy""","Diaz, Isabel",Parent,"C: (619) 555-0101",family@example.com',
    ].join('\n');

    const crossRef52055 = [
      'Parent/Guardian,Scout,Relationship',
      '"Diaz, Isabel","Diaz, Isabel ""Izzy""",Parent',
    ].join('\n');

    const userPerm45973 = [
      'User Name,User ID,Role,Role Description',
      '"Diaz, Isabel ""Izzy""",IDiaz,Scout,A Boy Scout',
      '"Diaz, Isabel",IDiaz776,Adult,A parent or adult leader',
      '"Skillern, Anna W",awei,Scout,A Boy Scout',
      '"Skillern, Anna W",awei,Scout Leader,Leader of scouts in their patrols',
      '"Skillern, Anna W",awei,Site Administrator,Admin',
    ].join('\n');

    const taskRole46073 = [
      'Authorized Task,Task Description,Role,Role Description',
      'Maintain Events,Edit events,Site Administrator,Admin',
    ].join('\n');

    const summary = computeRosterSummary(
      Buffer.from(rosterCsv, 'utf8'),
      Buffer.from(crossRef52053, 'utf8'),
      Buffer.from(crossRef52055, 'utf8'),
      Buffer.from(userPerm45973, 'utf8'),
      Buffer.from(taskRole46073, 'utf8'),
    );

    // 1. Left Unit rows excluded and explicit members array matches counts
    assert.equal(summary.totalMembers, 5);
    assert.equal(summary.adultsCount, 3);
    assert.equal(summary.scoutsCount, 2);
    assert.equal(summary.members.length, 5);
    assert.equal(summary.members.some((m) => m.name === 'Wolinski, Claire'), false);
    const activeCindy = summary.members.find((m) => m.name === 'Shafer, Cindy');
    assert.ok(activeCindy);
    assert.equal(activeCindy.bsaId, '14297843');
    assert.equal(activeCindy.email2, '');
    assert.equal(summary.membersByName.get('cindy shafer'), activeCindy);

    // 2. Role-aware Diaz mother/daughter collision (no self-scouts, no crossed logins)
    const isabelMom = summary.members.find((m) => m.name === 'Diaz, Isabel');
    const izzyScout = summary.members.find((m) => m.name === 'Diaz, Izzy');
    assert.ok(isabelMom && izzyScout);
    assert.equal(isabelMom.isAdult, true);
    assert.equal(izzyScout.isAdult, false);
    assert.equal(isabelMom.userId, 'IDiaz776');
    assert.equal(izzyScout.userId, 'IDiaz');
    assert.equal(summary.security.usersByUserId.get('idiaz')?.name, 'Diaz, Izzy');
    assert.equal(summary.security.usersByUserId.get('idiaz')?.isAdult, false);
    assert.equal(summary.security.usersByUserId.get('idiaz776')?.name, 'Diaz, Isabel');
    assert.equal(summary.security.usersByUserId.get('idiaz776')?.isAdult, true);

    const momScouts = summary.crossRef.adultToScouts.get('isabel diaz');
    assert.ok(momScouts && momScouts.length === 1);
    assert.equal(momScouts[0].name, 'Diaz, Izzy');
    assert.equal(momScouts[0].patrol, 'Tiki (F)');
    const izzyParents = summary.crossRef.scoutToParents.get('izzy diaz');
    assert.ok(izzyParents && izzyParents.length === 1);
    assert.equal(izzyParents[0].name, 'Diaz, Isabel');
    assert.equal(izzyParents[0].email2, '');

    // Role-aware identity lookup separates mother and daughter cleanly
    assert.equal(resolveRosterMemberByIdentity(summary, 'Diaz, Isabel "Izzy"', { isAdult: false }), izzyScout);
    assert.equal(resolveRosterMemberByIdentity(summary, 'Diaz, Isabel', { isAdult: true }), isabelMom);

    // 3. Scout holding Site Administrator remains isAdult: false
    const anna = summary.members.find((m) => m.name === 'Skillern, Anna W');
    assert.ok(anna);
    assert.equal(anna.isAdult, false);
    assert.equal(anna.userId, 'awei');
    assert.equal(summary.security.usersByUserId.get('awei')?.isAdult, false);
    assert.equal(anna.email2, 'alt@example.com'); // distinct email2 preserved

    // 4. Case-insensitive Email #2 deduplication
    const stuart = summary.members.find((m) => m.name === 'Schonfeld, Stuart');
    assert.equal(stuart.email, 'schstu@example.com');
    assert.equal(stuart.email2, '');
    assert.equal(isabelMom.email2, '');

    // 5. buildCarpoolWorkbook emits unique rows (header + unique members only)
    const wb = await buildCarpoolWorkbook({
      eventId: '9999',
      title: 'Dedupe Test Trip',
      date: '2026-12-31',
      drivers: [],
      scouts: [],
      adults: [],
    }, summary);
    const scoutSheet = wb.getWorksheet('Scout roster');
    const adultSheet = wb.getWorksheet('Adult roster');
    assert.equal(scoutSheet.rowCount, 1 + summary.scoutsCount);
    assert.equal(adultSheet.rowCount, 1 + summary.adultsCount);

    // 6. public/roster.html inline script compiles and strips patrol gender suffixes in Scouts in Troop
    const rosterHtml = fs.readFileSync(path.join(process.cwd(), 'public', 'roster.html'), 'utf8');
    const scriptMatches = [...rosterHtml.matchAll(/<script(?:\s+[^>]*)?>([\s\S]*?)<\/script>/gi)];
    const inlineScript = scriptMatches.map((m) => m[1]).find((s) => s.trim().length > 0);
    assert.ok(inlineScript, 'Expected inline script in public/roster.html');
    assert.doesNotThrow(() => new Function(inlineScript));
    assert.ok(inlineScript.includes('formatScoutPatrol(sc.patrol)'));
    assert.ok(inlineScript.includes('dedupeEmails([m.email, m.email2])'));
    assert.ok(inlineScript.includes('dedupeEmails([p.email, p.email2])'));
  });

  it('safely deduplicates contact info and emergency contacts without erroneous merges', async () => {
    const { cleanAndDedupePhones, areExactSamePersonName } = await import('../server.js');

    // Consolidates identical Home and Cell numbers
    assert.equal(cleanAndDedupePhones('H: (925) 555-0121 C: (925) 555-0121'), '(925) 555-0121');
    assert.equal(cleanAndDedupePhones('H: 9255550122 C: (925) 555 0122'), '(925) 555-0122');

    // Preserves distinct numbers
    assert.equal(
      cleanAndDedupePhones('H: 9255550123 C: (925) 555-0124 W: 9255550124'),
      '(925) 555-0123 / (925) 555-0124'
    );
    assert.equal(
      cleanAndDedupePhones('(925) 555-0125', '925-555-0126'),
      '(925) 555-0125 / (925) 555-0126'
    );

    // Exact same person names in different order match
    assert.ok(areExactSamePersonName('Allen, Hannah', 'Hannah Allen'));
    assert.ok(areExactSamePersonName('Alvarez, Tammy', 'Tammy alvarez'));
    assert.ok(areExactSamePersonName('Alden, Beth', 'Beth Alden'));
    assert.ok(areExactSamePersonName('Bennett, Darren', 'Darren Bennett'));

    // Nicknames vs full names are conservatively NOT merged to prevent incorrect assumptions
    assert.equal(areExactSamePersonName('Abbott, Kimberly', 'Kim Abbott'), false);
    assert.equal(areExactSamePersonName('Bennett, Jacqueline', 'Jackie Bennett'), false);
    assert.equal(areExactSamePersonName('Abbott, Charles', 'Chuck Abbott'), false);
    assert.equal(areExactSamePersonName('Alvarez, Tammy', 'armando alvarez'), false);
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
        name: 'Clark, Alison',
        phone: '925-555-0199',
        seats: 4, // 3 passenger seats
        attending: 'Y',
        drivingToFrom: 'Both',
        comment: 'Taking Maya and Clara',
        registeredVehicle: 'Subaru Outback 2022',
        claimedScoutsTo: ['Larson, Maya', 'Allen, Clara'],
        claimedScoutsFrom: ['Larson, Maya', 'Allen, Clara'],
        isCompliant: true,
      },
      {
        name: 'Kendrick, David',
        phone: '925-555-0188',
        seats: 3, // 2 passenger seats
        attending: 'Y',
        drivingToFrom: 'To',
        comment: 'Driving TO only',
        registeredVehicle: 'Ford F-150',
        claimedScoutsTo: ['Kendrick, Luke'],
        claimedScoutsFrom: [],
        isCompliant: false,
      },
    ],
    scouts: [
      {
        name: 'Larson, Maya',
        patrol: 'Sun Bear',
        permissionGiven: 'Yes',
        medicalNeeded: 'None',
        parentNames: 'Nadia Larson',
        parentPhone: '925-555-1111',
        age: '13',
        grade: '8',
      },
      {
        name: 'Allen, Clara',
        patrol: 'Sun Bear',
        permissionGiven: 'Yes',
        medicalNeeded: 'A B',
        parentNames: 'Hannah Allen',
        parentPhone: '925-555-2222',
        age: '12',
        grade: '7',
      },
      {
        name: 'Kendrick, Luke',
        patrol: 'Gator',
        permissionGiven: 'Yes',
        medicalNeeded: 'None',
        parentNames: 'David Kendrick',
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
    assert.equal(row1.getCell(STANDARD_TABULAR_COLUMNS.length).value, 'Booster Plan');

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
    assert.ok(tripLegs.includes('TO only'), 'Should have "TO only" for Kendrick David who only drives TO');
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
          name: 'Clark, Alison',
          seats: 3,
          riders: [{ name: 'Custom, ScoutA', type: 'scout' }],
        },
      ],
      fromDrivers: [
        {
          name: 'Clark, Alison',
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
          name: 'Clark, Alison',
          attending: 'Y',
          seats: 4,
          drivingToFrom: 'Both',
          // Driver comment parsing yields First Last or objects with originalName
          claimedScoutsTo: [
            { name: 'Maya Larson', originalName: 'Larson, Maya', status: 'confirmed' },
            { name: 'Clara Allen', originalName: 'Allen, Clara', status: 'confirmed' },
          ],
          claimedScoutsFrom: [
            { name: 'Maya Larson', originalName: 'Larson, Maya', status: 'confirmed' },
            { name: 'Clara Allen', originalName: 'Allen, Clara', status: 'confirmed' },
          ],
        },
      ],
      scouts: [
        {
          name: 'Larson, Maya',
          patrol: 'Sun Bear',
          parentNames: 'Nadia Larson',
          parentPhone: '925-555-1111',
          age: '13',
          grade: '8',
          rank: 'First Class',
        },
        {
          name: 'Allen, Clara',
          patrol: 'Sun Bear',
          parentNames: 'Hannah Allen',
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

    // 1. Check Maya on driver row
    const mayaDriverRow = rows.find(r => r.driver && r.driver.includes('Clark') && r.rider.includes('Larson, Maya'));
    assert.ok(mayaDriverRow, 'Maya Larson must appear on a driver row');
    assert.equal(mayaDriverRow.patrol, 'Sun Bear', 'Patrol must be populated on driver row');
    assert.equal(mayaDriverRow.parentNames, 'Nadia Larson', 'Parent names must be populated on driver row');
    assert.equal(mayaDriverRow.parentPhone, '925-555-1111', 'Parent phone must be populated on driver row');
    assert.equal(mayaDriverRow.age, '13', 'Age must be populated on driver row');
    assert.equal(mayaDriverRow.grade, '8', 'Grade must be populated on driver row');
    assert.equal(mayaDriverRow.rank, 'First Class', 'Rank must be populated on driver row');

    // 2. Check Clara on driver row
    const claraDriverRow = rows.find(r => r.driver && r.driver.includes('Clark') && r.rider.includes('Allen, Clara'));
    assert.ok(claraDriverRow, 'Clara Allen must appear on a driver row');
    assert.equal(claraDriverRow.patrol, 'Sun Bear');
    assert.equal(claraDriverRow.parentNames, 'Hannah Allen');

    // 3. Check unassigned rows
    const unassignedRows = rows.filter(r => r.driver === '(Unassigned)');
    assert.equal(unassignedRows.length, 2, 'Should have exactly 2 unassigned rows (1 for TO, 1 for FROM for Sam Unassigned)');
    unassignedRows.forEach(ur => {
      assert.ok(ur.rider.includes('Unassigned, Sam'), 'Only Sam Unassigned should appear in unassigned rows');
      assert.ok(!ur.rider.includes('Larson'), 'Assigned scout Maya Larson must NOT appear in unassigned rows');
      assert.ok(!ur.rider.includes('Allen'), 'Assigned scout Clara Allen must NOT appear in unassigned rows');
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
      await fsStore.saveEventState('1985', { drivers: { 'Turner, Blake': { gearCapacity: 'Large' } } });
      await fsStore.appendAuditEntry('1985', {
        entryType: 'change',
        actor: { userId: 'KMiller', displayName: 'Kim Miller' },
        driver: { name: 'Turner, Blake', displayName: 'Blake Turner' },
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
      assert.equal(evState.drivers['Turner, Blake'].gearCapacity, 'Large');

      const allAudit = await fsStore.getAuditEntries('1985');
      assert.equal(allAudit.length, 2);
      const onlyChanges = await fsStore.getAuditEntries('1985', { entryType: 'change' });
      assert.equal(onlyChanges.length, 1);
      assert.equal(onlyChanges[0].actor.userId, 'KMiller');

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

        // Missing GitHub file (404) should be negative-cached so repeated reads skip redundant GitHub requests
        let missingGetCalls = 0;
        const origCountingFetch = mockFetch;
        const countingStore = createStorage({
          dataDir: hybridDir,
          githubRepo: 'troop402/troop-api-data',
          githubToken: 'test-token',
          fetchImpl: async (url, init) => {
            if (String(url).includes('event-missing-state.json') && (init?.method || 'GET') === 'GET') {
              missingGetCalls += 1;
            }
            return origCountingFetch(url, init);
          },
        });
        assert.equal(await countingStore.readJson('events/event-missing-state.json'), null);
        assert.equal(missingGetCalls, 1);
        assert.equal(await countingStore.readJson('events/event-missing-state.json'), null);
        assert.equal(missingGetCalls, 1, 'Second read of absent file must hit negative miss cache');
        await countingStore.writeJson('events/event-missing-state.json', { drivers: {} });
        assert.deepEqual(await countingStore.readJson('events/event-missing-state.json'), { drivers: {} });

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
      'Y,"Miller, Kim",(925) 555-1001,,kim@example.com,Committee Member,',
      'Y,"Reed, Valerie",(925) 555-1002,,valerie@example.com,,',
      'Y,"Sutton, Cindy",(925) 555-1003,,cindy@example.com,ASM,',
      'Y,"Bennett, Darren",,(925) 555-2000,darren@example.com,,',
      'Y,"Bennett, Jacqueline",,(925) 555-2000,jackie@example.com,,',
      'N,"Reed, Jordan",(925) 555-1002,,jordan@example.com,,Falcon',
      'Y,"Admin, Super",(925) 555-9999,,admin@example.com,,',
    ].join('\n');

    const userPerm45973Csv = [
      'User Name,User ID,Role,Role Description',
      '"Miller, Kim",KMiller,Adult,A parent or adult leader',
      '"Miller, Kim",KMiller,Adult Leader,An adult in a leadership position',
      '"Miller, Kim",KMiller,Event Planner,Create and maintain upcoming events',
      '"Reed, Valerie",VReed,Adult,A parent or adult leader',
      '"Reed, Valerie",VReed,Event Planner,Create and maintain upcoming events',
      '"Sutton, Cynthia ""Cindy""",CSutton,Adult,A parent or adult leader',
      '"Sutton, Cynthia ""Cindy""",CSutton,ASM Leader,Access to all tasks',
      '"Bennett, Darren",DBennett,Adult,A parent or adult leader',
      '"Bennett, Jacqueline",JBennett,Adult,A parent or adult leader',
      '"Reed, Jordan",JReed,Scout,A Boy Scout',
      '"Reed, Jordan",JReed,Scout Leader,Leader of scouts',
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

    // Quoted nickname user links cleanly to roster record "Sutton, Cindy"
    const cindy = security.usersByUserId.get('csutton');
    assert.ok(cindy);
    assert.equal(cindy.linkedToRoster, true);
    assert.equal(cindy.name, 'Sutton, Cindy');
    assert.deepEqual(cindy.phones, ['9255551003']);

    // Shared home phone indexes both spouses cleanly
    const bennettMatches = security.usersByPhone.get('9255552000');
    assert.equal(bennettMatches.length, 2);

    // Capability checks strictly driven by TWH Task "Maintain Events"
    const kimCaps = resolveUserCapabilities(security.usersByUserId.get('kmiller'), security);
    assert.deepEqual(kimCaps, { canView: true, canDrive: true, canCoordinate: true, canAdmin: false });

    const valerieCaps = resolveUserCapabilities(security.usersByUserId.get('vreed'), security);
    assert.deepEqual(valerieCaps, { canView: true, canDrive: true, canCoordinate: true, canAdmin: false });

    const cindyCaps = resolveUserCapabilities(cindy, security);
    assert.deepEqual(cindyCaps, { canView: true, canDrive: true, canCoordinate: true, canAdmin: false });

    const darrenCaps = resolveUserCapabilities(security.usersByUserId.get('dbennett'), security);
    assert.deepEqual(darrenCaps, { canView: true, canDrive: true, canCoordinate: false, canAdmin: false });

    const jordanCaps = resolveUserCapabilities(security.usersByUserId.get('jreed'), security);
    assert.deepEqual(jordanCaps, { canView: true, canDrive: false, canCoordinate: false, canAdmin: false });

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
      actor: { userId: 'KMiller', name: 'Miller, Kim', displayName: 'Kim Miller' },
      driverName: 'Turner, Blake',
      before: { comment: 'Driving Paige', seats: 4, drivingToFrom: 'Both' },
      after: { comment: 'Driving Paige & Maddie', seats: 5, drivingToFrom: 'Both' },
      source: 'coordinator',
    });

    assert.equal(entry.entryType, 'change');
    assert.equal(entry.actor.userId, 'KMiller');
    assert.equal(entry.driver.displayName, 'Blake Turner');
    assert.equal(entry.changes.length, 2);
    assert.ok(entry.summary.includes('Kim Miller'));
    assert.equal(entry.snapshot.before.comment, 'Driving Paige');
    assert.equal(entry.snapshot.after.comment, 'Driving Paige & Maddie');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'troop-api-audit-test-'));
    try {
      const store = createStorage({ dataDir: tmpDir, githubRepo: '', githubToken: '' });
      const driversV1 = [
        { name: 'Turner, Blake', comment: 'Driving Paige', seats: 4, drivingToFrom: 'Both', attending: 'Y' },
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
        { name: 'Turner, Blake', comment: 'Driving Paige & Maddie', seats: 4, drivingToFrom: 'Both', attending: 'Y' },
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

    // Scout can view / and /carpool.html, but gets clean 403 on /coordinator.html, /admin.html, and /api/storage/status
    const scoutHome = await fetch(`${baseUrl}/`, { headers: { Cookie: scoutCookie }, redirect: 'manual' });
    assert.equal(scoutHome.status, 200);

    const scoutCarpool = await fetch(`${baseUrl}/carpool.html?id=1985`, { headers: { Cookie: scoutCookie }, redirect: 'manual' });
    assert.equal(scoutCarpool.status, 200);

    const scoutCoord = await fetch(`${baseUrl}/coordinator.html?id=1985`, { headers: { Cookie: scoutCookie }, redirect: 'manual' });
    assert.equal(scoutCoord.status, 403);
    const deniedHtml = await scoutCoord.text();
    assert.ok(deniedHtml.includes('Access Denied') && deniedHtml.includes('/shared/auth.js'));

    const scoutAdmin = await fetch(`${baseUrl}/admin.html`, { headers: { Cookie: scoutCookie }, redirect: 'manual' });
    assert.equal(scoutAdmin.status, 403);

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
    assert.equal(coordStorage.status, 403);
    const scoutEventsHtml = await fetch(`${baseUrl}/events.html`, { headers: { Cookie: scoutCookie } });
    assert.equal(scoutEventsHtml.status, 200);
    const scoutFaqHtml = await fetch(`${baseUrl}/faq.html`, { headers: { Cookie: scoutCookie } });
    assert.equal(scoutFaqHtml.status, 200);
    const scoutAdminHtml = await fetch(`${baseUrl}/admin.html`, { headers: { Cookie: scoutCookie } });
    assert.equal(scoutAdminHtml.status, 403);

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
  const allHtmlFiles = fs.readdirSync(publicDir).filter((f) => f.endsWith('.html'));
  const authenticatedHtmlFiles = allHtmlFiles.filter((f) => f !== 'login.html' && f !== 'setup.html' && f !== 'unsubscribe.html');

  it('requires every authenticated HTML page to load the shared shell and contain zero hardcoded app keys', () => {
    for (const file of authenticatedHtmlFiles) {
      const content = fs.readFileSync(path.join(publicDir, file), 'utf8');
      assert.ok(content.includes('/shared/ui.css'), `${file} must include /shared/ui.css`);
      assert.ok(content.includes('/shared/person-utils.js'), `${file} must include /shared/person-utils.js`);
      assert.ok(content.includes('/shared/auth.js'), `${file} must include /shared/auth.js`);
      assert.ok(!content.includes('DEFAULT_TROOP_APP_KEY'), `${file} must not hardcode DEFAULT_TROOP_APP_KEY`);
    }
  });

  it('prevents unscoped bare header { CSS rules that could bleed into #troopGlobalAuthBar', () => {
    for (const file of allHtmlFiles) {
      const content = fs.readFileSync(path.join(publicDir, file), 'utf8');
      const styleBlocks = [...content.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]).join('\n');
      for (const line of styleBlocks.split('\n')) {
        const trimmed = line.trim();
        assert.ok(
          !/^header\s*\{/.test(trimmed),
          `${file} contains bare "header {" CSS rule that collides with #troopGlobalAuthBar — use "header:not(.troop-auth-bar) {" or a class`,
        );
      }
    }
  });

  it('enforces Style-Guide-First parity: every .troop-btn-* and .troop-card-* class used on app pages must exist in ui.css and style-guide.html', () => {
    for (const file of authenticatedHtmlFiles) {
      if (file === 'style-guide.html') continue;
      const content = fs.readFileSync(path.join(publicDir, file), 'utf8');
      const matches = new Set(content.match(/\btroop-(?:btn|card)-[a-z0-9-]+\b/g) || []);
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

  it('forbids hover-blocking inline background/color styles on buttons and removes retired pages', () => {
    assert.ok(!fs.existsSync(path.join(publicDir, 'manager.html')), 'public/manager.html must be removed');
    assert.ok(!fs.existsSync(path.join(publicDir, 'wireframe.html')), 'public/wireframe.html must be removed');

    for (const requiredCls of [
      '.troop-person-pop-head',
      '.troop-person-pop-name',
      '.troop-person-pop-role',
      '.troop-person-pop-body',
      '.troop-loading-title',
      '.troop-loading-sub',
      '.troop-btn-sm',
      '.troop-btn-xs',
      '.troop-mine-badge-muted',
    ]) {
      assert.ok(uiCss.includes(requiredCls), `public/shared/ui.css must define ${requiredCls}`);
    }

    assert.ok(!styleGuideHtml.toLowerCase().includes('@gmail' + '.com'), 'public/style-guide.html must not contain @gmail' + '.com member PII');

    for (const file of allHtmlFiles) {
      const content = fs.readFileSync(path.join(publicDir, file), 'utf8');
      assert.ok(!content.includes('Member Home'), `${file} must say "Home" instead of "Member Home"`);
      assert.ok(!/COORDINATOR_PASSWORD|coordinatorLockOverlay|coordinator-login/.test(content), `${file} must not reference retired coordinator password auth`);

      const tags = content.match(/<(?:button|a)\b[^>]*\bclass\s*=\s*"[^"]*\b(?:troop-btn|btn)\b[^"]*"[^>]*>/gi) || [];
      for (const tag of tags) {
        const styleMatch = tag.match(/\bstyle\s*=\s*"([^"]*)"/i);
        if (styleMatch) {
          const styleVal = styleMatch[1];
          assert.ok(
            !/(?:^|;)\s*(?:background|background-color|color|border-color)\s*:/i.test(styleVal),
            `${file} has inline color/background style on a button element (blocks :hover): ${tag}`,
          );
        }
      }
    }
  });

  it('prevents retired coordinator password auth and accidental real member PII leaks across runtime files', () => {
    const rootDir = path.join(__dirname, '..');
    const runtimeFiles = [
      'server.js',
      'secrets-vault.js',
      'notifications.js',
      'storage.js',
      'excel-export.js',
      'README.md',
      '.env.example',
      'openapi/openapi.yaml',
      ...allHtmlFiles.map((f) => path.join('public', f)),
      ...fs.readdirSync(path.join(publicDir, 'shared')).filter((f) => f.endsWith('.js')).map((f) => path.join('public', 'shared', f)),
    ];
    const retiredRe = new RegExp('COORDINATOR_' + 'PASSWORD|coordinatorLock' + 'Overlay|coordinator-' + 'login|/api/auth/' + 'refresh');
    const yahooDomain = ['@yahoo', '.com'].join('');
    const gmailDomain = ['@gmail', '.com'].join('');
    const forbiddenBsaIds = [['14171', '3280'].join(''), ['14155', '3648'].join('')];
    const allowedGmailAddresses = new Set([`troopdata${gmailDomain}`, `smtp${gmailDomain.slice(1)}`]);

    for (const rel of runtimeFiles) {
      const text = fs.readFileSync(path.join(rootDir, rel), 'utf8');
      assert.ok(!retiredRe.test(text), `${rel} must not contain retired coordinator password/refresh references`);
      assert.ok(!text.toLowerCase().includes(yahooDomain), `${rel} must not contain personal Yahoo email PII`);
      for (const bsaId of forbiddenBsaIds) {
        assert.ok(!text.includes(bsaId), `${rel} must not contain real BSA IDs`);
      }
      const gmailMatches = text.match(new RegExp(`[a-zA-Z0-9._%+-]+${gmailDomain.replace('.', '\\.')}`, 'gi')) || [];
      for (const addr of gmailMatches) {
        assert.ok(
          allowedGmailAddresses.has(addr.toLowerCase()),
          `${rel} contains unexpected Gmail address ${addr}; use @example.com or troopdata`,
        );
      }
    }
  });

  it('enforces canonical server-computed isCarpoolCandidate filtering on event list pages', () => {
    for (const file of ['events.html', 'admin.html']) {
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
      toRiders: ['Simone, Taylor', 'Alden, Chloe'],
      fromRiders: ['Taylor Simone', 'Chloe Alden'],
      drivingToFrom: 'To and From',
    });
    assert.equal(unified, 'Taylor Simone, Chloe Alden');
    assert.ok(unified.length <= 100);

    const split = formatDriverSelfServiceComment({
      toRiders: ['Simone, Taylor', 'Alden, Chloe'],
      fromRiders: ['Simone, Taylor'],
      drivingToFrom: 'To and From',
    });
    assert.equal(split, 'TO: Taylor Simone, Chloe Alden | FROM: Taylor Simone');
    assert.ok(split.length <= 100);

    const notDriving = formatDriverSelfServiceComment({
      toRiders: ['Simone, Taylor'],
      fromRiders: ['Simone, Taylor'],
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
      toRiders: ['Simone, Taylor'],
      fromRiders: ['Simone, Taylor'],
      toSeats: 1,
      fromSeats: 2,
      drivingToFrom: 'To and From',
    });
    assert.equal(splitSeatsComment, 'TO (1): Taylor Simone. FROM (2): Taylor Simone.');
    const parsed = parseDriverComments(
      [{ name: 'Simone, Jason', attending: 'Y', seats: 3, drivingToFrom: 'Both', comment: splitSeatsComment }],
      [{ name: 'Simone, Taylor', patrol: 'Sun Bear', attending: 'Y' }],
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
        assignedScoutsTo: [{ name: 'Simone, Taylor' }],
        assignedScoutsFrom: [{ name: 'Simone, Taylor' }],
      },
      {
        name: 'Turner, Blake',
        assignedScoutsTo: [{ name: 'Collins, Penny' }],
        assignedScoutsFrom: [{ name: 'Collins, Penny' }, { name: 'Alden, Chloe' }],
      },
    ];

    const conflicts = detectDriverRiderConflicts({
      driverName: 'Jason Simone',
      toRiders: ['Taylor Simone', 'Penny Collins'],
      fromRiders: ['Taylor Simone', 'Chloe Alden'],
      existingDrivers,
    });

    assert.equal(conflicts.length, 2);
    assert.ok(conflicts.some((c) => c.riderName === 'Penny Collins' && c.leg === 'TO' && c.previousDriver === 'Turner, Blake'));
    assert.ok(conflicts.some((c) => c.riderName === 'Chloe Alden' && c.leg === 'FROM' && c.previousDriver === 'Turner, Blake'));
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
      conflicts: [{ riderName: 'Penny Collins', leg: 'TO', previousDriver: 'Blake Turner' }],
    });
    assert.equal(fbRes.delivered, false);
    assert.equal(fbRes.provider, 'in-app');

    // 2. Resend HTTPS API transport
    let capturedResendReq = null;
    const resendNotifier = createNotifier(
      {
        RESEND_API_KEY: 're_test_123',
        EMAIL_FROM: 'Troop Data <carpool@troop.example>',
        NOTIFY_COORDINATOR_EMAILS: 'coord@troop.example',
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
      conflicts: [{ riderName: 'Penny Collins', leg: 'TO', previousDriver: 'Blake Turner' }],
      appBaseUrl: 'https://troop-api.example.com',
    });
    assert.equal(resendRes.delivered, true);
    assert.equal(resendRes.provider, 'resend');
    assert.equal(resendRes.messageId, 'resend_msg_42');
    assert.equal(capturedResendReq.url, 'https://api.resend.com/emails');
    assert.deepEqual(capturedResendReq.body.to, ['coord@troop.example']);
    assert.ok(capturedResendReq.body.subject.startsWith('[Troop Data]'));
    assert.equal(capturedResendReq.body.headers['In-Reply-To'], '<thread-event-2175@troop.example>');
    assert.equal(capturedResendReq.body.headers.References, '<thread-event-2175@troop.example>');
    assert.ok(capturedResendReq.body.headers['Thread-Topic'].includes('2175'));
    assert.ok(capturedResendReq.body.html.includes('Penny Collins'));

    // 3. Gmail App Password / SMTP transport + explicit override when both are set
    let capturedSmtpCfg = null;
    let capturedMailOpts = null;
    const smtpNotifier = createNotifier(
      {
        EMAIL_PROVIDER: 'smtp',
        RESEND_API_KEY: 're_ignored_because_override',
        GMAIL_USER: 'troopdata@gmail.com',
        GMAIL_APP_PASSWORD: 'abcd efgh ijkl mnop',
        NOTIFY_COORDINATOR_EMAILS: 'coord@troop.example',
      },
      {
        createTransport: (cfg) => {
          capturedSmtpCfg = cfg;
          return {
            sendMail: async (opts) => {
              capturedMailOpts = opts;
              return { messageId: '<smtp-99@example.com>' };
            },
          };
        },
      },
    );
    assert.equal(smtpNotifier.getStatus().provider, 'smtp');
    const smtpRes = await smtpNotifier.notifyConflict({
      eventId: '2175',
      actor: { name: 'Jason Simone' },
      conflicts: [{ riderName: 'Penny Collins', leg: 'FROM', previousDriver: 'Blake Turner' }],
    });
    assert.equal(smtpRes.delivered, true);
    assert.equal(smtpRes.provider, 'smtp');
    assert.equal(capturedSmtpCfg.host, 'smtp.gmail.com');
    assert.equal(capturedSmtpCfg.port, 465);
    assert.equal(capturedSmtpCfg.secure, true);
    assert.equal(capturedSmtpCfg.connectionTimeout, 10_000);
    assert.equal(capturedSmtpCfg.greetingTimeout, 10_000);
    assert.equal(capturedSmtpCfg.socketTimeout, 15_000);
    assert.ok(capturedMailOpts.subject.startsWith('[Troop Data]'));
    assert.equal(capturedMailOpts.inReplyTo, '<thread-event-2175@gmail.com>');
    assert.equal(capturedMailOpts.references, '<thread-event-2175@gmail.com>');
    assert.ok(capturedMailOpts.headers['Thread-Topic'].includes('2175'));
    assert.ok(capturedMailOpts.text.includes('Penny Collins'));

    // 4. verifyConnection() + fail-fast timeout hint for blocked SMTP ports
    const smtpVerifyOk = await createNotifier(
      { EMAIL_PROVIDER: 'smtp', GMAIL_USER: 'troopdata@gmail.com', GMAIL_APP_PASSWORD: 'app-pw' },
      { createTransport: () => ({ verify: async () => true, sendMail: async () => ({}) }) },
    ).verifyConnection();
    assert.equal(smtpVerifyOk.ok, true);
    assert.equal(smtpVerifyOk.provider, 'smtp');

    const timeoutNotifier = createNotifier(
      { EMAIL_PROVIDER: 'smtp', GMAIL_USER: 'troopdata@gmail.com', GMAIL_APP_PASSWORD: 'app-pw' },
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

  it('enforces self-scoping on /api/events/:id/my-driver-update, gates /admin to Site Admin, retires /manager, and exposes admin overview/audit', async () => {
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
        name: 'Taylor Simone',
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
        name: 'Kim Miller',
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

      // 2. Driver cannot edit a DIFFERENT driver's entry (strict self-scoping -> 403) and legacy driverName without driverId is rejected (400)
      const otherDriverRes = await fetch(`${baseUrl}/api/events/2175/my-driver-update`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: driverCookie },
        body: JSON.stringify({ driverId: 'adult:999', passengerSeats: 3 }),
      });
      assert.equal(otherDriverRes.status, 403);
      const otherDriverJson = await otherDriverRes.json();
      assert.ok(otherDriverJson.error.includes('scoped strictly'));

      const legacyDriverNameRes = await fetch(`${baseUrl}/api/events/2175/my-driver-update`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: driverCookie },
        body: JSON.stringify({ driverName: 'Turner, Blake', passengerSeats: 3 }),
      });
      assert.equal(legacyDriverNameRes.status, 400);

      // 3. Coordinator is blocked from /api/admin/* (403)
      for (const p of ['/api/admin/settings', '/api/storage/status']) {
        const res = await fetch(`${baseUrl}${p}`, { headers: { Cookie: coordCookie }, redirect: 'manual' });
        assert.equal(res.status, 403, `Coordinator should get 403 on ${p}, got ${res.status}`);
      }

      // 4. Site Admin gets 302 redirect on /admin -> /admin.html, 200 on /admin.html, and 404 on retired /manager & /manager.html
      const adminRedirectRes = await fetch(`${baseUrl}/admin`, { headers: { Cookie: adminCookie }, redirect: 'manual' });
      assert.equal(adminRedirectRes.status, 302, 'Admin should get 302 redirect on /admin');
      assert.equal(adminRedirectRes.headers.get('location'), '/admin.html');

      for (const retiredPath of ['/manager', '/manager.html']) {
        const retiredRes = await fetch(`${baseUrl}${retiredPath}`, { headers: { Cookie: adminCookie }, redirect: 'manual' });
        assert.equal(retiredRes.status, 404, `Retired route ${retiredPath} must return 404`);
      }

      const adminPageRes = await fetch(`${baseUrl}/admin.html`, { headers: { Cookie: adminCookie } });
      assert.equal(adminPageRes.status, 200);

      // Coordinator gets 200 on Tools & Settings console and role-scoped overview/audit without storage or secretsStatus
      const coordAdminHtmlRes = await fetch(`${baseUrl}/admin.html`, { headers: { Cookie: coordCookie } });
      assert.equal(coordAdminHtmlRes.status, 200, 'Coordinator should be able to access Tools & Settings /admin.html');
      const coordOvRes = await fetch(`${baseUrl}/api/admin/overview`, { headers: { Cookie: coordCookie } });
      assert.equal(coordOvRes.status, 200, 'Coordinator should receive role-scoped /api/admin/overview');
      const coordOv = await coordOvRes.json();
      assert.equal(coordOv.isSiteAdmin, false);
      assert.equal(coordOv.storage, undefined, 'Coordinator overview must omit storage internals');
      assert.equal(coordOv.secretsStatus, undefined, 'Coordinator overview must omit secretsStatus');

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

  it('preserves seats and riders across TWH (Both/To/From) and wizard (To and From/To Only/From Only) drivingToFrom labels', async () => {
    const { parseDriverComments } = await import('../server.js');
    const scouts = [
      { name: 'Simone, Riley', attending: 'Y', patrol: 'Eagles' },
      { name: 'Avery, Chloe', attending: 'Y', patrol: 'Eagles' },
    ];
    const drivers = [
      { name: 'Simone, Jason', seats: 4, drivingToFrom: 'To and From', attending: 'Y', comment: 'Riley Simone' },
      { name: 'Driver, Two', seats: 3, drivingToFrom: 'To Only', attending: 'Y', comment: 'Chloe Avery' },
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
    const nameMap = { 'Simone, Riley': { compact: 'Riley S.' } };
    const twhDriver = {
      name: 'Simone, Jason',
      attending: 'Y',
      drivingToFrom: 'Both',
      seats: 4,
      toSeats: 3,
      fromSeats: 3,
      claimedRidersTo: [{ name: 'Simone, Riley', type: 'scout' }],
      claimedRidersFrom: [{ name: 'Simone, Riley', type: 'scout' }],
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
      toRiders: ['Simone, Riley'],
      fromRiders: ['Simone, Riley'],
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
      'Scout,"Simone, Riley",06/20/27,Summer Camp',
      'Adult,"Simone, Jason",01/16/27,"Rocknasium - Davis!"',
      'Scout,"Simone, Riley",03/10/27,"Troop Meeting"',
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
    const summerScout = parsed.rows.find((r) => r.kind === 'Scout' && r.participant === 'Simone, Riley' && r.title === 'Summer Camp');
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
        name: 'Kim Miller',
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
      '"Simone, Jason",Y,,jason@example.com,family@example.com,925-555-1001',
      '"Simone, Riley",N,Eagles,family@example.com,,925-555-1002',
      '"Miller, Kim",Y,,kim@example.com,,925-555-2001',
    ].join('\n');
    const mock45973Csv = [
      '"User Name","User ID",Role,"Role Description"',
      '"Simone, Jason",jsimone,Adult,"Adult"',
      '"Simone, Jason",jsimone,"Event Planner","Coordinator"',
      '"Simone, Riley",rsimone,Scout,"Scout"',
      '"Miller, Kim",kmiller,"Site Administrator","Admin"',
    ].join('\n');
    const mock46073Csv = [
      '"Authorized Task","Task Description",Role,"Role Description"',
      '"Maintain Events","","Event Planner","Coordinator"',
      '"Sign Myself Up For Events","",Adult,"Adult"',
    ].join('\n');

    // Verify computeSecurityMaps indexes Email and Email #2 directly
    const mockMembersByName = new Map([
      ['simone, jason', { name: 'Simone, Jason', isAdult: true, email: 'jason@example.com', email2: 'family@example.com' }],
      ['simone, riley', { name: 'Simone, Riley', isAdult: false, email: 'family@example.com', email2: '' }],
    ]);
    const secCheck = computeSecurityMaps(mock45973Csv, mock46073Csv, mockMembersByName);
    assert.equal(secCheck.usersByEmail.get('jason@example.com')?.length, 1);
    assert.equal(secCheck.usersByEmail.get('family@example.com')?.length, 2);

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
        body: JSON.stringify({ email: 'nobody@example.com' }),
      });
      assert.equal(unknownRes.status, 404);
      assert.equal(sentEmails.length, 0);

      // 3. Single-account email flow: start -> wrong code rejected -> valid code succeeds -> replay rejected
      const startSingle = await fetch(`${baseUrl}/api/auth/login/email/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'kim@example.com' }),
      });
      assert.equal(startSingle.status, 200);
      assert.equal(sentEmails.length, 1);
      assert.match(sentEmails[0].subject, /^Security Code: \d{6}$/);
      assert.equal(sentEmails[0].threadKey, 'login');
      const singleCode = sentEmails[0].text.match(/\b(\d{6})\b/)[1];
      assert.ok(sentEmails[0].text.includes('Troop Data') && sentEmails[0].text.includes('OTP') && !sentEmails[0].text.includes('Carpool'));
      assert.ok(sentEmails[0].html.includes(`>${singleCode}<`), 'OTP code must render as one contiguous 6-digit block');
      assert.ok(sentEmails[0].html.includes('Troop Data') && sentEmails[0].html.includes('OTP') && !sentEmails[0].html.includes('Carpool'));

      const wrongCodeRes = await fetch(`${baseUrl}/api/auth/login/email/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'kim@example.com', code: '000000' }),
      });
      assert.equal(wrongCodeRes.status, 401);

      const validVerify = await fetch(`${baseUrl}/api/auth/login/email/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'kim@example.com', code: singleCode }),
      });
      assert.equal(validVerify.status, 200);
      const validVerifyJson = await validVerify.json();
      assert.equal(validVerifyJson.status, 'authenticated');
      assert.equal(validVerifyJson.user.userId, 'kmiller');
      const setCookieStr = (validVerify.headers.getSetCookie ? validVerify.headers.getSetCookie().join('; ') : validVerify.headers.get('set-cookie')) || '';
      assert.ok(setCookieStr.includes('twh_session='));

      // Replay must fail
      const replayRes = await fetch(`${baseUrl}/api/auth/login/email/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'kim@example.com', code: singleCode }),
      });
      assert.equal(replayRes.status, 401);

      // 4. Shared email (via Email #2 + Scout Email) returns disambiguate + verified twh_email_pick proof
      const startShared = await fetch(`${baseUrl}/api/auth/login/email/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'family@example.com' }),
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
        body: JSON.stringify({ email: 'family@example.com', code: sharedCode }),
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
        body: JSON.stringify({ userId: 'kmiller' }),
      });
      assert.equal(hijackSelect.status, 403);

      // Selecting legitimate account succeeds and issues twh_session
      const goodSelect = await fetch(`${baseUrl}/api/auth/login/email/select`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: pickCookieHeader },
        body: JSON.stringify({ userId: 'rsimone' }),
      });
      assert.equal(goodSelect.status, 200);
      const goodSelectJson = await goodSelect.json();
      assert.equal(goodSelectJson.user.userId, 'rsimone');
      const finalCookies = (goodSelect.headers.getSetCookie ? goodSelect.headers.getSetCookie().join('; ') : goodSelect.headers.get('set-cookie')) || '';
      assert.ok(finalCookies.includes('twh_session='), 'Selection must set twh_session cookie');

      // 5. Saving encrypted SMTP secret via Admin Settings updates notifier & redacts audit log
      const adminCookie = `twh_session=${encodeURIComponent(createSignedToken({
        userId: 'kmiller',
        name: 'Miller, Kim',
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
      'events.html',
      'roster.html',
      'notifications.html',
      'faq.html',
      'seatbelt-law.html',
      'login.html',
      'setup.html',
      'admin.html',
      'driver.html',
      'carpool.html',
      'coordinator.html',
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
    assert.ok(!adminHtml.includes('admin-settings-grid'), 'admin.html settings sections must stack one setting per line');
    assert.ok(adminHtml.includes('troop-info-btn') && adminHtml.includes('troop-tooltip'), 'admin.html settings must render (i) info tooltips');
    assert.ok(adminHtml.includes('devConfigLocalBanner') && adminHtml.includes('storageDevConfigNotice') && adminHtml.includes('configLocalOnly'), 'admin.html must surface local-only config isolation notices in dev');
    assert.ok(adminHtml.includes('settingPastEventGraceDays'), 'admin.html must configure grace period in days');
    assert.ok(adminHtml.includes('refreshAllCachesBtn'), 'admin.html must provide Clear & Refresh All Caches control');
    assert.ok(adminHtml.includes('id="testAdminEmailConnBtn"') && adminHtml.includes('adminEmailSmtpFields'), 'admin.html must include Test Email Connection and provider-grouped Email/SMTP fields');
    assert.ok(adminHtml.includes('❌ No Carpool'), 'admin.html must use ❌ No Carpool');
    assert.ok(adminHtml.indexOf('admin-settings-section" data-settings-section="advanced"') > 0 && adminHtml.indexOf('id="hostEnvReadOnlyBox"') > adminHtml.indexOf('data-settings-section="advanced"'), 'admin.html must place hostEnvReadOnlyBox at bottom of Settings');
    assert.ok(
      adminHtml.indexOf('data-settings-section="branding"') < adminHtml.indexOf('data-settings-section="general"'),
      'admin.html must place Branding settings section at the very top',
    );
    const authJs = fs.readFileSync(path.join(publicDir, 'shared', 'auth.js'), 'utf8');
    assert.ok(authJs.includes('Troop Data') && authJs.includes('getBranding') && !authJs.includes('troop-brand-suffix'), 'auth.js header brand must support white-label branding defaulting to Troop Data');
    for (const f of ['events.html', 'coordinator.html', 'style-guide.html']) {
      const content = fs.readFileSync(path.join(publicDir, f), 'utf8');
      assert.ok(content.includes('❌ No Carpool'), `${f} must use ❌ No Carpool`);
    }
    const setupHtml = fs.readFileSync(path.join(publicDir, 'setup.html'), 'utf8');
    assert.ok(setupHtml.includes('id="testSetupEmailBtn"'), 'setup.html must provide Test Email Connection button');
    const dockerfile = fs.readFileSync(path.join(__dirname, '..', 'Dockerfile'), 'utf8');
    assert.ok(dockerfile.includes('ENV NODE_ENV=production') && dockerfile.includes('EXPOSE 8080'));
    assert.ok(fs.existsSync(path.join(__dirname, '..', '.dockerignore')));
    for (const sec of ['general', 'branding', 'auth', 'twh', 'email', 'advanced']) {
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
      GMAIL_USER: 'troopdata@gmail.com',
      GMAIL_APP_PASSWORD: secretVal,
      EMAIL_FROM: 'Troop Data <troopdata@gmail.com>',
      NOTIFY_COORDINATOR_EMAILS: 'coord1@example.com, coord2@example.com',
    });
    const st = testNotifier.getStatus();
    assert.equal(st.provider, 'smtp');
    assert.equal(st.smtpHost, 'smtp.gmail.com');
    assert.equal(st.smtpPort, 465);
    assert.equal(st.smtpUser, 'troopdata@gmail.com');
    assert.equal(st.envDefaults.smtpHost, 'smtp.gmail.com');
    assert.equal(st.envDefaults.smtpPort, 465);
    assert.equal(st.envDefaults.smtpSecure, 'true');
    assert.equal(st.envDefaults.smtpUser, 'troopdata@gmail.com');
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
      '"Miller, Kim","Y","925-555-1111","kim@example.com","","Scoutmaster"',
      '"Driver, Dan","Y","925-555-2222","","","",""', // missing email
      '"Scout, NoPhone","N","","scout@example.com","Owls",""', // missing phone
      '"Scout, Complete","N","925-555-3333","complete@example.com","Owls","PL"',
    ].join('\n');
    const perm45973 = [
      '"User Name","User ID","Role","Role Description"',
      '"Miller, Kim","kmiller","Site Administrator","Admin"',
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
    cache.adultTrainingMap = new Map([['miller, kim', { active: true }]]);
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
        userId: 'kmiller',
        name: 'Miller, Kim',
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

describe('v0.3.1-alpha White-Label, Compliance Engine, Home, FAQs, Logistics & Dual-Mode Carpool', () => {
  it('computes white-label getAppBranding() and serves dynamic /manifest.webmanifest without hardcoded 402', async () => {
    const {
      app,
      storage,
      getAppBranding,
      saveAppSettings,
      resetAppSettingsCache,
    } = await import('../server.js');

    assert.deepEqual(getAppBranding({}), {
      organizationName: '',
      appName: '',
      displayName: 'Troop Data',
      shortName: 'Troop Data',
      publicBaseUrl: '',
    });
    assert.equal(getAppBranding({ organizationName: 'Troop 123' }).displayName, 'Troop 123 Data');
    assert.equal(getAppBranding({ organizationName: 'Troop 123', appName: 'Custom Carpool' }).displayName, 'Custom Carpool');

    const origReadJson = storage.readJson;
    const origWriteJson = storage.writeJson;
    const memJson = new Map();
    const server = app.listen(0);
    await new Promise((r) => server.once('listening', r));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    try {
      storage.readJson = async (p) => (memJson.has(p) ? JSON.parse(JSON.stringify(memJson.get(p))) : null);
      storage.writeJson = async (p, obj) => { memJson.set(p, JSON.parse(JSON.stringify(obj))); };

      resetAppSettingsCache();
      let res = await fetch(`${baseUrl}/manifest.webmanifest`);
      assert.equal(res.status, 200);
      let mf = await res.json();
      assert.equal(mf.name, 'Troop Data');

      await saveAppSettings({ organizationName: 'Troop 777' }, { actor: { userId: 'test' } });
      res = await fetch(`${baseUrl}/manifest.webmanifest`);
      mf = await res.json();
      assert.equal(mf.name, 'Troop 777 Data');
    } finally {
      storage.readJson = origReadJson;
      storage.writeJson = origWriteJson;
      resetAppSettingsCache();
      await new Promise((r) => server.close(r));
    }
  });

  it('evaluates event-end-date compliance, >72h Part C medical requirement, annual deadline, and adult SYT/AB-506/Live Scan', async () => {
    const { evaluateMemberCompliance } = await import('../server.js');
    const nowDate = new Date('2026-06-01T12:00:00Z');
    const eventEndBeforeExp = new Date('2026-06-20T12:00:00Z');
    const eventEndAfterExp = new Date('2026-07-05T12:00:00Z');

    // Med Part A completed 2025-06-10 expires 2026-06-30 (valid on June 20, expired on July 5!)
    const scoutMember = {
      isAdult: false,
      name: 'Scout, Alex',
      bsaRegistrationEnds: '12/31/2026',
      medicalPartA: '06/10/2025',
      medicalPartB: '06/10/2025',
      medicalPartC: '',
      swimLevel: 'Swimmer',
      swimDate: '05/01/2026',
      cellPhone: '925-555-0100',
      email: 'alex@example.com',
    };
    const okShortTrip = evaluateMemberCompliance(scoutMember, {
      nowDate,
      targetDate: eventEndBeforeExp,
      eventDurationHours: 48,
    });
    assert.equal(okShortTrip.medical.partA.status, 'expiring_soon');
    assert.equal(okShortTrip.medical.partCRequired, false);
    assert.equal(okShortTrip.warnings.length, 0);

    const failsBeforeEndTrip = evaluateMemberCompliance(scoutMember, {
      nowDate,
      targetDate: eventEndAfterExp,
      eventDurationHours: 96, // >72h triggers Part C requirement
      annualMedFormDeadline: '07-05', // 2026-06-30 expiry is <= 2026-07-05 deadline & within 45d
    });
    assert.equal(failsBeforeEndTrip.medical.partA.expiresBeforeTarget, true);
    assert.equal(failsBeforeEndTrip.medical.partA.status, 'expired');
    assert.equal(failsBeforeEndTrip.medical.partCRequired, true);
    assert.equal(failsBeforeEndTrip.medical.annualMedDeadlineDue, true);
    assert.ok(failsBeforeEndTrip.warnings.some((w) => w.includes('before event ends')));
    assert.ok(failsBeforeEndTrip.warnings.some((w) => w.includes('Part C')));

    const adultMissingLiveScan = evaluateMemberCompliance(
      { isAdult: true, name: 'Parent, Pat', sytStatus: 'Current', bsaRegistrationEnds: '12/31/2026', cellPhone: '925-555-0101', email: 'pat@example.com' },
      {
        nowDate,
        targetDate: eventEndBeforeExp,
        adultTrainingInfo: {
          hasAb506: true,
          ab506Completed: '01/15/2026',
          hasLiveScan: false,
          courses: [{ training: 'SYT Youth Protection', completed: '02/01/2026', expires: '02/28/2028' }],
        },
      },
    );
    assert.equal(adultMissingLiveScan.training.syt.status, 'current');
    assert.equal(adultMissingLiveScan.training.ab506.status, 'current');
    assert.equal(adultMissingLiveScan.training.liveScan.status, 'missing');
    assert.ok(adultMissingLiveScan.warnings.some((w) => /live\s*scan/i.test(w)));
  });

  it('serves /api/home (sticky compliance vs dismissable Venmo opt-in), /api/me/profile gates, FAQs, pin, logistics & reminder dry-run', async () => {
    const {
      app,
      storage,
      cache,
      notifier,
      createSignedToken,
      resetAppSettingsCache,
      normalizeEventLogistics,
      DEFAULT_FAQS,
    } = await import('../server.js');

    const origReadJson = storage.readJson;
    const origWriteJson = storage.writeJson;
    const origAppendAudit = storage.appendAuditEntry;
    const origGetCache = storage.getCache;
    const origListEventIds = storage.listEventStateIds;
    const origSendEmail = notifier.sendEmail;
    const origEnvOwner = process.env.OWNER_EMAIL;
    const prevRosterSummary = cache.rosterSummary;
    const prevRosterTs = cache.rosterTimestamp;
    const prevEvents = cache.events;
    const prevEventsTs = cache.eventsTimestamp;
    const prevTraining = cache.adultTrainingMap;
    const prevTrainingTs = cache.adultTrainingTimestamp;

    const memJson = new Map();
    const auditEntries = [];
    const capturedEmails = [];
    const server = app.listen(0);
    await new Promise((r) => server.once('listening', r));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    try {
      storage.readJson = async (p) => (memJson.has(p) ? JSON.parse(JSON.stringify(memJson.get(p))) : null);
      storage.writeJson = async (p, obj) => { memJson.set(p, JSON.parse(JSON.stringify(obj))); };
      storage.appendAuditEntry = async (p, entry) => { auditEntries.push({ p, entry }); };
      storage.getCache = async () => null;
      storage.listEventStateIds = async () => new Set(['2050']);
      notifier.sendEmail = async (opts) => {
        capturedEmails.push(opts);
        return { delivered: false, provider: 'test-stub', recipients: opts?.to || [] };
      };
      process.env.OWNER_EMAIL = 'owner-check@example.com';
      memJson.set('config/app-settings.json', { coordinatorNotifyEmails: 'coord-check@example.com', notifyOwnerOnAdminEmails: false });
      resetAppSettingsCache();

      cache.rosterTimestamp = Date.now();
      cache.adultTrainingTimestamp = Date.now();
      cache.adultTrainingMap = new Map([
        ['driver, dan', { name: 'Driver, Dan', hasAb506: true, ab506Completed: '01/10/2026', hasLiveScan: true, liveScanCompleted: '01/10/2026', courses: [] }],
        ['parent, pat', { name: 'Parent, Pat', hasAb506: true, ab506Completed: '01/10/2026', hasLiveScan: true, liveScanCompleted: '01/10/2026', courses: [] }],
      ]);
      cache.eventsTimestamp = Date.now();
      cache.events = [
        { id: '2050', title: 'Spring Coastal Campout', start: '2099-05-01 08:00 AM', end: '2099-05-03 12:00 PM', location: 'Point Reyes', isCarpoolCandidate: true },
      ];
      const patRec = {
        userId: 'pparent',
        name: 'Parent, Pat',
        displayName: 'Pat Parent',
        isAdult: true,
        email: 'pat@example.com',
        cellPhone: '925-555-1111',
        medicalPartA: '', // missing med form -> sticky tier 1
        bsaRegistrationEnds: '12/31/2027',
        sytStatus: 'Current',
      };
      const samRec = {
        userId: 'sparent',
        name: 'Parent, Sam',
        displayName: 'Sam Parent',
        isAdult: false,
        patrol: 'Eagles',
        email: 'sam@example.com',
        cellPhone: '',
        medicalPartA: '05/01/2025',
        medicalPartB: '05/01/2025',
        bsaRegistrationEnds: '12/31/2027',
      };
      const danRec = {
        userId: 'ddriver',
        name: 'Driver, Dan',
        displayName: 'Dan Driver',
        isAdult: true,
        email: 'dan@example.com',
        cellPhone: '925-555-2222',
        medicalPartA: '05/01/2026',
        medicalPartB: '05/01/2026',
        bsaRegistrationEnds: '12/31/2027',
        sytStatus: 'Current',
      };
      const noVenmoRec = {
        userId: 'nvenmo',
        name: 'Driver, NoVenmo',
        displayName: 'NoVenmo Driver',
        isAdult: true,
        email: 'novenmo@example.com',
        cellPhone: '925-555-3333',
        medicalPartA: '05/01/2026',
        medicalPartB: '05/01/2026',
        bsaRegistrationEnds: '12/31/2027',
        sytStatus: 'Current',
      };
      const members = [patRec, samRec, danRec, noVenmoRec];
      const membersByName = new Map();
      members.forEach((m) => {
        membersByName.set(m.name.toLowerCase(), m);
        membersByName.set(m.displayName.toLowerCase(), m);
      });
      cache.rosterSummary = {
        members,
        adults: members.filter((m) => m.isAdult),
        scouts: members.filter((m) => !m.isAdult),
        membersByName,
        crossRef: {
          adultToScouts: new Map([['parent, pat', [{ name: 'Parent, Sam', displayName: 'Sam Parent' }]]]),
          scoutToParents: new Map([['parent, sam', [{ name: 'Parent, Pat', displayName: 'Pat Parent' }]]]),
        },
      };

      // Seed carpool state cache so Sam Parent rides TO with Dan Driver (Venmo) and FROM with NoVenmo Driver
      cache.carpoolByEventId.set('2050', {
        timestamp: Date.now(),
        data: {
          meta: { id: '2050', title: 'Spring Coastal Campout', start: '2099-05-01 08:00 AM', end: '2099-05-03 12:00 PM' },
          drivers: [
            {
              name: 'Driver, Dan',
              displayName: 'Dan Driver',
              attending: 'Y',
              seats: 4,
              claimedScouts: [{ name: 'Parent, Sam', displayName: 'Sam Parent' }],
              claimedScoutsTo: [{ name: 'Parent, Sam', displayName: 'Sam Parent' }],
              claimedScoutsFrom: [],
            },
            {
              name: 'Driver, NoVenmo',
              displayName: 'NoVenmo Driver',
              attending: 'Y',
              seats: 3,
              claimedScouts: [{ name: 'Parent, Sam', displayName: 'Sam Parent' }],
              claimedScoutsTo: [],
              claimedScoutsFrom: [{ name: 'Parent, Sam', displayName: 'Sam Parent' }],
            },
          ],
          scouts: [
            { name: 'Parent, Sam', displayName: 'Sam Parent', assignedDriver: 'Driver, Dan', rideDirection: 'TO', parents: [{ name: 'Parent, Pat', email: 'pat@example.com' }] },
          ],
          adults: [],
          stats: { totalSeatsOffered: 6, totalAttendingScouts: 1, seatBalance: 5, unassignedScoutsCount: 0 },
        },
      });

      const parentCookie = `twh_session=${encodeURIComponent(createSignedToken({
        userId: 'pparent',
        name: 'Parent, Pat',
        isAdult: true,
        relatedScouts: [{ name: 'Parent, Sam', displayName: 'Sam Parent' }],
        authMethod: 'email_otp',
        capabilities: { canView: true, canDrive: true, canCoordinate: false, canAdmin: false },
      }))}`;
      const driverCookie = `twh_session=${encodeURIComponent(createSignedToken({
        userId: 'ddriver',
        name: 'Driver, Dan',
        isAdult: true,
        authMethod: 'email_otp',
        capabilities: { canView: true, canDrive: true, canCoordinate: false, canAdmin: false },
      }))}`;
      const scoutCookie = `twh_session=${encodeURIComponent(createSignedToken({
        userId: 'sparent',
        name: 'Parent, Sam',
        isAdult: false,
        authMethod: 'email_otp',
        capabilities: { canView: true, canDrive: false, canCoordinate: false, canAdmin: false },
      }))}`;
      const coordCookie = `twh_session=${encodeURIComponent(createSignedToken({
        userId: 'coord1',
        name: 'Coordinator, One',
        isAdult: true,
        authMethod: 'demo',
        capabilities: { canView: true, canDrive: true, canCoordinate: true, canAdmin: false },
      }))}`;

      // 1. Venmo opt-in checkbox gate + Scout 403 + Email 400 + Email change request
      let profRes = await fetch(`${baseUrl}/api/me/profile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: driverCookie },
        body: JSON.stringify({ venmoShareConsent: false, venmoHandle: '@DanShouldBeCleared' }),
      });
      assert.equal(profRes.status, 200);
      let profJson = await profRes.json();
      assert.equal(profJson.profile.venmoHandle, '', 'Venmo handle must stay hidden/cleared unless consent checkbox checked');

      profRes = await fetch(`${baseUrl}/api/me/profile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: driverCookie },
        body: JSON.stringify({ venmoShareConsent: true, venmoHandle: '@Dan-Driver' }),
      });
      assert.equal(profRes.status, 200);
      profJson = await profRes.json();
      assert.equal(profJson.profile.venmoHandle, '@Dan-Driver');

      const scoutTwhRes = await fetch(`${baseUrl}/api/me/profile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: scoutCookie },
        body: JSON.stringify({ twhUpdates: { cellPhone: '925-555-9999' } }),
      });
      assert.equal(scoutTwhRes.status, 403, 'Scouts must be blocked from writing TWH contact info');

      const parentEmailRes = await fetch(`${baseUrl}/api/me/profile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: parentCookie },
        body: JSON.stringify({ twhUpdates: { email: 'new@example.com' } }),
      });
      assert.equal(parentEmailRes.status, 400, 'Direct email edits must be blocked');

      const emailReqRes = await fetch(`${baseUrl}/api/me/email-change-request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: parentCookie },
        body: JSON.stringify({ requestedEmail: 'newpat@example.com', reason: 'Switched ISP' }),
      });
      assert.equal(emailReqRes.status, 200);
      assert.ok(auditEntries.some((x) => x.entry.entryType === 'email_change_request'));
      assert.equal(capturedEmails.length, 1);
      assert.ok(capturedEmails[0].to.includes('coord-check@example.com'), 'Coordinator email must receive email-change request');
      assert.ok(!capturedEmails[0].to.includes('owner-check@example.com'), 'OWNER_EMAIL must not be copied unless notifyOwnerOnAdminEmails is enabled');

      memJson.set('config/app-settings.json', { coordinatorNotifyEmails: 'coord-check@example.com', notifyOwnerOnAdminEmails: true });
      resetAppSettingsCache();
      const emailReqWithOwnerRes = await fetch(`${baseUrl}/api/me/email-change-request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: parentCookie },
        body: JSON.stringify({ requestedEmail: 'newpat2@example.com', reason: 'Second test' }),
      });
      assert.equal(emailReqWithOwnerRes.status, 200);
      assert.equal(capturedEmails.length, 2);
      assert.ok(capturedEmails[1].to.includes('owner-check@example.com'), 'OWNER_EMAIL must be copied when notifyOwnerOnAdminEmails is enabled');
      memJson.set('config/app-settings.json', { coordinatorNotifyEmails: 'coord-check@example.com', notifyOwnerOnAdminEmails: false });
      resetAppSettingsCache();

      // Booster toggle for scout (ID-only; legacy targetMemberName rejected with 400)
      const legacyBoosterRes = await fetch(`${baseUrl}/api/me/profile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: parentCookie },
        body: JSON.stringify({ targetMemberName: 'Parent, Sam', boosterStatus: 'needs_booster' }),
      });
      assert.equal(legacyBoosterRes.status, 400, 'Legacy targetMemberName-only requests must return 400');

      const boosterRes = await fetch(`${baseUrl}/api/me/profile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: parentCookie },
        body: JSON.stringify({ targetMemberId: 'user:sparent', boosterStatus: 'needs_booster' }),
      });
      assert.equal(boosterRes.status, 200);
      assert.equal((await boosterRes.json()).profile.boosterStatus, 'needs_booster');

      // 2. Member Home /api/home shows Tier 1 sticky compliance + Tier 2 immediate Venmo prompt
      const homeRes = await fetch(`${baseUrl}/api/home`, { headers: { Cookie: parentCookie } });
      assert.equal(homeRes.status, 200);
      const homeJson = await homeRes.json();
      assert.ok(homeJson.notifications.some((n) => n.tier === 1 && !n.dismissable), 'Tier 1 sticky compliance alert expected');
      const announceNotif = homeJson.notifications.find((n) => n.id === 'announce:ca-ab-435');
      assert.ok(announceNotif && announceNotif.severity === 'announcement' && !announceNotif.dismissable && announceNotif.actionHref === '/seatbelt-law.html', 'Home notifications must include non-dismissable CA AB 435 announcement');
      const venmoNotif = homeJson.notifications.find((n) => String(n.id || '').startsWith('venmo:2050:') && n.dismissable);
      assert.ok(venmoNotif, 'Dismissable Venmo gas prompt should appear immediately for opted-in driver');
      assert.ok(!venmoNotif.title.includes(' on ') && venmoNotif.title.includes('Spring Coastal Campout'), 'Notification title must omit "on" before event name');
      assert.ok(!venmoNotif.detail.includes('optional') && venmoNotif.detail.includes('gas share'), 'Notification detail must omit "optional" before gas share');
      assert.equal(venmoNotif.driverPhone, '(925) 555-2222');
      assert.ok(venmoNotif.venmoUrl.includes('https://venmo.com/u/Dan-Driver'));

      const rideNotif = homeJson.notifications.find((n) => String(n.id || '').startsWith('ride:2050:') && n.dismissable);
      assert.ok(rideNotif && rideNotif.type === 'ride', 'Dismissable ride alert expected even when driver has no Venmo');
      assert.equal(rideNotif.driverPhone, '(925) 555-3333');
      assert.equal(rideNotif.venmoHandle, '');
      assert.equal(rideNotif.venmoUrl, '');
      assert.ok(!rideNotif.title.includes(' on ') && rideNotif.title.includes('Spring Coastal Campout'));

      // 3. Reject dismissing sticky notification or announcement; allow dismissing venmo/ride notifications + record audit log
      const denyDismiss = await fetch(`${baseUrl}/api/notifications/dismiss`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: parentCookie },
        body: JSON.stringify({ key: 'compliance:adult:med' }),
      });
      assert.equal(denyDismiss.status, 400);

      const denyAnnounceDismiss = await fetch(`${baseUrl}/api/notifications/dismiss`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: parentCookie },
        body: JSON.stringify({ key: 'announce:ca-ab-435' }),
      });
      assert.equal(denyAnnounceDismiss.status, 400);

      const okDismiss = await fetch(`${baseUrl}/api/notifications/dismiss`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: parentCookie },
        body: JSON.stringify({ key: venmoNotif.id, summary: venmoNotif.title }),
      });
      assert.equal(okDismiss.status, 200);
      assert.ok(auditEntries.some((x) => x.entry.entryType === 'notification_dismiss' && x.entry.notificationKey === venmoNotif.id));

      const okRideDismiss = await fetch(`${baseUrl}/api/notifications/dismiss`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: parentCookie },
        body: JSON.stringify({ key: rideNotif.id, summary: rideNotif.title }),
      });
      assert.equal(okRideDismiss.status, 200);
      assert.ok(auditEntries.some((x) => x.entry.entryType === 'notification_dismiss' && x.entry.notificationKey === rideNotif.id));

      const homeAfterDismiss = await (await fetch(`${baseUrl}/api/home`, { headers: { Cookie: parentCookie } })).json();
      assert.ok(!homeAfterDismiss.notifications.some((n) => n.id === venmoNotif.id), 'Dismissed Venmo notification must not reappear');
      assert.ok(!homeAfterDismiss.notifications.some((n) => n.id === rideNotif.id), 'Dismissed non-Venmo ride notification must not reappear');

      const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
      const renderNotifBlock = indexHtml.slice(indexHtml.indexOf('function renderNotifications()'), indexHtml.indexOf('function renderSpotlight()'));
      const actionsSlice = renderNotifBlock.slice(renderNotifBlock.indexOf('const actionsHtml'));
      assert.ok(renderNotifBlock.includes('Driver Venmo for gas share:') && renderNotifBlock.includes('tel:'), 'Home renderNotifications must inline Venmo and tel: links in body');
      assert.ok(!actionsSlice.includes('venmoUrl') && !actionsSlice.includes('venmoHandle'), 'Venmo link must not render inside .troop-notif-row-actions');

      // 4. FAQs, Event Pinning, Logistics & Reminder Dry Run
      assert.ok(!DEFAULT_FAQS.some((f) => f.slug.includes('ca-ab-435')), 'CA AB 435 item must be removed from default FAQs');
      const faqUpsert = await fetch(`${baseUrl}/api/faqs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: coordCookie },
        body: JSON.stringify({ action: 'upsert', faq: { title: 'Packing Rain Gear', slug: 'rain-gear', category: 'Gear', body: 'Bring a shell.', pinnedToHome: true } }),
      });
      assert.equal(faqUpsert.status, 200);
      const faqsList = await (await fetch(`${baseUrl}/api/faqs`, { headers: { Cookie: scoutCookie } })).json();
      assert.ok(faqsList.faqs.some((f) => f.slug === 'rain-gear'));

      const pinRes = await fetch(`${baseUrl}/api/events/2050/pin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: coordCookie },
        body: JSON.stringify({ pinned: true, title: 'Spring Coastal Campout' }),
      });
      assert.equal(pinRes.status, 200);
      assert.equal((await pinRes.json()).pinnedEvents.length, 1);

      const logNorm = normalizeEventLogistics({ expectedMiles: 100, gearRequirements: ['Tents', 'Patrol Boxes'], minExtraSeats: 2 }, 0.35);
      assert.equal(logNorm.computedGasCost, 35);
      const logSaveRes = await fetch(`${baseUrl}/api/events/2050/logistics`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: coordCookie },
        body: JSON.stringify({ expectedMiles: 100, gearRequirements: ['Tents', 'Patrol Boxes'], gearNotes: 'Bring bungees', driverDeadline: '2099-04-20', minExtraSeats: 2 }),
      });
      assert.equal(logSaveRes.status, 200);
      assert.equal((await logSaveRes.json()).logistics.computedGasCost, 35);

      const remPrevRes = await fetch(`${baseUrl}/api/reminders/preview`, { headers: { Cookie: coordCookie } });
      assert.equal(remPrevRes.status, 200);
      const remPrevJson = await remPrevRes.json();
      assert.ok(Array.isArray(remPrevJson.dueReminders));
      const remSendDry = await fetch(`${baseUrl}/api/reminders/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: coordCookie },
        body: JSON.stringify({ dryRun: true }),
      });
      assert.equal(remSendDry.status, 200);

      // 4b. POST /api/events/:id/family-attendance enforces ID-only updates, valid Y/N/? values, and household authorization
      const legacyFamAttRes = await fetch(`${baseUrl}/api/events/2050/family-attendance`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: parentCookie },
        body: JSON.stringify({ updates: [{ memberName: 'Parent, Pat', attending: 'Y' }] }),
      });
      assert.equal(legacyFamAttRes.status, 400, 'Legacy memberName-only updates must return 400');

      const badAttRes = await fetch(`${baseUrl}/api/events/2050/family-attendance`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: parentCookie },
        body: JSON.stringify({ updates: [{ memberId: 'user:pparent', attending: 'MAYBE' }] }),
      });
      assert.equal(badAttRes.status, 400);

      const nonFamRes = await fetch(`${baseUrl}/api/events/2050/family-attendance`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: parentCookie },
        body: JSON.stringify({ updates: [{ memberId: 'adult:9999', attending: 'Y' }] }),
      });
      assert.equal(nonFamRes.status, 403, 'Parents cannot update attendance for members outside their household');

      // 5. Dual-mode carpool.html markers (renamed labels, highlighted event-list top box, family attendance, inline All Cars, Event Resources)
      const carpoolHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'carpool.html'), 'utf8');
      for (const marker of [
        'troop_carpool_view_mode',
        'mobileEventView',
        'desktopReportView',
        'carpool-more-dropdown',
        'Mobile View',
        'Desktop View',
        'mobileAllCarsInline',
        '/shared/all-cars-drawer.js',
        'Register to Drive',
        'troop-event-card-mine',
        'troop-mycar-summary',
        'Family Attendance',
        'saveFamilyAttBtn',
        '/family-attendance',
        'Event Resources',
        'troop-resource-strip',
        'troop-resource-tile',
        'wireResourceStrips',
      ]) {
        assert.ok(carpoolHtml.includes(marker), `public/carpool.html missing dual-mode marker "${marker}"`);
      }
      assert.ok(!carpoolHtml.includes('twhSignupLink') && !carpoolHtml.includes('Website Sign-Ups') && !carpoolHtml.includes('My Ride &amp; Family Spotlight'));
    } finally {
      storage.readJson = origReadJson;
      storage.writeJson = origWriteJson;
      storage.appendAuditEntry = origAppendAudit;
      storage.getCache = origGetCache;
      storage.listEventStateIds = origListEventIds;
      notifier.sendEmail = origSendEmail;
      if (origEnvOwner === undefined) delete process.env.OWNER_EMAIL;
      else process.env.OWNER_EMAIL = origEnvOwner;
      cache.rosterSummary = prevRosterSummary;
      cache.rosterTimestamp = prevRosterTs;
      cache.events = prevEvents;
      cache.eventsTimestamp = prevEventsTs;
      cache.adultTrainingMap = prevTraining;
      cache.adultTrainingTimestamp = prevTrainingTs;
      cache.carpoolByEventId.clear();
      resetAppSettingsCache();
      await new Promise((r) => server.close(r));
    }
  });

  it('parses SYT completion/expiry columns from roster CSV, gates /seatbelt-law.html, and validates FAQ/Home/Admin/OTP refinements', async () => {
    const {
      app,
      computeRosterSummary,
      evaluateMemberCompliance,
      createSignedToken,
      parseFormListMemberLinks,
      sanitizeCarpoolForViewer,
      resolveAuthorizedFamilyMembers,
      parseTwhEventFormParticipationMap,
      applyFamilyAttendanceToEasyFormHtml,
    } = await import('../server.js');
    const { createNotifier } = await import('../notifications.js');

    // Full family household resolution + single-POST EasyForm participation updates (Y / N / ?)
    const famRoster = {
      membersByName: new Map([
        ['simone, jason', { name: 'Simone, Jason', displayName: 'Jason Simone', isAdult: true }],
        ['simone, morgan', { name: 'Simone, Morgan', displayName: 'Morgan Simone', isAdult: true }],
        ['simone, riley', { name: 'Simone, Riley', displayName: 'Riley Simone', isAdult: false }],
      ]),
      crossRef: {
        adultToScouts: new Map([
          ['simone jason', [{ name: 'Simone, Riley' }]],
          ['jason simone', [{ name: 'Simone, Riley' }]],
        ]),
        scoutToParents: new Map([
          ['simone riley', [{ name: 'Simone, Jason' }, { name: 'Simone, Morgan' }]],
          ['riley simone', [{ name: 'Simone, Jason' }, { name: 'Simone, Morgan' }]],
        ]),
      },
    };
    const adultHousehold = resolveAuthorizedFamilyMembers({ name: 'Simone, Jason', isAdult: true }, famRoster);
    assert.deepEqual(adultHousehold.map((m) => [m.name, m.role]), [
      ['Simone, Jason', 'You'],
      ['Simone, Morgan', 'Parent'],
      ['Simone, Riley', 'Scout'],
    ]);
    const scoutHousehold = resolveAuthorizedFamilyMembers({ name: 'Simone, Riley', isAdult: false }, famRoster);
    assert.deepEqual(scoutHousehold.map((m) => [m.name, m.role]), [['Simone, Riley', 'You']]);

    const sampleSignupFormHtml = `
      <form id="easyform" action="/FormDetail.aspx?Menu_Item_ID=45926&Form_ID=3707&ID=1793">
        <table>
          <tr>
            <td><span>Name</span><div>Simone, Jason</div></td>
            <td>
              <input type="hidden" name="LINKCB18771ROW270" value="591">
              <input type="hidden" name="OLDCB18771ROW270DATA73080" value="Y">
              <input type="radio" name="CB18771ROW270DATA73080" value="Y" checked="checked">
              <input type="radio" name="CB18771ROW270DATA73080" value="N">
              <input type="radio" name="CB18771ROW270DATA73080" value="?">
            </td>
          </tr>
          <tr>
            <td><span>Name</span><div>Simone, Morgan</div></td>
            <td>
              <input type="hidden" name="LINKCB18771ROW269" value="590">
              <input type="hidden" name="OLDCB18771ROW269DATA73080" value="?">
              <input type="radio" name="CB18771ROW269DATA73080" value="Y">
              <input type="radio" name="CB18771ROW269DATA73080" value="N">
              <input type="radio" name="CB18771ROW269DATA73080" value="?" checked="checked">
            </td>
          </tr>
          <tr>
            <td><span>Name</span><div>Simone, Riley</div></td>
            <td>
              <input type="hidden" name="LINKCB18771ROW104" value="589">
              <input type="hidden" name="OLDCB18771ROW104DATA73080" value="Y">
              <input type="radio" name="CB18771ROW104DATA73080" value="Y" checked="checked">
              <input type="radio" name="CB18771ROW104DATA73080" value="N">
              <input type="radio" name="CB18771ROW104DATA73080" value="?">
            </td>
          </tr>
          <tr>
            <td><span>Name</span><div>Unrelated, Alex</div></td>
            <td>
              <input type="hidden" name="LINKCB18771ROW999" value="777">
              <input type="hidden" name="OLDCB18771ROW999DATA73080" value="Y">
              <input type="radio" name="CB18771ROW999DATA73080" value="Y" checked="checked">
              <input type="radio" name="CB18771ROW999DATA73080" value="N">
            </td>
          </tr>
        </table>
        <input type="button" id="BUTTON36" name="save exit" value="Save & Exit">
      </form>
    `;
    const partMap = parseTwhEventFormParticipationMap(sampleSignupFormHtml);
    assert.equal(partMap.get('simone jason'), 'Y');
    assert.equal(partMap.get('simone morgan'), '?');
    assert.equal(partMap.get('simone riley'), 'Y');

    const preparedFamPost = applyFamilyAttendanceToEasyFormHtml(sampleSignupFormHtml, [
      { memberName: 'Simone, Jason', attending: 'N' },
      { twhMemberId: 'adult:590', memberName: 'Simone, M. (nickname variance)', attending: 'Y' },
      { memberId: 'scout:589', memberName: 'Simone, Riley', attending: '?' },
    ]);
    assert.equal(preparedFamPost.payload.OLDCB18771ROW270DATA73080, 'Y', 'OLDCB hidden value must stay at original TWH value');
    assert.equal(preparedFamPost.payload.OLDCB18771ROW269DATA73080, '?', 'OLDCB hidden value must stay at original TWH value');
    assert.equal(preparedFamPost.payload.OLDCB18771ROW104DATA73080, 'Y', 'OLDCB hidden value must stay at original TWH value');
    assert.equal(preparedFamPost.payload.CB18771ROW270DATA73080, 'N');
    assert.equal(preparedFamPost.payload.CB18771ROW269DATA73080, 'Y', 'ID-first match via twhMemberId adult:590 must update CB control even when display name varies');
    assert.equal(preparedFamPost.payload.CB18771ROW104DATA73080, '?');
    assert.equal(preparedFamPost.payload.CB18771ROW999DATA73080, 'Y', 'Unrelated members must remain untouched');
    assert.equal(preparedFamPost.payload.Selected_Action, 'save exit');
    assert.equal(preparedFamPost.payload.Selected_Button_ID, 'BUTTON36');

    // Outbound email safety guards: EMAIL_DISABLE_OUTBOUND + test-context suppression
    let fetchCalled = false;
    const disabledNotifier = createNotifier(
      { EMAIL_DISABLE_OUTBOUND: 'true', RESEND_API_KEY: 're_fake_key', NOTIFY_COORDINATOR_EMAILS: 'coord@example.com' },
      { fetch: async () => { fetchCalled = true; return { ok: true, json: async () => ({ id: '1' }) }; } },
    );
    const disabledRes = await disabledNotifier.sendEmail({ to: 'coord@example.com', subject: 'Test', text: 'Body' });
    assert.equal(disabledRes.delivered, false);
    assert.equal(disabledRes.provider, 'in-app');
    assert.equal(fetchCalled, false);

    const testGuardNotifier = createNotifier({ RESEND_API_KEY: 're_fake_key', NOTIFY_COORDINATOR_EMAILS: 'coord@example.com' });
    const testGuardRes = await testGuardNotifier.sendEmail({ to: 'coord@example.com', subject: 'Test', text: 'Body' });
    assert.equal(testGuardRes.delivered, false);
    assert.match(testGuardRes.skippedReason || '', /suppressed during automated test runs/i);

    // Automatic multi-address Reply-To (Resend reply_to & SMTP replyTo), Admin Settings first + case-insensitive dedupe
    const resendPayloads = [];
    const resendReplyNotifier = createNotifier(
      {
        RESEND_API_KEY: 're_fake_key',
        EMAIL_FROM: 'Troop Data <noreply@example.com>',
        NOTIFY_COORDINATOR_EMAILS: 'env1@example.com, COORD1@example.com, coord2@example.com',
      },
      {
        fetch: async (_url, opts) => {
          resendPayloads.push(JSON.parse(opts.body));
          return { ok: true, json: async () => ({ id: 'msg_reply_1' }) };
        },
      },
    );
    resendReplyNotifier.setOverrides({
      coordinatorNotifyEmails: 'coord1@example.com, coord2@example.com',
    });
    const statusWithReplyTo = resendReplyNotifier.getStatus();
    assert.deepEqual(statusWithReplyTo.replyTo, ['coord1@example.com', 'coord2@example.com', 'env1@example.com']);
    await resendReplyNotifier.sendEmail({ to: 'parent@example.com', subject: 'OTP', text: 'Code 123456' });
    assert.deepEqual(resendPayloads[0].reply_to, ['coord1@example.com', 'coord2@example.com', 'env1@example.com']);
    await resendReplyNotifier.sendEmail({
      to: 'parent@example.com',
      subject: 'Custom',
      text: 'Body',
      replyTo: 'override@example.com',
    });
    assert.deepEqual(resendPayloads[1].reply_to, ['override@example.com']);

    const smtpPayloads = [];
    const smtpReplyNotifier = createNotifier(
      {
        SMTP_HOST: 'smtp.example.com',
        SMTP_PORT: '587',
        SMTP_USER: 'user@example.com',
        SMTP_PASS: 'app-pass',
        NOTIFY_COORDINATOR_EMAILS: 'coord2@example.com',
      },
      {
        createTransport: () => ({
          sendMail: async (mail) => {
            smtpPayloads.push(mail);
            return { messageId: 'smtp_reply_1' };
          },
          verify: async () => true,
        }),
      },
    );
    smtpReplyNotifier.setOverrides({ coordinatorNotifyEmails: 'coord1@example.com' });
    await smtpReplyNotifier.sendEmail({ to: 'parent@example.com', subject: 'SMTP Test', text: 'Body' });
    assert.deepEqual(smtpPayloads[0].replyTo, ['coord1@example.com', 'coord2@example.com']);

    // TWH FormList nested-table directory parsing (must find Simone, Jason and skip ID=0 Add button)
    const sampleTwhFormListHtml = `
      <form id="easyform">
        <table>
          <tr>
            <td><table><tr><td>
              <input type="button" value="Add" onclick="LinkTo('FormDetail.aspx?Menu_Item_ID=45883&Form_ID=127&FK=0&ID=0&Stack=2','');">
            </td></tr></table></td>
          </tr>
          <tr>
            <td><span>Name</span><span>Simone, Jason</span> Leadership ASM</td>
            <td><table><tr><td>
              <input type="button" value="Update" onclick="LinkTo('FormDetail.aspx?Menu_Item_ID=45883&Form_ID=127&FK=0&ID=591&Stack=2','');">
            </td></tr></table></td>
          </tr>
        </table>
      </form>
    `;
    const parsedDir = parseFormListMemberLinks(sampleTwhFormListHtml, { isAdult: true, menuItemId: 45883, formId: 127 });
    assert.equal(parsedDir.length, 1);
    assert.deepEqual(parsedDir[0], { memberId: '591', name: 'Simone, Jason', isAdult: true, menuItemId: 45883, formId: 127 });

    // Coordinator-only group compliance sanitization on carpool payload
    const mockRawCarpool = {
      drivers: [
        { name: 'Parent, Pat', isCompliant: false, sytStatus: 'Expired', eventCompliance: { warnings: ['SYT expired'] }, venmoShareConsent: true, venmoHandle: '@PatP' },
        { name: 'Driver, Dan', isCompliant: false, sytStatus: 'Expired', stateTraining: 'Missing', bsaRegistered: 'Expired', eventCompliance: { warnings: ['BSA Reg expired'] }, venmoShareConsent: true, venmoHandle: '@DanD' },
      ],
      adults: [{ name: 'Leader, Lee', sytStatus: 'Expired', stateTraining: 'Missing', eventCompliance: { warnings: ['AB-506 missing'] } }],
      scouts: [
        { name: 'Parent, Sam', parents: [{ name: 'Parent, Pat', email: 'pat@example.com' }], medicalPartA: '', eventCompliance: { warnings: ['Medical A/B missing'] }, boosterStatus: 'needs_booster' },
        { name: 'Other, Kid', parents: [{ name: 'Other, Mom' }], medicalPartA: '01/01/2020', bsaRegistered: 'Expired', eventCompliance: { warnings: ['BSA Reg expired'] }, boosterStatus: 'needs_booster' },
      ],
      stats: { nonCompliantDriversCount: 2, totalDrivers: 2 },
    };
    const memberView = sanitizeCarpoolForViewer(mockRawCarpool, {
      name: 'Parent, Pat',
      email: 'pat@example.com',
      capabilities: { canView: true, canDrive: true, canCoordinate: false, canAdmin: false },
    });
    assert.equal(memberView.canViewGroupCompliance, false);
    assert.equal(memberView.stats.nonCompliantDriversCount, 0);
    assert.equal(memberView.drivers[0].eventCompliance.warnings.length, 1, 'Own driver record keeps family compliance warnings');
    assert.equal(memberView.drivers[1].eventCompliance, undefined, 'Other driver compliance must be hidden from non-coordinators');
    assert.equal(memberView.drivers[1].sytStatus, undefined);
    assert.equal(memberView.drivers[1].venmoHandle, '@DanD', 'Driver Venmo handle remains visible');
    assert.equal(memberView.scouts[0].eventCompliance.warnings.length, 1, 'Own Scout compliance remains in spotlight');
    assert.equal(memberView.scouts[1].eventCompliance, undefined, 'Other Scout compliance must be hidden from non-coordinators');
    assert.equal(memberView.scouts[1].boosterStatus, 'needs_booster', 'Booster indicator remains visible for drivers');

    const coordView = sanitizeCarpoolForViewer(mockRawCarpool, {
      name: 'Coordinator, One',
      capabilities: { canView: true, canDrive: true, canCoordinate: true, canAdmin: false },
    });
    assert.equal(coordView.canViewGroupCompliance, true);
    assert.equal(coordView.drivers[1].sytStatus, 'Expired');
    assert.equal(coordView.scouts[1].bsaRegistered, 'Expired');

    const csv = [
      'Adult,Name,BSA Registration Ends,SYT Last Completed,SYT Expires,Email,Cell Phone,Make/Model/Year,Seat Belts',
      'Y,"Leader, Pat",12/31/2027,02/08/26,02/08/27,pat@example.com,925-555-0100,2022 Pilot,7',
    ].join('\n');
    const summary = computeRosterSummary(Buffer.from(csv, 'utf8'));
    const pat = summary.membersByName.get('leader, pat');
    assert.ok(pat, 'Adult member must exist in roster summary');
    assert.equal(pat.sytCompleted, '02/08/26');
    assert.equal(pat.sytExpires, '02/08/27');

    const comp = evaluateMemberCompliance(pat, {
      nowDate: new Date('2026-12-07T12:00:00Z'),
      targetDate: new Date('2026-12-07T12:00:00Z'),
      adultTrainingInfo: { hasAb506: true, ab506Completed: '06/18/2024', hasLiveScan: true, liveScanCompleted: '05/16/2022', courses: [] },
    });
    assert.equal(comp.training.syt.status, 'current');
    assert.equal(comp.training.syt.expiresAt, '02/08/2027');
    assert.equal(comp.training.ab506.status, 'current');
    assert.equal(comp.training.liveScan.status, 'current');

    const server = app.listen(0);
    await new Promise((r) => server.once('listening', r));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    try {
      const anonRes = await fetch(`${baseUrl}/seatbelt-law.html`, { redirect: 'manual' });
      assert.equal(anonRes.status, 302);
      const userCookie = `twh_session=${encodeURIComponent(createSignedToken({
        userId: 'pleader',
        name: 'Leader, Pat',
        isAdult: true,
        authMethod: 'email_otp',
        capabilities: { canView: true, canDrive: true, canCoordinate: false, canAdmin: false },
      }))}`;
      const okRes = await fetch(`${baseUrl}/seatbelt-law.html`, { headers: { Cookie: userCookie } });
      assert.equal(okRes.status, 200);
      const lawHtml = await okRes.text();
      assert.ok(lawHtml.includes('CA Seat Belt Law (AB 435)'));
      assert.ok(lawHtml.includes('I will provide a booster'));
      assert.ok(lawHtml.includes('If your scout might not pass the 5-step test'));
      assert.ok(!lawHtml.includes('fit-step-cb'));
      for (let stepIdx = 1; stepIdx <= 5; stepIdx += 1) {
        const assetPath = path.join(__dirname, '..', 'public', 'images', `seatbelt-step-${stepIdx}.png`);
        assert.ok(fs.existsSync(assetPath), `Missing sliced step image public/images/seatbelt-step-${stepIdx}.png`);
        assert.ok(lawHtml.includes(`/images/seatbelt-step-${stepIdx}.png`), `seatbelt-law.html must reference /images/seatbelt-step-${stepIdx}.png`);
      }
      const imgRes = await fetch(`${baseUrl}/images/seatbelt-step-1.png`, { headers: { Cookie: userCookie } });
      assert.equal(imgRes.status, 200);
      assert.ok((imgRes.headers.get('content-type') || '').includes('image/png'));
    } finally {
      await new Promise((r) => server.close(r));
    }

    const publicDir = path.join(__dirname, '..', 'public');
    const uiCss = fs.readFileSync(path.join(publicDir, 'shared', 'ui.css'), 'utf8');
    assert.ok(uiCss.includes('.troop-notif-row.announcement'));
    assert.ok(uiCss.includes('.troop-resource-strip') && uiCss.includes('.troop-resource-tile'));
    const sgHtml = fs.readFileSync(path.join(publicDir, 'style-guide.html'), 'utf8');
    assert.ok(sgHtml.includes('troop-notif-row announcement'));
    assert.ok(sgHtml.includes('troop-resource-strip') && sgHtml.includes('troop-resource-tile'));
    const authJs = fs.readFileSync(path.join(publicDir, 'shared', 'auth.js'), 'utf8');
    assert.ok(authJs.includes('currentBranding.organizationName || currentBranding.displayName'));

    const faqHtml = fs.readFileSync(path.join(publicDir, 'faq.html'), 'utf8');
    assert.ok(faqHtml.includes('<h1>Frequently Asked Questions</h1>'));
    assert.ok(faqHtml.includes('renderFaqMarkdown') && faqHtml.includes('id="faqEditorCard"'));

    // Verify loose ordered Markdown lists stay in a single continuous <ol>
    const mdMatch = faqHtml.match(/function formatInlineMarkdown[\s\S]*?function renderFaqMarkdown[\s\S]*?\n\s{6}\}/);
    assert.ok(mdMatch, 'renderFaqMarkdown helper must be extractable from public/faq.html');
    const buildMdRenderer = new Function('esc', `${mdMatch[0]}; return renderFaqMarkdown;`);
    const renderMd = buildMdRenderer((s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'));
    const looseOlHtml = renderMd('1. First\n\n2. Second\n\n3. Third');
    assert.equal(looseOlHtml, '<ol><li>First</li><li>Second</li><li>Third</li></ol>');
    const startOlHtml = renderMd('3. Third\n\n4. Fourth');
    assert.equal(startOlHtml, '<ol start="3"><li>Third</li><li>Fourth</li></ol>');

    const adminHtml = fs.readFileSync(path.join(publicDir, 'admin.html'), 'utf8');
    assert.ok(adminHtml.includes('user.capabilities?.canAdmin'));
    assert.ok(adminHtml.includes('settingNotifyOwnerOnAdminEmails'));

    const coordHtml = fs.readFileSync(path.join(publicDir, 'coordinator.html'), 'utf8');
    assert.ok(coordHtml.includes('id="twhSignupLink"'), 'Coordinator worksheet should retain Website Sign-Ups link');

    const eventsHtml = fs.readFileSync(path.join(publicDir, 'events.html'), 'utf8');
    assert.ok(eventsHtml.includes('troop-event-title-link') && !eventsHtml.includes('color:inherit;text-decoration:none;'));

    const drawerJs = fs.readFileSync(path.join(publicDir, 'shared', 'all-cars-drawer.js'), 'utf8');
    for (const marker of ['renderInline', 'troop-car-venmo-link', 'canSeeGroupCompliance', 'mouseenter', 'includeDetails=0']) {
      assert.ok(drawerJs.includes(marker), `public/shared/all-cars-drawer.js missing "${marker}"`);
    }

    const loginHtml = fs.readFileSync(path.join(publicDir, 'login.html'), 'utf8');
    assert.ok(loginHtml.includes('digits.length === 6') && loginHtml.includes('requestSubmit'));
    const setupHtml = fs.readFileSync(path.join(publicDir, 'setup.html'), 'utf8');
    assert.ok(setupHtml.includes('digits.length === 6') && setupHtml.includes('isOwnerCodeVerifying'));

    const indexHtml = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
    assert.ok(indexHtml.includes('id="homeNotifStrip"') && indexHtml.indexOf('id="homeNotifStrip"') < indexHtml.indexOf('class="troop-home-grid"'));
    assert.ok(!indexHtml.includes('Action Center') && !indexHtml.includes('Welcome back,') && !indexHtml.includes('Required — clears from Website'));
    assert.ok(indexHtml.includes('profile-scout-card') && !indexHtml.includes('>All Events &rarr;<'));
    assert.ok(indexHtml.includes('Booster: Not provided') && !indexHtml.includes('Booster: Not set'));
    assert.ok(indexHtml.includes('🛡️ Compliance</h2>') && !indexHtml.includes('Compliance &amp; Readiness'));
    assert.ok(indexHtml.includes('troop-event-title-link') && indexHtml.includes('/shared/all-cars-drawer.js') && indexHtml.includes('data-open-all-cars') && !indexHtml.includes('Open Carpool'));
    assert.ok(indexHtml.includes('profileEditorDirty') && indexHtml.includes('triggerProfileWarmup') && indexHtml.includes('/api/me/profile/warmup'));
  });

  it('enforces atomic profile saves, format-agnostic Venmo key matching, persisted member IDs, and /api/me/profile/warmup', async () => {
    const {
      app,
      storage,
      cache,
      createSignedToken,
      resetAppSettingsCache,
      readMemberProfiles,
      getMemberProfileEntry,
      updateMemberProfileEntry,
      getTwhMemberIdMap,
      buildCanonicalMemberId,
      attachTwhMemberIdsToRosterSummary,
      resolveRosterMemberByIdentity,
      findDriverSidecar,
      findDriverSidecarKey,
      findFamilyAttendanceEntry,
      resolveAuthorizedFamilyMembers,
      buildDueReminders,
      applyEasyFormOnLoadRules,
      buildEasyFormSubmitOptions,
      extractTwhFormValidationError,
    } = await import('../server.js');
    const cheerio = await import('cheerio');

    const origReadJson = storage.readJson;
    const origWriteJson = storage.writeJson;
    const origAppendAudit = storage.appendAuditEntry;
    const origGetCache = storage.getCache;
    const origGetEventState = storage.getEventState;
    const origListEventIds = storage.listEventStateIds;
    const origTwhUrl = process.env.TWH_TROOP_URL;
    const origTwhUser = process.env.TWH_USERNAME;
    const origTwhPass = process.env.TWH_PASSWORD;
    const prevRosterSummary = cache.rosterSummary;
    const prevRosterTs = cache.rosterTimestamp;
    const prevMemberIdMap = cache.twhMemberIdMap;
    const prevMemberIdTs = cache.twhMemberIdMapTimestamp;
    const prevRolesLoaded = new Set(cache.twhMemberIdRolesLoaded);
    const prevItemsByKey = new Map(cache.twhMemberIdItemsByKey);
    const prevEvents = cache.events;
    const prevEventsTs = cache.eventsTimestamp;
    const prevTraining = cache.adultTrainingMap;
    const prevTrainingTs = cache.adultTrainingTimestamp;

    const memJson = new Map();
    let writeCalls = 0;
    const server = app.listen(0);
    await new Promise((r) => server.once('listening', r));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    try {
      storage.readJson = async (p) => (memJson.has(p) ? JSON.parse(JSON.stringify(memJson.get(p))) : null);
      storage.writeJson = async (p, obj) => {
        writeCalls += 1;
        memJson.set(p, JSON.parse(JSON.stringify(obj)));
      };
      storage.appendAuditEntry = async () => {};
      storage.getCache = async () => null;
      delete process.env.TWH_TROOP_URL;
      delete process.env.TWH_USERNAME;
      delete process.env.TWH_PASSWORD;
      resetAppSettingsCache();

      const alexRec = { userId: 'palex', name: 'Parent, Alex', displayName: 'Alex Parent', isAdult: true, cellPhone: '925-555-4444' };
      const samRec = { userId: 'sjordan', name: 'Scout, Jordan', displayName: 'Jordan Scout', isAdult: false };
      cache.rosterTimestamp = Date.now();
      cache.rosterSummary = {
        members: [alexRec, samRec],
        adults: [alexRec],
        scouts: [samRec],
        membersByName: new Map([
          ['parent, alex', alexRec],
          ['alex parent', alexRec],
          ['scout, jordan', samRec],
          ['jordan scout', samRec],
        ]),
        crossRef: {
          adultToScouts: new Map([['parent alex', [samRec]]]),
          scoutToParents: new Map(),
        },
      };

      const adultCookie = `twh_session=${encodeURIComponent(createSignedToken({
        userId: 'palex',
        name: 'Parent, Alex',
        isAdult: true,
        relatedScouts: [{ name: 'Scout, Jordan', displayName: 'Jordan Scout' }],
        authMethod: 'email_otp',
        capabilities: { canView: true, canDrive: true, canCoordinate: false, canAdmin: false },
      }))}`;
      const scoutCookie = `twh_session=${encodeURIComponent(createSignedToken({
        userId: 'sjordan',
        name: 'Scout, Jordan',
        isAdult: false,
        authMethod: 'email_otp',
        capabilities: { canView: true, canDrive: false, canCoordinate: false, canAdmin: false },
      }))}`;

      // 1. Atomic failure: if TWH update fails, Venmo profile data must NOT be partially saved
      const atomicFailRes = await fetch(`${baseUrl}/api/me/profile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adultCookie },
        body: JSON.stringify({
          venmoShareConsent: true,
          venmoHandle: '@ShouldNotPersist',
          twhUpdates: { vehicle: '2024 Subaru Outback' },
        }),
      });
      assert.equal(atomicFailRes.status, 500, 'TWH failure must fail POST /api/me/profile with 500');
      assert.equal(memJson.has('users/member-profiles.json'), false, 'Venmo handle must not be saved when TWH update fails');

      // 2. Format-agnostic Venmo key lookup, duplicate-key prevention & no-op write guard
      memJson.set('users/member-profiles.json', {
        updatedAt: '2026-12-08T00:00:00.000Z',
        members: {
          'parent alex': {
            name: 'Parent, Alex',
            venmoShareConsent: true,
            venmoHandle: '@AlexP',
            boosterStatus: '',
            dismissedNotifications: {},
            updatedAt: '2026-12-08T00:00:00.000Z',
          },
        },
      });
      const loadedProfiles = await readMemberProfiles();
      const firstLastView = getMemberProfileEntry(loadedProfiles, 'Alex Parent');
      assert.equal(firstLastView.venmoShareConsent, true);
      assert.equal(firstLastView.venmoHandle, '@AlexP');

      const writesBeforeNoOp = writeCalls;
      await updateMemberProfileEntry({
        memberName: 'Alex Parent',
        patch: { venmoShareConsent: true, venmoHandle: '@AlexP' },
      });
      assert.equal(writeCalls, writesBeforeNoOp, 'Identical no-op patch must not rewrite users/member-profiles.json');

      await updateMemberProfileEntry({
        memberName: 'Alex Parent',
        patch: { venmoShareConsent: true, venmoHandle: '@AlexUpdated' },
      });
      assert.equal(writeCalls, writesBeforeNoOp + 1);
      const savedKeys = Object.keys(memJson.get('users/member-profiles.json').members);
      assert.deepEqual(savedKeys, ['parent alex'], 'Updating via First Last must reuse existing Last First profile key');
      assert.equal(memJson.get('users/member-profiles.json').members['parent alex'].venmoHandle, '@AlexUpdated');

      // 3. Persisted twh-member-ids hydration works offline without hitting TWH
      cache.twhMemberIdMap = null;
      cache.twhMemberIdMapTimestamp = 0;
      cache.twhMemberIdRolesLoaded.clear();
      cache.twhMemberIdItemsByKey.clear();
      storage.getCache = async (k) => (k === 'twh-member-ids'
        ? {
          cachedAt: new Date().toISOString(),
          roles: ['adult'],
          items: [{ memberId: '4242', name: 'Parent, Alex', isAdult: true, menuItemId: 45883, formId: 127 }],
        }
        : null);
      const hydratedIds = await getTwhMemberIdMap({ role: 'adult' });
      assert.equal(hydratedIds.get('adult:alex parent')?.memberId, '4242');

      // 4. POST /api/me/profile/warmup gates and graceful skips
      const scoutWarmRes = await fetch(`${baseUrl}/api/me/profile/warmup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: scoutCookie },
        body: JSON.stringify({}),
      });
      assert.equal(scoutWarmRes.status, 200);
      assert.equal((await scoutWarmRes.json()).reason, 'not_adult');

      const legacyWarmRes = await fetch(`${baseUrl}/api/me/profile/warmup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adultCookie },
        body: JSON.stringify({ targetMemberName: 'Stranger, Bob' }),
      });
      assert.equal(legacyWarmRes.status, 400, 'Legacy targetMemberName-only warmup request must return 400');

      const unauthTargetWarmRes = await fetch(`${baseUrl}/api/me/profile/warmup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adultCookie },
        body: JSON.stringify({ targetMemberId: 'adult:9999' }),
      });
      assert.equal(unauthTargetWarmRes.status, 403);

      const uncfgWarmRes = await fetch(`${baseUrl}/api/me/profile/warmup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adultCookie },
        body: JSON.stringify({ targetMemberId: 'adult:4242' }),
      });
      assert.equal(uncfgWarmRes.status, 200);
      assert.equal((await uncfgWarmRes.json()).reason, 'twh_unconfigured');

      // 5. buildEasyFormSubmitOptions (multipart/form-data vs URL-encoded) and extractTwhFormValidationError
      const multipartHtml = `
        <form id="easyform" enctype="multipart/form-data" method="post" action="/FormDetail.aspx">
          <input type="text" name="ENTRY53051" value="2024 Subaru Outback">
          <input type="file" name="ENTRY223362">
        </form>
      `;
      const $mp = cheerio.load(multipartHtml);
      const mpRes = buildEasyFormSubmitOptions($mp, $mp('form#easyform'), { ENTRY53051: '2024 Subaru Outback', Selected_Action: 'save exit' });
      assert.equal(mpRes.isMultipart, true);
      assert.ok(mpRes.postOptions.body instanceof FormData, 'multipart/form-data EasyForms must submit native FormData');
      assert.equal(mpRes.postOptions.body.get('ENTRY53051'), '2024 Subaru Outback');
      assert.ok(mpRes.postOptions.body.get('ENTRY223362') !== null, 'File input field must be attached as empty Blob in FormData');

      const stdHtml = '<form id="easyform" method="post"><input type="text" name="ENTRY1" value="ok"></form>';
      const $std = cheerio.load(stdHtml);
      const stdPayload = { ENTRY1: 'ok' };
      const stdRes = buildEasyFormSubmitOptions($std, $std('form#easyform'), stdPayload);
      assert.equal(stdRes.isMultipart, false);
      assert.equal(stdRes.postOptions.form, stdPayload);

      assert.equal(
        extractTwhFormValidationError('<html><script>alert("Registered Gender is required.");</script></html>'),
        'Registered Gender is required.',
      );
      assert.equal(
        extractTwhFormValidationError('<html><div class="alert alert-danger">Phone number format is invalid.</div></html>'),
        'Phone number format is invalid.',
      );
      const missingGenderHtml = `
        <form id="easyform">
          <input type="hidden" name="RVALENTRY195658" value="Y">
          <input type="radio" name="ENTRY195658" value="M">
          <input type="radio" name="ENTRY195658" value="F">
        </form>
      `;
      assert.ok(
        extractTwhFormValidationError(missingGenderHtml).includes('Registered Gender'),
        'Missing required unchecked radio RVALENTRY195658 must surface Registered Gender message',
      );

      // 6. applyEasyFormOnLoadRules honors Form 127 onLoad easySetRequired('ENTRY195658', false)
      const onLoadFormHtml = `
        <form id="easyform">
          <input type="hidden" name="RVALENTRY193725" value="Y">
          <input type="hidden" name="RVALENTRY195658" value="Y">
          <input type="radio" name="ENTRY195658" value="M">
          <input type="radio" name="ENTRY195658" value="F">
        </form>
        <script>
          function init() {
            if (onLoad)
            {
               easySetRequired('ENTRY195658', false);
            }
          }
        </script>
      `;
      const $onLoad = cheerio.load(onLoadFormHtml);
      const onLoadPayload = { RVALENTRY193725: 'Y', RVALENTRY195658: 'Y' };
      const adjustedRvals = applyEasyFormOnLoadRules($onLoad, onLoadPayload);
      assert.deepEqual(adjustedRvals, ['RVALENTRY195658']);
      assert.equal(onLoadPayload.RVALENTRY195658, 'N', 'Adult gender RVAL must flip to N per TWH onLoad script');
      assert.equal(onLoadPayload.RVALENTRY193725, 'Y', 'Other required RVAL fields must remain Y');
      assert.equal(
        extractTwhFormValidationError(onLoadFormHtml),
        '',
        'Unchecked ENTRY195658 must not trigger validation error when TWH onLoad marks it optional',
      );

      // 7. ID-first roster ingestion, legacy profile migration & ID-only /api/me/profile target authorization
      assert.equal(alexRec.twhMemberId, 'adult:4242', 'Persisted twh-member-ids hydration should attach IDs to cached roster automatically');
      cache.twhMemberIdMap = new Map([
        ['adult:alex parent', { memberId: '591', name: 'Parent, Alex', isAdult: true, menuItemId: 45883, formId: 127 }],
        ['scout:jordan scout', { memberId: '589', name: 'Scout, Jordan', isAdult: false, menuItemId: 45882, formId: 110 }],
      ]);
      attachTwhMemberIdsToRosterSummary(cache.rosterSummary);
      assert.equal(alexRec.twhMemberId, 'adult:591');
      assert.equal(alexRec.twhNumericId, '591');
      assert.equal(samRec.twhMemberId, 'scout:589');
      assert.ok(cache.rosterSummary.membersById instanceof Map && cache.rosterSummary.membersById.get('adult:591') === alexRec);
      assert.equal(resolveRosterMemberByIdentity(cache.rosterSummary, { twhMemberId: 'adult:591', name: '' }), alexRec);
      assert.equal(buildCanonicalMemberId(alexRec), 'adult:591');

      memJson.set('users/member-profiles.json', {
        updatedAt: '2026-12-08T00:00:00.000Z',
        members: {
          'parent alex': {
            name: 'Parent, Alex',
            venmoShareConsent: true,
            venmoHandle: '@LegacyAlex',
            boosterStatus: '',
            dismissedNotifications: { 'venmo:2050:drv:scout': { dismissedAt: '2026-12-08T00:00:00.000Z' } },
            updatedAt: '2026-12-08T00:00:00.000Z',
          },
        },
      });
      await updateMemberProfileEntry({
        memberId: 'adult:591',
        twhMemberId: 'adult:591',
        userId: 'palex',
        memberName: 'Parent, Alex',
        patch: { venmoShareConsent: true, venmoHandle: '@Migrated' },
      });
      const migratedDoc = memJson.get('users/member-profiles.json');
      assert.equal(Boolean(migratedDoc.members['parent alex']), false, 'Legacy name key must be removed upon ID migration');
      assert.equal(migratedDoc.members['adult:591'].venmoHandle, '@Migrated');
      assert.ok(migratedDoc.members['adult:591'].dismissedNotifications['venmo:2050:drv:scout'], 'Migration must preserve dismissed notifications');
      const byIdOnly = getMemberProfileEntry(migratedDoc, { twhMemberId: 'adult:591' });
      assert.equal(byIdOnly.venmoHandle, '@Migrated');

      const scoutByIdRes = await fetch(`${baseUrl}/api/me/profile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adultCookie },
        body: JSON.stringify({ targetMemberId: 'scout:589', boosterStatus: 'needs_booster' }),
      });
      assert.equal(scoutByIdRes.status, 200, 'POST /api/me/profile must authorize linked scout by targetMemberId alone');
      const scoutByIdJson = await scoutByIdRes.json();
      assert.equal(scoutByIdJson.targetMemberId, 'scout:589');
      assert.equal(scoutByIdJson.profile.boosterStatus, 'needs_booster');

      // 8. Phase 2 ID-first sidecars, family attendance, /api/home ID notifications, buildDueReminders & frontend ID payloads
      const mockEventState = {
        eventId: '3050',
        drivers: {
          'adult:777': {
            driverId: 'adult:777',
            twhMemberId: 'adult:777',
            driverName: 'Driver, Dana',
            drivingToFrom: 'To and From',
            passengerSeats: 3,
            toRiderIds: ['scout:589'],
            fromRiderIds: ['scout:589'],
            toRiders: ['Scout, Jordan'],
            fromRiders: ['Scout, Jordan'],
          },
          'Legacy, Driver': {
            driverName: 'Legacy, Driver',
            attending: 'Y',
            passengerSeats: 2,
          },
        },
        familyAttendance: {
          'scout:589': { memberId: 'scout:589', twhMemberId: 'scout:589', name: 'Scout, Jordan', attending: 'Y' },
          'parent pat': { name: 'Parent, Pat', attending: 'N' },
        },
      };
      assert.equal(findDriverSidecarKey(mockEventState, { twhMemberId: 'adult:777' }), 'adult:777');
      assert.equal(findDriverSidecar(mockEventState, { memberId: 'adult:777' })?.driverName, 'Driver, Dana');
      assert.equal(findDriverSidecar(mockEventState, { name: 'Legacy, Driver' })?.passengerSeats, 2);
      assert.equal(findFamilyAttendanceEntry(mockEventState.familyAttendance, { twhMemberId: 'scout:589' })?.attending, 'Y');
      assert.equal(findFamilyAttendanceEntry(mockEventState.familyAttendance, { name: 'Parent, Pat' })?.attending, 'N');

      const authorizedFam = resolveAuthorizedFamilyMembers({
        userId: 'palex',
        memberId: 'adult:591',
        twhMemberId: 'adult:591',
        name: 'Parent, Alex',
        isAdult: true,
      }, cache.rosterSummary);
      assert.equal(authorizedFam[0].memberId, 'adult:591');
      assert.equal(authorizedFam[0].twhMemberId, 'adult:591');
      assert.equal(authorizedFam[1].memberId, 'scout:589');
      assert.equal(authorizedFam[1].twhMemberId, 'scout:589');

      const danaRec = { userId: 'ddana', memberId: 'adult:777', twhMemberId: 'adult:777', name: 'Driver, Dana', displayName: 'Dana Driver', isAdult: true, cellPhone: '925-555-7777', email: 'dana@example.com' };
      cache.rosterSummary.membersById.set('adult:777', danaRec);
      cache.rosterSummary.membersByName.set('driver, dana', danaRec);
      cache.rosterSummary.membersByName.set('dana driver', danaRec);
      alexRec.email = 'alex@example.com';
      cache.eventsTimestamp = Date.now();
      cache.events = [{ id: '3050', title: 'Redwood Ridge Hike', eventType: 'Hike', start: '2099-06-15 08:00 AM', isCarpoolCandidate: true }];
      cache.adultTrainingTimestamp = Date.now();
      cache.adultTrainingMap = new Map();
      storage.listEventStateIds = async () => new Set(['3050']);
      storage.getEventState = async (evId) => (String(evId) === '3050' ? JSON.parse(JSON.stringify(mockEventState)) : { eventId: String(evId), drivers: {} });

      // Ensure /api/home uses ID keys (comp:..., ride:3050:adult:777:scout:589) and honors legacy name-keyed dismissals
      const homeIdRes = await fetch(`${baseUrl}/api/home`, { headers: { Cookie: adultCookie } });
      assert.equal(homeIdRes.status, 200);
      const homeIdJson = await homeIdRes.json();
      assert.ok(homeIdJson.notifications.some((n) => n.id === 'comp:med:adult:591'), 'Tier 1 compliance alert must use canonical member ID key');
      assert.ok(homeIdJson.notifications.some((n) => n.id === 'comp:contact:scout:589'), 'Tier 1 scout contact alert must use canonical scout TWH ID key');
      const idRideNotif = homeIdJson.notifications.find((n) => n.id === 'ride:3050:adult:777:scout:589');
      assert.ok(idRideNotif && idRideNotif.driverId === 'adult:777' && idRideNotif.scoutId === 'scout:589', 'ID-keyed event sidecar must hydrate Tier 2 ride notification with ID keys');

      memJson.get('users/member-profiles.json').members['adult:591'].dismissedNotifications = {
        'ride:3050:driver dana:scout jordan': { dismissedAt: '2026-12-08T00:00:00.000Z' },
      };
      const homeLegacyDismissRes = await fetch(`${baseUrl}/api/home`, { headers: { Cookie: adultCookie } });
      const homeLegacyDismissJson = await homeLegacyDismissRes.json();
      assert.ok(!homeLegacyDismissJson.notifications.some((n) => n.id === 'ride:3050:adult:777:scout:589'), 'Legacy name-keyed dismissal must continue suppressing matching ID-keyed notification');

      const remResult = buildDueReminders({
        rosterSummary: cache.rosterSummary,
        adultTrainingMap: cache.adultTrainingMap,
        jobsState: { sentKeys: {} },
      });
      const alexRem = remResult.dueReminders.find((r) => r.memberId === 'adult:591');
      assert.ok(alexRem && alexRem.key.endsWith(':adult:591'), 'buildDueReminders must use canonical ID in dedupe key');
      const dedupedRem = buildDueReminders({
        rosterSummary: cache.rosterSummary,
        adultTrainingMap: cache.adultTrainingMap,
        jobsState: { sentKeys: { [alexRem.key.replace(':adult:591', ':parent alex')]: { sentAt: new Date().toISOString() } } },
      });
      assert.ok(!dedupedRem.dueReminders.some((r) => r.memberId === 'adult:591'), 'Legacy name-keyed reminder sentKey must prevent duplicate send during 14-day window');

      // Verify frontend HTML pages switched completely off targetMemberName / memberName to ID payloads
      for (const page of ['seatbelt-law.html', 'index.html', 'carpool.html', 'driver.html']) {
        const html = fs.readFileSync(path.join(__dirname, '..', 'public', page), 'utf8');
        assert.ok(!html.includes('targetMemberName'), `${page} must not contain legacy targetMemberName`);
      }
      const seatbeltHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'seatbelt-law.html'), 'utf8');
      assert.ok(seatbeltHtml.includes('data-member-id') && seatbeltHtml.includes('targetMemberId'));
      const carpoolPageHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'carpool.html'), 'utf8');
      assert.ok(carpoolPageHtml.includes('data-fam-member-id') && !carpoolPageHtml.includes('data-fam-member="'));
      const driverPageHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'driver.html'), 'utf8');
      assert.ok(driverPageHtml.includes('toRiderIds') && driverPageHtml.includes('fromRiderIds'));
    } finally {
      storage.readJson = origReadJson;
      storage.writeJson = origWriteJson;
      storage.appendAuditEntry = origAppendAudit;
      storage.getCache = origGetCache;
      storage.getEventState = origGetEventState;
      storage.listEventStateIds = origListEventIds;
      if (origTwhUrl === undefined) delete process.env.TWH_TROOP_URL;
      else process.env.TWH_TROOP_URL = origTwhUrl;
      if (origTwhUser === undefined) delete process.env.TWH_USERNAME;
      else process.env.TWH_USERNAME = origTwhUser;
      if (origTwhPass === undefined) delete process.env.TWH_PASSWORD;
      else process.env.TWH_PASSWORD = origTwhPass;
      cache.rosterSummary = prevRosterSummary;
      cache.rosterTimestamp = prevRosterTs;
      cache.twhMemberIdMap = prevMemberIdMap;
      cache.twhMemberIdMapTimestamp = prevMemberIdTs;
      cache.twhMemberIdRolesLoaded = prevRolesLoaded;
      cache.twhMemberIdItemsByKey = prevItemsByKey;
      cache.events = prevEvents;
      cache.eventsTimestamp = prevEventsTs;
      cache.adultTrainingMap = prevTraining;
      cache.adultTrainingTimestamp = prevTrainingTs;
      resetAppSettingsCache();
      await new Promise((r) => server.close(r));
    }
  });
});

describe('Normalized Event Audit Timeline, TWH Snapshot Diffing & Floating History UI', () => {
  it('normalizes TWH seats/directions, hides unchanged app_sync snapshots, attributes external TWH changes, and serves enriched GET /api/events/:id/audit', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { createStorage } = await import('../storage.js');
    const {
      app,
      storage,
      createSignedToken,
      normalizeAuditDrivingDirection,
      normalizeTwhTotalSeatsToPassengerSeats,
      enrichEventAuditTimeline,
      buildDriverAuditChangeEntry,
      maybeRecordEventStateSnapshot,
    } = await import('../server.js');

    // 1. Vocabulary & unit normalization
    assert.equal(normalizeAuditDrivingDirection('To and From'), 'Both');
    assert.equal(normalizeAuditDrivingDirection('Both'), 'Both');
    assert.equal(normalizeAuditDrivingDirection('To'), 'To Only');
    assert.equal(normalizeAuditDrivingDirection('From'), 'From Only');
    assert.equal(normalizeTwhTotalSeatsToPassengerSeats(4, 'Both'), 3);
    assert.equal(normalizeTwhTotalSeatsToPassengerSeats(5, 'Both'), 4);
    assert.equal(normalizeTwhTotalSeatsToPassengerSeats(1, 'Both'), 0);
    assert.equal(normalizeTwhTotalSeatsToPassengerSeats(0, 'Not Driving'), 0);

    // 2. Chronological enrichment matching real TWH + app interplay
    const rawTimeline = [
      {
        entryType: 'state_snapshot',
        reason: 'baseline',
        timestamp: '2026-12-01T10:00:00.000Z',
        driverCount: 1,
        drivers: {
          'Parent, Alex': { comment: 'BOTH (3): Sam P', seats: 4, drivingToFrom: 'Both', attending: 'Y' },
        },
      },
      {
        entryType: 'change',
        timestamp: '2026-12-02T11:00:00.000Z',
        actor: { userId: 'palex', name: 'Parent, Alex', displayName: 'Alex Parent', source: 'driver_self_service' },
        driver: { name: 'Parent, Alex', displayName: 'Alex Parent' },
        changes: [
          { field: 'comment', action: 'updated', from: 'BOTH (3): Sam P', to: 'BOTH (3): Sam P, Riley T' },
          { field: 'seats', action: 'updated', from: null, to: 3 },
          { field: 'drivingToFrom', action: 'updated', from: null, to: 'To and From' },
        ],
        snapshot: {
          before: { comment: 'BOTH (3): Sam P', seats: null, drivingToFrom: null, attending: null },
          after: { comment: 'BOTH (3): Sam P, Riley T', seats: 3, drivingToFrom: 'To and From', attending: null },
        },
      },
      {
        entryType: 'state_snapshot',
        reason: 'external_twh_change',
        timestamp: '2026-12-02T11:00:03.000Z',
        driverCount: 1,
        drivers: {
          'Parent, Alex': { comment: 'BOTH (3): Sam P, Riley T', seats: 4, drivingToFrom: 'Both', attending: 'Y' },
        },
      },
      {
        entryType: 'change',
        timestamp: '2026-12-03T09:00:00.000Z',
        actor: { userId: 'palex', name: 'Parent, Alex', displayName: 'Alex Parent', source: 'coordinator' },
        driver: { name: 'Parent, Alex', displayName: 'Alex Parent' },
        changes: [
          { field: 'seats', action: 'updated', from: null, to: 3 },
          { field: 'drivingToFrom', action: 'updated', from: null, to: 'Both' },
        ],
        snapshot: {
          before: { comment: 'BOTH (3): Sam P, Riley T', seats: null, drivingToFrom: null, attending: null },
          after: { comment: 'BOTH (3): Sam P, Riley T', seats: 3, drivingToFrom: 'Both', attending: null },
        },
      },
      {
        entryType: 'state_snapshot',
        reason: 'external_twh_change',
        timestamp: '2026-12-04T15:30:00.000Z',
        driverCount: 2,
        drivers: {
          'Parent, Alex': { comment: 'BOTH (3): Sam P, Riley T', seats: 4, drivingToFrom: 'Both', attending: 'Y' },
          'Taylor, Morgan': { comment: 'BOTH (4):  none yet.', seats: 5, drivingToFrom: 'Both', attending: 'Y' },
        },
      },
      {
        entryType: 'state_snapshot',
        reason: 'external_twh_change',
        timestamp: '2026-12-05T08:00:00.000Z',
        driverCount: 1,
        drivers: {
          'Parent, Alex': { comment: 'BOTH (3): Sam P, Riley T', seats: 4, drivingToFrom: 'Both', attending: 'Y' },
        },
      },
    ];

    const enriched = enrichEventAuditTimeline(rawTimeline);
    assert.equal(enriched.length, 6);

    // Entry 0: baseline hidden by default
    assert.equal(enriched[0].isBaseline, true);
    assert.equal(enriched[0].isUnchanged, true);
    assert.equal(enriched[0].where, 'TroopWebHost');

    // Entry 1: self-service save collapses phantom seats(null->3) and direction(null->Both) noise
    assert.equal(enriched[1].isUnchanged, false);
    assert.equal(enriched[1].where, 'App · Driver Portal');
    assert.equal(enriched[1].normalizedChanges.length, 1);
    assert.equal(enriched[1].normalizedChanges[0].field, 'comment');

    // Entry 2: TWH snapshot 3s after app save reconciles cleanly as app_sync (unchanged)
    assert.equal(enriched[2].effectiveReason, 'app_sync');
    assert.equal(enriched[2].diff.hasChanges, false);
    assert.equal(enriched[2].isUnchanged, true);

    // Entry 3: no-op coordinator save marks isNoOp & isUnchanged
    assert.equal(enriched[3].isNoOp, true);
    assert.equal(enriched[3].isUnchanged, true);

    // Entry 4: external TWH snapshot adding Morgan Taylor
    assert.equal(enriched[4].effectiveReason, 'external_twh_change');
    assert.equal(enriched[4].actorLabel, 'Changed on TroopWebHost');
    assert.equal(enriched[4].where, 'TroopWebHost');
    assert.equal(enriched[4].isUnchanged, false);
    assert.equal(enriched[4].diff.added.length, 1);
    assert.equal(enriched[4].diff.added[0].displayName, 'Morgan Taylor');
    assert.equal(enriched[4].diff.added[0].passengerSeats, 4);
    assert.ok(enriched[4].summary.includes('Added driver Morgan Taylor'));

    // Entry 5: external TWH snapshot removing Morgan Taylor
    assert.equal(enriched[5].effectiveReason, 'external_twh_change');
    assert.equal(enriched[5].diff.removed.length, 1);
    assert.ok(enriched[5].summary.includes('Removed driver Morgan Taylor'));

    // 3. Live maybeRecordEventStateSnapshot classifies app_sync vs external_twh_change
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'troop-api-norm-snap-'));
    const origGetAuditEntries = storage.getAuditEntries;
    const origGetAuditPath = storage.getAuditPath;
    let server;
    try {
      const store = createStorage({ dataDir: tmpDir, githubRepo: '', githubToken: '' });
      await maybeRecordEventStateSnapshot('8821', [
        { name: 'Parent, Alex', comment: 'BOTH (3): Sam P', seats: 4, drivingToFrom: 'Both', attending: 'Y' },
      ], null, store);

      const appChange = buildDriverAuditChangeEntry({
        eventId: '8821',
        actor: { userId: 'palex', name: 'Parent, Alex', displayName: 'Alex Parent' },
        driverName: 'Parent, Alex',
        before: { comment: 'BOTH (3): Sam P', seats: 3, drivingToFrom: 'Both' },
        after: { comment: 'BOTH (4): Sam P', seats: 4, drivingToFrom: 'To and From' },
        source: 'coordinator',
      });
      await store.appendAuditEntry('8821', appChange);

      // TWH state reflecting exact normalized change -> auto-classified app_sync
      const syncSnap = await maybeRecordEventStateSnapshot('8821', [
        { name: 'Parent, Alex', comment: 'BOTH (4): Sam P', seats: 5, drivingToFrom: 'Both', attending: 'Y' },
      ], null, store);
      assert.ok(syncSnap);
      assert.equal(syncSnap.reason, 'app_sync');
      assert.equal(syncSnap.diff?.hasChanges, false);

      // Unlogged external TWH edit -> auto-classified external_twh_change with driver addition
      const extSnap = await maybeRecordEventStateSnapshot('8821', [
        { name: 'Parent, Alex', comment: 'BOTH (4): Sam P', seats: 5, drivingToFrom: 'Both', attending: 'Y' },
        { name: 'Taylor, Morgan', comment: 'TO (2): none', seats: 3, drivingToFrom: 'To', attending: 'Y' },
      ], null, store);
      assert.ok(extSnap);
      assert.equal(extSnap.reason, 'external_twh_change');
      assert.equal(extSnap.diff?.hasChanges, true);
      assert.equal(extSnap.diff?.added?.length, 1);

      // 4. GET /api/events/:id/audit HTTP payload verification
      storage.getAuditEntries = async (evId, opts) => store.getAuditEntries(evId, opts);
      storage.getAuditPath = (evId) => store.getAuditPath(evId);
      server = app.listen(0);
      await new Promise((r) => server.once('listening', r));
      const baseUrl = `http://127.0.0.1:${server.address().port}`;
      const coordCookie = `twh_session=${encodeURIComponent(createSignedToken({
        userId: 'kcoord',
        name: 'Coordinator, Kim',
        displayName: 'Kim Coordinator',
        isAdult: true,
        authMethod: 'email_otp',
        capabilities: { canView: true, canDrive: true, canCoordinate: true, canAdmin: false },
      }))}`;

      const auditRes = await fetch(`${baseUrl}/api/events/8821/audit`, {
        headers: { Cookie: coordCookie },
      });
      assert.equal(auditRes.status, 200);
      const auditJson = await auditRes.json();
      assert.equal(auditJson.totalCount, 4);
      assert.equal(auditJson.effectiveChangeCount, 2); // appChange + extSnap
      assert.equal(auditJson.unchangedCount, 2); // baseline + app_sync
      assert.equal(auditJson.lastEdit?.actorLabel, 'Changed on TroopWebHost');
      assert.equal(auditJson.lastEdit?.where, 'TroopWebHost');
      assert.ok(auditJson.lastEdit?.summary.includes('Added driver Morgan Taylor'));

      const filteredRes = await fetch(`${baseUrl}/api/events/8821/audit?driverName=${encodeURIComponent('Morgan Taylor')}`, {
        headers: { Cookie: coordCookie },
      });
      const filteredJson = await filteredRes.json();
      assert.equal(filteredJson.count, 1);
      assert.equal(filteredJson.entries[0].diff?.added?.[0]?.displayName, 'Morgan Taylor');
    } finally {
      storage.getAuditEntries = origGetAuditEntries;
      storage.getAuditPath = origGetAuditPath;
      if (server) await new Promise((r) => server.close(r));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // 5. Coordinator floating history widget & style-guide markers
    const coordHtml = fs.readFileSync(path.join(process.cwd(), 'public', 'coordinator.html'), 'utf8');
    const styleGuideContent = fs.readFileSync(path.join(process.cwd(), 'public', 'style-guide.html'), 'utf8');
    const uiCssContent = fs.readFileSync(path.join(process.cwd(), 'public', 'shared', 'ui.css'), 'utf8');
    assert.ok(coordHtml.includes('id="coordHistoryFloat"'), 'coordinator.html must render floating upper-right history box');
    assert.ok(coordHtml.includes('id="historyShowUnchangedCb"'), 'coordinator.html must include checkbox to reveal unchanged snapshots');
    assert.ok(!coordHtml.includes('id="coordHistoryBackdrop"'), 'legacy popup drawer #coordHistoryBackdrop must be replaced');
    assert.ok(!coordHtml.includes('minimizeCoordHistoryBtn'), 'minimize-to-pill button must be removed');
    assert.ok(!coordHtml.includes('restoreCoordHistoryPill'), 'restore pill button must be removed');
    assert.ok(coordHtml.includes('troop-history-expand-btn') && uiCssContent.includes('.troop-history-expand-btn'), 'compact caret expand button styles must exist');
    assert.ok(coordHtml.includes("return 'TWH'") && styleGuideContent.includes('title="TroopWebHost">TWH</span>'), 'TroopWebHost pill must use compact TWH label');
    assert.ok(coordHtml.includes('padding-top: 76px'), 'mobile header must reserve top space below floating history bar at zero scroll');
    assert.ok(uiCssContent.includes('.troop-history-float') && uiCssContent.includes('.troop-audit-badge'));
    assert.ok(styleGuideContent.includes('troop-history-float') && styleGuideContent.includes('troop-audit-badge'));
  });
});

describe('Non-Driving Parent Travel Workflow & Seat Requests', () => {
  it('supports scout-travel own_ride math exclusion, household/driver seat-request endpoints, Home alerts, and UI markers', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const {
      app,
      storage,
      cache,
      createSignedToken,
      resetAppSettingsCache,
      applyScoutTravelAndComputeStats,
    } = await import('../server.js');

    // 1. Capacity math & own_ride exclusion unit check
    const scoutsFixture = [
      { memberId: 'scout:589', twhMemberId: 'scout:589', name: 'Parent, Jordan', attending: 'Y' },
      { memberId: 'scout:590', twhMemberId: 'scout:590', name: 'Wait, Riley', attending: 'Y' },
      { memberId: 'scout:591', twhMemberId: 'scout:591', name: 'Off, Sam', attending: 'N' },
    ];
    const mockStateSplit = {
      scoutTravel: {
        'scout:589': { memberId: 'scout:589', twhMemberId: 'scout:589', name: 'Parent, Jordan', toPlan: 'own_ride', fromPlan: 'needs_ride' },
      },
      seatRequests: [],
    };
    const splitCap = applyScoutTravelAndComputeStats({
      scouts: JSON.parse(JSON.stringify(scoutsFixture)),
      drivers: [],
      eventState: mockStateSplit,
      totalSeatsOffered: 1,
      adultRidersCount: 0,
    });
    assert.equal(splitCap.totalAttendingScouts, 2);
    assert.equal(splitCap.unassignedScoutsCount, 2, 'Split own_ride TO + needs_ride FROM scout still needs return carpool');
    assert.equal(splitCap.ownRideScoutsCount, 0);
    assert.equal(splitCap.seatBalance, -1);

    const mockStateBothOwn = {
      scoutTravel: {
        'scout:589': { memberId: 'scout:589', twhMemberId: 'scout:589', name: 'Parent, Jordan', toPlan: 'own_ride', fromPlan: 'own_ride' },
      },
      seatRequests: [],
    };
    const ownCap = applyScoutTravelAndComputeStats({
      scouts: JSON.parse(JSON.stringify(scoutsFixture)),
      drivers: [],
      eventState: mockStateBothOwn,
      totalSeatsOffered: 1,
      adultRidersCount: 0,
    });
    assert.equal(ownCap.ownRideScoutsCount, 1);
    assert.equal(ownCap.unassignedScoutsCount, 1, 'Only Riley Wait remains unassigned');
    assert.equal(ownCap.seatBalance, 0, 'Own-ride scout excluded from seat shortfall');

    // 2. Endpoint & Home notification lifecycle
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'troop-api-travel-test-'));
    const eventStates = new Map();
    const auditLogs = [];
    const origGetEventState = storage.getEventState;
    const origSaveEventState = storage.saveEventState;
    const origListEventIds = storage.listEventStateIds;
    const origAppendAudit = storage.appendAuditEntry;
    const origReadJson = storage.readJson;
    const origWriteJson = storage.writeJson;
    const prevRosterSummary = cache.rosterSummary;
    const prevRosterTs = cache.rosterTimestamp;
    const prevEvents = cache.events;
    const prevEventsTs = cache.eventsTimestamp;
    const prevTraining = cache.adultTrainingMap;
    const prevTrainingTs = cache.adultTrainingTimestamp;
    const prevTwhUrl = process.env.TWH_TROOP_URL;
    const prevTwhUser = process.env.TWH_USERNAME;
    const prevTwhPass = process.env.TWH_PASSWORD;

    const jsonStore = new Map();
    let server;
    try {
      storage.readJson = async (p) => (jsonStore.has(p) ? JSON.parse(JSON.stringify(jsonStore.get(p))) : null);
      storage.writeJson = async (p, obj) => { jsonStore.set(p, JSON.parse(JSON.stringify(obj))); };
      storage.getEventState = async (evId) => (eventStates.has(String(evId)) ? JSON.parse(JSON.stringify(eventStates.get(String(evId)))) : null);
      storage.saveEventState = async (evId, st) => { eventStates.set(String(evId), JSON.parse(JSON.stringify(st))); };
      storage.listEventStateIds = async () => new Set(eventStates.keys());
      storage.appendAuditEntry = async (evId, entry) => { auditLogs.push({ evId: String(evId), entry }); return { entry }; };
      delete process.env.TWH_TROOP_URL;
      delete process.env.TWH_USERNAME;
      delete process.env.TWH_PASSWORD;
      resetAppSettingsCache();

      const alexParent = { userId: 'palex', memberId: 'adult:591', twhMemberId: 'adult:591', name: 'Parent, Alex', displayName: 'Alex Parent', isAdult: true, cellPhone: '925-555-0101', email: 'alex@example.com' };
      const otherParent = { userId: 'pother', memberId: 'adult:599', twhMemberId: 'adult:599', name: 'Other, Pat', displayName: 'Pat Other', isAdult: true, cellPhone: '925-555-0199', email: 'pat@example.com' };
      const driverMorgan = { userId: 'dmorgan', memberId: 'adult:592', twhMemberId: 'adult:592', name: 'Taylor, Morgan', displayName: 'Morgan Taylor', isAdult: true, cellPhone: '925-555-0142', email: 'morgan@example.com' };
      const jordanScout = { userId: 'sjordan', memberId: 'scout:589', twhMemberId: 'scout:589', name: 'Parent, Jordan', displayName: 'Jordan Parent', isAdult: false, patrol: 'Otter' };

      cache.rosterTimestamp = Date.now();
      cache.rosterSummary = {
        members: [alexParent, otherParent, driverMorgan, jordanScout],
        adults: [alexParent, otherParent, driverMorgan],
        scouts: [jordanScout],
        membersByName: new Map([
          ['parent, alex', alexParent], ['alex parent', alexParent],
          ['other, pat', otherParent], ['pat other', otherParent],
          ['taylor, morgan', driverMorgan], ['morgan taylor', driverMorgan],
          ['parent, jordan', jordanScout], ['jordan parent', jordanScout],
        ]),
        crossRef: {
          adultToScouts: new Map([['parent alex', [jordanScout]], ['alex parent', [jordanScout]]]),
          scoutToParents: new Map([['parent jordan', [alexParent]], ['jordan parent', [alexParent]]]),
        },
      };
      cache.adultTrainingTimestamp = Date.now();
      cache.adultTrainingMap = new Map();
      cache.eventsTimestamp = Date.now();
      cache.events = [{
        id: '4190',
        title: 'Winter Climbing',
        location: 'Climbing Gym',
        eventType: 'Troop Outing',
        start: 'Sat Dec 12 2026',
        end: 'Sat Dec 12 2026',
        isCarpoolCandidate: true,
      }];
      eventStates.set('4190', {
        eventId: '4190',
        drivers: {
          'adult:592': {
            driverId: 'adult:592',
            twhMemberId: 'adult:592',
            driverName: 'Taylor, Morgan',
            attending: 'Y',
            drivingToFrom: 'To and From',
            passengerSeats: 3,
            toSeats: 3,
            fromSeats: 3,
            toRiders: [],
            fromRiders: [],
          },
        },
        familyAttendance: {
          'scout:589': { memberId: 'scout:589', twhMemberId: 'scout:589', name: 'Parent, Jordan', attending: 'Y', updatedAt: new Date().toISOString() },
        },
      });

      server = app.listen(0);
      await new Promise((r) => server.once('listening', r));
      const baseUrl = `http://127.0.0.1:${server.address().port}`;
      const mkCookie = (rec, caps = { canView: true, canDrive: true, canCoordinate: false, canAdmin: false }) =>
        `twh_session=${encodeURIComponent(createSignedToken({ ...rec, authMethod: 'email_otp', capabilities: caps }))}`;

      const parentCookie = mkCookie({ ...alexParent, relatedScouts: [jordanScout] });
      const otherCookie = mkCookie({ ...otherParent, relatedScouts: [] });
      const driverCookie = mkCookie({ ...driverMorgan, relatedScouts: [] });

      // Unrelated parent rejected on scout-travel
      const denyTravel = await fetch(`${baseUrl}/api/events/4190/scout-travel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: otherCookie },
        body: JSON.stringify({ memberId: 'scout:589', plan: 'own_ride' }),
      });
      assert.equal(denyTravel.status, 403);

      // Home notifies parent of unanswered attending scout before travel plan is saved
      const homeBefore = await (await fetch(`${baseUrl}/api/home`, { headers: { Cookie: parentCookie } })).json();
      const travelAlert = homeBefore.notifications.find((n) => n.type === 'travel_plan' && n.scoutMemberId === 'scout:589');
      assert.ok(travelAlert && travelAlert.actionHref.includes('travelFor=scout%3A589'));

      // Parent submits seat request to driver Morgan Taylor
      const denyReq = await fetch(`${baseUrl}/api/events/4190/seat-requests`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: otherCookie },
        body: JSON.stringify({ scoutMemberId: 'scout:589', driverId: 'adult:592', legs: ['TO', 'FROM'] }),
      });
      assert.equal(denyReq.status, 403);

      const okReq = await fetch(`${baseUrl}/api/events/4190/seat-requests`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: parentCookie },
        body: JSON.stringify({ scoutMemberId: 'scout:589', driverId: 'adult:592', legs: ['TO'], note: 'Needs booster' }),
      });
      assert.equal(okReq.status, 200);
      const reqJson1 = await okReq.json();
      assert.equal(reqJson1.request.status, 'pending');
      assert.deepEqual(reqJson1.request.legs, ['TO']);

      // Re-posting pending request for same scout + driver deduplicates & updates legs
      const updReq = await fetch(`${baseUrl}/api/events/4190/seat-requests`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: parentCookie },
        body: JSON.stringify({ scoutMemberId: 'scout:589', driverId: 'adult:592', legs: ['TO', 'FROM'], note: 'Booster ready' }),
      });
      assert.equal(updReq.status, 200);
      const reqJson2 = await updReq.json();
      assert.equal(reqJson2.request.id, reqJson1.request.id);
      assert.deepEqual(reqJson2.request.legs, ['TO', 'FROM']);

      // Home notifies target driver of incoming pending request
      const driverHome = await (await fetch(`${baseUrl}/api/home`, { headers: { Cookie: driverCookie } })).json();
      assert.ok(driverHome.notifications.some((n) => n.type === 'seat_request' && n.requestId === reqJson2.request.id));

      // Unauthorized user cannot decline or cancel
      const denyResolve = await fetch(`${baseUrl}/api/events/4190/seat-requests/${reqJson2.request.id}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: otherCookie },
        body: JSON.stringify({ action: 'decline' }),
      });
      assert.equal(denyResolve.status, 403);

      // Accept fails cleanly when TWH credentials aren't configured (leaving request pending)
      const unconfAccept = await fetch(`${baseUrl}/api/events/4190/seat-requests/${reqJson2.request.id}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: driverCookie },
        body: JSON.stringify({ action: 'accept' }),
      });
      assert.equal(unconfAccept.status, 500);
      assert.equal(eventStates.get('4190').seatRequests[0].status, 'pending');

      // Driver declines -> status transitions cleanly
      const okDecline = await fetch(`${baseUrl}/api/events/4190/seat-requests/${reqJson2.request.id}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: driverCookie },
        body: JSON.stringify({ action: 'decline', responseNote: 'Car just filled up' }),
      });
      assert.equal(okDecline.status, 200);
      assert.equal((await okDecline.json()).request.status, 'declined');

      // Requester creates another request and cancels it
      const req3 = await (await fetch(`${baseUrl}/api/events/4190/seat-requests`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: parentCookie },
        body: JSON.stringify({ scoutMemberId: 'scout:589', driverId: 'adult:592', legs: ['FROM'] }),
      })).json();
      const cancelRes = await fetch(`${baseUrl}/api/events/4190/seat-requests/${req3.request.id}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: parentCookie },
        body: JSON.stringify({ action: 'cancel' }),
      });
      assert.equal(cancelRes.status, 200);
      assert.equal((await cancelRes.json()).request.status, 'cancelled');

      // Parent switches scout to Own Ride both ways -> travel_plan Home notification clears
      const saveTravel = await fetch(`${baseUrl}/api/events/4190/scout-travel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: parentCookie },
        body: JSON.stringify({ memberId: 'scout:589', toPlan: 'own_ride', fromPlan: 'own_ride', note: 'Parent dropping off' }),
      });
      assert.equal(saveTravel.status, 200);
      const travelJson = await saveTravel.json();
      assert.equal(travelJson.travelPlan.ownRideBoth, true);
      assert.ok(auditLogs.some((x) => x.entry.entryType === 'scout_travel'));

      const homeAfter = await (await fetch(`${baseUrl}/api/home`, { headers: { Cookie: parentCookie } })).json();
      assert.ok(!homeAfter.notifications.some((n) => n.type === 'travel_plan' && n.scoutMemberId === 'scout:589'));

      // Self-driving parent must NOT receive a travel_plan alert when their attending scout already rides in the parent's own car
      // (both name-only legacy driver sidecars and ID-based toRiderIds/fromRiderIds sidecars)
      cache.events.push(
        {
          id: '4191',
          title: 'Legacy Self-Drive Outing',
          location: 'Trailhead A',
          eventType: 'Troop Outing',
          start: 'Sat Dec 19 2026',
          end: 'Sat Dec 19 2026',
          isCarpoolCandidate: true,
        },
        {
          id: '4192',
          title: 'ID-Matched Self-Drive Outing',
          location: 'Trailhead B',
          eventType: 'Troop Outing',
          start: 'Sat Dec 26 2026',
          end: 'Sat Dec 26 2026',
          isCarpoolCandidate: true,
        }
      );
      eventStates.set('4191', {
        eventId: '4191',
        drivers: {
          'adult:591': {
            driverId: 'adult:591',
            twhMemberId: 'adult:591',
            driverName: 'Parent, Alex',
            attending: 'Y',
            drivingToFrom: 'Both',
            passengerSeats: 3,
            toSeats: 3,
            fromSeats: 3,
            toRiders: ['Parent, Jordan'],
            fromRiders: ['Parent, Jordan'],
          },
        },
        familyAttendance: {
          'scout:589': { memberId: 'scout:589', twhMemberId: 'scout:589', name: 'Parent, Jordan', attending: 'Y', updatedAt: new Date().toISOString() },
        },
      });
      eventStates.set('4192', {
        eventId: '4192',
        drivers: {
          'adult:591': {
            driverId: 'adult:591',
            twhMemberId: 'adult:591',
            driverName: 'Parent, Alex',
            attending: 'Y',
            drivingToFrom: 'Both',
            passengerSeats: 3,
            toSeats: 3,
            fromSeats: 3,
            toRiderIds: ['scout:589'],
            fromRiderIds: ['scout:589'],
          },
        },
        familyAttendance: {
          'scout:589': { memberId: 'scout:589', twhMemberId: 'scout:589', name: 'Parent, Jordan', attending: 'Y', updatedAt: new Date().toISOString() },
        },
      });
      const homeSelfDrive = await (await fetch(`${baseUrl}/api/home`, { headers: { Cookie: parentCookie } })).json();
      const unwantedAlerts = (homeSelfDrive.notifications || []).filter(
        (n) => n.type === 'travel_plan' && (n.eventId === '4191' || n.eventId === '4192')
      );
      assert.equal(unwantedAlerts.length, 0, 'Self-driving parent must not receive travel_plan notifications for scouts in their own car');
    } finally {
      storage.getEventState = origGetEventState;
      storage.saveEventState = origSaveEventState;
      storage.listEventStateIds = origListEventIds;
      storage.appendAuditEntry = origAppendAudit;
      storage.readJson = origReadJson;
      storage.writeJson = origWriteJson;
      cache.rosterSummary = prevRosterSummary;
      cache.rosterTimestamp = prevRosterTs;
      cache.events = prevEvents;
      cache.eventsTimestamp = prevEventsTs;
      cache.adultTrainingMap = prevTraining;
      cache.adultTrainingTimestamp = prevTrainingTs;
      if (prevTwhUrl === undefined) delete process.env.TWH_TROOP_URL;
      else process.env.TWH_TROOP_URL = prevTwhUrl;
      if (prevTwhUser === undefined) delete process.env.TWH_USERNAME;
      else process.env.TWH_USERNAME = prevTwhUser;
      if (prevTwhPass === undefined) delete process.env.TWH_PASSWORD;
      else process.env.TWH_PASSWORD = prevTwhPass;
      resetAppSettingsCache();
      if (server) await new Promise((r) => server.close(r));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // 3. Frontend UI & Style-Guide-First parity markers
    const carpoolHtml = fs.readFileSync(path.join(process.cwd(), 'public', 'carpool.html'), 'utf8');
    const indexHtml = fs.readFileSync(path.join(process.cwd(), 'public', 'index.html'), 'utf8');
    const driverHtml = fs.readFileSync(path.join(process.cwd(), 'public', 'driver.html'), 'utf8');
    const coordHtml = fs.readFileSync(path.join(process.cwd(), 'public', 'coordinator.html'), 'utf8');
    const uiCss = fs.readFileSync(path.join(process.cwd(), 'public', 'shared', 'ui.css'), 'utf8');
    const styleGuideHtml = fs.readFileSync(path.join(process.cwd(), 'public', 'style-guide.html'), 'utf8');

    assert.ok(carpoolHtml.includes('id="scoutTravelModalBackdrop"') && carpoolHtml.includes('openScoutTravelModal'));
    assert.ok(carpoolHtml.includes('data-travel-scout-id') && carpoolHtml.includes('troop-open-driver-card'));
    assert.ok(carpoolHtml.includes('data-travel-choice="own"') && carpoolHtml.includes('data-travel-choice="driver"') && carpoolHtml.includes('data-travel-choice="needs"'));
    assert.ok(carpoolHtml.includes('id="travelWizardStep1"') && carpoolHtml.includes('id="travelWizardStep2"'));
    assert.ok(carpoolHtml.includes('I will handle transportation') && carpoolHtml.includes('I can help carpool') && carpoolHtml.includes('They need a ride'));
    assert.ok(carpoolHtml.includes('Continue to My Car'));
    assert.ok(indexHtml.includes('data-quick-own-ride-event'));
    assert.ok(driverHtml.includes('id="pendingSeatRequestsBox"') && driverHtml.includes('data-resolve-req'));
    assert.ok(coordHtml.includes('id="ownRideSummaryBar"') && coordHtml.includes('ownRideTo'));
    assert.ok(coordHtml.includes('twh_coord_carpool_'), 'coordinator.html must use an isolated localStorage key');
    for (const cls of ['troop-travel-chip', 'troop-open-driver-card', 'troop-seat-req-banner', 'troop-notif-quick-btn', 'troop-choice-stack', 'troop-choice-radio-dot', 'troop-travel-leg-sub']) {
      assert.ok(uiCss.includes(`.${cls}`), `ui.css must define .${cls}`);
      if (cls !== 'troop-travel-leg-sub') {
        assert.ok(styleGuideHtml.includes(cls), `style-guide.html must showcase ${cls}`);
      }
    }
  });

  it('re-fetches events/* in github storage mode after githubCacheTtlMs expires while caching non-event paths', async () => {
    const { createStorage } = await import('../storage.js');
    let eventVersion = 1;
    let configVersion = 1;
    const calls = [];
    const mockFetch = async (url) => {
      calls.push(url);
      if (String(url).includes('/contents/events/1980.json')) {
        const body = Buffer.from(JSON.stringify({ version: eventVersion }), 'utf8').toString('base64');
        return {
          ok: true,
          status: 200,
          json: async () => ({ content: body, sha: `sha-ev-${eventVersion}` }),
        };
      }
      if (String(url).includes('/contents/config/settings.json')) {
        const body = Buffer.from(JSON.stringify({ version: configVersion }), 'utf8').toString('base64');
        return {
          ok: true,
          status: 200,
          json: async () => ({ content: body, sha: `sha-cfg-${configVersion}` }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };

    const st = createStorage({
      dataDir: '',
      githubRepo: 'example/data',
      githubToken: 'ghp_test',
      githubCacheTtlMs: 25,
      fetchImpl: mockFetch,
    });
    assert.equal(st.mode, 'github');

    const ev1 = await st.readJson('events/1980.json');
    const cfg1 = await st.readJson('config/settings.json');
    assert.equal(ev1.version, 1);
    assert.equal(cfg1.version, 1);

    eventVersion = 2;
    configVersion = 2;

    // Immediate second reads use in-memory cache
    assert.equal((await st.readJson('events/1980.json')).version, 1);
    assert.equal((await st.readJson('config/settings.json')).version, 1);

    // Wait past githubCacheTtlMs (25ms): events/* re-fetches, config/* remains cached
    await new Promise((r) => setTimeout(r, 40));
    const ev2 = await st.readJson('events/1980.json');
    const cfg2 = await st.readJson('config/settings.json');
    assert.equal(ev2.version, 2);
    assert.equal(cfg2.version, 1);
    assert.equal(calls.filter((u) => String(u).includes('/contents/events/1980.json')).length, 2);
    assert.equal(calls.filter((u) => String(u).includes('/contents/config/settings.json')).length, 1);
  });
});

describe('Canonical Host & Subdomain Redirects (Prod-Only)', () => {
  it('redirects alternate hosts and optional subdomain roots to publicBaseUrl only in production', async () => {
    const {
      app,
      storage,
      resetAppSettingsCache,
      isProductionRuntime,
      normalizeHostValue,
      parseSubdomainRedirectRules,
      resolveCanonicalRedirect,
    } = await import('../server.js');

    // 1. Pure helper unit tests
    assert.equal(isProductionRuntime({ NODE_ENV: 'development' }), false);
    assert.equal(isProductionRuntime({ NODE_ENV: 'production' }), true);
    assert.equal(isProductionRuntime({ K_SERVICE: 'troop-api' }), true);
    assert.deepEqual(normalizeHostValue('Carpool.Troop402.org:443, proxy.local'), {
      host: 'carpool.troop402.org',
      hostname: 'carpool.troop402.org',
    });

    const baseSettings = {
      publicBaseUrl: 'https://app.troop402.org',
      subdomainRedirects: '',
    };
    const devEnv = { NODE_ENV: 'development' };
    const prodEnv = { K_SERVICE: 'troop-api' };

    // Dev never redirects even when publicBaseUrl is configured
    assert.equal(
      resolveCanonicalRedirect({ method: 'GET', path: '/', originalUrl: '/', headers: { host: 'carpool.troop402.org' } }, baseSettings, devEnv),
      null
    );
    assert.equal(
      resolveCanonicalRedirect({ method: 'GET', path: '/events.html', originalUrl: '/events.html', headers: { host: 'unraid:3080' } }, baseSettings, devEnv),
      null
    );

    // Prod redirects alternate custom subdomains, custom Cloud Run URL, and legacy run.app host
    assert.equal(
      resolveCanonicalRedirect({ method: 'GET', path: '/', originalUrl: '/', headers: { host: 'carpool.troop402.org' } }, baseSettings, prodEnv),
      'https://app.troop402.org/'
    );
    assert.equal(
      resolveCanonicalRedirect({ method: 'GET', path: '/carpool.html', originalUrl: '/carpool.html?id=1980', headers: { host: 'carpool.troop402.org' } }, baseSettings, prodEnv),
      'https://app.troop402.org/carpool.html?id=1980'
    );
    assert.equal(
      resolveCanonicalRedirect({ method: 'GET', path: '/events.html', originalUrl: '/events.html', headers: { host: 'troop402.cloud.run' } }, baseSettings, prodEnv),
      'https://app.troop402.org/events.html'
    );
    assert.equal(
      resolveCanonicalRedirect({ method: 'GET', path: '/driver.html', originalUrl: '/driver.html?id=1980', headers: { host: 'troop-api-1059716507952.us-west1.run.app' } }, baseSettings, prodEnv),
      'https://app.troop402.org/driver.html?id=1980'
    );

    // Same primary HTTPS host does not redirect; HTTP forwarded proto upgrades to HTTPS
    assert.equal(
      resolveCanonicalRedirect({ method: 'GET', path: '/events.html', originalUrl: '/events.html', headers: { host: 'app.troop402.org', 'x-forwarded-proto': 'https' } }, baseSettings, prodEnv),
      null
    );
    assert.equal(
      resolveCanonicalRedirect({ method: 'GET', path: '/events.html', originalUrl: '/events.html?a=1', headers: { host: 'app.troop402.org', 'x-forwarded-proto': 'http' } }, baseSettings, prodEnv),
      'https://app.troop402.org/events.html?a=1'
    );

    // Health checks, non-GET/HEAD methods, loopback hosts, and DISABLE_CANONICAL_REDIRECT are excluded
    assert.equal(
      resolveCanonicalRedirect({ method: 'GET', path: '/healthz', originalUrl: '/healthz', headers: { host: 'carpool.troop402.org' } }, baseSettings, prodEnv),
      null
    );
    assert.equal(
      resolveCanonicalRedirect({ method: 'GET', path: '/api/health', originalUrl: '/api/health', headers: { host: 'carpool.troop402.org' } }, baseSettings, prodEnv),
      null
    );
    assert.equal(
      resolveCanonicalRedirect({ method: 'POST', path: '/api/auth/login', originalUrl: '/api/auth/login', headers: { host: 'carpool.troop402.org' } }, baseSettings, prodEnv),
      null
    );
    assert.equal(
      resolveCanonicalRedirect({ method: 'GET', path: '/login', originalUrl: '/login', headers: { host: 'localhost:8080' } }, baseSettings, prodEnv),
      null
    );
    assert.equal(
      resolveCanonicalRedirect({ method: 'GET', path: '/login', originalUrl: '/login', headers: { host: '127.0.0.1:8080' } }, baseSettings, prodEnv),
      null
    );
    assert.equal(
      resolveCanonicalRedirect({ method: 'GET', path: '/', originalUrl: '/', headers: { host: 'carpool.troop402.org' } }, baseSettings, { ...prodEnv, DISABLE_CANONICAL_REDIRECT: 'true' }),
      null
    );

    // Open-redirect protection on double leading slashes
    assert.equal(
      resolveCanonicalRedirect({ method: 'GET', path: '//evil.com/phish', originalUrl: '//evil.com/phish', headers: { host: 'carpool.troop402.org' } }, baseSettings, prodEnv),
      'https://app.troop402.org/evil.com/phish'
    );

    // Custom subdomain root rules (shorthand + full host)
    const ruleSettings = {
      publicBaseUrl: 'https://app.troop402.org',
      subdomainRedirects: '# comment\ncarpool=/events.html\nfaq.troop402.org -> /faq.html\napp.troop402.org=/should-ignore',
    };
    const parsedRules = parseSubdomainRedirectRules(ruleSettings.subdomainRedirects, new URL(ruleSettings.publicBaseUrl));
    assert.equal(parsedRules.get('carpool.troop402.org')?.target, '/events.html');
    assert.equal(parsedRules.get('faq.troop402.org')?.target, '/faq.html');
    assert.equal(parsedRules.has('app.troop402.org'), false, 'Primary host cannot self-redirect in rule table');

    assert.equal(
      resolveCanonicalRedirect({ method: 'GET', path: '/', originalUrl: '/?tab=upcoming', headers: { host: 'carpool.troop402.org' } }, ruleSettings, prodEnv),
      'https://app.troop402.org/events.html?tab=upcoming'
    );
    assert.equal(
      resolveCanonicalRedirect({ method: 'GET', path: '/carpool.html', originalUrl: '/carpool.html?id=1980', headers: { host: 'carpool.troop402.org' } }, ruleSettings, prodEnv),
      'https://app.troop402.org/carpool.html?id=1980'
    );

    // 2. HTTP Express middleware integration test
    const origReadJson = storage.readJson;
    const prevKService = process.env.K_SERVICE;
    const prevRender = process.env.RENDER;
    const prevNodeEnv = process.env.NODE_ENV;
    const prevDisable = process.env.DISABLE_CANONICAL_REDIRECT;
    let testServer;
    try {
      storage.readJson = async (relPath) => {
        if (relPath === 'config/app-settings.json') {
          return {
            publicBaseUrl: 'https://app.troop402.org',
            subdomainRedirects: 'carpool=/events.html',
            setupCompletedAt: '2026-01-01T00:00:00.000Z',
          };
        }
        return origReadJson.call(storage, relPath);
      };
      delete process.env.K_SERVICE;
      delete process.env.RENDER;
      process.env.NODE_ENV = 'test';
      delete process.env.DISABLE_CANONICAL_REDIRECT;
      resetAppSettingsCache();

      testServer = app.listen(0);
      await new Promise((r) => testServer.once('listening', r));
      const urlBase = `http://127.0.0.1:${testServer.address().port}`;

      // Non-prod runtime does not redirect
      const devRes = await fetch(`${urlBase}/login`, {
        redirect: 'manual',
        headers: { 'X-Forwarded-Host': 'carpool.troop402.org', 'X-Forwarded-Proto': 'https' },
      });
      assert.equal(devRes.status, 200);

      // Production runtime redirects before auth middleware
      process.env.K_SERVICE = 'troop-api';
      resetAppSettingsCache();

      const prodDeepRes = await fetch(`${urlBase}/carpool.html?id=1980`, {
        redirect: 'manual',
        headers: { 'X-Forwarded-Host': 'carpool.troop402.org', 'X-Forwarded-Proto': 'https' },
      });
      assert.equal(prodDeepRes.status, 302);
      assert.equal(prodDeepRes.headers.get('location'), 'https://app.troop402.org/carpool.html?id=1980');

      const prodSubRootRes = await fetch(`${urlBase}/?from=qr`, {
        redirect: 'manual',
        headers: { 'X-Forwarded-Host': 'carpool.troop402.org', 'X-Forwarded-Proto': 'https' },
      });
      assert.equal(prodSubRootRes.status, 302);
      assert.equal(prodSubRootRes.headers.get('location'), 'https://app.troop402.org/events.html?from=qr');

      const healthRes = await fetch(`${urlBase}/healthz`, {
        redirect: 'manual',
        headers: { 'X-Forwarded-Host': 'troop402.cloud.run', 'X-Forwarded-Proto': 'https' },
      });
      assert.equal(healthRes.status, 200);

      const canonicalRes = await fetch(`${urlBase}/login`, {
        redirect: 'manual',
        headers: { 'X-Forwarded-Host': 'app.troop402.org', 'X-Forwarded-Proto': 'https' },
      });
      assert.equal(canonicalRes.status, 200);
    } finally {
      storage.readJson = origReadJson;
      if (prevKService === undefined) delete process.env.K_SERVICE;
      else process.env.K_SERVICE = prevKService;
      if (prevRender === undefined) delete process.env.RENDER;
      else process.env.RENDER = prevRender;
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
      if (prevDisable === undefined) delete process.env.DISABLE_CANONICAL_REDIRECT;
      else process.env.DISABLE_CANONICAL_REDIRECT = prevDisable;
      resetAppSettingsCache();
      if (testServer) await new Promise((r) => testServer.close(r));
    }

    // 3. Admin UI controls & tooltip markers
    const adminHtml = fs.readFileSync(path.join(process.cwd(), 'public', 'admin.html'), 'utf8');
    assert.ok(adminHtml.includes('id="settingSubdomainRedirects"'), 'admin.html must include settingSubdomainRedirects input');
    assert.ok(adminHtml.includes('id="tipPublicBaseUrl"') && adminHtml.includes('id="tipSubdomainRedirects"'), 'admin.html must include info tooltips for Public App URL and Subdomain Redirects');
  });
});

describe('Home Alert Sidecar Merge & PWA Auto-Refresh', () => {
  it('merges sidecar driver riders onto warm cached carpool, honors Not Driving overrides, exposes clamped clientAutoRefreshMinutes, and verifies UI markers', async () => {
    const {
      app,
      storage,
      cache,
      createSignedToken,
      resetAppSettingsCache,
      DEFAULT_APP_SETTINGS,
    } = await import('../server.js');

    assert.equal(DEFAULT_APP_SETTINGS.clientAutoRefreshMinutes, 5);

    const origReadJson = storage.readJson;
    const origWriteJson = storage.writeJson;
    const origGetEventState = storage.getEventState;
    const origListEventIds = storage.listEventStateIds;
    const origAppendAudit = storage.appendAuditEntry;
    const prevRosterSummary = cache.rosterSummary;
    const prevRosterTs = cache.rosterTimestamp;
    const prevEvents = cache.events;
    const prevEventsTs = cache.eventsTimestamp;
    const prevTraining = cache.adultTrainingMap;
    const prevTrainingTs = cache.adultTrainingTimestamp;
    const prevTwhUrl = process.env.TWH_TROOP_URL;
    const prevTwhUser = process.env.TWH_USERNAME;
    const prevTwhPass = process.env.TWH_PASSWORD;

    const jsonStore = new Map();
    const eventStates = new Map();
    let server;
    try {
      jsonStore.set('config/app-settings.json', {
        ...DEFAULT_APP_SETTINGS,
        setupCompletedAt: '2026-01-01T00:00:00.000Z',
      });
      storage.readJson = async (p) => (jsonStore.has(p) ? JSON.parse(JSON.stringify(jsonStore.get(p))) : null);
      storage.writeJson = async (p, obj) => { jsonStore.set(p, JSON.parse(JSON.stringify(obj))); };
      storage.getEventState = async (evId) => (eventStates.has(String(evId)) ? JSON.parse(JSON.stringify(eventStates.get(String(evId)))) : null);
      storage.listEventStateIds = async () => new Set(eventStates.keys());
      storage.appendAuditEntry = async () => ({ ok: true });
      delete process.env.TWH_TROOP_URL;
      delete process.env.TWH_USERNAME;
      delete process.env.TWH_PASSWORD;
      resetAppSettingsCache();

      const alexParent = { userId: 'palex', memberId: 'adult:591', twhMemberId: 'adult:591', name: 'Parent, Alex', displayName: 'Alex Parent', isAdult: true, cellPhone: '925-555-0101', email: 'alex@example.com' };
      const jordanScout = { userId: 'sjordan', memberId: 'scout:589', twhMemberId: 'scout:589', name: 'Parent, Jordan', displayName: 'Jordan Parent', isAdult: false, patrol: 'Otter' };

      cache.rosterTimestamp = Date.now();
      cache.rosterSummary = {
        members: [alexParent, jordanScout],
        adults: [alexParent],
        scouts: [jordanScout],
        membersByName: new Map([
          ['parent, alex', alexParent], ['alex parent', alexParent],
          ['parent, jordan', jordanScout], ['jordan parent', jordanScout],
        ]),
        crossRef: {
          adultToScouts: new Map([['parent alex', [jordanScout]], ['alex parent', [jordanScout]]]),
          scoutToParents: new Map([['parent jordan', [alexParent]], ['jordan parent', [alexParent]]]),
        },
      };
      cache.adultTrainingTimestamp = Date.now();
      cache.adultTrainingMap = new Map();
      cache.eventsTimestamp = Date.now();
      cache.events = [{
        id: '4200',
        title: 'Coastal Hike',
        location: 'State Park',
        eventType: 'Troop Outing',
        start: 'Sat Jan 09 2027',
        end: 'Sat Jan 09 2027',
        isCarpoolCandidate: true,
      }];

      // Scenario A: Warm cache has Alex with EMPTY claimedScouts, while sidecar HAS Jordan assigned to Alex
      cache.carpoolByEventId.set('4200', {
        timestamp: Date.now(),
        data: {
          drivers: [{
            memberId: 'adult:591',
            twhMemberId: 'adult:591',
            userId: 'palex',
            name: 'Parent, Alex',
            attending: 'Y',
            seats: 4,
            drivingToFrom: 'Both',
            claimedScoutsTo: [],
            claimedScoutsFrom: [],
          }],
          scouts: [{
            memberId: 'scout:589',
            twhMemberId: 'scout:589',
            name: 'Parent, Jordan',
            attending: 'Y',
          }],
        },
      });
      eventStates.set('4200', {
        eventId: '4200',
        drivers: {
          'adult:591': {
            driverId: 'adult:591',
            twhMemberId: 'adult:591',
            driverName: 'Parent, Alex',
            attending: 'Y',
            drivingToFrom: 'To and From',
            passengerSeats: 3,
            toRiderIds: ['scout:589'],
            fromRiderIds: ['scout:589'],
            toRiders: ['Parent, Jordan'],
            fromRiders: ['Parent, Jordan'],
          },
        },
      });

      server = app.listen(0);
      await new Promise((r) => server.once('listening', r));
      const base = `http://127.0.0.1:${server.address().port}`;
      const mkCookie = (caps) => `twh_session=${encodeURIComponent(createSignedToken({
        ...alexParent,
        relatedScouts: [jordanScout],
        authMethod: 'email_otp',
        capabilities: caps,
      }))}`;
      const parentCookie = mkCookie({ canView: true, canDrive: true, canCoordinate: false, canAdmin: false });
      const adminCookie = mkCookie({ canView: true, canDrive: true, canCoordinate: true, canAdmin: true });

      const homeMerged = await (await fetch(`${base}/api/home`, { headers: { Cookie: parentCookie } })).json();
      assert.equal(
        (homeMerged.notifications || []).some((n) => n.type === 'travel_plan' && n.eventId === '4200'),
        false,
        'Sidecar rider assignments must merge onto stale warm cache to suppress false travel_plan alerts'
      );

      // Scenario B: Sidecar marked Not Driving overrides stale warm cache that still listed Jordan as claimed
      cache.carpoolByEventId.set('4200', {
        timestamp: Date.now(),
        data: {
          drivers: [{
            memberId: 'adult:591',
            twhMemberId: 'adult:591',
            userId: 'palex',
            name: 'Parent, Alex',
            attending: 'Y',
            seats: 4,
            drivingToFrom: 'Both',
            claimedScoutsTo: [{ memberId: 'scout:589', twhMemberId: 'scout:589', name: 'Jordan Parent', originalName: 'Parent, Jordan' }],
            claimedScoutsFrom: [{ memberId: 'scout:589', twhMemberId: 'scout:589', name: 'Jordan Parent', originalName: 'Parent, Jordan' }],
          }],
          scouts: [{
            memberId: 'scout:589',
            twhMemberId: 'scout:589',
            name: 'Parent, Jordan',
            attending: 'Y',
          }],
        },
      });
      eventStates.set('4200', {
        eventId: '4200',
        drivers: {
          'adult:591': {
            driverId: 'adult:591',
            twhMemberId: 'adult:591',
            driverName: 'Parent, Alex',
            attending: 'N',
            drivingToFrom: 'Not Driving',
            passengerSeats: 0,
            toRiderIds: [],
            fromRiderIds: [],
            toRiders: [],
            fromRiders: [],
          },
        },
      });
      const homeWithdrawn = await (await fetch(`${base}/api/home`, { headers: { Cookie: parentCookie } })).json();
      assert.equal(
        (homeWithdrawn.notifications || []).some((n) => n.type === 'travel_plan' && n.eventId === '4200'),
        true,
        'Withdrawn Not Driving sidecar must clear stale cached rider claim so attending scout prompts for travel plan'
      );

      // Admin setting clamp (0..120) and /api/auth/me clientConfig exposure
      const clampHigh = await (await fetch(`${base}/api/admin/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ settings: { clientAutoRefreshMinutes: 999 } }),
      })).json();
      assert.equal(clampHigh.settings.clientAutoRefreshMinutes, 120);

      const zeroSet = await (await fetch(`${base}/api/admin/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ settings: { clientAutoRefreshMinutes: 0 } }),
      })).json();
      assert.equal(zeroSet.settings.clientAutoRefreshMinutes, 0);

      const sevenSet = await (await fetch(`${base}/api/admin/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ settings: { clientAutoRefreshMinutes: 7 } }),
      })).json();
      assert.equal(sevenSet.settings.clientAutoRefreshMinutes, 7);

      const meRes = await (await fetch(`${base}/api/auth/me`, { headers: { Cookie: parentCookie } })).json();
      assert.deepEqual(meRes.clientConfig, {
        autoRefreshMinutes: 7,
        notifPromptCooldownDays: 7,
        notifAdoptionPreset: 'conservative',
      });
    } finally {
      cache.carpoolByEventId.delete('4200');
      storage.readJson = origReadJson;
      storage.writeJson = origWriteJson;
      storage.getEventState = origGetEventState;
      storage.listEventStateIds = origListEventIds;
      storage.appendAuditEntry = origAppendAudit;
      cache.rosterSummary = prevRosterSummary;
      cache.rosterTimestamp = prevRosterTs;
      cache.events = prevEvents;
      cache.eventsTimestamp = prevEventsTs;
      cache.adultTrainingMap = prevTraining;
      cache.adultTrainingTimestamp = prevTrainingTs;
      if (prevTwhUrl === undefined) delete process.env.TWH_TROOP_URL;
      else process.env.TWH_TROOP_URL = prevTwhUrl;
      if (prevTwhUser === undefined) delete process.env.TWH_USERNAME;
      else process.env.TWH_USERNAME = prevTwhUser;
      if (prevTwhPass === undefined) delete process.env.TWH_PASSWORD;
      else process.env.TWH_PASSWORD = prevTwhPass;
      resetAppSettingsCache();
      if (server) await new Promise((r) => server.close(r));
    }

    // Frontend auto-refresh & stale cache cleanup markers
    const authJs = fs.readFileSync(path.join(process.cwd(), 'public', 'shared', 'auth.js'), 'utf8');
    const uiCss = fs.readFileSync(path.join(process.cwd(), 'public', 'shared', 'ui.css'), 'utf8');
    const indexHtml = fs.readFileSync(path.join(process.cwd(), 'public', 'index.html'), 'utf8');
    const eventsHtml = fs.readFileSync(path.join(process.cwd(), 'public', 'events.html'), 'utf8');
    const carpoolHtml = fs.readFileSync(path.join(process.cwd(), 'public', 'carpool.html'), 'utf8');
    const coordHtml = fs.readFileSync(path.join(process.cwd(), 'public', 'coordinator.html'), 'utf8');
    const driverHtml = fs.readFileSync(path.join(process.cwd(), 'public', 'driver.html'), 'utf8');
    const adminHtml = fs.readFileSync(path.join(process.cwd(), 'public', 'admin.html'), 'utf8');

    assert.ok(authJs.includes('registerAutoRefresh') && authJs.includes('visibilitychange') && authJs.includes('pageshow') && authJs.includes('getClientConfig'));
    assert.ok(uiCss.includes('.troop-sync-pill.clickable'));
    assert.ok(indexHtml.includes('registerAutoRefresh') && indexHtml.includes('Checking Home'));
    assert.ok(eventsHtml.includes('registerAutoRefresh') && eventsHtml.includes('Checking events'));
    assert.ok(carpoolHtml.includes('registerAutoRefresh') && carpoolHtml.includes('hasUnsavedFamilyAttendanceDraft'));
    assert.ok(coordHtml.includes('registerAutoRefresh') && coordHtml.includes('checkTwhDisparity'));
    assert.ok(driverHtml.includes('troop_home_cache') && driverHtml.includes('localStorage.removeItem(`twh_event_carpool_${eventId}`)'));
    assert.ok(adminHtml.includes('id="settingClientAutoRefreshMinutes"') && adminHtml.includes('id="tipClientAutoRefreshMinutes"'));
  });
});

describe('Left Nav Drawer, Audit Event Titles, Signup Deadlines, Split Event Cards & Booster Reporting', () => {
  it('renders mobile-standard top bar, <dialog> left slide-out drawer, split carpool cards, and Style-Guide parity', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const publicDir = path.join(process.cwd(), 'public');
    const uiCss = fs.readFileSync(path.join(publicDir, 'shared', 'ui.css'), 'utf8');
    const authJs = fs.readFileSync(path.join(publicDir, 'shared', 'auth.js'), 'utf8');
    const sgHtml = fs.readFileSync(path.join(publicDir, 'style-guide.html'), 'utf8');
    const carpoolHtml = fs.readFileSync(path.join(publicDir, 'carpool.html'), 'utf8');
    const adminHtml = fs.readFileSync(path.join(publicDir, 'admin.html'), 'utf8');
    const lawHtml = fs.readFileSync(path.join(publicDir, 'seatbelt-law.html'), 'utf8');

    // Top bar height & drawer
    assert.ok(uiCss.includes('--troop-bar-height: 60px;'));
    assert.ok(uiCss.includes('--troop-bar-height: 64px;'));
    assert.ok(uiCss.includes('width: 44px;') && uiCss.includes('height: 44px;'));
    assert.ok(authJs.includes("document.createElement('dialog')") && authJs.includes('troop-nav-drawer'));
    assert.ok(authJs.includes('aria-current="page"') && authJs.includes('openNavDrawer') && authJs.includes('closeNavDrawer'));
    for (const cls of [
      'troop-nav-drawer-sheet',
      'troop-nav-drawer-head',
      'troop-nav-drawer-close',
      'troop-nav-drawer-account',
      'troop-nav-drawer-account-toggle',
      'troop-nav-drawer-account-chevron',
      'troop-nav-drawer-account-panel',
      'troop-nav-drawer-links',
      'troop-event-personal-grid',
      'troop-family-att-card',
      'troop-deadline-pill',
      'troop-att-lock-banner',
      'troop-travel-action-row',
      'troop-travel-action',
      'troop-travel-action-cta',
      'troop-page-hero',
      'troop-page-hero-row',
      'troop-page-hero-main',
      'troop-page-hero-actions',
      'troop-page-pills',
      'troop-page-lead',
      'troop-page-stack',
      'troop-card-title',
      'troop-card-sub',
    ]) {
      assert.ok(uiCss.includes(`.${cls}`), `ui.css must define .${cls}`);
      assert.ok(sgHtml.includes(cls), `style-guide.html must showcase ${cls}`);
    }

    // Mobile print override, removed redundant My Car button, and button ordering parity
    const coordHtml = fs.readFileSync(path.join(publicDir, 'coordinator.html'), 'utf8');
    const faqHtml = fs.readFileSync(path.join(publicDir, 'faq.html'), 'utf8');
    assert.ok(carpoolHtml.includes('@media screen {') && carpoolHtml.includes('#carpoolContent[data-view-mode="mobile"] #desktopReportView,'));
    assert.ok(!carpoolHtml.includes('id="driverSelfServiceLink"') && !carpoolHtml.includes('id="mobileDriverLink"'));
    assert.ok(carpoolHtml.includes('No sign-up deadline set') && carpoolHtml.includes('Event ended'));
    const moreIdx = (label) => carpoolHtml.indexOf(label, carpoolHtml.indexOf('id="mobileMoreDropdown"'));
    assert.ok(
      moreIdx('🖨️ Print') < moreIdx('📑 Custom Report (.xlsx)')
      && moreIdx('📑 Custom Report (.xlsx)') < moreIdx('📥 Legacy Spreadsheet (.xlsx)')
      && moreIdx('📥 Legacy Spreadsheet (.xlsx)') < moreIdx('🗂️ Coordinator View')
      && moreIdx('🗂️ Coordinator View') < moreIdx('🔄 Refresh Website Data')
      && moreIdx('🔄 Refresh Website Data') < moreIdx('📅 Website Event ↗'),
      'mobileMoreDropdown button order must match desktop action rows',
    );
    assert.ok(coordHtml.includes('🔄 Refresh Website Data') && coordHtml.indexOf('🚗 Carpool View') < coordHtml.indexOf('🔄 Refresh Website Data'));
    assert.ok(uiCss.includes('.troop-att-btn.active:disabled'));
    assert.ok(lawHtml.includes('class="troop-page-hero"') && lawHtml.includes('class="troop-page-lead"') && !lawHtml.includes('scout-booster-subheading'));
    assert.ok(faqHtml.includes('class="troop-page-hero"') && faqHtml.includes('class="troop-page-hero-actions"'));

    // Split cards & Booster column in carpool.html
    assert.ok(carpoolHtml.includes('id="eventDeadline"'));
    assert.ok(carpoolHtml.includes('id="carpoolPersonalGrid"'));
    assert.ok(carpoolHtml.includes('id="carpoolDrivingCard"') && carpoolHtml.includes('id="carpoolFamilyCard"'));
    assert.ok(carpoolHtml.includes('id="th-booster"') && carpoolHtml.includes("id: 'rider_booster'"));
    assert.ok(carpoolHtml.includes('Set travel plan →') && carpoolHtml.includes('Find open seat →'));

    // Admin audit titles UI
    assert.ok(adminHtml.includes('formatAuditOptionLabel') && adminHtml.includes('selectedFileMeta'));

    // Seat Belt Law page ordering & fast endpoint
    const boosterIdx = lawHtml.indexOf('id="scoutBoosterList"');
    const imgIdx = lawHtml.indexOf('/images/seatbelt-step-1.png');
    assert.ok(boosterIdx > 0 && imgIdx > boosterIdx, 'Scout Booster Plan must appear above the 5-step fit test graphics');
    assert.ok(lawHtml.includes('/api/me/scouts') && !lawHtml.includes("apiFetch('/api/home')"));
    assert.ok(!/car seat/i.test(lawHtml), 'seatbelt-law.html should consistently use booster terminology');
  });

  it('evaluates Pacific-timezone TWH signup deadlines, enforces 403 on family-attendance after deadline with coordinator override, enriches audit titles, and serves /api/me/scouts + booster exports', async () => {
    const http = await import('node:http');
    const {
      app,
      cache,
      storage,
      createSignedToken,
      parseTwhSignupDate,
      evaluateEventSignupWindow,
      extractTwhDetailPairs,
      evaluateMemberCompliance,
      enrichAuditFilesWithTitles,
      resetAppSettingsCache,
    } = await import('../server.js');
    const cheerio = await import('cheerio');
    const { buildCarpoolWorkbook, buildTabularWorkbook, STANDARD_TABULAR_COLUMNS } = await import('../excel-export.js');

    // 0. Real TWH Form 5429 DIVENTRY* / DIVENTRY*X markup (hidden RequiredIndicator span inside label)
    const sample5429 = `
      <form id="easyform">
        <table>
          <tr id="DIVENTRY10423216"><td><label class="mobile-control-label-display"><span class="RequiredIndicator" style="visibility:hidden"> * </span> Sign-Up Start Date </label></td></tr>
          <tr id="DIVENTRY10423216X"><td><span class="text-left"> </span></td></tr>
          <tr id="DIVENTRY10422316"><td><label class="mobile-control-label-display"><span class="RequiredIndicator" style="visibility:hidden"> * </span> Sign-Up Deadline </label></td></tr>
          <tr id="DIVENTRY10422316X"><td><span class="text-left"> 10/01/2026 </span></td></tr>
          <tr id="DIVENTRY999"><td><label class="mobile-control-label-display"><span class="RequiredIndicator" style="visibility:hidden"> * </span> Location </label></td></tr>
          <tr id="DIVENTRY999X"><td><span class="text-left"> Mt. Lassen State Park </span></td></tr>
        </table>
      </form>
    `;
    const $5429 = cheerio.load(sample5429);
    const extracted = extractTwhDetailPairs($5429, $5429('form#easyform'));
    assert.equal(extracted.get('sign-up deadline'), '10/01/2026');
    assert.equal(extracted.get('location'), 'Mt. Lassen State Park');
    assert.equal(extracted.get('sign-up start date'), '');

    // Past event without an explicit signupDeadline still locks for non-coordinators
    const endedParent = evaluateEventSignupWindow(
      { signupDeadline: '' },
      { now: new Date('2026-12-23T12:00:00Z'), isCoordinator: false, eventEndDate: '10/12/2026' },
    );
    assert.equal(endedParent.isPastEvent, true);
    assert.equal(endedParent.isClosed, true);
    assert.equal(endedParent.canEditAttendance, false);
    assert.equal(endedParent.status, 'event_ended');

    const endedCoord = evaluateEventSignupWindow(
      { signupDeadline: '' },
      { now: new Date('2026-12-23T12:00:00Z'), isCoordinator: true, eventEndDate: '10/12/2026' },
    );
    assert.equal(endedCoord.isPastEvent, true);
    assert.equal(endedCoord.canEditAttendance, true);
    assert.equal(endedCoord.coordinatorOverride, true);

    // 1. Signup deadline parser & timezone end-of-day behavior
    const parsed = parseTwhSignupDate('01/10/2027');
    assert.equal(parsed?.ymd, '2027-01-10');
    assert.equal(parsed?.hasTime, false);

    // 2027-01-11T06:00:00Z is 2027-01-10 10:00 PM PST -> still OPEN!
    const stillOpen = evaluateEventSignupWindow(
      { signupDeadline: '01/10/2027' },
      { now: new Date('2027-01-11T06:00:00Z'), isCoordinator: false },
    );
    assert.equal(stillOpen.isPastDeadline, false);
    assert.equal(stillOpen.canEditAttendance, true);

    // 2027-01-11T09:00:00Z is 2027-01-11 01:00 AM PST -> CLOSED for parents, OVERRIDE for coordinators
    const closedParent = evaluateEventSignupWindow(
      { signupDeadline: '01/10/2027' },
      { now: new Date('2027-01-11T09:00:00Z'), isCoordinator: false },
    );
    assert.equal(closedParent.isPastDeadline, true);
    assert.equal(closedParent.canEditAttendance, false);

    const overrideCoord = evaluateEventSignupWindow(
      { signupDeadline: '01/10/2027' },
      { now: new Date('2027-01-11T09:00:00Z'), isCoordinator: true },
    );
    assert.equal(overrideCoord.isPastDeadline, true);
    assert.equal(overrideCoord.canEditAttendance, true);
    assert.equal(overrideCoord.coordinatorOverride, true);

    // 2. Booster compliance summary (informational, non-blocking)
    const compNeeds = evaluateMemberCompliance({ isAdult: false, boosterStatus: 'needs_booster', bsaRegistrationEnds: '12/31/2099', medicalPartA: '01/01/2099', medicalPartB: '01/01/2099' });
    assert.deepEqual(compNeeds.booster, { status: 'needs_booster', label: 'Needs Booster' });
    assert.equal(compNeeds.hasBlockingIssues, false);

    // 3. Audit file title enrichment (upcoming + system files)
    const enriched = await enrichAuditFilesWithTitles(
      [
        { path: 'audit/audit-event-9100.jsonl', bytes: 120 },
        { path: 'audit/audit-event-member-profiles.jsonl', bytes: 80 },
      ],
      {
        upcomingEvents: [{ id: '9100', title: 'Redwoods Spring Trip', start: '04/10/2027' }],
        eventSettings: {},
      },
    );
    assert.equal(enriched[0].eventTitle, 'Redwoods Spring Trip');
    assert.equal(enriched[0].label, 'Redwoods Spring Trip (Event #9100)');
    assert.equal(enriched[1].kind, 'system');
    assert.equal(enriched[1].eventTitle, 'Member Profiles & Booster Plans');

    // 4. Excel extracts include Booster Plan
    const sampleData = {
      eventId: '9100',
      meta: { title: 'Redwoods Spring Trip', start: '04/10/2027', end: '04/12/2027', location: 'Big Basin' },
      stats: { totalAttendingScouts: 1, assignedScoutsCount: 1, unassignedScoutsCount: 0, seatBalance: 1 },
      drivers: [{
        name: 'Leader, Pat',
        phone: '925-555-0100',
        attending: 'Y',
        seats: 3,
        drivingToFrom: 'Both',
        claimedScouts: [{ name: 'Scout, Riley' }],
      }],
      scouts: [{
        name: 'Scout, Riley',
        patrol: 'Fox',
        boosterStatus: 'needs_booster',
        swimTest: 'Swimmer',
      }],
      adults: [{ name: 'Leader, Pat' }],
    };
    const carpoolWb = await buildCarpoolWorkbook(sampleData);
    const scoutSheet = carpoolWb.getWorksheet('Scout roster');
    assert.equal(scoutSheet.getCell('F1').value, 'Booster Plan');
    assert.equal(scoutSheet.getCell('F2').value, 'Needs Booster');

    const tabWb = await buildTabularWorkbook(sampleData, null, null, { columns: STANDARD_TABULAR_COLUMNS });
    const tabSheet = tabWb.getWorksheet('Carpool Tabular');
    const hdrRow = tabSheet.getRow(1).values;
    const boosterColIdx = hdrRow.indexOf('Booster Plan');
    assert.ok(boosterColIdx > 0, 'Standard tabular export should include Booster Plan column');
    assert.equal(tabSheet.getRow(2).getCell(boosterColIdx).value, 'Needs Booster');

    // 5. HTTP checks: GET /api/me/scouts & POST /api/events/:id/family-attendance deadline enforcement + GET /api/admin/audit
    const origReadJson = storage.readJson;
    const origListFiles = storage.listFiles;
    const origReadText = storage.readText;
    const prevRosterSummary = cache.rosterSummary;
    const prevRosterTs = cache.rosterTimestamp;
    const prevEvents = cache.events;
    const prevEventsTs = cache.eventsTimestamp;
    const prevDetails = cache.eventDetailsByEventId.get('9100');

    const scoutMember = {
      memberId: 'scout:501',
      twhMemberId: 'scout:501',
      name: 'Scout, Riley',
      displayName: 'Riley Scout',
      isAdult: false,
      age: '10',
      patrol: 'Fox',
    };
    const parentMember = {
      memberId: 'adult:401',
      twhMemberId: 'adult:401',
      userId: 'pleader',
      name: 'Leader, Pat',
      displayName: 'Pat Leader',
      isAdult: true,
    };

    cache.rosterSummary = {
      totalMembers: 2,
      scoutsCount: 1,
      adultsCount: 1,
      membersByName: new Map([
        ['scout, riley', scoutMember],
        ['leader, pat', parentMember],
      ]),
      membersById: new Map([
        ['scout:501', scoutMember],
        ['adult:401', parentMember],
      ]),
      crossRef: {
        adultToScouts: new Map([['leader, pat', [scoutMember]], ['pat leader', [scoutMember]]]),
        scoutToParents: new Map(),
      },
      security: { usersByUserId: new Map(), usersByName: new Map(), rolesByTask: new Map() },
    };
    cache.rosterTimestamp = Date.now();
    cache.events = [{ id: '9100', title: 'Redwoods Spring Trip', start: '04/10/2027' }];
    cache.eventsTimestamp = Date.now();
    cache.eventDetailsByEventId.set('9100', {
      data: { eventId: '9100', signupStartDate: '01/01/2020', signupDeadline: '01/01/2020' },
      ts: Date.now(),
    });

    storage.readJson = async (p) => {
      if (p === 'users/member-profiles.json') {
        return { members: { 'scout:501': { boosterStatus: 'needs_booster' } }, updatedAt: null };
      }
      if (p === 'events/event-settings.json') return {};
      return origReadJson.call(storage, p);
    };
    storage.listFiles = async (prefix) => {
      if (prefix === 'audit') return [{ path: 'audit/audit-event-9100.jsonl', bytes: 150 }];
      return origListFiles.call(storage, prefix);
    };
    storage.readText = async (p) => {
      if (p === 'audit/audit-event-9100.jsonl') {
        return `${JSON.stringify({ entryType: 'attendance', eventId: '9100', timestamp: '2026-12-09T00:00:00Z', summary: 'Updated attendance' })}\n`;
      }
      return origReadText.call(storage, p);
    };

    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    try {
      const parentCookie = `twh_session=${encodeURIComponent(createSignedToken({
        userId: 'pleader',
        name: 'Leader, Pat',
        displayName: 'Pat Leader',
        isAdult: true,
        authMethod: 'email_otp',
        capabilities: { canView: true, canDrive: true, canCoordinate: false, canAdmin: false },
      }))}`;
      const coordCookie = `twh_session=${encodeURIComponent(createSignedToken({
        userId: 'coord1',
        name: 'Coord, Sam',
        displayName: 'Sam Coord',
        isAdult: true,
        authMethod: 'email_otp',
        capabilities: { canView: true, canDrive: true, canCoordinate: true, canAdmin: false },
      }))}`;

      const scoutsRes = await fetch(`${baseUrl}/api/me/scouts`, { headers: { Cookie: parentCookie } });
      assert.equal(scoutsRes.status, 200);
      const scoutsJson = await scoutsRes.json();
      assert.equal(scoutsJson.canSelfEdit, true);
      assert.equal(scoutsJson.scouts.length, 1);
      assert.equal(scoutsJson.scouts[0].profile.boosterStatus, 'needs_booster');

      const blockedRes = await fetch(`${baseUrl}/api/events/9100/family-attendance`, {
        method: 'POST',
        headers: { Cookie: parentCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ updates: [{ memberId: 'scout:501', attending: 'N' }] }),
      });
      assert.equal(blockedRes.status, 403);
      const blockedJson = await blockedRes.json();
      assert.equal(blockedJson.code, 'SIGNUP_DEADLINE_PASSED');

      const auditRes = await fetch(`${baseUrl}/api/admin/audit?file=${encodeURIComponent('audit/audit-event-9100.jsonl')}`, {
        headers: { Cookie: coordCookie },
      });
      assert.equal(auditRes.status, 200);
      const auditJson = await auditRes.json();
      assert.equal(auditJson.selectedFileMeta?.eventTitle, 'Redwoods Spring Trip');
      assert.equal(auditJson.entries[0]?.eventTitle, 'Redwoods Spring Trip');
    } finally {
      storage.readJson = origReadJson;
      storage.listFiles = origListFiles;
      storage.readText = origReadText;
      cache.rosterSummary = prevRosterSummary;
      cache.rosterTimestamp = prevRosterTs;
      cache.events = prevEvents;
      cache.eventsTimestamp = prevEventsTs;
      if (prevDetails) cache.eventDetailsByEventId.set('9100', prevDetails);
      else cache.eventDetailsByEventId.delete('9100');
      resetAppSettingsCache();
      await new Promise((r) => server.close(r));
    }
  });

  it('parses TWH member photos, enforces roster/carpool scout contact privacy, and wires SMS & Roster UI parity', async () => {
    const http = await import('node:http');
    const {
      cache,
      storage,
      parseMemberPhotosFromHtml,
      sanitizeCarpoolForViewer,
      resetAppSettingsCache,
    } = await import('../server.js');

    // 1. parseMemberPhotosFromHtml extracts Azure Blob thumbnail URLs by numeric ID and name
    const photoHtml = `
      <table>
        <tr id="ROW1">
          <td><img src="https://troopwebhost.blob.core.windows.net/troop402/Thumbnails/alice_401.jpg" /></td>
          <td><a href="form.aspx?Form_ID=5429&amp;ID=401">Leader, Alice</a></td>
        </tr>
        <tr id="ROW2">
          <td><img src="https://troopwebhost.blob.core.windows.net/troop402/Thumbnails/scout_501.jpg" /></td>
          <td><a href="form.aspx?Form_ID=5429&amp;ID=501">Scout, Riley</a></td>
        </tr>
        <tr id="ROW3">
          <td><img src="https://example.com/ignored.jpg" /></td>
          <td><a href="form.aspx?Form_ID=5429&amp;ID=999">Ignored, Person</a></td>
        </tr>
      </table>
    `;
    const adultPhotos = parseMemberPhotosFromHtml(photoHtml, true);
    assert.equal(adultPhotos.byKey['adult:401'], 'https://troopwebhost.blob.core.windows.net/troop402/Thumbnails/alice_401.jpg');
    assert.equal(adultPhotos.byName['adult:leader alice'], 'https://troopwebhost.blob.core.windows.net/troop402/Thumbnails/alice_401.jpg');
    assert.equal(adultPhotos.byKey['adult:999'], undefined);

    const scoutPhotos = parseMemberPhotosFromHtml(photoHtml, false);
    assert.equal(scoutPhotos.byKey['scout:501'], 'https://troopwebhost.blob.core.windows.net/troop402/Thumbnails/scout_501.jpg');

    // 2. sanitizeCarpoolForViewer strips other scouts' direct contact info while keeping parents[]
    const sampleCarpool = {
      drivers: [],
      adults: [],
      scouts: [
        {
          name: 'Scout, Other',
          phone: '(925) 555-0100',
          cellPhone: '(925) 555-0100',
          homePhone: '(925) 555-0101',
          workPhone: '',
          email: 'other-scout@example.com',
          email2: 'other2@example.com',
          parents: [{ name: 'Parent, Other', cellPhone: '(925) 555-0155', email: 'other-parent@example.com' }],
        },
        {
          name: 'Scout, Riley',
          phone: '(925) 555-0200',
          cellPhone: '(925) 555-0200',
          email: 'riley@example.com',
          parents: [{ name: 'Leader, Pat', cellPhone: '(925) 555-0255', email: 'pat@example.com' }],
        },
      ],
    };
    const viewerUser = {
      name: 'Leader, Pat',
      displayName: 'Pat Leader',
      email: 'pat@example.com',
      relatedScouts: ['Scout, Riley'],
      capabilities: { canView: true, canDrive: true, canCoordinate: false, canAdmin: false },
    };
    const sanitized = sanitizeCarpoolForViewer(sampleCarpool, viewerUser);
    const otherScout = sanitized.scouts.find((s) => s.name === 'Scout, Other');
    const ownScout = sanitized.scouts.find((s) => s.name === 'Scout, Riley');
    assert.equal(otherScout.phone, undefined);
    assert.equal(otherScout.cellPhone, undefined);
    assert.equal(otherScout.homePhone, undefined);
    assert.equal(otherScout.email, undefined);
    assert.equal(otherScout.parents.length, 1);
    assert.equal(otherScout.parents[0].cellPhone, '(925) 555-0155');
    assert.equal(ownScout.cellPhone, '(925) 555-0200');
    assert.equal(ownScout.email, 'riley@example.com');

    // 3. GET /api/roster RBAC privacy
    const prevRosterSummary = cache.rosterSummary;
    const prevRosterTs = cache.rosterTimestamp;
    const prevPhotosTs = cache.memberPhotosTimestamp;
    const prevPhotosByKey = cache.memberPhotosByKey;
    const origReadJson = storage.readJson;

    const adultMember = {
      memberId: 'adult:401',
      twhMemberId: '401',
      userId: 'pleader',
      name: 'Leader, Pat',
      displayName: 'Pat Leader',
      isAdult: true,
      cellPhone: '(925) 555-0255',
      homePhone: '(925) 555-0256',
      workPhone: '',
      email: 'pat@example.com',
      email2: '',
      bsaRegistrationEnds: '12/31/2027',
    };
    const ownScoutMember = {
      memberId: 'scout:501',
      twhMemberId: '501',
      name: 'Scout, Riley',
      displayName: 'Riley Scout',
      isAdult: false,
      patrol: 'Owl',
      cellPhone: '(925) 555-0200',
      email: 'riley@example.com',
      medicalPartA: '05/01/2026',
    };
    const otherScoutMember = {
      memberId: 'scout:502',
      twhMemberId: '502',
      name: 'Scout, Other',
      displayName: 'Other Scout',
      isAdult: false,
      patrol: 'Fox',
      cellPhone: '(925) 555-0100',
      homePhone: '(925) 555-0101',
      email: 'other-scout@example.com',
      medicalPartA: '05/01/2026',
    };

    cache.rosterSummary = {
      totalMembers: 3,
      scoutsCount: 2,
      adultsCount: 1,
      membersByName: new Map([
        ['leader, pat', adultMember],
        ['scout, riley', ownScoutMember],
        ['scout, other', otherScoutMember],
      ]),
      membersById: new Map([
        ['adult:401', adultMember],
        ['scout:501', ownScoutMember],
        ['scout:502', otherScoutMember],
      ]),
      crossRef: {
        adultToScouts: new Map([['leader pat', [{ ...ownScoutMember, relationship: 'Mother' }]]]),
        scoutToParents: new Map([
          ['scout riley', [{ name: 'Leader, Pat', displayName: 'Pat Leader', memberId: 'adult:401', cellPhone: '(925) 555-0255', email: 'pat@example.com', relationship: 'Mother' }]],
          ['scout other', [{ name: 'Parent, Other', displayName: 'Other Parent', memberId: 'adult:499', cellPhone: '(925) 555-0155', email: 'other-parent@example.com', relationship: 'Father' }]],
        ]),
      },
      security: { usersByUserId: new Map(), usersByName: new Map(), rolesByTask: new Map() },
    };
    cache.rosterTimestamp = Date.now();
    cache.memberPhotosByKey = new Map([['adult:401', 'https://troopwebhost.blob.core.windows.net/troop402/Thumbnails/pat_401.jpg']]);
    cache.memberPhotosTimestamp = Date.now();
    storage.readJson = async (p) => {
      if (p === 'users/member-profiles.json') return { members: {}, updatedAt: null };
      return origReadJson.call(storage, p);
    };

    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const portBase = `http://127.0.0.1:${server.address().port}`;
    try {
      const parentCookie = `twh_session=${encodeURIComponent(createSignedToken({
        userId: 'pleader',
        name: 'Leader, Pat',
        displayName: 'Pat Leader',
        isAdult: true,
        relatedScouts: ['Scout, Riley'],
        authMethod: 'email_otp',
        capabilities: { canView: true, canDrive: true, canCoordinate: false, canAdmin: false },
      }))}`;
      const coordCookie = `twh_session=${encodeURIComponent(createSignedToken({
        userId: 'coord1',
        name: 'Coord, Sam',
        displayName: 'Sam Coord',
        isAdult: true,
        authMethod: 'email_otp',
        capabilities: { canView: true, canDrive: true, canCoordinate: true, canAdmin: false },
      }))}`;

      const parentRes = await fetch(`${portBase}/api/roster`, { headers: { Cookie: parentCookie } });
      assert.equal(parentRes.status, 200);
      const parentJson = await parentRes.json();
      assert.equal(parentJson.canSeeScoutContacts, false);
      assert.equal(parentJson.canSeeCompliance, false);
      const pOther = parentJson.members.find((m) => m.memberId === 'scout:502');
      const pOwn = parentJson.members.find((m) => m.memberId === 'scout:501');
      const pAdult = parentJson.members.find((m) => m.memberId === 'adult:401');
      assert.equal(pOther.cellPhone, undefined);
      assert.equal(pOther.email, undefined);
      assert.equal(pOther.compliance, undefined);
      assert.equal(pOther.parents[0].cellPhone, '(925) 555-0155');
      assert.equal(pOwn.cellPhone, '(925) 555-0200');
      assert.ok(pOwn.compliance);
      assert.equal(pAdult.cellPhone, '(925) 555-0255');
      assert.equal(pAdult.photoThumbUrl, 'https://troopwebhost.blob.core.windows.net/troop402/Thumbnails/pat_401.jpg');

      const coordRes = await fetch(`${portBase}/api/roster`, { headers: { Cookie: coordCookie } });
      assert.equal(coordRes.status, 200);
      const coordJson = await coordRes.json();
      assert.equal(coordJson.canSeeScoutContacts, true);
      assert.equal(coordJson.canSeeCompliance, true);
      const cOther = coordJson.members.find((m) => m.memberId === 'scout:502');
      assert.equal(cOther.cellPhone, '(925) 555-0100');
      assert.ok(cOther.compliance);

      // 4. Frontend markers & Style Guide parity
      const publicDir = path.join(__dirname, '..', 'public');
      const authJs = fs.readFileSync(path.join(publicDir, 'shared', 'auth.js'), 'utf8');
      assert.ok(authJs.includes("href: '/roster.html'") && authJs.includes('👥 Roster') && authJs.includes('📅 Events'));
      const rosterHtml = fs.readFileSync(path.join(publicDir, 'roster.html'), 'utf8');
      assert.ok(rosterHtml.includes('troop-roster-grid') && rosterHtml.includes('troop-sms-bar') && rosterHtml.includes('troop_roster_cache_v1') && rosterHtml.includes('rosterSortSelect') && rosterHtml.includes('formatScoutPatrol'));
      const styleGuide = fs.readFileSync(path.join(publicDir, 'style-guide.html'), 'utf8');
      for (const cls of [
        'troop-photo-avatar', 'troop-photo-lightbox', 'troop-phone-line', 'troop-phone-tag', 'troop-phone-sms-mini',
        'troop-pop-parent-block', 'troop-pop-roster-link', 'troop-sms-check', 'troop-sms-bar',
        'troop-roster-grid', 'troop-roster-card', 'troop-roster-controls', 'troop-mycar-pill is-clickable',
      ]) {
        assert.ok(styleGuide.includes(cls), `style-guide.html must document .${cls}`);
      }
      const personUtils = fs.readFileSync(path.join(publicDir, 'shared', 'person-utils.js'), 'utf8');
      assert.ok(personUtils.includes('SMS_MAX_RECIPIENTS = 20') && personUtils.includes('buildSmsUri') && personUtils.includes('extractTypedPhones') && personUtils.includes('openPhotoLightbox'));
      const drawerJs = fs.readFileSync(path.join(publicDir, 'shared', 'all-cars-drawer.js'), 'utf8');
      assert.ok(drawerJs.includes('troop-sms-bar') && drawerJs.includes('troop-pop-roster-link') && drawerJs.includes('/roster.html?member=') && drawerJs.includes('openSmsPicker') && drawerJs.includes('visibleDrivers') && drawerJs.includes('20-recipient limit reached') && drawerJs.includes('sameMember(d, user)'));
      const carpoolHtml = fs.readFileSync(path.join(publicDir, 'carpool.html'), 'utf8');
      assert.ok(carpoolHtml.includes('myCarTextParentsBtn') && carpoolHtml.includes('data-mycar-pop-person') && carpoolHtml.includes('currentUser: user'));
    } finally {
      storage.readJson = origReadJson;
      cache.rosterSummary = prevRosterSummary;
      cache.rosterTimestamp = prevRosterTs;
      cache.memberPhotosTimestamp = prevPhotosTs;
      cache.memberPhotosByKey = prevPhotosByKey;
      resetAppSettingsCache();
      await new Promise((r) => server.close(r));
    }
  });

  it('supports PWA Web Push (VAPID), signed 1-click unsubscribe/Undo, audit log, Coordinator override, compliance footer, and notification policy', async () => {
    const http = await import('node:http');
    const {
      storage,
      DEFAULT_APP_SETTINGS,
      normalizeAppSettings,
      createUnsubscribeToken,
      verifyUnsubscribeToken,
      buildComplianceFooterForMember,
      buildUnsubscribeHeadersAndFooter,
      dispatchNotification,
      resetAppSettingsCache,
    } = await import('../server.js');

    // 1. Settings defaults & clamping
    assert.equal(DEFAULT_APP_SETTINGS.notifPromptCooldownDays, 7);
    assert.equal(DEFAULT_APP_SETTINGS.notifNearTermDays, 7);
    assert.equal(DEFAULT_APP_SETTINGS.notifDigestCadence, 'daily');
    assert.equal(DEFAULT_APP_SETTINGS.notifDigestTime, '05:00');
    assert.equal(DEFAULT_APP_SETTINGS.notifAdoptionPreset, 'conservative');
    assert.equal(DEFAULT_APP_SETTINGS.notifTypePolicies.ride_assignment.mode, 'always_all');
    assert.equal(DEFAULT_APP_SETTINGS.notifTypePolicies.travel_plan.mode, 'daily_digest');
    assert.equal(DEFAULT_APP_SETTINGS.notifTypePolicies.compliance.mode, 'footer_and_manual');
    const clamped = normalizeAppSettings({ notifPromptCooldownDays: 999, notifNearTermDays: 0, notifDigestCadence: 'hourly', notifTypePolicies: { security: 'banner_only', ride_assignment: { enabled: false, urgent: false } } });
    assert.equal(clamped.notifPromptCooldownDays, 90);
    assert.equal(clamped.notifNearTermDays, 1);
    assert.equal(clamped.notifDigestCadence, 'daily');
    assert.equal(clamped.notifTypePolicies.security.mode, 'always_email');
    assert.equal(clamped.notifTypePolicies.security.enabled, true);
    assert.equal(clamped.notifTypePolicies.ride_assignment.enabled, false);

    // 2. Signed unsubscribe tokens & tamper rejection
    const tok = createUnsubscribeToken({ memberId: 'adult:777', email: 'parent@example.com', displayName: 'Pat Parent' });
    const verified = verifyUnsubscribeToken(tok);
    assert.equal(verified.memberId, 'adult:777');
    assert.equal(verified.email, 'parent@example.com');
    assert.equal(verifyUnsubscribeToken(`${tok}tamper`), null);

    // 3. RFC 8058 headers & passive compliance footer
    const unsubMeta = buildUnsubscribeHeadersAndFooter({ memberId: 'adult:777', email: 'parent@example.com', displayName: 'Pat Parent' });
    assert.equal(unsubMeta.headers['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
    assert.ok(unsubMeta.headers['List-Unsubscribe'].includes('/api/notifications/unsubscribe?token='));
    const footer = buildComplianceFooterForMember('Pat Parent', { bsa: { status: 'expired', expiresAt: '12/31/2026' }, medical: { overall: 'missing' } });
    assert.ok(footer.text.includes('BSA registration expired') && footer.html.includes('Medical Forms A/B missing'));

    // 4. In-memory mocked HTTP tests for unsubscribe, Undo, audit, override, and push subscriptions
    const memProfiles = { members: {}, updatedAt: null };
    const memAudits = [];
    const memFiles = new Map();
    const origReadJson = storage.readJson;
    const origWriteJson = storage.writeJson;
    const origReadText = storage.readText;
    const origAppendAudit = storage.appendAuditEntry;

    storage.readJson = async (p) => {
      if (p === 'users/member-profiles.json') return JSON.parse(JSON.stringify(memProfiles));
      if (memFiles.has(p)) return JSON.parse(JSON.stringify(memFiles.get(p)));
      return origReadJson.call(storage, p);
    };
    storage.writeJson = async (p, data) => {
      if (p === 'users/member-profiles.json') {
        Object.assign(memProfiles, JSON.parse(JSON.stringify(data)));
        return;
      }
      memFiles.set(p, JSON.parse(JSON.stringify(data)));
    };
    storage.readText = async (p) => {
      if (p === 'audit/audit-event-notifications.jsonl') return memAudits.map((e) => JSON.stringify(e)).join('\n');
      return origReadText.call(storage, p);
    };
    storage.appendAuditEntry = async (key, entry) => {
      if (key === 'notifications') { memAudits.push(entry); return; }
      return origAppendAudit.call(storage, key, entry);
    };

    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const portBase = `http://127.0.0.1:${server.address().port}`;
    try {
      // Unauthenticated 1-click unsubscribe succeeds
      const unsubRes = await fetch(`${portBase}/api/notifications/unsubscribe?token=${encodeURIComponent(tok)}`);
      assert.equal(unsubRes.status, 200);
      assert.equal((await unsubRes.json()).emailOptOut, true);
      assert.equal(memAudits.length, 1);
      assert.equal(memAudits[0].action, 'email_unsubscribe');

      // Coordinator sees unsubscribed list & audit log
      const coordCookie = `twh_session=${encodeURIComponent(createSignedToken({
        userId: 'coord1',
        name: 'Coord, Sam',
        displayName: 'Sam Coord',
        isAdult: true,
        authMethod: 'email_otp',
        capabilities: { canView: true, canDrive: true, canCoordinate: true, canAdmin: false },
      }))}`;
      const listRes = await fetch(`${portBase}/api/admin/notifications/unsubscribed`, { headers: { Cookie: coordCookie } });
      assert.equal(listRes.status, 200);
      const listJson = await listRes.json();
      assert.equal(listJson.count, 1);
      assert.equal(listJson.auditEntries.length, 1);

      // dispatchNotification suppresses non-security email for opted-out user, queues nothing
      const supOutcome = await dispatchNotification({
        type: 'ride_assignment',
        recipient: { memberId: 'adult:777', email: 'parent@example.com', displayName: 'Pat Parent' },
        title: 'Ride Confirmed',
        body: 'Test',
      });
      assert.equal(supOutcome.emailOptOut, true);
      assert.equal(supOutcome.email, null);

      // Coordinator override re-enables emails and logs audit entry
      const ovRes = await fetch(`${portBase}/api/admin/notifications/override-optout`, {
        method: 'POST',
        headers: { Cookie: coordCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ memberId: 'adult:777', emailOptOut: false, note: 'Asked verbally' }),
      });
      assert.equal(ovRes.status, 200);
      assert.equal(memAudits.some((a) => a.action === 'coord_override_resubscribe'), true);

      // Immediate Undo endpoint works
      await fetch(`${portBase}/api/notifications/unsubscribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: tok, action: 'unsubscribe' }),
      });
      const undoRes = await fetch(`${portBase}/api/notifications/unsubscribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: tok, action: 'resubscribe' }),
      });
      assert.equal((await undoRes.json()).emailOptOut, false);

      // VAPID public key + push subscription CRUD
      const vapidRes = await fetch(`${portBase}/api/notifications/vapid-public-key`, { headers: { Cookie: coordCookie } });
      assert.equal(vapidRes.status, 200);
      const { publicKey } = await vapidRes.json();
      assert.ok(publicKey && publicKey.length > 20);

      const subRes = await fetch(`${portBase}/api/notifications/push-subscription`, {
        method: 'POST',
        headers: { Cookie: coordCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          endpoint: 'https://fcm.googleapis.com/fcm/send/test-123',
          keys: { p256dh: 'test-p256dh', auth: 'test-auth' },
          deviceLabel: 'Test Phone',
        }),
      });
      assert.equal(subRes.status, 200);
      const subJson = await subRes.json();
      const delRes = await fetch(`${portBase}/api/notifications/push-subscription`, {
        method: 'DELETE',
        headers: { Cookie: coordCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: subJson.id }),
      });
      assert.equal((await delRes.json()).removed, 1);

      // Frontend & Style Guide parity markers
      const publicDir = path.join(__dirname, '..', 'public');
      assert.ok(fs.readFileSync(path.join(publicDir, 'sw.js'), 'utf8').includes('getNotifications'));
      assert.ok(fs.readFileSync(path.join(publicDir, 'notifications.html'), 'utf8').includes('troop-notif-status-card'));
      assert.ok(fs.readFileSync(path.join(publicDir, 'unsubscribe.html'), 'utf8').includes('/api/notifications/unsubscribe'));
      const styleGuide = fs.readFileSync(path.join(publicDir, 'style-guide.html'), 'utf8');
      for (const cls of ['troop-pwa-toast', 'troop-notif-status-card', 'troop-unsub-list']) {
        assert.ok(styleGuide.includes(cls), `style-guide.html must document .${cls}`);
      }
      const authJsSrc = fs.readFileSync(path.join(publicDir, 'shared', 'auth.js'), 'utf8');
      assert.ok(authJsSrc.includes("register('/sw.js')"));
      // Both desktop Account popover and mobile drawer must link back to /notifications.html with matching button styling
      const notifLinkMatches = authJsSrc.match(/href="\/notifications\.html" class="troop-account-action-btn"/g) || [];
      assert.ok(notifLinkMatches.length >= 2, 'auth.js must link to /notifications.html using .troop-account-action-btn in both desktop and mobile drawer menus');
      assert.ok(fs.readFileSync(path.join(publicDir, 'shared', 'ui.css'), 'utf8').includes('.troop-account-action-btn'));

      const prevRes = await fetch(`${portBase}/api/admin/notifications/preview`, { headers: { Cookie: coordCookie } });
      assert.equal(prevRes.status, 200);
      const prevJson = await prevRes.json();
      assert.equal(prevJson.digestTime, '05:00');
      assert.equal(typeof prevJson.dueCount, 'number');

      // Default rollout scope skips non-coordinator recipients on non-security notifications
      const scopedOut = await dispatchNotification({
        type: 'ride_assignment',
        recipient: { memberId: 'adult:888', email: 'regular@example.com', displayName: 'Regular Parent' },
        title: 'Ride Confirmed',
        body: 'Test rollout gate',
      });
      assert.equal(scopedOut.skippedRollout, true);
      assert.equal(scopedOut.email, null);
      assert.equal(scopedOut.push, null);

      // Admin test_self trigger returns matchedPreviewCount and respects admin/coord check
      const adminCookie = `twh_session=${encodeURIComponent(createSignedToken({
        userId: 'admin1',
        name: 'Admin, Alex',
        displayName: 'Alex Admin',
        email: 'admin@example.com',
        isAdult: true,
        authMethod: 'email_otp',
        capabilities: { canView: true, canDrive: true, canCoordinate: true, canAdmin: true },
      }))}`;
      const testSelfRes = await fetch(`${portBase}/api/admin/notifications/trigger`, {
        method: 'POST',
        headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'test_self' }),
      });
      assert.equal(testSelfRes.status, 200);
      const testSelfJson = await testSelfRes.json();
      assert.equal(typeof testSelfJson.matchedPreviewCount, 'number');

      const adminHtml = fs.readFileSync(path.join(publicDir, 'admin.html'), 'utf8');
      assert.ok(adminHtml.includes('settingNotifPromptCooldownDays'));
      assert.ok(adminHtml.includes('settingNotifDigestTime'));
      assert.ok(adminHtml.includes('settingNotifRolloutScope'));
      assert.ok(adminHtml.includes('value="admins_only"'));
      assert.ok(adminHtml.includes('settingNotifRolloutAllowlist'));
      assert.ok(adminHtml.includes('devNotifAudienceBox'));
      assert.ok(adminHtml.includes('settingDevNotifAllowlist'));
      assert.ok(adminHtml.includes('settingDevNotifRedirectToOwner'));
      assert.ok(adminHtml.includes('previewNotifBtn'));

      // Verify GET /api/admin/settings exposes isProduction boolean for dev-only UI visibility
      const getSettingsRes = await fetch(`${portBase}/api/admin/settings`, { headers: { Cookie: adminCookie } });
      assert.equal(getSettingsRes.status, 200);
      const getSettingsJson = await getSettingsRes.json();
      assert.equal(typeof getSettingsJson.isProduction, 'boolean');
      assert.equal(getSettingsJson.settings.devNotifAllowlist, '');
      assert.equal(getSettingsJson.settings.devNotifRedirectToOwner, false);

      // Dev Tester Allowlist overrides prod all_members while in non-production
      const devCfgRes = await fetch(`${portBase}/api/admin/settings`, {
        method: 'POST',
        headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ notifRolloutScope: 'all_members', devNotifAllowlist: 'tester@example.com' }),
      });
      assert.equal(devCfgRes.status, 200);
      const nonTester = await dispatchNotification({
        type: 'ride_assignment',
        recipient: { memberId: 'adult:891', email: 'family@example.com', displayName: 'Real Family' },
        title: 'Test',
        body: 'Should skip non-tester in dev even with all_members',
      });
      assert.equal(nonTester.skippedRollout, true);
      const testerAllowed = await dispatchNotification({
        type: 'ride_assignment',
        recipient: { memberId: 'adult:892', email: 'tester@example.com', displayName: 'Dev Tester' },
        title: 'Test',
        body: 'Should allow tester in dev',
      });
      assert.equal(testerAllowed.skippedRollout, false);

      // Reset devNotifAllowlist and verify admins_only blocks coordinator-only recipients and allows admins
      await fetch(`${portBase}/api/admin/settings`, {
        method: 'POST',
        headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ notifRolloutScope: 'admins_only', devNotifAllowlist: '' }),
      });
      const prevSettings = await fetch(`${portBase}/api/admin/settings`, {
        method: 'POST',
        headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ notifRolloutScope: 'admins_only' }),
      });
      assert.equal(prevSettings.status, 200);
      const coordBlocked = await dispatchNotification({
        type: 'ride_assignment',
        recipient: { memberId: 'adult:889', email: 'coord@example.com', displayName: 'Coord Only', isCoordinatorOrAdmin: true, isAdmin: false },
        title: 'Test',
        body: 'Should skip coord-only under admins_only',
      });
      assert.equal(coordBlocked.skippedRollout, true);
      const adminAllowed = await dispatchNotification({
        type: 'ride_assignment',
        recipient: { memberId: 'adult:890', email: 'admin@example.com', displayName: 'Admin User', isAdmin: true },
        title: 'Test',
        body: 'Should allow admin under admins_only',
      });
      assert.equal(adminAllowed.skippedRollout, false);
    } finally {
      storage.readJson = origReadJson;
      storage.writeJson = origWriteJson;
      storage.readText = origReadText;
      storage.appendAuditEntry = origAppendAudit;
      resetAppSettingsCache();
      await new Promise((r) => server.close(r));
    }
  });
});
