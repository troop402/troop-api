import './helpers/isolate-env.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import os from 'node:os';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { createStorage } from '../storage.js';
import {
  app,
  cache,
  storage,
  notifier,
  createSignedToken,
  resetAppSettingsCache,
  parseCsv,
  normalizeVenmoHandle,
  diffNormalizedDriverStates,
  evaluateMemberCompliance,
  downloadRosterExport,
  invalidateTwhSession,
  cachedEventForms,
  getWarmedEventForm,
} from '../server.js';
import { buildThreadHeaders } from '../notifications.js';
import {
  formatLastFirst,
  formatBoosterStatusLabel,
  normalizeNameKey,
  STANDARD_TABULAR_COLUMNS,
  TABULAR_COLUMN_CATALOG,
} from '../excel-export.js';
import {
  withTestServer,
  withEnv,
  withPatchedMethods,
  createMemoryStorageStub,
  makeSessionCookie,
} from './helpers/harness.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.join(__dirname, '..');

function loadPersonUtils(userAgent = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)') {
  const code = fs.readFileSync(path.join(rootDir, 'public/shared/person-utils.js'), 'utf8');
  const ctx = {
    window: {},
    navigator: { userAgent },
    console,
  };
  ctx.global = ctx.window;
  vm.createContext(ctx);
  vm.runInContext(code, ctx, { filename: 'public/shared/person-utils.js' });
  return ctx.window.TroopUtils;
}

describe('Uncovered Express Routes — Real Input/Output & RBAC', () => {
  it('GET /driver/:id gates unauthenticated callers to /login, redirects numeric IDs, and rejects invalid IDs with 400', async () => {
    await withTestServer(app, async (baseUrl) => {
      const unauthRes = await fetch(`${baseUrl}/driver/1985`, { redirect: 'manual' });
      assert.equal(unauthRes.status, 302);
      assert.equal(unauthRes.headers.get('location'), '/login?returnTo=%2Fdriver%2F1985');

      const driverCookie = makeSessionCookie(createSignedToken, { rolePreset: 'driver' });
      const okRes = await fetch(`${baseUrl}/driver/1985`, {
        redirect: 'manual',
        headers: { Cookie: driverCookie },
      });
      assert.equal(okRes.status, 302);
      assert.equal(okRes.headers.get('location'), '/driver?id=1985');

      const badRes = await fetch(`${baseUrl}/driver/not-a-number`, {
        redirect: 'manual',
        headers: { Cookie: driverCookie },
      });
      assert.equal(badRes.status, 400);
    });
  });

  it('GET /api/roster-summary reverse-proxy alias matches /api/roster/summary and enforces auth (Contract §10.22.1)', async () => {
    const prevSummary = cache.rosterSummary;
    const prevBuffer = cache.rosterBuffer;
    const prevTs = cache.rosterTimestamp;
    try {
      cache.rosterBuffer = Buffer.from('Name\nScout, A\n');
      cache.rosterSummary = {
        totalMembers: 3,
        scoutsCount: 2,
        adultsCount: 1,
        members: [],
        membersByName: new Map(),
      };
      cache.rosterTimestamp = Date.now();

      await withEnv({
        TWH_TROOP_URL: 'https://www.troopwebhost.org/TestTroop/',
        TWH_USERNAME: 'test-user',
        TWH_PASSWORD: 'test-password',
      }, async () => {
        await withTestServer(app, async (baseUrl) => {
          const unauth = await fetch(`${baseUrl}/api/roster-summary`);
          assert.equal(unauth.status, 401);

          const scoutCookie = makeSessionCookie(createSignedToken, { rolePreset: 'scout' });
          const [resAlias, resPrimary] = await Promise.all([
            fetch(`${baseUrl}/api/roster-summary`, { headers: { Cookie: scoutCookie } }),
            fetch(`${baseUrl}/api/roster/summary`, { headers: { Cookie: scoutCookie } }),
          ]);
          assert.equal(resAlias.status, 200);
          assert.equal(resPrimary.status, 200);
          const aliasJson = await resAlias.json();
          const primaryJson = await resPrimary.json();
          assert.equal(aliasJson.totalMembers, 3);
          assert.equal(aliasJson.scoutsCount, 2);
          assert.equal(aliasJson.adultsCount, 1);
          assert.deepEqual(
            { total: aliasJson.totalMembers, scouts: aliasJson.scoutsCount, adults: aliasJson.adultsCount, cachedAt: aliasJson.cachedAt },
            { total: primaryJson.totalMembers, scouts: primaryJson.scoutsCount, adults: primaryJson.adultsCount, cachedAt: primaryJson.cachedAt },
          );
        });
      });
    } finally {
      cache.rosterSummary = prevSummary;
      cache.rosterBuffer = prevBuffer;
      cache.rosterTimestamp = prevTs;
    }
  });

  it('POST /api/auth/login/twh validates required fields and missing TWH config cleanly', async () => {
    await withEnv({ TWH_TROOP_URL: undefined, TWH_USERNAME: undefined, TWH_PASSWORD: undefined }, async () => {
      await withTestServer(app, async (baseUrl) => {
        const missingFields = await fetch(`${baseUrl}/api/auth/login/twh`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: '' }),
        });
        assert.equal(missingFields.status, 400);

        const missingConfig = await fetch(`${baseUrl}/api/auth/login/twh`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: 'jdoe', password: 'secret' }),
        });
        assert.equal(missingConfig.status, 500);
        const errJson = await missingConfig.json();
        assert.ok(errJson.error);
      });
    });
  });

  it('DELETE /api/notifications/push-subscription enforces ownership and allows Site Admin bypass', async () => {
    const mem = createMemoryStorageStub();
    await withPatchedMethods(storage, mem.patches, async () => {
      await withTestServer(app, async (baseUrl) => {
        const aliceCookie = makeSessionCookie(createSignedToken, { rolePreset: 'driver', userId: 'alice1', memberId: 'adult:10' });
        const bobCookie = makeSessionCookie(createSignedToken, { rolePreset: 'driver', userId: 'bob1', memberId: 'adult:20' });
        const adminCookie = makeSessionCookie(createSignedToken, { rolePreset: 'admin', userId: 'admin1', memberId: 'adult:99' });

        const subRes = await fetch(`${baseUrl}/api/notifications/push-subscription`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
          body: JSON.stringify({
            endpoint: 'https://push.example.test/alice-device-1',
            keys: { p256dh: 'p256dh-test', auth: 'auth-test' },
          }),
        });
        assert.equal(subRes.status, 200);
        const { id } = await subRes.json();

        // Bob cannot delete Alice's subscription
        const bobDel = await fetch(`${baseUrl}/api/notifications/push-subscription`, {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json', Cookie: bobCookie },
          body: JSON.stringify({ id }),
        });
        assert.equal(bobDel.status, 403);

        // Alice can delete her own subscription
        const aliceDel = await fetch(`${baseUrl}/api/notifications/push-subscription`, {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
          body: JSON.stringify({ id }),
        });
        assert.equal(aliceDel.status, 200);
        assert.equal((await aliceDel.json()).removed, 1);

        // Admin can delete another user's subscription
        const subRes2 = await fetch(`${baseUrl}/api/notifications/push-subscription`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
          body: JSON.stringify({
            endpoint: 'https://push.example.test/alice-device-2',
            keys: { p256dh: 'p256dh-test-2', auth: 'auth-test-2' },
          }),
        });
        const { id: id2 } = await subRes2.json();
        const adminDel = await fetch(`${baseUrl}/api/notifications/push-subscription`, {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({ id: id2 }),
        });
        assert.equal(adminDel.status, 200);
        assert.equal((await adminDel.json()).removed, 1);
      });
    });
  });

  it('POST /api/storage/pull and /api/storage/push enforce Site Admin RBAC and map result states accurately', async () => {
    const coordCookie = makeSessionCookie(createSignedToken, { rolePreset: 'coordinator' });
    const adminCookie = makeSessionCookie(createSignedToken, { rolePreset: 'admin' });
    let nextPullResult = { ok: true, pulled: ['events/event-settings.json'] };
    let lastPullPaths = null;
    let nextPushResult = { ok: true, path: 'events/event-settings.json', sha: 'abc123' };
    let lastPushArgs = null;

    await withPatchedMethods(storage, {
      async pullFromGithub(paths) {
        lastPullPaths = paths;
        return nextPullResult;
      },
      async pushToGithub(relPath, opts) {
        lastPushArgs = { relPath, opts };
        return nextPushResult;
      },
    }, async () => {
      await withTestServer(app, async (baseUrl) => {
        // Non-admin rejected
        const pullCoord = await fetch(`${baseUrl}/api/storage/pull`, {
          method: 'POST',
          headers: { Cookie: coordCookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        });
        assert.equal(pullCoord.status, 403);

        const pushCoord = await fetch(`${baseUrl}/api/storage/push`, {
          method: 'POST',
          headers: { Cookie: coordCookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: 'events/event-settings.json' }),
        });
        assert.equal(pushCoord.status, 403);

        // Pull mappings: 200 ok, 403 configLocalOnly, 400 failure
        const pullOk = await fetch(`${baseUrl}/api/storage/pull`, {
          method: 'POST',
          headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ paths: ['events/event-settings.json'] }),
        });
        assert.equal(pullOk.status, 200);
        assert.deepEqual(lastPullPaths, ['events/event-settings.json']);

        nextPullResult = { ok: false, configLocalOnly: true, error: 'local only' };
        const pullLocalOnly = await fetch(`${baseUrl}/api/storage/pull`, {
          method: 'POST',
          headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        });
        assert.equal(pullLocalOnly.status, 403);

        nextPullResult = { ok: false, error: 'missing github config' };
        const pullBad = await fetch(`${baseUrl}/api/storage/pull`, {
          method: 'POST',
          headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        });
        assert.equal(pullBad.status, 400);

        // Push mappings: 400 missing path, 200 ok, 409 conflict, 403 configLocalOnly, 400 error
        const pushMissingPath = await fetch(`${baseUrl}/api/storage/push`, {
          method: 'POST',
          headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        });
        assert.equal(pushMissingPath.status, 400);

        const pushOk = await fetch(`${baseUrl}/api/storage/push`, {
          method: 'POST',
          headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: 'events/event-settings.json', force: true, message: 'sync' }),
        });
        assert.equal(pushOk.status, 200);
        assert.deepEqual(lastPushArgs, {
          relPath: 'events/event-settings.json',
          opts: { force: true, message: 'sync' },
        });

        nextPushResult = { ok: false, conflict: true, remoteSha: 'xyz' };
        const pushConflict = await fetch(`${baseUrl}/api/storage/push`, {
          method: 'POST',
          headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: 'events/event-settings.json' }),
        });
        assert.equal(pushConflict.status, 409);

        nextPushResult = { ok: false, configLocalOnly: true };
        const pushLocalOnly = await fetch(`${baseUrl}/api/storage/push`, {
          method: 'POST',
          headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: 'config/app-settings.json' }),
        });
        assert.equal(pushLocalOnly.status, 403);

        nextPushResult = { ok: false, error: 'not found' };
        const pushErr = await fetch(`${baseUrl}/api/storage/push`, {
          method: 'POST',
          headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: 'missing.json' }),
        });
        assert.equal(pushErr.status, 400);
      });
    });
  });

  it('POST /api/admin/twh/test and /api/admin/notifications/test enforce Site Admin RBAC and return structured results', async () => {
    const coordCookie = makeSessionCookie(createSignedToken, { rolePreset: 'coordinator' });
    const adminCookie = makeSessionCookie(createSignedToken, { rolePreset: 'admin' });
    const sent = [];

    await withEnv({ TWH_TROOP_URL: undefined, TWH_USERNAME: undefined, TWH_PASSWORD: undefined }, async () => {
      await withPatchedMethods(notifier, {
        async sendEmail(opts) {
          sent.push(opts);
          return { delivered: true, provider: 'stub', recipients: [opts.to] };
        },
      }, async () => {
        await withTestServer(app, async (baseUrl) => {
          assert.equal(
            (await fetch(`${baseUrl}/api/admin/twh/test`, { method: 'POST', headers: { Cookie: coordCookie } })).status,
            403,
          );
          assert.equal(
            (await fetch(`${baseUrl}/api/admin/notifications/test`, { method: 'POST', headers: { Cookie: coordCookie } })).status,
            403,
          );

          const twhFail = await fetch(`${baseUrl}/api/admin/twh/test`, {
            method: 'POST',
            headers: { Cookie: adminCookie },
          });
          assert.equal(twhFail.status, 400);
          const twhJson = await twhFail.json();
          assert.equal(twhJson.ok, false);
          assert.ok(twhJson.error);

          const notifOk = await fetch(`${baseUrl}/api/admin/notifications/test`, {
            method: 'POST',
            headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
            body: JSON.stringify({ to: 'admin@example.com' }),
          });
          assert.equal(notifOk.status, 200);
          const notifJson = await notifOk.json();
          assert.equal(notifJson.ok, true);
          assert.equal(sent.length, 1);
          assert.equal(sent[0].to, 'admin@example.com');
          assert.equal(sent[0].threadKey, 'general');
          assert.match(sent[0].subject, /Test Email Notification/);
        });
      });
    });
  });

  it('GET/POST /api/notifications/preferences and POST /api/notifications/test enforce auth, persist opt-out, and audit changes', async () => {
    const mem = createMemoryStorageStub();
    const driverCookie = makeSessionCookie(createSignedToken, { rolePreset: 'driver' });

    await withPatchedMethods(storage, mem.patches, async () => {
      resetAppSettingsCache();
      await withTestServer(app, async (baseUrl) => {
        assert.equal((await fetch(`${baseUrl}/api/notifications/preferences`)).status, 401);
        assert.equal((await fetch(`${baseUrl}/api/notifications/preferences`, { method: 'POST' })).status, 401);
        assert.equal((await fetch(`${baseUrl}/api/notifications/test`, { method: 'POST' })).status, 401);

        // Initial defaults
        const initRes = await fetch(`${baseUrl}/api/notifications/preferences`, { headers: { Cookie: driverCookie } });
        assert.equal(initRes.status, 200);
        const initJson = await initRes.json();
        assert.equal(initJson.emailOptOut, false);
        assert.ok(Array.isArray(initJson.devices));
        assert.ok(initJson.policy);

        // Opt out -> persisted & audited
        const optOutRes = await fetch(`${baseUrl}/api/notifications/preferences`, {
          method: 'POST',
          headers: { Cookie: driverCookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ emailOptOut: true }),
        });
        assert.equal(optOutRes.status, 200);
        assert.equal((await optOutRes.json()).emailOptOut, true);

        const afterOut = await (await fetch(`${baseUrl}/api/notifications/preferences`, { headers: { Cookie: driverCookie } })).json();
        assert.equal(afterOut.emailOptOut, true);
        assert.ok(afterOut.emailUnsubscribedAt);
        assert.equal(afterOut.emailUnsubscribedReason, 'self-service toggle');

        // Opt back in -> clears timestamp/reason & audits resubscribe
        const optInRes = await fetch(`${baseUrl}/api/notifications/preferences`, {
          method: 'POST',
          headers: { Cookie: driverCookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ emailOptOut: false }),
        });
        assert.equal(optInRes.status, 200);

        const afterIn = await (await fetch(`${baseUrl}/api/notifications/preferences`, { headers: { Cookie: driverCookie } })).json();
        assert.equal(afterIn.emailOptOut, false);
        assert.equal(afterIn.emailUnsubscribedAt, null);

        const notifAudits = mem.audits.get('notifications') || [];
        assert.deepEqual(
          notifAudits.map((a) => a.action),
          ['email_unsubscribe', 'email_resubscribe'],
        );

        // Push test with zero devices returns clean ok response without throwing
        const testPushRes = await fetch(`${baseUrl}/api/notifications/test`, {
          method: 'POST',
          headers: { Cookie: driverCookie },
        });
        assert.equal(testPushRes.status, 200);
        const testPushJson = await testPushRes.json();
        assert.equal(testPushJson.ok, true);
      });
    });
    resetAppSettingsCache();
  });
});

