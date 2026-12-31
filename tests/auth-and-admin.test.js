import './helpers/isolate-env.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { app, createSignedToken } from '../server.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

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

  it('redirects bare / to /login, deep links/expired cookies to /login?returnTo=..., and allows public guides/assets', async () => {
    const health = await fetch(`${baseUrl}/healthz`);
    assert.equal(health.status, 200);

    const loginPage = await fetch(`${baseUrl}/login`);
    assert.equal(loginPage.status, 200);

    const sharedJs = await fetch(`${baseUrl}/shared/auth.js`);
    assert.equal(sharedJs.status, 200);

    const faqPage = await fetch(`${baseUrl}/faq`, { redirect: 'manual' });
    assert.equal(faqPage.status, 200);

    const seatbeltPage = await fetch(`${baseUrl}/seatbelt-law`, { redirect: 'manual' });
    assert.equal(seatbeltPage.status, 200);

    const seatbeltImg = await fetch(`${baseUrl}/images/seatbelt-step-1.png`, { redirect: 'manual' });
    assert.equal(seatbeltImg.status, 200);

    const rootRes = await fetch(`${baseUrl}/`, { redirect: 'manual' });
    assert.equal(rootRes.status, 302);
    assert.equal(rootRes.headers.get('location'), '/login');

    const expiredRootRes = await fetch(`${baseUrl}/`, {
      redirect: 'manual',
      headers: { Cookie: 'twh_session=invalid.expired.token' },
    });
    assert.equal(expiredRootRes.status, 302);
    assert.equal(expiredRootRes.headers.get('location'), '/login?returnTo=%2F');

    const carpoolRes = await fetch(`${baseUrl}/carpool?id=1985`, { redirect: 'manual' });
    assert.equal(carpoolRes.status, 302);
    assert.equal(carpoolRes.headers.get('location'), '/login?returnTo=%2Fcarpool%3Fid%3D1985');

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

    // Scout can view / and /carpool, gets clean 403 on /coordinator, /admin, and /api/storage/status; retired *.html return 404
    const scoutHome = await fetch(`${baseUrl}/`, { headers: { Cookie: scoutCookie }, redirect: 'manual' });
    assert.equal(scoutHome.status, 200);

    const scoutCarpool = await fetch(`${baseUrl}/carpool?id=1985`, { headers: { Cookie: scoutCookie }, redirect: 'manual' });
    assert.equal(scoutCarpool.status, 200);

    const scoutCoord = await fetch(`${baseUrl}/coordinator?id=1985`, { headers: { Cookie: scoutCookie }, redirect: 'manual' });
    assert.equal(scoutCoord.status, 403);
    const deniedHtml = await scoutCoord.text();
    assert.ok(deniedHtml.includes('Access Denied') && deniedHtml.includes('/shared/auth.js'));

    const scoutCoordMob = await fetch(`${baseUrl}/coordinator-mobile?id=1985`, { headers: { Cookie: scoutCookie }, redirect: 'manual' });
    assert.equal(scoutCoordMob.status, 403);

    const scoutAdmin = await fetch(`${baseUrl}/admin`, { headers: { Cookie: scoutCookie }, redirect: 'manual' });
    assert.equal(scoutAdmin.status, 403);

    for (const retiredHtml of ['/index.html', '/login.html', '/events.html', '/carpool.html', '/coordinator.html', '/coordinator-mobile.html', '/admin.html']) {
      const htmlRes = await fetch(`${baseUrl}${retiredHtml}`, { headers: { Cookie: scoutCookie }, redirect: 'manual' });
      assert.equal(htmlRes.status, 404, `Retired ${retiredHtml} must return 404`);
    }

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
    assert.equal(typeof meJson.user.photoThumbUrl, 'string');
    assert.equal(typeof meJson.user.photoUrl, 'string');

    const coordPage = await fetch(`${baseUrl}/coordinator?id=1985`, { headers: { Cookie: coordCookie }, redirect: 'manual' });
    assert.equal(coordPage.status, 200);

    const coordMobPage = await fetch(`${baseUrl}/coordinator-mobile?id=1985`, { headers: { Cookie: coordCookie }, redirect: 'manual' });
    assert.equal(coordMobPage.status, 200);

    // Server-side smart User-Agent + sticky troop_view_mode cookie routing on /coordinator
    const iphoneUa = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
    const desktopUa = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
    const coordPhoneRes = await fetch(`${baseUrl}/coordinator?id=1985`, { headers: { Cookie: coordCookie, 'User-Agent': iphoneUa }, redirect: 'manual' });
    assert.equal(coordPhoneRes.status, 200);
    assert.match(await coordPhoneRes.text(), /<title>Mobile Coordinator/);

    const coordDesktopRes = await fetch(`${baseUrl}/coordinator?id=1985`, { headers: { Cookie: coordCookie, 'User-Agent': desktopUa }, redirect: 'manual' });
    assert.equal(coordDesktopRes.status, 200);
    assert.match(await coordDesktopRes.text(), /<title>Carpool Coordinator Worksheet/);

    // Cookie overrides User-Agent
    const coordPhoneForceDesktop = await fetch(`${baseUrl}/coordinator?id=1985`, { headers: { Cookie: `${coordCookie}; troop_view_mode=desktop`, 'User-Agent': iphoneUa }, redirect: 'manual' });
    assert.equal(coordPhoneForceDesktop.status, 200);
    assert.match(await coordPhoneForceDesktop.text(), /<title>Carpool Coordinator Worksheet/);

    const coordDesktopForceMobile = await fetch(`${baseUrl}/coordinator?id=1985`, { headers: { Cookie: `${coordCookie}; troop_view_mode=mobile`, 'User-Agent': desktopUa }, redirect: 'manual' });
    assert.equal(coordDesktopForceMobile.status, 200);
    assert.match(await coordDesktopForceMobile.text(), /<title>Mobile Coordinator/);

    // ?view=mobile persists troop_view_mode cookie and serves mobile view
    const coordQueryMobile = await fetch(`${baseUrl}/coordinator?id=1985&view=mobile`, { headers: { Cookie: coordCookie, 'User-Agent': desktopUa }, redirect: 'manual' });
    assert.equal(coordQueryMobile.status, 200);
    assert.match(coordQueryMobile.headers.get('set-cookie') || '', /troop_view_mode=mobile/i);
    assert.match(await coordQueryMobile.text(), /<title>Mobile Coordinator/);

    // Server-side smart UA + cookie mode stamp on /carpool
    const ipadUa = 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
    const carpoolPhoneRes = await fetch(`${baseUrl}/carpool?id=1985`, { headers: { Cookie: coordCookie, 'User-Agent': iphoneUa }, redirect: 'manual' });
    assert.equal(carpoolPhoneRes.status, 200);
    assert.match(await carpoolPhoneRes.text(), /data-server-view-mode="mobile" data-view-mode="mobile"/);

    const carpoolChMobileRes = await fetch(`${baseUrl}/carpool?id=1985`, { headers: { Cookie: coordCookie, 'Sec-CH-UA-Mobile': '?1', 'User-Agent': desktopUa }, redirect: 'manual' });
    assert.equal(carpoolChMobileRes.status, 200);
    assert.match(await carpoolChMobileRes.text(), /data-server-view-mode="mobile" data-view-mode="mobile"/);

    const carpoolDesktopRes = await fetch(`${baseUrl}/carpool?id=1985`, { headers: { Cookie: coordCookie, 'User-Agent': desktopUa }, redirect: 'manual' });
    assert.equal(carpoolDesktopRes.status, 200);
    assert.match(await carpoolDesktopRes.text(), /data-server-view-mode="desktop" data-view-mode="desktop"/);

    const carpoolIpadRes = await fetch(`${baseUrl}/carpool?id=1985`, { headers: { Cookie: coordCookie, 'User-Agent': ipadUa }, redirect: 'manual' });
    assert.equal(carpoolIpadRes.status, 200);
    assert.match(await carpoolIpadRes.text(), /data-server-view-mode="desktop" data-view-mode="desktop"/);

    const carpoolPhoneCookieDesktop = await fetch(`${baseUrl}/carpool?id=1985`, { headers: { Cookie: `${coordCookie}; troop_view_mode=desktop`, 'User-Agent': iphoneUa }, redirect: 'manual' });
    assert.equal(carpoolPhoneCookieDesktop.status, 200);
    assert.match(await carpoolPhoneCookieDesktop.text(), /data-server-view-mode="desktop" data-view-mode="desktop"/);

    const carpoolDesktopCookieMobile = await fetch(`${baseUrl}/carpool?id=1985`, { headers: { Cookie: `${coordCookie}; troop_view_mode=mobile`, 'User-Agent': desktopUa }, redirect: 'manual' });
    assert.equal(carpoolDesktopCookieMobile.status, 200);
    assert.match(await carpoolDesktopCookieMobile.text(), /data-server-view-mode="mobile" data-view-mode="mobile"/);

    // Extensionless routes serve 200 directly for authorized users
    for (const cleanPath of ['/events', '/carpool?id=1985', '/roster', '/faq', '/notifications', '/seatbelt-law']) {
      const r = await fetch(`${baseUrl}${cleanPath}`, { headers: { Cookie: coordCookie }, redirect: 'manual' });
      assert.equal(r.status, 200, `Expected 200 for ${cleanPath}, got ${r.status}`);
    }

    const coordStorage = await fetch(`${baseUrl}/api/storage/status`, { headers: { Cookie: coordCookie } });
    assert.equal(coordStorage.status, 403);
    const scoutEventsHtml = await fetch(`${baseUrl}/events`, { headers: { Cookie: scoutCookie } });
    assert.equal(scoutEventsHtml.status, 200);
    const scoutFaqHtml = await fetch(`${baseUrl}/faq`, { headers: { Cookie: scoutCookie } });
    assert.equal(scoutFaqHtml.status, 200);
    const scoutAdminHtml = await fetch(`${baseUrl}/admin`, { headers: { Cookie: scoutCookie } });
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

    // While previewing as viewer, /coordinator returns 403 and /api/events/999999/carpool-setting returns 403
    const previewCoordPage = await fetch(`${baseUrl}/coordinator?id=1985`, { headers: { Cookie: previewCookie }, redirect: 'manual' });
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

// Static Style Guide, Section 12, PII & Doc Guardrails live in tests/static-guardrails.test.js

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
        EMAIL_FROM: 'Troop App <carpool@troop.example>',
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
    assert.ok(capturedResendReq.body.subject.startsWith('[Troop App]'));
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
    assert.ok(capturedMailOpts.subject.startsWith('[Troop App]'));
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

  it('enforces self-scoping on PUT /api/events/:id/drivers/:driverId, gates /admin to Site Admin, retires /manager, and exposes admin overview/audit', async () => {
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

      // 1. Scout cannot call PUT /api/events/2175/drivers/me (403)
      const scoutRes = await fetch(`${baseUrl}/api/events/2175/drivers/me`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: scoutCookie },
        body: JSON.stringify({ passengerSeats: 2 }),
      });
      assert.equal(scoutRes.status, 403);

      // 2. Driver cannot edit a DIFFERENT driver's entry (strict self-scoping -> 403) and blank driverId is rejected (400)
      const otherDriverRes = await fetch(`${baseUrl}/api/events/2175/drivers/adult:999`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: driverCookie },
        body: JSON.stringify({ passengerSeats: 3 }),
      });
      assert.equal(otherDriverRes.status, 403);
      const otherDriverJson = await otherDriverRes.json();
      assert.ok(otherDriverJson.error.includes('only modify their own entry'));

      const blankDriverIdRes = await fetch(`${baseUrl}/api/events/2175/drivers/%20`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: driverCookie },
        body: JSON.stringify({ passengerSeats: 3 }),
      });
      assert.equal(blankDriverIdRes.status, 400);

      // 3. Coordinator is blocked from /api/admin/* (403)
      for (const p of ['/api/admin/settings', '/api/storage/status']) {
        const res = await fetch(`${baseUrl}${p}`, { headers: { Cookie: coordCookie }, redirect: 'manual' });
        assert.equal(res.status, 403, `Coordinator should get 403 on ${p}, got ${res.status}`);
      }

      // 4. Site Admin gets 200 directly on clean /admin and /style-guide, and 404 on retired /manager & *.html
      const adminCleanRes = await fetch(`${baseUrl}/admin`, { headers: { Cookie: adminCookie }, redirect: 'manual' });
      assert.equal(adminCleanRes.status, 200, 'Admin should get 200 directly on clean /admin');
      const styleGuideCleanRes = await fetch(`${baseUrl}/style-guide`, { headers: { Cookie: adminCookie }, redirect: 'manual' });
      assert.equal(styleGuideCleanRes.status, 200, 'Admin should get 200 directly on clean /style-guide');

      for (const retiredPath of ['/manager', '/manager.html', '/admin.html']) {
        const retiredRes = await fetch(`${baseUrl}${retiredPath}`, { headers: { Cookie: adminCookie }, redirect: 'manual' });
        assert.equal(retiredRes.status, 404, `Retired route ${retiredPath} must return 404`);
      }

      const adminPageRes = await fetch(`${baseUrl}/admin`, { headers: { Cookie: adminCookie } });
      assert.equal(adminPageRes.status, 200);

      // Coordinator gets 200 on Tools & Settings console and role-scoped overview/audit without storage or secretsStatus
      const coordAdminHtmlRes = await fetch(`${baseUrl}/admin`, { headers: { Cookie: coordCookie } });
      assert.equal(coordAdminHtmlRes.status, 200, 'Coordinator should be able to access Tools & Settings /admin');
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

  it('enforces GA4 opt-in defaults, adult-only numeric twh_<id> user_id, client telemetry clamping, and diagnostics/squash RBAC', async () => {
    const {
      app,
      storage,
      createSignedToken,
      resetAppSettingsCache,
      saveAppSettings,
      computeAnalyticsUserId,
      diagnosticsLogger,
    } = await import('../server.js');
    const { normalizeGaMeasurementId } = await import('../src/config/settings.js');

    assert.equal(normalizeGaMeasurementId('g-abc123def'), 'G-ABC123DEF');
    assert.equal(normalizeGaMeasurementId('UA-12345-1'), '');
    assert.equal(computeAnalyticsUserId({ isAdult: false, twhMemberId: 'scout:999', memberId: 'scout:999' }), null);
    assert.equal(computeAnalyticsUserId({ isAdult: true, twhMemberId: 'adult:48291', memberId: 'adult:48291' }), 'twh_48291');
    assert.match(computeAnalyticsUserId({ isAdult: true, userId: 'owner', name: 'Site Owner' }), /^u_[0-9a-f]{10}$/);

    const memFiles = new Map();
    const origReadJson = storage.readJson;
    const origWriteJson = storage.writeJson;
    const origReadText = storage.readText;
    const origWriteText = storage.writeText;
    const origAppendLines = storage.appendLines;
    const origListFiles = storage.listFiles;
    const origAppendAudit = storage.appendAuditEntry;
    const origSquash = storage.squashGithubHistory;
    const origGetStatus = storage.getStatus;

    storage.readJson = async (p) => (memFiles.has(p) ? JSON.parse(memFiles.get(p)) : null);
    storage.writeJson = async (p, d) => { memFiles.set(p, JSON.stringify(d)); return { ok: true }; };
    storage.readText = async (p) => (memFiles.has(p) ? memFiles.get(p) : null);
    storage.writeText = async (p, t) => { memFiles.set(p, String(t)); return { ok: true }; };
    storage.appendLines = async (p, lines) => {
      const prev = memFiles.get(p) || '';
      const blk = String(lines ?? '').trim();
      memFiles.set(p, prev ? `${prev.trimEnd()}\n${blk}\n` : `${blk}\n`);
      return { ok: true };
    };
    storage.listFiles = async (dir) => Array.from(memFiles.keys())
      .filter((k) => k.startsWith(`${dir}/`))
      .map((k) => ({ path: k, bytes: memFiles.get(k).length }));
    storage.appendAuditEntry = async () => ({ ok: true });
    storage.getStatus = () => ({ mode: 'github', hasFs: false, hasGithub: true, githubRepo: 'org/repo', githubBranch: 'main' });
    storage.squashGithubHistory = async () => ({
      ok: true,
      alreadySquashed: false,
      previousHeadSha: 'aaa11111',
      newHeadSha: 'bbb22222',
      treeSha: 'ccc33333',
    });

    const server = app.listen(0);
    await new Promise((r) => server.once('listening', r));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const adultCookie = `twh_session=${createSignedToken({
      sessionType: 'user_session',
      userId: 'parent1',
      memberId: 'adult:48291',
      twhMemberId: 'adult:48291',
      name: 'Parent, Test',
      displayName: 'Test Parent',
      isAdult: true,
      capabilities: { canView: true, canDrive: true, canCoordinate: false, canAdmin: false },
      exp: Date.now() + 3600_000,
    })}`;
    const scoutCookie = `twh_session=${createSignedToken({
      sessionType: 'user_session',
      userId: 'scout1',
      memberId: 'scout:99123',
      twhMemberId: 'scout:99123',
      name: 'Scout, Test',
      displayName: 'Test Scout',
      isAdult: false,
      capabilities: { canView: true, canDrive: false, canCoordinate: false, canAdmin: false },
      exp: Date.now() + 3600_000,
    })}`;
    const adminCookie = `twh_session=${createSignedToken({
      sessionType: 'user_session',
      userId: 'admin1',
      memberId: 'adult:1001',
      twhMemberId: 'adult:1001',
      name: 'Admin, Test',
      displayName: 'Test Admin',
      isAdult: true,
      capabilities: { canView: true, canDrive: true, canCoordinate: true, canAdmin: true },
      exp: Date.now() + 3600_000,
    })}`;

    try {
      diagnosticsLogger.resetForTests();
      resetAppSettingsCache();

      // Default disabled
      const meDefault = await (await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: adultCookie } })).json();
      assert.equal(meDefault.clientConfig.analytics.enabled, false);
      assert.equal(meDefault.clientConfig.analytics.measurementId, '');
      assert.equal(meDefault.clientConfig.analytics.userId, null);

      // With GA4 disabled, unauthenticated / and /login emit zero Google script tags
      const homeOffHtml = await (await fetch(`${baseUrl}/`)).text();
      const loginOffHtml = await (await fetch(`${baseUrl}/login`)).text();
      assert.equal(homeOffHtml.includes('googletagmanager.com'), false);
      assert.equal(loginOffHtml.includes('googletagmanager.com'), false);

      // Enable GA4
      await saveAppSettings({ analyticsEnabled: true, gaMeasurementId: 'G-TEST12345', analyticsSendUserId: true }, { displayName: 'Admin' });
      // Unauthenticated GET / follows 302 -> /login, which emits gtag.js anonymously for Google's tag validator
      const anonHomeRes = await fetch(`${baseUrl}/`, { redirect: 'manual' });
      assert.equal(anonHomeRes.status, 302);
      assert.ok(String(anonHomeRes.headers.get('location') || '').startsWith('/login'));
      const loginOnHtml = await (await fetch(`${baseUrl}/login`)).text();
      assert.ok(loginOnHtml.includes('https://www.googletagmanager.com/gtag/js?id=G-TEST12345'));
      assert.ok(loginOnHtml.includes("window.gtag('config', 'G-TEST12345'"));
      assert.ok(loginOnHtml.includes('send_page_view: true'));
      // Authenticated GET / also embeds gtag.js in <head> with send_page_view: false (auth.js attaches user_id without duplicate script)
      const homeOnHtml = await (await fetch(`${baseUrl}/`, { headers: { Cookie: adminCookie } })).text();
      assert.ok(homeOnHtml.includes('https://www.googletagmanager.com/gtag/js?id=G-TEST12345'));
      assert.ok(homeOnHtml.includes("window.gtag('config', 'G-TEST12345'"));
      assert.ok(homeOnHtml.includes('send_page_view: false'));
      const meAdult = await (await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: adultCookie } })).json();
      assert.equal(meAdult.clientConfig.analytics.enabled, true);
      assert.equal(meAdult.clientConfig.analytics.measurementId, 'G-TEST12345');
      assert.equal(meAdult.clientConfig.analytics.userId, 'twh_48291');

      const meScout = await (await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: scoutCookie } })).json();
      assert.equal(meScout.clientConfig.analytics.enabled, true);
      assert.equal(meScout.clientConfig.analytics.userId, null);

      // Client telemetry clamps critical -> error
      const telRes = await fetch(`${baseUrl}/api/telemetry/client-errors`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adultCookie },
        body: JSON.stringify({
          entries: [{
            level: 'critical',
            category: 'ui_crash',
            route: '/driver?id=1985',
            message: 'Simulated client error',
            breadcrumbs: [{ kind: 'nav', target: '/events' }],
          }],
        }),
      });
      assert.equal(telRes.status, 202);
      const telJson = await telRes.json();
      assert.equal(telJson.flushed, true, 'Priority client error must flush while Cloud Run request CPU is active');
      assert.equal(diagnosticsLogger.getUnflushedCount(), 0);

      // Diagnostics RBAC & persisted entry check (critical clamped -> error)
      assert.equal((await fetch(`${baseUrl}/api/admin/diagnostics`, { headers: { Cookie: adultCookie } })).status, 403);
      const diagRes = await fetch(`${baseUrl}/api/admin/diagnostics`, { headers: { Cookie: adminCookie } });
      assert.equal(diagRes.status, 200);
      const diagJson = await diagRes.json();
      const clientErr = diagJson.entries.find((e) => e.message === 'Simulated client error');
      assert.ok(clientErr);
      assert.equal(clientErr.level, 'error');
      assert.equal(clientErr.source, 'client');
      assert.equal(clientErr.persisted, true);
      assert.equal(diagJson.analyticsStatus.enabled, true);

      // Flush endpoint with buffered warn
      diagnosticsLogger.record({ level: 'warn', source: 'server', message: 'Manual flush test warn' });
      const flushRes = await fetch(`${baseUrl}/api/admin/diagnostics/flush`, { method: 'POST', headers: { Cookie: adminCookie } });
      assert.equal(flushRes.status, 200);
      assert.equal((await flushRes.json()).flushed, 1);

      // Squash endpoint RBAC & confirm check
      assert.equal((await fetch(`${baseUrl}/api/storage/squash`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adultCookie },
        body: JSON.stringify({ confirm: 'SQUASH' }),
      })).status, 403);
      assert.equal((await fetch(`${baseUrl}/api/storage/squash`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ confirm: 'WRONG' }),
      })).status, 400);
      const sqRes = await fetch(`${baseUrl}/api/storage/squash`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ confirm: 'SQUASH' }),
      });
      assert.equal(sqRes.status, 200);
      assert.equal((await sqRes.json()).newHeadSha, 'bbb22222');

      // Test log endpoint & timed verbose HTTP capture toggle
      assert.equal((await fetch(`${baseUrl}/api/admin/diagnostics/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adultCookie },
        body: JSON.stringify({ level: 'info' }),
      })).status, 403);
      const testLogRes = await fetch(`${baseUrl}/api/admin/diagnostics/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ level: 'info' }),
      });
      assert.equal(testLogRes.status, 200);
      assert.equal((await testLogRes.json()).entry.category, 'admin_test');

      const vOnRes = await fetch(`${baseUrl}/api/admin/diagnostics/verbose`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ minutes: 15 }),
      });
      assert.equal(vOnRes.status, 200);
      const vOnJson = await vOnRes.json();
      assert.equal(vOnJson.active, true);
      assert.ok(Date.parse(vOnJson.diagVerboseUntil) > Date.now());

      const prevAllow = process.env.ALLOW_DIAG_EVENTS_IN_TEST;
      process.env.ALLOW_DIAG_EVENTS_IN_TEST = 'true';
      try {
        await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: adminCookie, 'User-Agent': 'DiagTestAgent/1.0' } });
      } finally {
        if (prevAllow === undefined) delete process.env.ALLOW_DIAG_EVENTS_IN_TEST;
        else process.env.ALLOW_DIAG_EVENTS_IN_TEST = prevAllow;
      }
      const httpLogs = diagnosticsLogger.getBufferSnapshot().filter((e) => e.category === 'http_request' && e.route === '/api/auth/me');
      assert.ok(httpLogs.length >= 1, 'Timed verbose mode must capture GET /api/auth/me');
      assert.equal(httpLogs[0].headers?.request?.cookiePresent, true);
      assert.equal(httpLogs[0].headers?.request?.cookie, undefined);
      assert.equal(httpLogs[0].headers?.request?.['user-agent'], 'DiagTestAgent/1.0');

      const vOffRes = await fetch(`${baseUrl}/api/admin/diagnostics/verbose`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ minutes: 0 }),
      });
      assert.equal(vOffRes.status, 200);
      const vOffJson = await vOffRes.json();
      assert.equal(vOffJson.active, false);
      assert.equal(vOffJson.diagVerboseUntil, null);

      // Admin settings rejects enabling GA4 without a valid G-... measurement ID
      const badGaRes = await fetch(`${baseUrl}/api/admin/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ settings: { analyticsEnabled: true, gaMeasurementId: 'invalid' } }),
      });
      assert.equal(badGaRes.status, 400);

      // Admin View As preview role suppresses analytics userId so GA4 never tags admin twh_<id> as Scout
      const previewAdminCookie = `twh_session=${createSignedToken({
        sessionType: 'user_session',
        userId: 'admin1',
        memberId: 'adult:1001',
        twhMemberId: 'adult:1001',
        name: 'Admin, Test',
        displayName: 'Test Admin',
        isAdult: true,
        previewRole: 'viewer',
        capabilities: { canView: true, canDrive: true, canCoordinate: true, canAdmin: true },
        exp: Date.now() + 3600_000,
      })}`;
      const mePreview = await (await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: previewAdminCookie } })).json();
      assert.equal(mePreview.clientConfig.analytics.enabled, true);
      assert.equal(mePreview.clientConfig.analytics.userId, null);
    } finally {
      diagnosticsLogger.resetForTests();
      storage.readJson = origReadJson;
      storage.writeJson = origWriteJson;
      storage.readText = origReadText;
      storage.writeText = origWriteText;
      storage.appendLines = origAppendLines;
      storage.listFiles = origListFiles;
      storage.appendAuditEntry = origAppendAudit;
      storage.squashGithubHistory = origSquash;
      storage.getStatus = origGetStatus;
      resetAppSettingsCache();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