describe('Core Backend & Module Unit Behaviors', () => {
  it('parseCsv handles UTF-8 BOM, quoted commas, escaped quotes, CRLF/LF, and trimming', () => {
    const csv = '\uFEFFName,Notes,Phone\r\n"Smith, Jordan","Said ""hi"", ready", (925) 555-0101 \n"Lee, Alex",No quotes,925-555-0102\n';
    const rows = parseCsv(csv);
    assert.deepEqual(rows, [
      { Name: 'Smith, Jordan', Notes: 'Said "hi", ready', Phone: '(925) 555-0101' },
      { Name: 'Lee, Alex', Notes: 'No quotes', Phone: '925-555-0102' },
    ]);
    assert.deepEqual(parseCsv(''), []);
  });

  it('normalizeVenmoHandle cleans prefixes, strips invalid characters, caps length, and handles blanks', () => {
    assert.equal(normalizeVenmoHandle('@@Jane-Doe_42!'), '@Jane-Doe_42');
    assert.equal(normalizeVenmoHandle('   '), '');
    assert.equal(normalizeVenmoHandle('!!!'), '');
    const longHandle = normalizeVenmoHandle(`@${'a'.repeat(60)}`);
    assert.equal(longHandle.length, 40); // '@' + 39 chars
    assert.ok(longHandle.startsWith('@'));
  });

  it('buildThreadHeaders generates deterministic RFC 5322 threading headers per threadKey', () => {
    const h1 = buildThreadHeaders({
      threadKey: 'event:1985!',
      threadTopic: 'Mt Lassen Carpool',
      from: 'Troop Data <alerts@example.org>',
    });
    assert.equal(h1.anchorId, '<thread-event-1985@example.org>');
    assert.deepEqual(h1.headers, {
      'In-Reply-To': '<thread-event-1985@example.org>',
      References: '<thread-event-1985@example.org>',
      'Thread-Topic': 'Mt Lassen Carpool',
    });

    const hNoTopic = buildThreadHeaders({ threadKey: 'General' });
    assert.equal(hNoTopic.anchorId, '<thread-general@troop-data.local>');
    assert.deepEqual(hNoTopic.headers, {
      'In-Reply-To': '<thread-general@troop-data.local>',
      References: '<thread-general@troop-data.local>',
    });

    assert.equal(buildThreadHeaders({}), null);
    assert.equal(buildThreadHeaders({ threadKey: '!!!' }), null);
  });

  it('diffNormalizedDriverStates accurately identifies added, removed, and modified drivers while ignoring Not Driving no-ops', () => {
    const prev = new Map([
      ['drv_same', { driverName: 'Same, Sam', displayName: 'Sam Same', attending: 'Y', drivingToFrom: 'Both', passengerSeats: 3, comment: 'ok', commentNorm: 'ok' }],
      ['drv_edit', { driverName: 'Edit, Erin', displayName: 'Erin Edit', attending: 'Y', drivingToFrom: 'Both', passengerSeats: 3, comment: 'a', commentNorm: 'a' }],
      ['drv_gone', { driverName: 'Gone, Greg', displayName: 'Greg Gone', attending: 'Y', drivingToFrom: 'To', passengerSeats: 2, comment: '', commentNorm: '' }],
      ['drv_noop', { driverName: 'Noop, Nora', displayName: 'Nora Noop', attending: 'N', drivingToFrom: 'Not Driving', passengerSeats: 0, comment: '', commentNorm: '' }],
    ]);
    const next = new Map([
      ['drv_same', { driverName: 'Same, Sam', displayName: 'Sam Same', attending: 'Y', drivingToFrom: 'Both', passengerSeats: 3, comment: 'ok', commentNorm: 'ok' }],
      ['drv_edit', { driverName: 'Edit, Erin', displayName: 'Erin Edit', attending: 'Y', drivingToFrom: 'From', passengerSeats: 4, comment: 'b', commentNorm: 'b' }],
      ['drv_new', { driverName: 'New, Nate', displayName: 'Nate New', attending: 'Y', drivingToFrom: 'Both', passengerSeats: 5, comment: '', commentNorm: '' }],
    ]);

    const diff = diffNormalizedDriverStates(prev, next);
    assert.equal(diff.added.length, 1);
    assert.equal(diff.added[0].driverKey, 'drv_new');
    assert.equal(diff.removed.length, 1);
    assert.equal(diff.removed[0].driverKey, 'drv_gone');
    assert.equal(diff.updated.length, 1);
    assert.equal(diff.updated[0].driverKey, 'drv_edit');
    assert.deepEqual(
      diff.updated[0].changes.map((c) => c.field),
      ['drivingToFrom', 'seats', 'comment'],
    );
  });

  it('excel-export helpers maintain catalog integrity and normalize names and booster labels', () => {
    const catalogIds = new Set(TABULAR_COLUMN_CATALOG.map((c) => c.id));
    assert.equal(catalogIds.size, TABULAR_COLUMN_CATALOG.length, 'TABULAR_COLUMN_CATALOG IDs must be unique');
    for (const id of STANDARD_TABULAR_COLUMNS) {
      assert.ok(catalogIds.has(id), `STANDARD_TABULAR_COLUMNS entry "${id}" must exist in TABULAR_COLUMN_CATALOG`);
    }

    assert.equal(formatLastFirst('Jordan Smith'), 'Smith, Jordan');
    assert.equal(formatLastFirst('Morgan Di Silvestro'), 'Di Silvestro, Morgan');
    assert.equal(formatLastFirst('Ana Van Buren'), 'Van Buren, Ana');
    assert.equal(formatLastFirst('Smith, Jordan'), 'Smith, Jordan');
    assert.equal(formatLastFirst(''), '');

    assert.equal(formatBoosterStatusLabel('needs_booster'), 'Needs Booster');
    assert.equal(formatBoosterStatusLabel('passes_5step'), '');
    assert.equal(formatBoosterStatusLabel('unknown'), '');

    assert.equal(normalizeNameKey('Parker, Riley'), 'riley parker');
    assert.equal(normalizeNameKey('Riley Parker'), 'riley parker');
    assert.equal(normalizeNameKey(''), '');
  });
});

describe('Frontend Shared Utilities Runtime (public/shared/person-utils.js)', () => {
  it('formats names, escapes HTML, and handles compound surnames', () => {
    const u = loadPersonUtils();
    assert.equal(u.escapeHtml('<script>"x" & \'y\'</script>'), '&lt;script&gt;&quot;x&quot; &amp; &#39;y&#39;&lt;/script&gt;');
    assert.equal(u.toDisplayName('Rivera, Cynthia'), 'Cynthia Rivera');
    assert.equal(u.normalizeName('Di Silvestro, Morgan'), 'morgan di silvestro');
    assert.equal(u.formatLastFirst('Morgan Di Silvestro'), 'Di Silvestro, Morgan');
    assert.equal(u.getInitials('Parker, Riley'), 'RP');
    assert.equal(u.getInitials('Cher'), 'CH');
    assert.equal(u.getInitials(''), '?');
  });

  it('extracts and deduplicates typed phones and builds platform-aware SMS URIs capped at 20 recipients', () => {
    const ios = loadPersonUtils('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)');
    const phones = ios.extractTypedPhones({
      cellPhone: 'C: (925) 555-0101',
      homePhone: 'H: 925-555-0101 / 925-555-0102',
      workPhone: '',
      phone: '1-925-555-0102',
    });
    assert.deepEqual(
      JSON.parse(JSON.stringify(phones.map((p) => ({ type: p.type, key: p.key })))),
      [
        { type: 'cell', key: '9255550101' },
        { type: 'home', key: '9255550102' },
      ],
    );

    const iosUri = ios.buildSmsUri(['(925) 555-0101', '1-925-555-0101', '(925) 555-0102'], 'Depart 4pm');
    assert.equal(iosUri, 'sms:9255550101,9255550102&body=Depart%204pm');

    const android = loadPersonUtils('Mozilla/5.0 (Linux; Android 14; Pixel 8)');
    const androidUri = android.buildSmsUri(['(925) 555-0101', '(925) 555-0102'], 'Hi');
    assert.equal(androidUri, 'sms:9255550101;9255550102?body=Hi');

    const twentyFive = Array.from({ length: 25 }, (_, i) => `(925) 555-${String(1000 + i).padStart(4, '0')}`);
    const capped = ios.buildSmsUri(twentyFive, '');
    assert.equal(capped.replace(/^sms:/, '').split(',').length, ios.SMS_MAX_RECIPIENTS);
  });

  it('renderAvatarHtml strictly allowlists TroopWebHost blob URLs and falls back to initials on untrusted URLs', () => {
    const u = loadPersonUtils();
    const safeHtml = u.renderAvatarHtml('Riley Parker', 'https://troopwebhost.blob.core.windows.net/photos/Thumbnails/1.jpg');
    assert.match(safeHtml, /data-photo-zoom-url="https:\/\/troopwebhost\.blob\.core\.windows\.net\/photos\/1\.jpg"/);
    assert.match(safeHtml, /<img src="https:\/\/troopwebhost\.blob\.core\.windows\.net\/photos\/Thumbnails\/1\.jpg"/);

    const untrustedHtml = u.renderAvatarHtml('Riley Parker', 'javascript:alert(1)');
    assert.ok(!untrustedHtml.includes('<img'), 'Untrusted URL must not render an <img> tag');
    assert.ok(untrustedHtml.includes('<span>RP</span>'));
  });
});

describe('Mocked-HTTP TWH Export Fallback, Driver Concurrency & Warmed Form Cache', () => {
  it('downloadRosterExport returns CSV on first try and falls back to XLS when CSV is empty/HTML/500', async () => {
    const requestedUrls = [];
    const csvClient = {
      async get(url) {
        requestedUrls.push(url);
        return {
          statusCode: 200,
          headers: { 'content-type': 'text/csv; charset=utf-8' },
          body: Buffer.from('\uFEFFMember,Role\n"Smith, Jordan",Scout\n'),
        };
      },
    };
    const csvBuf = await downloadRosterExport({
      client: csvClient,
      rootUrl: 'https://twh.example.test/Troop',
      loginUrl: 'https://twh.example.test/FormLandingPage.aspx',
    });
    assert.match(csvBuf.toString('utf8'), /Smith, Jordan/);
    assert.equal(requestedUrls.length, 1);
    assert.match(requestedUrls[0], /ReportFormat=CSV/);

    // CSV returns HTML login bounce -> falls back to XLS
    const fallbackUrls = [];
    const fallbackClient = {
      async get(url) {
        fallbackUrls.push(url);
        if (url.includes('ReportFormat=CSV')) {
          return {
            statusCode: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
            body: Buffer.from('<html><body>Log On</body></html>'),
          };
        }
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/vnd.ms-excel' },
          body: Buffer.from('Member,Role\n"Lee, Alex",Adult\n'),
        };
      },
    };
    const xlsBuf = await downloadRosterExport({
      client: fallbackClient,
      rootUrl: 'https://twh.example.test/Troop',
      loginUrl: 'https://twh.example.test/FormLandingPage.aspx',
    });
    assert.match(xlsBuf.toString('utf8'), /Lee, Alex/);
    assert.equal(fallbackUrls.length, 2);
    assert.match(fallbackUrls[0], /ReportFormat=CSV/);
    assert.match(fallbackUrls[1], /ReportFormat=XLS/);

    // Both CSV and XLS fail -> throws descriptive error referencing Menu_Item_ID=45897
    const failingClient = {
      async get() {
        return { statusCode: 500, headers: { 'content-type': 'text/plain' }, body: Buffer.alloc(0) };
      },
    };
    await assert.rejects(
      () => downloadRosterExport({
        client: failingClient,
        rootUrl: 'https://twh.example.test/Troop',
        loginUrl: 'https://twh.example.test/FormLandingPage.aspx',
      }),
      /45897/,
    );
  });

  it('POST /api/events/:id/driver-update detects 409 conflicts, ignores functionally equivalent comments, supports force override, and dedupes/reuses warmed forms', async () => {
    let liveComment = 'BOTH (3): Sam P.';
    let formGetCount = 0;
    let failNextPost = false;
    const savedBodies = [];

    const makeEasyFormHtml = (commentVal) => `
      <html><body>
        <form id="easyform" action="/FormDetail.aspx?save=1">
          <input type="hidden" name="__VIEWSTATE" value="vs1" />
          <table>
            <tr>
              <td><span>Name</span><div>Driver, Dana</div></td>
              <td>
                <input type="text" name="CB1ROW1DATA73079" value="${commentVal.replace(/"/g, '&quot;')}" />
                <input type="text" name="CB1ROW1DATA159284" value="4" />
                <input type="text" name="CB1ROW1DATA159283" value="Both" />
                <input type="checkbox" name="CB1ROW1DATA73081" value="Y" checked />
              </td>
            </tr>
          </table>
        </form>
      </body></html>
    `;

    const twhServer = http.createServer((req, res) => {
      if (req.url === '/MockTroop/Index.htm') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html><body><form action="/MockTroop/login"><input type="text" name="txtUser" /><input type="password" name="txtPassword" /></form></body></html>');
        return;
      }
      if (req.url === '/MockTroop/login' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html><body><a href="#">Log Off</a></body></html>');
        return;
      }
      if (req.url.startsWith('/FormDetail.aspx') && req.method === 'GET') {
        formGetCount += 1;
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(makeEasyFormHtml(liveComment));
        return;
      }
      if (req.url.startsWith('/FormDetail.aspx') && req.method === 'POST') {
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
          savedBodies.push(body);
          if (failNextPost) {
            failNextPost = false;
            res.writeHead(500, { 'Content-Type': 'text/html' });
            res.end('<html><body>Initialization Error</body></html>');
            return;
          }
          const params = new URLSearchParams(body);
          if (params.has('CB1ROW1DATA73079')) liveComment = params.get('CB1ROW1DATA73079');
          res.writeHead(302, { Location: '/FormDetail.aspx?Menu_Item_ID=45926&Form_ID=3707&FK=0&ID=7777&Stack=2' });
          res.end('');
        });
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    await new Promise((resolve) => twhServer.listen(0, '127.0.0.1', resolve));
    const twhBase = `http://127.0.0.1:${twhServer.address().port}/MockTroop`;
    const coordCookie = makeSessionCookie(createSignedToken, { rolePreset: 'coordinator' });
    const mem = createMemoryStorageStub();

    invalidateTwhSession();
    cachedEventForms.clear();
    try {
      await withPatchedMethods(storage, mem.patches, async () => {
        await withEnv({
          TWH_TROOP_URL: twhBase,
          TWH_USERNAME: 'mock-svc',
          TWH_PASSWORD: 'mock-password',
        }, async () => {
          // Concurrent warmup requests share one HTTP GET and subsequent calls hit cache
          const [w1, w2] = await Promise.all([
            getWarmedEventForm('7777'),
            getWarmedEventForm('7777'),
          ]);
          assert.equal(w1.fromCache, false);
          assert.equal(w2.fromCache, false);
          assert.equal(formGetCount, 1);

          const w3 = await getWarmedEventForm('7777');
          assert.equal(w3.fromCache, true);
          assert.equal(formGetCount, 1);

          await withTestServer(app, async (baseUrl) => {
            // 1. Stale baseline differing materially from liveComment -> 409 Conflict
            const conflictRes = await fetch(`${baseUrl}/api/events/7777/driver-update`, {
              method: 'POST',
              headers: { Cookie: coordCookie, 'Content-Type': 'application/json' },
              body: JSON.stringify({
                driverName: 'Driver, Dana',
                updatedComment: 'BOTH (3): Sam P, Alex L.',
                passengerSeats: 3,
                drivingToFrom: 'Both',
                isDriver: true,
                baselineComment: 'Old unrelated note',
              }),
            });
            assert.equal(conflictRes.status, 409);
            const conflictJson = await conflictRes.json();
            assert.equal(conflictJson.conflict, true);
            assert.equal(conflictJson.liveComment, 'BOTH (3): Sam P.');
            assert.equal(savedBodies.length, 0);

            // 2. Functionally equivalent baseline (casing/period/spacing) -> NO 409, persists save
            const equivRes = await fetch(`${baseUrl}/api/events/7777/driver-update`, {
              method: 'POST',
              headers: { Cookie: coordCookie, 'Content-Type': 'application/json' },
              body: JSON.stringify({
                driverName: 'Driver, Dana',
                updatedComment: 'BOTH (3): Sam P, Alex L.',
                passengerSeats: 3,
                drivingToFrom: 'Both',
                isDriver: true,
                baselineComment: 'both (3): sam p',
              }),
            });
            assert.equal(equivRes.status, 200);
            assert.equal(savedBodies.length, 1);
            assert.equal(liveComment, 'BOTH (3): Sam P, Alex L.');

            // 3. Force overwrite bypasses conflict check even with mismatched baseline
            const forceRes = await fetch(`${baseUrl}/api/events/7777/driver-update`, {
              method: 'POST',
              headers: { Cookie: coordCookie, 'Content-Type': 'application/json' },
              body: JSON.stringify({
                driverName: 'Driver, Dana',
                updatedComment: 'BOTH (4): Sam P, Alex L.',
                passengerSeats: 4,
                drivingToFrom: 'Both',
                isDriver: true,
                baselineComment: 'completely stale',
                force: true,
              }),
            });
            assert.equal(forceRes.status, 200);
            assert.equal(savedBodies.length, 2);
            assert.equal(liveComment, 'BOTH (4): Sam P, Alex L.');

            // 4. Stale cached form rejected with 500 -> auto-invalidates cache, re-scrapes fresh, and succeeds
            await getWarmedEventForm('7777', true);
            const getsBeforeRetry = formGetCount;
            const postsBeforeRetry = savedBodies.length;
            failNextPost = true;
            const retryRes = await fetch(`${baseUrl}/api/events/7777/driver-update`, {
              method: 'POST',
              headers: { Cookie: coordCookie, 'Content-Type': 'application/json' },
              body: JSON.stringify({
                driverName: 'Driver, Dana',
                updatedComment: 'BOTH (4): Sam P.',
                passengerSeats: 4,
                drivingToFrom: 'Both',
                isDriver: true,
                baselineComment: 'BOTH (4): Sam P, Alex L.',
              }),
            });
            assert.equal(retryRes.status, 200);
            assert.equal(savedBodies.length, postsBeforeRetry + 2, 'Should submit once with cached form and retry once fresh');
            assert.ok(formGetCount > getsBeforeRetry, 'Should re-scrape the form on cached-form rejection');
            assert.equal(liveComment, 'BOTH (4): Sam P.');
          });
        });
      });
    } finally {
      invalidateTwhSession();
      cachedEventForms.clear();
      twhServer.closeAllConnections?.();
      await new Promise((resolve) => twhServer.close(resolve));
    }
  });
});

describe('Performance & Security Hardening', () => {
  it('gzips large compressible assets, skips tiny JSON and binary PNGs, and sets Cache-Control headers', async () => {
    await withTestServer(app, async (baseUrl) => {
      // Request raw bytes via http.get so Node fetch doesn't auto-decompress
      const rawGet = (urlPath, headers = {}) => new Promise((resolve, reject) => {
        const req = http.get(`${baseUrl}${urlPath}`, { headers }, (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
        });
        req.on('error', reject);
      });

      const cssRaw = fs.readFileSync(path.join(rootDir, 'public/shared/ui.css'));
      const cssRes = await rawGet('/shared/ui.css', { 'Accept-Encoding': 'gzip' });
      assert.equal(cssRes.status, 200);
      assert.equal(cssRes.headers['content-encoding'], 'gzip');
      assert.match(String(cssRes.headers.vary || ''), /Accept-Encoding/i);
      assert.ok(cssRes.body.length < cssRaw.length * 0.35, `Expected gzipped ui.css <35% of raw (${cssRes.body.length}/${cssRaw.length})`);
      assert.deepEqual(zlib.gunzipSync(cssRes.body), cssRaw);

      // Tiny JSON (< 1 KB) skips gzip overhead
      const cfgRes = await rawGet('/api/auth/config', { 'Accept-Encoding': 'gzip' });
      assert.equal(cfgRes.status, 200);
      assert.equal(cfgRes.headers['content-encoding'], undefined);

      // Binary PNG skips gzip and gets long Cache-Control
      const pngRes = await rawGet('/icons/icon-192.png', { 'Accept-Encoding': 'gzip' });
      assert.equal(pngRes.status, 200);
      assert.equal(pngRes.headers['content-encoding'], undefined);
      assert.match(String(pngRes.headers['cache-control'] || ''), /max-age=86400/);

      // Service worker must never be long-cached
      const swRes = await rawGet('/sw.js', { 'Accept-Encoding': 'gzip' });
      assert.equal(swRes.status, 200);
      assert.equal(swRes.headers['cache-control'], 'no-cache');
    });
  });

  it('blocks path traversal in storage.js and keeps mtime-keyed fsReadCache consistent across writes and external edits', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'troop-storage-sec-'));
    try {
      const store = createStorage({ dataDir: tmpDir });
      await store.writeJson('config/sample.json', { v: 1 });
      assert.deepEqual(await store.readJson('config/sample.json'), { v: 1 });

      // Traversal attempts are neutralized and never escape tmpDir
      await store.writeText('../../escape-test.txt', 'safe-inside');
      assert.equal(fs.existsSync(path.join(path.dirname(tmpDir), 'escape-test.txt')), false);
      assert.equal(fs.existsSync(path.join(path.dirname(path.dirname(tmpDir)), 'escape-test.txt')), false);
      assert.equal(await store.readText('../../escape-test.txt'), 'safe-inside');
      await store.writeText('....//....//escape2.txt', 'safe-inside-2');
      assert.equal(fs.existsSync(path.join(path.dirname(tmpDir), 'escape2.txt')), false);
      assert.equal(await store.readText('....//....//escape2.txt'), 'safe-inside-2');

      // External write updates file on disk and mtime/size cache picks it up immediately
      const full = path.join(tmpDir, 'config', 'sample.json');
      const updatedText = JSON.stringify({ v: 2, note: 'external-update' }, null, 2);
      fs.writeFileSync(full, updatedText, 'utf8');
      assert.deepEqual(await store.readJson('config/sample.json'), { v: 2, note: 'external-update' });

      // Audit append invalidates cache immediately so getAuditEntries includes the new line
      await store.appendAuditEntry('9001', { entryType: 'change', summary: 'first' });
      assert.equal((await store.getAuditEntries('9001')).length, 1);
      await store.appendAuditEntry('9001', { entryType: 'change', summary: 'second' });
      assert.equal((await store.getAuditEntries('9001')).length, 2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('suppresses false Live Scan / AB-506 / SYT / roster compliance alerts until upstream data is actively loaded', async () => {
    // Unit level: trainingDataLoaded: false -> pending (never missing, no warnings, not blocking)
    const pendingComp = evaluateMemberCompliance(
      { name: 'Parent, Pat', isAdult: true },
      { adultTrainingInfo: null, trainingDataLoaded: false },
    );
    assert.equal(pendingComp.training.ab506.status, 'pending');
    assert.equal(pendingComp.training.liveScan.status, 'pending');
    assert.equal(pendingComp.training.syt.status, 'pending');
    assert.equal(pendingComp.training.overall, 'pending');
    assert.equal(pendingComp.trainingExpiredBeforeEnd, false);
    assert.ok(!pendingComp.warnings.some((w) => /AB-506|Live Scan|SYT/i.test(w)));

    // Once trainingDataLoaded: true with confirmed empty record -> reports missing accurately
    const loadedMissing = evaluateMemberCompliance(
      { name: 'Parent, Pat', isAdult: true },
      { adultTrainingInfo: null, trainingDataLoaded: true },
    );
    assert.equal(loadedMissing.training.liveScan.status, 'missing');
    assert.equal(loadedMissing.trainingExpiredBeforeEnd, true);

    // End-to-end /api/home with cold adultTrainingMap and missing roster entry emits ZERO compliance alerts
    const mem = createMemoryStorageStub();
    const prevSummary = cache.rosterSummary;
    const prevTs = cache.rosterTimestamp;
    const prevTrain = cache.adultTrainingMap;
    const prevTrainTs = cache.adultTrainingTimestamp;
    const prevEvents = cache.events;
    const prevEventsTs = cache.eventsTimestamp;
    try {
      cache.rosterSummary = null;
      cache.rosterTimestamp = 0;
      cache.adultTrainingMap = null;
      cache.adultTrainingTimestamp = 0;
      cache.events = [{ id: '8888', title: 'Test Outing', start: '2099-01-01 08:00 AM', isCarpoolCandidate: true }];
      cache.eventsTimestamp = Date.now();

      await withEnv({ TWH_TROOP_URL: undefined, TWH_USERNAME: undefined, TWH_PASSWORD: undefined }, async () => {
        await withPatchedMethods(storage, mem.patches, async () => {
          resetAppSettingsCache();
          await withTestServer(app, async (baseUrl) => {
            const cookie = makeSessionCookie(createSignedToken, { rolePreset: 'driver' });
            const res = await fetch(`${baseUrl}/api/home`, { headers: { Cookie: cookie } });
            assert.equal(res.status, 200);
            const json = await res.json();
            const compAlerts = (json.notifications || []).filter((n) => String(n.id || '').startsWith('comp:'));
            assert.deepEqual(compAlerts, [], 'Unloaded roster/training must never emit false Tier 1 compliance alerts');
          });
        });
      });
    } finally {
      cache.rosterSummary = prevSummary;
      cache.rosterTimestamp = prevTs;
      cache.adultTrainingMap = prevTrain;
      cache.adultTrainingTimestamp = prevTrainTs;
      cache.events = prevEvents;
      cache.eventsTimestamp = prevEventsTs;
      resetAppSettingsCache();
    }
  });

  it('returns ETag and 304 Not Modified on /api/home, /api/roster, /api/events, and /api/events/:id/carpool (role-scoped, bypassed on forceRefresh)', async () => {
    const { fetchEventCarpoolDetails } = await import('../server.js');
    const mem = createMemoryStorageStub();
    const prevSummary = cache.rosterSummary;
    const prevTs = cache.rosterTimestamp;
    const prevTrain = cache.adultTrainingMap;
    const prevTrainTs = cache.adultTrainingTimestamp;
    const prevEvents = cache.events;
    const prevEventsTs = cache.eventsTimestamp;
    const prevCarpoolTtl = cache.carpoolTtlMs;
    const prevCarpool = cache.carpoolByEventId.get('9991');

    try {
      cache.rosterSummary = {
        members: [{ memberId: 'adult:1', twhMemberId: 'adult:1', name: 'Driver, Dan', displayName: 'Dan Driver', isAdult: true, email: 'dan@example.com' }],
        membersByName: new Map([['driver, dan', { memberId: 'adult:1', twhMemberId: 'adult:1', name: 'Driver, Dan', displayName: 'Dan Driver', isAdult: true, email: 'dan@example.com' }]]),
        crossRef: { adultToScouts: new Map(), scoutToParents: new Map() },
      };
      cache.rosterTimestamp = Date.now();
      cache.adultTrainingMap = new Map([['driver, dan', { hasAb506: true, hasLiveScan: true, sytStatus: 'Current' }]]);
      cache.adultTrainingTimestamp = Date.now();
      cache.events = [{ id: '9991', title: 'ETag Test Campout', start: '12/31/2099 8:00 AM', end: '01/02/2100 12:00 PM', isCarpoolCandidate: true }];
      cache.eventsTimestamp = Date.now();
      cache.carpoolTtlMs = 3 * 60 * 1000;
      cache.carpoolByEventId.set('9991', {
        data: {
          eventId: '9991',
          meta: { id: '9991', title: 'ETag Test Campout', start: '12/31/2099 8:00 AM', end: '01/02/2100 12:00 PM' },
          twhDetails: { title: 'ETag Test Campout' },
          drivers: [{ name: 'Driver, Dan', attending: 'Y', seats: 4, drivingToFrom: 'Both', sytStatus: 'Current', stateTraining: 'Missing', bsaRegistered: 'Current', isCompliant: false }],
          adults: [{ name: 'Driver, Dan', sytStatus: 'Current', stateTraining: 'Missing', registered: 'Current' }],
          scouts: [],
          stats: { totalDrivers: 1, totalSeatsOffered: 3, totalAttendingScouts: 0, totalAttendingAdults: 1, adultRidersCount: 0, nonCompliantDriversCount: 1 },
          cachedAt: new Date().toISOString(),
        },
        timestamp: Date.now(),
        hasTraining: false,
        hasDetails: true,
      });

      // Verify in-place training upgrade reuses cached carpool without re-scraping TWH
      const upgraded = await fetchEventCarpoolDetails({ eventId: '9991', forceRefresh: false, skipTraining: false, includeDetails: true });
      assert.equal(upgraded.drivers[0].stateTraining, 'Current');
      assert.equal(upgraded.drivers[0].isCompliant, true);
      assert.equal(upgraded.stats.nonCompliantDriversCount, 0);
      assert.equal(cache.carpoolByEventId.get('9991')?.hasTraining, true);

      await withEnv({ TWH_TROOP_URL: 'http://127.0.0.1:1/Test/', TWH_USERNAME: 'u', TWH_PASSWORD: 'p' }, async () => {
        await withPatchedMethods(storage, mem.patches, async () => {
          resetAppSettingsCache();
          await withTestServer(app, async (baseUrl) => {
            const driverCookie = makeSessionCookie(createSignedToken, { rolePreset: 'driver' });
            const coordCookie = makeSessionCookie(createSignedToken, { rolePreset: 'coordinator' });

            for (const urlPath of ['/api/home', '/api/roster', '/api/events', '/api/events/9991/carpool']) {
              const r1 = await fetch(`${baseUrl}${urlPath}`, { headers: { Cookie: driverCookie } });
              assert.equal(r1.status, 200, `${urlPath} initial GET must return 200`);
              const etag = r1.headers.get('etag');
              assert.ok(etag, `${urlPath} must return ETag header`);

              const r304 = await fetch(`${baseUrl}${urlPath}`, { headers: { Cookie: driverCookie, 'If-None-Match': etag } });
              assert.equal(r304.status, 304, `${urlPath} matching If-None-Match must return 304`);

              const rStale = await fetch(`${baseUrl}${urlPath}`, { headers: { Cookie: driverCookie, 'If-None-Match': 'W/"stale-etag-value"' } });
              assert.equal(rStale.status, 200, `${urlPath} mismatched If-None-Match must return 200`);
            }

            // forceRefresh=true bypasses 304 even with matching ETag
            const rHome1 = await fetch(`${baseUrl}/api/home`, { headers: { Cookie: driverCookie } });
            const homeEtag = rHome1.headers.get('etag');
            const rHomeForced = await fetch(`${baseUrl}/api/home?forceRefresh=true`, { headers: { Cookie: driverCookie, 'If-None-Match': homeEtag } });
            assert.equal(rHomeForced.status, 200, '/api/home?forceRefresh=true must bypass 304');

            // Role-scoped check on /api/events/9991/carpool: driver ETag must NOT give coordinator a false 304
            const rDriver = await fetch(`${baseUrl}/api/events/9991/carpool`, { headers: { Cookie: driverCookie } });
            const driverEtag = rDriver.headers.get('etag');
            const rCoord = await fetch(`${baseUrl}/api/events/9991/carpool`, { headers: { Cookie: coordCookie, 'If-None-Match': driverEtag } });
            assert.equal(rCoord.status, 200, 'Coordinator must not receive 304 using driver ETag');
          });
        });
      });
    } finally {
      cache.rosterSummary = prevSummary;
      cache.rosterTimestamp = prevTs;
      cache.adultTrainingMap = prevTrain;
      cache.adultTrainingTimestamp = prevTrainTs;
      cache.events = prevEvents;
      cache.eventsTimestamp = prevEventsTs;
      cache.carpoolTtlMs = prevCarpoolTtl;
      if (prevCarpool) cache.carpoolByEventId.set('9991', prevCarpool);
      else cache.carpoolByEventId.delete('9991');
      resetAppSettingsCache();
    }
  });

  it('TroopEventCache supports Save Offline pinning, upgrade-only auto/manual semantics, non-expiry, eviction protection, and photo allowlist collection', async () => {
    const fs = await import('node:fs');
    const vm = await import('node:vm');
    const path = await import('node:path');
    const src = fs.readFileSync(path.resolve(process.cwd(), 'public/shared/event-cache.js'), 'utf8');

    const store = new Map();
    let throwQuotaOnceFor = null;
    const localStorageStub = {
      get length() { return store.size; },
      key(i) { return Array.from(store.keys())[i] ?? null; },
      getItem(k) { return store.has(k) ? store.get(k) : null; },
      setItem(k, v) {
        if (throwQuotaOnceFor === k) {
          throwQuotaOnceFor = null;
          const err = new Error('QuotaExceeded');
          err.name = 'QuotaExceededError';
          throw err;
        }
        store.set(k, String(v));
      },
      removeItem(k) { store.delete(k); },
    };
    const precachedPhotoBatches = [];
    const sandbox = {
      window: {
        TroopAuth: {
          getUser: () => ({ userId: 'u1', previewRole: '' }),
          isOffline: () => false,
          precachePhotos: (u) => precachedPhotoBatches.push(Array.from(u)),
          precacheOfflineShells: () => {},
        },
      },
      localStorage: localStorageStub,
      sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      navigator: { onLine: true },
      Date,
      JSON,
      Set,
      Map,
      Array,
      Object,
      Number,
      String,
      Boolean,
      Infinity,
      Math,
    };
    vm.runInNewContext(src, sandbox, { filename: 'event-cache.js' });
    const ec = sandbox.window.TroopEventCache;

    const tenDaysAgo = Date.now() - 10 * 24 * 60 * 60 * 1000;
    ec.writeEvent('101', { drivers: [], meta: { title: 'Campout A' } }, { savedAt: tenDaysAgo });
    assert.equal(ec.readEvent('101').isExpired, true, 'Unpinned 10-day-old event should expire online');

    // Auto-save, then upgrade to manual, then ensure auto-save never downgrades manual
    ec.markSavedOffline('101', { title: 'Campout A', auto: true });
    assert.equal(ec.isSavedOffline('101').auto, true);
    ec.markSavedOffline('101', { title: 'Campout A', auto: false });
    assert.equal(ec.isSavedOffline('101').auto, false);
    ec.markSavedOffline('101', { title: 'Campout A', auto: true });
    assert.equal(ec.isSavedOffline('101').auto, false, 'Auto-save must not downgrade manual pin');

    assert.equal(ec.readEvent('101').isExpired, false, 'Pinned event must not age-expire');
    assert.equal(ec.readEvent('101').savedOffline, true);
    ec.touchEvent('101', { savedAt: Date.now(), etag: 'W/"abc"' });
    assert.equal(ec.isSavedOffline('101').auto, false, '304 touchEvent must never clear manual offline preference');
    assert.equal(typeof ec.refreshSavedOfflineEvents, 'function');
    assert.equal(ec.listSavedOfflineEvents().length, 1);

    // Quota eviction protects saved-offline event 101 while removing unpinned 202
    ec.writeEvent('202', { drivers: [], meta: { title: 'Other B' } }, { savedAt: tenDaysAgo + 1000 });
    throwQuotaOnceFor = 'twh_event_carpool_303';
    assert.equal(ec.writeEvent('303', { drivers: [], meta: { title: 'New C' } }), true);
    assert.ok(store.has('twh_event_carpool_101'), 'Pinned event must survive quota eviction');
    assert.ok(!store.has('twh_event_carpool_202'), 'Unpinned older event should be evicted first');

    ec.unmarkSavedOffline('101');
    assert.equal(ec.isSavedOffline('101'), null);

    // Photo URL collector deduplicates and enforces Azure Blob origin allowlist
    const urls = ec.collectEventPhotoUrls({
      drivers: [{ photoThumbUrl: 'https://troopwebhost.blob.core.windows.net/t/Thumbnails/a.jpg' }],
      adults: [{ photoThumbUrl: 'https://troopwebhost.blob.core.windows.net/t/Thumbnails/a.jpg' }],
      scouts: [{
        photoThumbUrl: 'https://evil.example.com/x.jpg',
        parents: [{ photoThumbUrl: 'https://troopwebhost.blob.core.windows.net/t/Thumbnails/p.jpg' }],
      }],
    });
    assert.deepEqual(Array.from(urls), [
      'https://troopwebhost.blob.core.windows.net/t/Thumbnails/a.jpg',
      'https://troopwebhost.blob.core.windows.net/t/Thumbnails/p.jpg',
    ]);

    // saveEventForOffline(..., { includeRoster: true }) writes roster userKey WITHOUT trailing '|' and precaches roster photos
    const rosterPhoto = 'https://troopwebhost.blob.core.windows.net/t/Thumbnails/jason.jpg';
    await ec.saveEventForOffline('404', {
      title: 'Offline Trip',
      includeRoster: true,
      fetchFn: async (u) => {
        if (String(u).includes('/api/roster')) {
          return {
            ok: true,
            headers: { get: () => '' },
            json: async () => ({ members: [{ name: 'Simone, Jason', photoThumbUrl: rosterPhoto }] }),
          };
        }
        return {
          ok: true,
          headers: { get: () => '' },
          json: async () => ({ drivers: [], meta: { title: 'Offline Trip' } }),
        };
      },
    });
    const savedRoster = JSON.parse(store.get('troop_roster_cache_v1') || 'null');
    assert.equal(savedRoster?.userKey, 'u1', 'troop_roster_cache_v1 userKey must match roster.html format (no trailing |)');
    assert.ok(precachedPhotoBatches.some((batch) => batch.includes(rosterPhoto)), 'saveEventForOffline must precache roster photos');
  });

  it('keeps offline boot/reconnect controls resilient across events, carpool, home, faq, and auth SW updates', () => {
    const eventsHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'events.html'), 'utf8');
    const catchIdx = eventsHtml.indexOf("container.textContent = 'Could not load upcoming events");
    const autoRefreshIdx = eventsHtml.indexOf("registerAutoRefresh?.({", catchIdx);
    assert.ok(catchIdx > 0 && autoRefreshIdx > catchIdx, 'events.html must register auto-refresh outside the initial sync try/catch');

    const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    assert.ok(!indexHtml.includes('#editProfileBtn'), 'index.html must not reference stale #editProfileBtn');
    assert.ok(!indexHtml.includes('#profileSaveBtn'), 'index.html must not reference stale #profileSaveBtn');
    assert.ok(indexHtml.includes('#toggleEditProfileBtn') && indexHtml.includes('#saveProfileBtn'));
    assert.match(indexHtml, /function renderAll\(\)\s*\{[\s\S]*?applyHomeOfflineUiState\(\);/);

    const carpoolHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'carpool.html'), 'utf8');
    assert.match(carpoolHtml, /saveBtn\.disabled\s*=\s*offline\s*\|\|\s*attendanceLocked\s*\|\|\s*dirtyCount\s*===\s*0;/);
    assert.match(carpoolHtml, /refreshBtn\.disabled\s*=\s*offline;/);

    const faqHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'faq.html'), 'utf8');
    assert.ok(faqHtml.includes("addEventListener('troop:connectivity'"));
    assert.ok(faqHtml.includes('registerAutoRefresh'));

    const authJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'shared', 'auth.js'), 'utf8');
    assert.ok(authJs.includes("addEventListener('controllerchange'"));
    assert.ok(authJs.includes("caches.match('/events')"));
  });

  it('Phase 2 Coordinator Mobile offline queue: expiry, baseSnapshot preservation, optimistic overlay, conflict diff, and SW/auth wiring', () => {
    const queueCode = fs.readFileSync(path.join(__dirname, '..', 'public', 'shared', 'coord-offline-queue.js'), 'utf8');
    const store = new Map();
    const localStorage = {
      get length() { return store.size; },
      key: (i) => Array.from(store.keys())[i] ?? null,
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(String(k), String(v)),
      removeItem: (k) => store.delete(String(k)),
    };
    const sandbox = { window: null, localStorage, Date, console };
    sandbox.window = sandbox;
    vm.runInNewContext(queueCode, sandbox);
    const Q = sandbox.TroopCoordOfflineQueue;
    assert.ok(Q, 'TroopCoordOfflineQueue should attach to window');

    // 1. Expiry: day after event ends vs 14-day cap vs already-past event 24h fallback
    const now = new Date(2026, 11, 1, 10, 0, 0).getTime(); // Dec 1, 2026 10:00 AM
    const shortEnd = Q.computeQueueExpiresAt({ end: '12/03/26 11:00 AM' }, now);
    assert.equal(shortEnd, new Date(2026, 11, 4, 23, 59, 59, 999).getTime());

    const longEnd = Q.computeQueueExpiresAt({ end: '12/25/26 5:00 PM' }, now);
    assert.equal(longEnd, now + Q.MAX_QUEUE_AGE_MS);

    const pastEnd = Q.computeQueueExpiresAt({ end: '11/10/26 5:00 PM' }, now);
    assert.equal(pastEnd, now + Q.PAST_EVENT_FALLBACK_MS);

    // 2. upsertQueueItems preserves original baseSnapshot across repeated offline edits
    const baseDriver = {
      twhMemberId: 'adult:10',
      name: 'Simone, Jason',
      drivingToFrom: 'To and From',
      toSeats: 4,
      fromSeats: 4,
      claimedScoutsTo: [{ name: 'Doe, Jane' }],
      claimedScoutsFrom: [{ name: 'Doe, Jane' }],
      cleanNote: 'Original note',
    };
    const baseSnap = Q.normalizeDriverSnapshot(baseDriver, true);

    Q.upsertQueueItems('900', {
      userKey: 'coord1|',
      eventMeta: { title: 'Winter Camp', end: '12/05/26 2:00 PM' },
      nowMs: now,
      entries: [{
        driverKey: 'adult:10',
        driverName: 'Simone, Jason',
        baseSnapshot: baseSnap,
        payload: {
          driverName: 'Simone, Jason',
          drivingToFrom: 'To and From',
          passengerSeats: 4,
          toSeats: 4,
          fromSeats: 4,
          toRiders: ['Doe, Jane', 'Smith, Sam'],
          fromRiders: ['Doe, Jane'],
          shortNote: 'First offline edit',
        },
      }],
    });

    // Second edit to same driver tries to pass a DIFFERENT baseSnapshot — must keep the first one!
    Q.upsertQueueItems('900', {
      userKey: 'coord1|',
      eventMeta: { title: 'Winter Camp', end: '12/05/26 2:00 PM' },
      nowMs: now + 60_000,
      entries: [{
        driverKey: 'adult:10',
        driverName: 'Simone, Jason',
        baseSnapshot: Q.normalizeDriverSnapshot(null, false),
        payload: {
          driverName: 'Simone, Jason',
          drivingToFrom: 'To and From',
          passengerSeats: 5,
          toSeats: 5,
          fromSeats: 4,
          toRiders: ['Doe, Jane', 'Smith, Sam'],
          fromRiders: ['Doe, Jane'],
          shortNote: 'Second offline edit',
        },
      }],
    });

    const q = Q.readQueue('900', 'coord1|', now + 120_000);
    assert.ok(q);
    assert.equal(q.items['adult:10'].baseSnapshot.exists, true);
    assert.equal(q.items['adult:10'].baseSnapshot.shortNote, 'Original note');
    assert.equal(q.items['adult:10'].payload.toSeats, 5);

    // 3. Optimistic overlay updates existing driver, adds new non-attending driver, and recomputes scout assignments/stats
    Q.upsertQueueItems('900', {
      userKey: 'coord1|',
      eventMeta: { title: 'Winter Camp', end: '12/05/26 2:00 PM' },
      nowMs: now + 120_000,
      entries: [{
        driverKey: 'adult:20',
        driverName: 'Lee, Chris',
        isNewDriver: true,
        baseSnapshot: Q.normalizeDriverSnapshot(null, false),
        driverMeta: { twhMemberId: 'adult:20', registeredVehicle: 'Toyota Sienna', sytStatus: 'Current', stateTraining: 'Current', isCompliant: true },
        payload: {
          driverName: 'Lee, Chris',
          attending: 'N',
          drivingToFrom: 'To and From',
          passengerSeats: 6,
          toSeats: 6,
          fromSeats: 6,
          toRiders: ['Brown, Max'],
          fromRiders: ['Brown, Max'],
          shortNote: 'Backup van',
        },
      }],
    });

    const liveBase = {
      drivers: [baseDriver],
      scouts: [
        { name: 'Doe, Jane', attending: 'Y', assignedDriverTo: 'Simone, Jason', assignedDriverFrom: 'Simone, Jason' },
        { name: 'Smith, Sam', attending: 'Y', assignedDriverTo: '', assignedDriverFrom: '' },
        { name: 'Brown, Max', attending: 'Y', assignedDriverTo: '', assignedDriverFrom: '' },
      ],
      stats: { unassignedScoutsCount: 2 },
    };
    const overlaid = Q.applyQueueToCarpoolData(liveBase, Q.readQueue('900', 'coord1|', now + 120_000));
    assert.equal(overlaid.drivers.length, 2);
    assert.equal(overlaid.drivers.find((d) => d.twhMemberId === 'adult:10')._offlineQueued, true);
    assert.equal(overlaid.drivers.find((d) => d.twhMemberId === 'adult:20').registeredVehicle, 'Toyota Sienna');
    assert.equal(overlaid.scouts.find((s) => s.name === 'Brown, Max').assignedDriverTo, 'Lee, Chris');
    assert.equal(overlaid.scouts.find((s) => s.name === 'Smith, Sam').assignedDriverTo, 'Simone, Jason');
    assert.equal(overlaid.scouts.find((s) => s.name === 'Smith, Sam').assignedDriverFrom, '');
    assert.equal(overlaid.stats.unassignedScoutsCount, 1);

    // 4. Conflict detection: clean vs remote conflict vs already synced
    const cmpClean = Q.compareQueueWithLiveEvent(Q.readQueue('900', 'coord1|', now + 120_000), liveBase);
    assert.equal(cmpClean.cleanCount, 2);
    assert.equal(cmpClean.conflictCount, 0);

    const liveConflicted = {
      drivers: [
        { ...baseDriver, toSeats: 3, cleanNote: 'Changed remotely' },
        {
          twhMemberId: 'adult:20',
          name: 'Lee, Chris',
          drivingToFrom: 'To and From',
          toSeats: 6,
          fromSeats: 6,
          claimedScoutsTo: [{ name: 'Brown, Max' }],
          claimedScoutsFrom: [{ name: 'Brown, Max' }],
          cleanNote: 'Backup van',
        },
      ],
    };
    const cmpConflict = Q.compareQueueWithLiveEvent(Q.readQueue('900', 'coord1|', now + 120_000), liveConflicted);
    assert.equal(cmpConflict.conflictCount, 1);
    assert.equal(cmpConflict.syncedCount, 1);
    const conflictItem = cmpConflict.items.find((it) => it.driverKey === 'adult:10');
    assert.ok(conflictItem.changedFields.includes('TO Seats'));
    assert.ok(conflictItem.changedFields.includes('Note'));

    // 5. Auto-prune expired queue (event ends 12/05/26 -> expires end of day 12/06/26)
    const dec5Expiry = Q.computeQueueExpiresAt({ end: '12/05/26 2:00 PM' }, now);
    assert.equal(Q.pruneExpiredQueues(dec5Expiry - 1000), 0);
    const pruned = Q.pruneExpiredQueues(dec5Expiry + 1000);
    assert.equal(pruned, 1);
    assert.equal(Q.readQueue('900', 'coord1|', dec5Expiry + 1000), null);

    // 6. SW, auth.js, and coordinator-mobile wiring assertions
    const swJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'sw.js'), 'utf8');
    assert.ok(swJs.includes("'/coordinator-mobile'"));
    assert.ok(swJs.includes("'/shared/coord-offline-queue.js'"));
    assert.ok(swJs.includes("url.pathname.startsWith('/api/')"));

    const authJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'shared', 'auth.js'), 'utf8');
    assert.ok(authJs.includes("'troop_coord_offline_queue_'"));
    assert.ok(authJs.includes("'/coordinator-mobile'"));
  });

  it('wires spotty-signal probe, warm-amber offline mode, save-hang abort, and Edit Offline nav links', () => {
    const authJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'shared', 'auth.js'), 'utf8');
    assert.ok(authJs.includes('markOffline,'));
    assert.ok(authJs.includes('markOnline,'));
    assert.ok(authJs.includes('probeConnectivity,'));
    assert.ok(authJs.includes('/api/health?_probe='));

    const cmHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'coordinator-mobile.html'), 'utf8');
    assert.ok(cmHtml.includes('body.cm-is-offline'));
    assert.ok(cmHtml.includes('cm-online-only'));
    assert.ok(cmHtml.includes('checkConnectionAndSync'));
    assert.ok(cmHtml.includes('probeConnectivity({ timeoutMs: 3500 })'));
    assert.ok(cmHtml.includes('saveAbortCtrl.abort()'));

    const eventsHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'events.html'), 'utf8');
    assert.ok(eventsHtml.includes('📡 Edit Offline'));
    assert.ok(eventsHtml.includes('/coordinator-mobile?id=${id}'));

    const carpoolHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'carpool.html'), 'utf8');
    assert.ok(carpoolHtml.includes('/shared/coord-offline-queue.js'));
    assert.ok(carpoolHtml.includes('carpool-edit-logistics-link'));
    assert.ok(carpoolHtml.includes('📡 Edit Offline'));
    assert.ok(carpoolHtml.includes('Sync Offline Edits'));

    // Offline pill recheck label, navigator.connection listener, and SW /coordinator -> /coordinator-mobile fallback
    assert.ok(authJs.includes("OFFLINE_PILL_LABEL = 'Offline - Recheck 🔄'"));
    assert.ok(authJs.includes('navigator.connection'));
    assert.ok(authJs.includes('manualCheck'));
    const swJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'sw.js'), 'utf8');
    assert.ok(swJs.includes("SHELL_CACHE = 'troop-shell-v12'"));
    assert.ok(swJs.includes("cache: 'no-cache'"));
    assert.ok(swJs.includes("url.pathname === '/coordinator'"));
    assert.ok(swJs.includes("cache.match('/coordinator-mobile')"));
    for (let i = 1; i <= 5; i += 1) {
      assert.ok(swJs.includes(`'/images/seatbelt-step-${i}.png'`), `SW must precache seatbelt-step-${i}.png`);
    }
    assert.ok(swJs.includes('\\/images\\/'), 'SW STATIC_PATH_RE must include /images/');
    assert.ok(swJs.includes('/^\\/carpool\\/\\d+$/'), 'SW must handle /carpool/:id offline fallback');
    assert.ok(swJs.includes('/^\\/coordinator-mobile\\/\\d+$/'), 'SW must handle /coordinator-mobile/:id offline fallback');
    assert.ok(authJs.includes('troopPendingOfflineSyncBar'), 'auth.js must render global pending offline sync bar');
    assert.ok(authJs.includes('refreshPendingOfflineBanner'), 'auth.js must export refreshPendingOfflineBanner');
    assert.ok(authJs.includes('syncOfflineEventNow'), 'auth.js must export syncOfflineEventNow for universal 1-tap sync');
    assert.ok(authJs.includes('is-clean'), 'auth.js global bar must support clean green state');
    assert.ok(authJs.includes('is-conflict'), 'auth.js global bar must support conflict red state');
    assert.ok(authJs.includes('RECONNECT_BACKOFF_MS'), 'auth.js must use fast reconnect retry backoff');
    assert.ok(authJs.includes('scheduleReconnectProbes'), 'auth.js must verify online via probe before flipping UI');
    assert.ok(authJs.includes('prewarmOfflineEventForm'), 'auth.js must pre-warm TWH form for clean pending edits');
    assert.ok(authJs.includes('/warmup'), 'auth.js prewarm must call /api/events/:id/warmup');
    const qJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'shared', 'coord-offline-queue.js'), 'utf8');
    assert.ok(qJs.includes('TroopEventCache.readEvent'), 'coord-offline-queue must read cachedEntry for ETag/304');
    assert.ok(qJs.includes('cachedEntry,'), 'coord-offline-queue must pass cachedEntry to TroopEventCache.fetchEvent');
    assert.ok(carpoolHtml.includes('carpoolPendingOfflineBanner'), 'carpool.html must include offline pending banner');
    assert.ok(carpoolHtml.includes('troop:offline-queue-synced'), 'carpool.html must refresh after universal 1-tap sync');
    assert.ok(eventsHtml.includes('data-quick-sync-event'), 'events.html must wire 1-tap Sync Edits button');
    assert.ok(eventsHtml.includes('syncOfflineEventNow'), 'events.html must call TroopAuth.syncOfflineEventNow');
    assert.ok(cmHtml.includes('quickSyncCleanOfflineChanges'), 'coordinator-mobile must include 1-tap clean sync');
    assert.ok(cmHtml.includes('quickSyncInProgress'), 'coordinator-mobile must guard Sync Now button from re-render detach');
    assert.ok(cmHtml.includes('.cm-offline-banner.is-conflict'), 'coordinator-mobile must style conflict banner in red');
    assert.ok(cmHtml.includes('.cm-sync-card.is-clean'), 'coordinator-mobile must style clean cards in green');
    assert.ok(cmHtml.includes('cmOfflineSyncStatusBanner'), 'coordinator-mobile sync modal must include status banner');
    assert.ok(cmHtml.includes('ev?.detail?.manualCheck'));
    assert.ok(cmHtml.includes('coordinator(?:-mobile)?'));
    assert.ok(cmHtml.includes('Syncing ${i + 1} of ${toPush.length}'));
    assert.ok(cmHtml.includes("attending: 'Y'"), 'stageNewDriverFromAdult must set attending: Y so canonical seats/riders count');
    assert.ok(cmHtml.includes('getPickerInitialNames'), 'setRiderPickerLeg must refresh selectedNames per leg');
    assert.ok(cmHtml.includes('const authFetch ='), 'coordinator-mobile must route API calls through TroopAuth.apiFetch');
    assert.ok(!cmHtml.includes('await fetch(`/api/events/'), 'coordinator-mobile must not bypass authFetch on /api/events calls');
    assert.ok(cmHtml.includes('data-person-id='), 'coordinator-mobile person triggers must include canonical member ID');

    // Auth 401 preserves offline queues; explicit logout wipes; 5xx falls back to offline snapshot; visible boot error banner
    assert.ok(authJs.includes('preserveOfflineQueues: true'));
    assert.ok(authJs.includes('pruneForeignOfflineQueues'));
    assert.ok(authJs.includes('res.status >= 500'));
    assert.ok(authJs.includes('troopAuthBootError'));

    // All Cars drawer guards nested photo lightbox & resolves adult passengers before scout lookups
    const drawerJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'shared', 'all-cars-drawer.js'), 'utf8');
    assert.ok(drawerJs.includes("closest?.('#troopPhotoLightbox')"));
    assert.ok(drawerJs.includes("getElementById('troopPhotoLightbox')?.open"));
    assert.ok(drawerJs.includes("const wantsAdult = kindHint === 'driver' || kindHint === 'adult'"));

    // Seat Belt guide reports sync lifecycle via trackSync
    const sbHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'seatbelt-law.html'), 'utf8');
    assert.ok(sbHtml.includes('window.TroopAuth.trackSync'));

    const serverJs = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    assert.ok(!serverJs.includes("max-age=3600, stale-while-revalidate=86400"), 'unversioned /public/shared/* must not use 1h+24h SWR cache');
    assert.ok(serverJs.includes('isFastClientProbe'), '/api/health must respond immediately for browser _probe checks');
    assert.ok(serverJs.includes("res.setHeader('Cache-Control', 'no-store')"));

    // Offline toast feedback parity & carpool stuck-toast guard
    assert.ok(carpoolHtml.includes('if (hasExistingRender && isCurrentlyOffline())'));
    assert.ok(carpoolHtml.includes('if (offline) {\n          hideRefreshToast();') || carpoolHtml.includes('hideRefreshToast();'));
    assert.ok(authJs.includes('showConnectivityToast('));
    const uiCss = fs.readFileSync(path.join(__dirname, '..', 'public', 'shared', 'ui.css'), 'utf8');
    assert.ok(uiCss.includes('.troop-auth-toast'));
    assert.ok(uiCss.includes('.troop-sync-pill[data-state="offline"] .troop-sync-text'));

    // Home compliance cleanup (no Contact Info OK pass pill, strict 2-state booster) & offline parity
    const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    assert.ok(!indexHtml.includes('Contact Info OK'), 'Home compliance must not render Contact Info OK pass pill');
    assert.ok(!indexHtml.includes('5-Step Seat Fit'), 'Home compliance must strictly follow 2-state booster rule');
    assert.ok(indexHtml.includes("if (c.contact?.status && c.contact.status !== 'ok')"));
    assert.ok(indexHtml.includes('📡 Edit Offline'));
    assert.ok(indexHtml.includes('data-quick-sync-event'), 'index.html must wire 1-tap Sync Edits button');
    assert.ok(indexHtml.includes('syncOfflineEventNow'), 'index.html must call TroopAuth.syncOfflineEventNow');
    assert.ok(indexHtml.includes('/shared/coord-offline-queue.js'));
    assert.ok(carpoolHtml.includes('carpool-driver-edit-link'));
    assert.ok(carpoolHtml.includes('.troop-travel-action[data-travel-scout-id]'));

    // Desktop Coordinator warns when unsynced mobile offline edits exist locally, handles driver removal, & sends structured riders
    const coordHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'coordinator.html'), 'utf8');
    assert.ok(coordHtml.includes('/shared/coord-offline-queue.js'));
    assert.ok(coordHtml.includes('coordPendingOfflineQueueBanner'));
    assert.ok(coordHtml.includes("drivingToFrom: 'Not Driving'"));
    assert.ok(coordHtml.includes('isDriver: false'));
    assert.ok(coordHtml.includes('!hasAmbiguousSlots ? { toRiders, fromRiders } : {}'));

    // Setup/Admin external uptime monitor docs recommend /api/health (Cloud Run 404s /healthz externally)
    const setupHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'setup.html'), 'utf8');
    const adminHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'admin.html'), 'utf8');
    assert.ok(setupHtml.includes('/api/health'));
    assert.ok(adminHtml.includes('/api/health'));
    assert.ok(!adminHtml.includes('GET /healthz'));
  });

  it('partitions adult passengers cleanly without duplication in TroopCoordOfflineQueue', () => {
    const code = fs.readFileSync(path.join(__dirname, '..', 'public', 'shared', 'coord-offline-queue.js'), 'utf8');
    const store = new Map();
    const sandbox = {
      Date,
      JSON,
      Math,
      Number,
      String,
      Object,
      Array,
      Set,
      Map,
      RegExp,
      console,
      localStorage: {
        get length() { return store.size; },
        key(i) { return Array.from(store.keys())[i] || null; },
        getItem(k) { return store.has(k) ? store.get(k) : null; },
        setItem(k, v) { store.set(k, String(v)); },
        removeItem(k) { store.delete(k); },
      },
    };
    sandbox.window = sandbox;
    vm.runInNewContext(code, sandbox);
    const Q = sandbox.TroopCoordOfflineQueue;
    const now = Date.parse('2026-12-01T12:00:00Z');
    const liveDriver = {
      twhMemberId: 'adult:10',
      name: 'Simone, Jason',
      drivingToFrom: 'To and From',
      toSeats: 3,
      fromSeats: 3,
      claimedScoutsTo: [{ name: 'Doe, Jane', twhMemberId: 'scout:1' }],
      claimedAdultsTo: [{ name: 'Parent, Pat', twhMemberId: 'adult:55' }],
      claimedScoutsFrom: [{ name: 'Doe, Jane', twhMemberId: 'scout:1' }],
      claimedAdultsFrom: [{ name: 'Parent, Pat', twhMemberId: 'adult:55' }],
      cleanNote: '',
    };
    const baseSnap = Q.normalizeDriverSnapshot(liveDriver);
    assert.deepEqual(Array.from(baseSnap.toRiders), ['Doe, Jane', 'Parent, Pat']);
    assert.deepEqual(Array.from(baseSnap.fromRiders), ['Doe, Jane', 'Parent, Pat']);

    Q.upsertQueueItems('901', {
      eventMeta: { end: '12/10/26 2:00 PM' },
      userKey: 'coord1|',
      nowMs: now,
      entries: [{
        driverKey: 'adult:10',
        driverName: 'Simone, Jason',
        baseSnapshot: baseSnap,
        payload: {
          driverName: 'Simone, Jason',
          drivingToFrom: 'To and From',
          passengerSeats: 3,
          toSeats: 3,
          fromSeats: 3,
          toRiders: ['Doe, Jane', 'Parent, Pat'],
          fromRiders: ['Doe, Jane', 'Parent, Pat'],
          shortNote: 'With adult passenger',
        },
      }],
    });

    const baseData = {
      drivers: [liveDriver],
      scouts: [{ name: 'Doe, Jane', twhMemberId: 'scout:1', attending: 'Y' }],
      adults: [{ name: 'Parent, Pat', twhMemberId: 'adult:55' }],
      roster: [],
      stats: { unassignedScoutsCount: 0 },
    };
    const overlaid = Q.applyQueueToCarpoolData(baseData, Q.readQueue('901', 'coord1|', now + 1000));
    const d = overlaid.drivers[0];
    assert.equal(d.claimedScoutsTo.length, 1);
    assert.equal(d.claimedAdultsTo.length, 1);
    assert.equal(d.claimedRidersTo.length, 2, 'adult passenger must not be double-counted in claimedRidersTo');
    assert.equal(d.claimedRidersFrom.length, 2, 'adult passenger must not be double-counted in claimedRidersFrom');
    assert.equal(d.claimedAdultsTo[0].twhMemberId, 'adult:55');
  });

  it('TroopCoordOfflineQueue.syncCleanQueue commits clean edits, blocks conflicts, and clears already-matched edits', async () => {
    const store = new Map();
    const dispatched = [];
    const sandbox = {
      window: null,
      CustomEvent: class CustomEvent { constructor(type, opts = {}) { this.type = type; this.detail = opts.detail; } },
      dispatchEvent(ev) { dispatched.push(ev); },
      localStorage: {
        get length() { return store.size; },
        key(i) { return Array.from(store.keys())[i] || null; },
        getItem(k) { return store.has(k) ? store.get(k) : null; },
        setItem(k, v) { store.set(k, String(v)); },
        removeItem(k) { store.delete(k); },
      },
      Date, Math, Number, String, Array, Object, Set, Map, JSON, RegExp, Error, Promise, encodeURIComponent,
    };
    sandbox.window = sandbox;
    const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'shared', 'coord-offline-queue.js'), 'utf8');
    vm.runInNewContext(src, sandbox, { filename: 'coord-offline-queue.js' });
    const Q = sandbox.window.TroopCoordOfflineQueue;

    const now = Date.now();
    const futureDate = new Date(now + 10 * 24 * 60 * 60 * 1000);
    const futureMeta = {
      end: `${futureDate.getMonth() + 1}/${futureDate.getDate()}/${String(futureDate.getFullYear()).slice(-2)} 2:00 PM`,
    };
    const liveCleanDriver = {
      twhMemberId: 'adult:10',
      name: 'Simone, Jason',
      drivingToFrom: 'To and From',
      toSeats: 2,
      fromSeats: 2,
      claimedScoutsTo: [{ name: 'Doe, Jane' }],
      claimedScoutsFrom: [{ name: 'Doe, Jane' }],
      cleanNote: '',
    };
    const baseSnap = Q.normalizeDriverSnapshot(liveCleanDriver, true);

    // 1. Clean edit commits with confirmReassignment: true, clears queue, emits synced event
    Q.upsertQueueItems('902', {
      eventMeta: futureMeta,
      userKey: 'coord1|',
      nowMs: now,
      entries: [{
        driverKey: 'adult:10',
        driverName: 'Simone, Jason',
        baseSnapshot: baseSnap,
        payload: {
          driverName: 'Simone, Jason',
          drivingToFrom: 'To and From',
          passengerSeats: 3,
          toSeats: 3,
          fromSeats: 3,
          toRiders: ['Doe, Jane'],
          fromRiders: ['Doe, Jane'],
          shortNote: '',
        },
      }],
    });
    const callsClean = [];
    const resClean = await Q.syncCleanQueue('902', {
      userKey: 'coord1|',
      fetchFn: async (url, opts = {}) => {
        callsClean.push({ url, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null });
        if ((opts.method || 'GET') === 'GET') {
          return { ok: true, status: 200, json: async () => ({ drivers: [liveCleanDriver], scouts: [], adults: [] }) };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      },
    });
    assert.equal(resClean.ok, true);
    assert.equal(resClean.status, 'synced');
    assert.equal(resClean.syncedCount, 1);
    const putCalls = callsClean.filter((c) => c.method === 'PUT');
    assert.equal(putCalls.length, 1);
    assert.equal(putCalls[0].body.confirmReassignment, true);
    assert.equal(Q.getQueueCount('902', 'coord1|', now + 1000), 0);
    assert.ok(dispatched.some((e) => e.type === 'troop:offline-queue-synced' && e.detail.eventId === '902' && e.detail.syncedCount === 1));

    // 2. Conflicting edit triggers ZERO PUT calls and preserves queue intact
    Q.upsertQueueItems('903', {
      eventMeta: futureMeta,
      userKey: 'coord1|',
      nowMs: now,
      entries: [{
        driverKey: 'adult:10',
        driverName: 'Simone, Jason',
        baseSnapshot: baseSnap,
        payload: {
          driverName: 'Simone, Jason',
          drivingToFrom: 'To and From',
          passengerSeats: 3,
          toSeats: 3,
          fromSeats: 3,
          toRiders: ['Doe, Jane'],
          fromRiders: ['Doe, Jane'],
          shortNote: 'Offline note',
        },
      }],
    });
    const callsConflict = [];
    const resConflict = await Q.syncCleanQueue('903', {
      userKey: 'coord1|',
      fetchFn: async (url, opts = {}) => {
        callsConflict.push({ url, method: opts.method || 'GET' });
        return {
          ok: true,
          status: 200,
          json: async () => ({ drivers: [{ ...liveCleanDriver, toSeats: 4, cleanNote: 'Remote edit' }], scouts: [], adults: [] }),
        };
      },
    });
    assert.equal(resConflict.ok, false);
    assert.equal(resConflict.status, 'conflict');
    assert.equal(callsConflict.filter((c) => c.method === 'PUT').length, 0);
    assert.equal(Q.getQueueCount('903', 'coord1|', now + 1000), 1);

    // 3. Already-matched edit clears queue with ZERO PUT calls
    Q.upsertQueueItems('904', {
      eventMeta: futureMeta,
      userKey: 'coord1|',
      nowMs: now,
      entries: [{
        driverKey: 'adult:10',
        driverName: 'Simone, Jason',
        baseSnapshot: baseSnap,
        payload: {
          driverName: 'Simone, Jason',
          drivingToFrom: 'To and From',
          passengerSeats: 3,
          toSeats: 3,
          fromSeats: 3,
          toRiders: ['Doe, Jane'],
          fromRiders: ['Doe, Jane'],
          shortNote: '',
        },
      }],
    });
    const callsMatched = [];
    const resMatched = await Q.syncCleanQueue('904', {
      userKey: 'coord1|',
      fetchFn: async (url, opts = {}) => {
        callsMatched.push({ url, method: opts.method || 'GET' });
        return {
          ok: true,
          status: 200,
          json: async () => ({ drivers: [{ ...liveCleanDriver, toSeats: 3, fromSeats: 3 }], scouts: [], adults: [] }),
        };
      },
    });
    assert.equal(resMatched.ok, true);
    assert.equal(resMatched.syncedCount, 0);
    assert.equal(callsMatched.filter((c) => c.method === 'PUT').length, 0);
    assert.equal(Q.getQueueCount('904', 'coord1|', now + 1000), 0);
  });
});
