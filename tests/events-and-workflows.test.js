import './helpers/isolate-env.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { app, createSignedToken } from '../server.js';
import { withTestServer } from './helpers/harness.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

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
      displayName: 'Troop App',
      shortName: 'Troop App',
      publicBaseUrl: '',
    });
    assert.equal(getAppBranding({ organizationName: 'Troop 123' }).displayName, 'Troop 123');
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
      assert.equal(mf.name, 'Troop App');

      await saveAppSettings({ organizationName: 'Troop 777' }, { actor: { userId: 'test' } });
      res = await fetch(`${baseUrl}/manifest.webmanifest`);
      mf = await res.json();
      assert.equal(mf.name, 'Troop 777');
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
    const origSaveEventState = storage.saveEventState;
    const origGetEventState = storage.getEventState;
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
      storage.getEventState = async (evId) => memJson.get(`events/event-${evId}-state.json`) || { eventId: String(evId), drivers: {}, updatedAt: null };
      storage.saveEventState = async (evId, st) => { memJson.set(`events/event-${evId}-state.json`, JSON.parse(JSON.stringify({ ...st, eventId: String(evId) }))); };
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
            { name: 'Parent, Sam', displayName: 'Sam Parent', assignedDriver: 'Driver, Dan', rideDirection: 'TO', relatedAdults: [{ name: 'Parent, Pat', email: 'pat@example.com' }] },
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
      assert.ok(announceNotif && announceNotif.severity === 'announcement' && !announceNotif.dismissable && announceNotif.actionHref === '/seatbelt-law', 'Home notifications must include non-dismissable CA AB 435 announcement');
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

      // 4. FAQs (public vs membersOnly, reset retired, empty list preserved), Event Pinning, Logistics & Reminder Dry Run
      assert.ok(!DEFAULT_FAQS.some((f) => f.slug.includes('ca-ab-435')), 'CA AB 435 item must be removed from default FAQs');
      const faqUpsert = await fetch(`${baseUrl}/api/faqs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: coordCookie },
        body: JSON.stringify({ action: 'upsert', faq: { title: 'Packing Rain Gear', slug: 'rain-gear', category: 'Gear', body: 'Bring a shell.', pinned: true, membersOnly: false } }),
      });
      assert.equal(faqUpsert.status, 200);
      const privUpsert = await fetch(`${baseUrl}/api/faqs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: coordCookie },
        body: JSON.stringify({ action: 'upsert', faq: { title: 'Leader Gate Code', slug: 'gate-code', category: 'LeadersOnly', body: 'Secret code 1234.', membersOnly: true } }),
      });
      assert.equal(privUpsert.status, 200);

      // Unauthenticated GET /api/faqs returns public only, no private leaks, sets Vary/Cache-Control, flags hasPrivateFaqs
      const anonFaqsRes = await fetch(`${baseUrl}/api/faqs`);
      assert.equal(anonFaqsRes.status, 200);
      assert.match(String(anonFaqsRes.headers.get('vary') || ''), /cookie/i);
      assert.match(String(anonFaqsRes.headers.get('cache-control') || ''), /private/i);
      const anonFaqs = await anonFaqsRes.json();
      assert.equal(anonFaqs.authenticated, false);
      assert.equal(anonFaqs.hasPrivateFaqs, true);
      assert.ok(anonFaqs.faqs.some((f) => f.slug === 'rain-gear'));
      assert.ok(!anonFaqs.faqs.some((f) => f.slug === 'gate-code'), 'Private FAQ must be hidden unauthenticated');
      assert.ok(!anonFaqs.categories.includes('LeadersOnly'), 'Private-only category must not leak unauthenticated');

      // Authenticated GET /api/faqs returns both public and private FAQs
      const faqsList = await (await fetch(`${baseUrl}/api/faqs`, { headers: { Cookie: scoutCookie } })).json();
      assert.equal(faqsList.authenticated, true);
      assert.equal(faqsList.hasPrivateFaqs, false);
      assert.ok(faqsList.faqs.some((f) => f.slug === 'rain-gear'));
      assert.ok(faqsList.faqs.some((f) => f.slug === 'gate-code'));

      // Reset action is retired
      const resetDenied = await fetch(`${baseUrl}/api/faqs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: coordCookie },
        body: JSON.stringify({ action: 'reset' }),
      });
      assert.equal(resetDenied.status, 400);

      // Deleting all FAQs persists an empty list without resurrecting DEFAULT_FAQS
      for (const f of [...faqsList.faqs]) {
        const delRes = await fetch(`${baseUrl}/api/faqs`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: coordCookie },
          body: JSON.stringify({ action: 'delete', slug: f.slug }),
        });
        assert.equal(delRes.status, 200);
      }
      const emptyFaqs = await (await fetch(`${baseUrl}/api/faqs`, { headers: { Cookie: scoutCookie } })).json();
      assert.deepEqual(emptyFaqs.faqs, [], 'Explicitly empty faqs.json must not resurrect DEFAULT_FAQS');

      // HTML guardrails for updated faq.html & login.html
      const faqHtmlSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'faq.html'), 'utf8');
      assert.ok(!faqHtmlSrc.includes('resetFaqsDefaultBtn') && !faqHtmlSrc.includes('Restore Defaults'));
      assert.ok(faqHtmlSrc.includes('faqMembersOnlyInput') && faqHtmlSrc.includes("getElementById('faqMembersOnlyInput').checked = true;"));
      assert.ok(faqHtmlSrc.includes('id="faqPrivateFooter" class="troop-pwa-toast hidden"'));
      assert.ok(faqHtmlSrc.includes('faqPrivateFooterClose'));

      const loginHtmlSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'login.html'), 'utf8');
      assert.ok(loginHtmlSrc.includes('href="/faq"'));
      assert.ok(!loginHtmlSrc.includes('/seatbelt-law'), 'Login page must link to FAQ only, not Seat Belt Law');
      assert.ok(/<details id="loginDisclosure"[^>]*>/.test(loginHtmlSrc) && !/<details id="loginDisclosure"[^>]*\bopen\b/.test(loginHtmlSrc));
      assert.ok(loginHtmlSrc.includes("params.get('signin') === '1'"));

      const pinDeniedCoord = await fetch(`${baseUrl}/api/events/2050/pin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: coordCookie },
        body: JSON.stringify({ pinned: true, title: 'Spring Coastal Campout' }),
      });
      assert.equal(pinDeniedCoord.status, 403, 'Event pinning must be Site Admin only');

      const adminPinCookie = `twh_session=${encodeURIComponent(createSignedToken({
        sessionType: 'user_session',
        userId: 'admin-pin',
        name: 'Admin, Alex',
        displayName: 'Alex Admin',
        isAdult: true,
        capabilities: { canView: true, canDrive: true, canCoordinate: true, canAdmin: true },
        authMethod: 'demo',
      }))}`;
      const pinRes = await fetch(`${baseUrl}/api/events/2050/pin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminPinCookie },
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
    } finally {
      storage.readJson = origReadJson;
      storage.writeJson = origWriteJson;
      storage.saveEventState = origSaveEventState;
      storage.getEventState = origGetEventState;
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

  it('parses SYT completion/expiry columns from roster CSV, gates /seatbelt-law, and validates FAQ/Home/Admin/OTP refinements', async () => {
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
    const partMap = await parseTwhEventFormParticipationMap(sampleSignupFormHtml);
    assert.equal(partMap.get('simone jason'), 'Y');
    assert.equal(partMap.get('simone morgan'), '?');
    assert.equal(partMap.get('simone riley'), 'Y');

    const preparedFamPost = await applyFamilyAttendanceToEasyFormHtml(sampleSignupFormHtml, [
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
        EMAIL_FROM: 'Troop App <noreply@example.com>',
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
    const parsedDir = await parseFormListMemberLinks(sampleTwhFormListHtml, { isAdult: true, menuItemId: 45883, formId: 127 });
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
        { name: 'Parent, Sam', relatedAdults: [{ name: 'Parent, Pat', email: 'pat@example.com' }], medicalPartA: '', eventCompliance: { warnings: ['Medical A/B missing'] }, boosterStatus: 'needs_booster' },
        { name: 'Other, Kid', relatedAdults: [{ name: 'Other, Mom' }], medicalPartA: '01/01/2020', bsaRegistered: 'Expired', eventCompliance: { warnings: ['BSA Reg expired'] }, boosterStatus: 'needs_booster' },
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
      const anonRes = await fetch(`${baseUrl}/seatbelt-law`, { redirect: 'manual' });
      assert.equal(anonRes.status, 200);
      const anonHtml = await anonRes.text();
      assert.ok(/id="scoutBoosterSection"/.test(anonHtml) && /class="troop-card hidden" id="scoutBoosterSection"/.test(anonHtml), 'Booster section must start hidden for unauthenticated visitors');
      assert.ok(/id="seatbeltHomeLink" class="[^"]*\bhidden\b/.test(anonHtml), 'Home button must start hidden for unauthenticated visitors');
      const anonImgRes = await fetch(`${baseUrl}/images/seatbelt-step-1.png`, { redirect: 'manual' });
      assert.equal(anonImgRes.status, 200);
      assert.ok((anonImgRes.headers.get('content-type') || '').includes('image/png'));
      const anonScoutsApi = await fetch(`${baseUrl}/api/me/scouts`);
      assert.equal(anonScoutsApi.status, 401, '/api/me/scouts must remain authenticated');

      const userCookie = `twh_session=${encodeURIComponent(createSignedToken({
        userId: 'pleader',
        name: 'Leader, Pat',
        isAdult: true,
        authMethod: 'email_otp',
        capabilities: { canView: true, canDrive: true, canCoordinate: false, canAdmin: false },
      }))}`;
      const okRes = await fetch(`${baseUrl}/seatbelt-law`, { headers: { Cookie: userCookie } });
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
        await extractTwhFormValidationError('<html><script>alert("Registered Gender is required.");</script></html>'),
        'Registered Gender is required.',
      );
      assert.equal(
        await extractTwhFormValidationError('<html><div class="alert alert-danger">Phone number format is invalid.</div></html>'),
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
        (await extractTwhFormValidationError(missingGenderHtml)).includes('Registered Gender'),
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
        await extractTwhFormValidationError(onLoadFormHtml),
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
  });
});

describe('Non-Driving Parent Travel Workflow & Seat Requests', () => {
  it('supports scout-travel own_ride math exclusion, household/driver seat-request endpoints, and Home alerts', async () => {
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
    const origUpdateEventState = storage.updateEventState;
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
      storage.updateEventState = async (evId, fn) => {
        const cur = eventStates.has(String(evId)) ? JSON.parse(JSON.stringify(eventStates.get(String(evId)))) : { eventId: String(evId), drivers: {} };
        const next = await fn(cur);
        if (next !== undefined) eventStates.set(String(evId), JSON.parse(JSON.stringify(next)));
        return { ok: true, value: next };
      };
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
      const ev4190Date = new Date(Date.now() + 14 * 86400000).toLocaleDateString('en-US');
      cache.events = [{
        id: '4190',
        title: 'Winter Climbing',
        location: 'Climbing Gym',
        eventType: 'Troop Outing',
        start: ev4190Date,
        end: ev4190Date,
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
      storage.updateEventState = origUpdateEventState;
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
  });

  it('re-fetches events/* and config/* in github storage mode after githubCacheTtlMs expires (with ETag 304) while caching cache/*', async () => {
    const { createStorage } = await import('../storage.js');
    let eventVersion = 1;
    let configVersion = 1;
    let cacheVersion = 1;
    const calls = [];
    const seenIfNoneMatch = [];
    const mockFetch = async (url, opts = {}) => {
      calls.push(url);
      if (opts?.headers?.['If-None-Match']) seenIfNoneMatch.push(opts.headers['If-None-Match']);
      if (String(url).includes('/contents/events/1980.json')) {
        const body = Buffer.from(JSON.stringify({ version: eventVersion }), 'utf8').toString('base64');
        return {
          ok: true,
          status: 200,
          headers: { get: (k) => (k.toLowerCase() === 'etag' ? `"ev-${eventVersion}"` : null) },
          json: async () => ({ content: body, sha: `sha-ev-${eventVersion}` }),
        };
      }
      if (String(url).includes('/contents/config/settings.json')) {
        const etag = `"cfg-${configVersion}"`;
        if (opts?.headers?.['If-None-Match'] === etag) {
          return { ok: false, status: 304, headers: { get: () => etag } };
        }
        const body = Buffer.from(JSON.stringify({ version: configVersion }), 'utf8').toString('base64');
        return {
          ok: true,
          status: 200,
          headers: { get: (k) => (k.toLowerCase() === 'etag' ? etag : null) },
          json: async () => ({ content: body, sha: `sha-cfg-${configVersion}` }),
        };
      }
      if (String(url).includes('/contents/cache/roster-bundle.json')) {
        const body = Buffer.from(JSON.stringify({ version: cacheVersion }), 'utf8').toString('base64');
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          json: async () => ({ content: body, sha: `sha-cache-${cacheVersion}` }),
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

    assert.equal((await st.readJson('events/1980.json')).version, 1);
    assert.equal((await st.readJson('config/settings.json')).version, 1);
    assert.equal((await st.readJson('cache/roster-bundle.json')).version, 1);

    eventVersion = 2;
    cacheVersion = 2;

    // Immediate second reads use in-memory cache
    assert.equal((await st.readJson('events/1980.json')).version, 1);
    assert.equal((await st.readJson('config/settings.json')).version, 1);
    assert.equal((await st.readJson('cache/roster-bundle.json')).version, 1);

    // Wait past githubCacheTtlMs (25ms): events/* re-fetches v2, config/* revalidates via ETag 304, cache/* remains cached
    await new Promise((r) => setTimeout(r, 40));
    assert.equal((await st.readJson('events/1980.json')).version, 2);
    assert.equal((await st.readJson('config/settings.json')).version, 1);
    assert.equal((await st.readJson('cache/roster-bundle.json')).version, 1);
    assert.ok(seenIfNoneMatch.includes('"cfg-1"'), 'Conditional GET must send If-None-Match ETag');
    assert.equal(calls.filter((u) => String(u).includes('/contents/events/1980.json')).length, 2);
    assert.equal(calls.filter((u) => String(u).includes('/contents/config/settings.json')).length, 2);
    assert.equal(calls.filter((u) => String(u).includes('/contents/cache/roster-bundle.json')).length, 1);

    // Now bump configVersion and confirm updated content loads after TTL
    configVersion = 2;
    await new Promise((r) => setTimeout(r, 40));
    assert.equal((await st.readJson('config/settings.json')).version, 2);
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
      resolveCanonicalRedirect({ method: 'GET', path: '/events', originalUrl: '/events', headers: { host: 'unraid:3080' } }, baseSettings, devEnv),
      null
    );

    // Prod redirects alternate custom subdomains, custom Cloud Run URL, and legacy run.app host
    assert.equal(
      resolveCanonicalRedirect({ method: 'GET', path: '/', originalUrl: '/', headers: { host: 'carpool.troop402.org' } }, baseSettings, prodEnv),
      'https://app.troop402.org/'
    );
    assert.equal(
      resolveCanonicalRedirect({ method: 'GET', path: '/carpool', originalUrl: '/carpool?id=1980', headers: { host: 'carpool.troop402.org' } }, baseSettings, prodEnv),
      'https://app.troop402.org/carpool?id=1980'
    );
    assert.equal(
      resolveCanonicalRedirect({ method: 'GET', path: '/events', originalUrl: '/events', headers: { host: 'troop402.cloud.run' } }, baseSettings, prodEnv),
      'https://app.troop402.org/events'
    );
    assert.equal(
      resolveCanonicalRedirect({ method: 'GET', path: '/driver', originalUrl: '/driver?id=1980', headers: { host: 'troop-api-1059716507952.us-west1.run.app' } }, baseSettings, prodEnv),
      'https://app.troop402.org/driver?id=1980'
    );

    // Same primary HTTPS host does not redirect; HTTP forwarded proto upgrades to HTTPS
    assert.equal(
      resolveCanonicalRedirect({ method: 'GET', path: '/events', originalUrl: '/events', headers: { host: 'app.troop402.org', 'x-forwarded-proto': 'https' } }, baseSettings, prodEnv),
      null
    );
    assert.equal(
      resolveCanonicalRedirect({ method: 'GET', path: '/events', originalUrl: '/events?a=1', headers: { host: 'app.troop402.org', 'x-forwarded-proto': 'http' } }, baseSettings, prodEnv),
      'https://app.troop402.org/events?a=1'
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
      subdomainRedirects: '# comment\ncarpool=/events\nfaq.troop402.org -> /faq\napp.troop402.org=/should-ignore',
    };
    const parsedRules = parseSubdomainRedirectRules(ruleSettings.subdomainRedirects, new URL(ruleSettings.publicBaseUrl));
    assert.equal(parsedRules.get('carpool.troop402.org')?.target, '/events');
    assert.equal(parsedRules.get('faq.troop402.org')?.target, '/faq');
    assert.equal(parsedRules.has('app.troop402.org'), false, 'Primary host cannot self-redirect in rule table');

    assert.equal(
      resolveCanonicalRedirect({ method: 'GET', path: '/', originalUrl: '/?tab=upcoming', headers: { host: 'carpool.troop402.org' } }, ruleSettings, prodEnv),
      'https://app.troop402.org/events?tab=upcoming'
    );
    assert.equal(
      resolveCanonicalRedirect({ method: 'GET', path: '/carpool', originalUrl: '/carpool?id=1980', headers: { host: 'carpool.troop402.org' } }, ruleSettings, prodEnv),
      'https://app.troop402.org/carpool?id=1980'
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
            subdomainRedirects: 'carpool=/events',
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

      const prodDeepRes = await fetch(`${urlBase}/carpool?id=1980`, {
        redirect: 'manual',
        headers: { 'X-Forwarded-Host': 'carpool.troop402.org', 'X-Forwarded-Proto': 'https' },
      });
      assert.equal(prodDeepRes.status, 302);
      assert.equal(prodDeepRes.headers.get('location'), 'https://app.troop402.org/carpool?id=1980');

      const prodSubRootRes = await fetch(`${urlBase}/?from=qr`, {
        redirect: 'manual',
        headers: { 'X-Forwarded-Host': 'carpool.troop402.org', 'X-Forwarded-Proto': 'https' },
      });
      assert.equal(prodSubRootRes.status, 302);
      assert.equal(prodSubRootRes.headers.get('location'), 'https://app.troop402.org/events?from=qr');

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
  });
});

describe('Home Alert Sidecar Merge & PWA Auto-Refresh', () => {
  it('merges sidecar driver riders onto warm cached carpool, honors Not Driving overrides, and exposes clamped clientAutoRefreshMinutes', async () => {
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
        cachePolicy: {
          nonEditMaxAgeMs: 172800000,
          rosterMaxAgeMs: 1209600000,
        },
        analytics: {
          enabled: false,
          measurementId: '',
          userId: null,
        },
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
  });
});

describe('Left Nav Drawer, Audit Event Titles, Signup Deadlines, Split Event Cards & Booster Reporting', () => {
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
    const adultPhotos = await parseMemberPhotosFromHtml(photoHtml, true);
    assert.equal(adultPhotos.byKey['adult:401'], 'https://troopwebhost.blob.core.windows.net/troop402/Thumbnails/alice_401.jpg');
    assert.equal(adultPhotos.byName['adult:leader alice'], 'https://troopwebhost.blob.core.windows.net/troop402/Thumbnails/alice_401.jpg');
    assert.equal(adultPhotos.byKey['adult:999'], undefined);

    const scoutPhotos = await parseMemberPhotosFromHtml(photoHtml, false);
    assert.equal(scoutPhotos.byKey['scout:501'], 'https://troopwebhost.blob.core.windows.net/troop402/Thumbnails/scout_501.jpg');

    // 2. sanitizeCarpoolForViewer strips other scouts' direct contact info while keeping relatedAdults[]
    const sampleCarpool = {
      drivers: [
        {
          name: 'Driver, Other',
          allergies: 'Latex',
          dietary: 'Gluten-Free',
          emergencyContacts: [{ name: 'Spouse Driver', displayName: 'Spouse Driver', phone: '(925) 555-0901', isEmergencyContact: true }],
        },
      ],
      adults: [
        {
          name: 'Adult, Other',
          allergies: 'Bee stings',
          dietary: 'Vegan',
          emergencyContacts: [{ name: 'Adult EC', displayName: 'Adult EC', phone: '(925) 555-0902', isEmergencyContact: true }],
        },
      ],
      scouts: [
        {
          name: 'Scout, Other',
          phone: '(925) 555-0100',
          cellPhone: '(925) 555-0100',
          homePhone: '(925) 555-0101',
          workPhone: '',
          email: 'other-scout@example.com',
          email2: 'other2@example.com',
          allergies: 'Peanuts',
          dietary: 'Kosher',
          relatedAdults: [{ name: 'Parent, Other', cellPhone: '(925) 555-0155', email: 'other-parent@example.com', isEmergencyContact: true }],
          emergencyContacts: [{ name: 'Grandma Other', displayName: 'Grandma Other', phone: '(925) 555-0199', isEmergencyContact: true }],
        },
        {
          name: 'Scout, Riley',
          phone: '(925) 555-0200',
          cellPhone: '(925) 555-0200',
          email: 'riley@example.com',
          allergies: 'Tree nuts',
          dietary: 'Vegetarian',
          relatedAdults: [{ name: 'Leader, Pat', cellPhone: '(925) 555-0255', email: 'pat@example.com', isEmergencyContact: true }],
          emergencyContacts: [{ name: 'Aunt Riley', displayName: 'Aunt Riley', phone: '(925) 555-0299', isEmergencyContact: true }],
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
    assert.equal(otherScout.allergies, undefined);
    assert.equal(otherScout.dietary, undefined);
    assert.equal(otherScout.relatedAdults.length, 1);
    assert.equal(otherScout.relatedAdults[0].cellPhone, '(925) 555-0155');
    assert.equal(otherScout.relatedAdults[0].isEmergencyContact, true);
    assert.equal(otherScout.emergencyContacts[0].displayName, 'Grandma Other');
    assert.equal(sanitized.drivers[0].allergies, undefined);
    assert.equal(sanitized.drivers[0].dietary, undefined);
    assert.equal(sanitized.drivers[0].emergencyContacts[0].displayName, 'Spouse Driver');
    assert.equal(sanitized.adults[0].allergies, undefined);
    assert.equal(sanitized.adults[0].dietary, undefined);
    assert.equal(sanitized.adults[0].emergencyContacts[0].displayName, 'Adult EC');
    assert.equal(ownScout.cellPhone, '(925) 555-0200');
    assert.equal(ownScout.email, 'riley@example.com');
    assert.equal(ownScout.allergies, 'Tree nuts');
    assert.equal(ownScout.dietary, 'Vegetarian');

    const coordSanitized = sanitizeCarpoolForViewer(sampleCarpool, {
      ...viewerUser,
      capabilities: { canView: true, canDrive: true, canCoordinate: true, canAdmin: false },
    });
    assert.equal(coordSanitized.scouts.find((s) => s.name === 'Scout, Other').allergies, 'Peanuts');
    assert.equal(coordSanitized.drivers[0].allergies, 'Latex');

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
      emergencyContact1: 'Emergency Adult',
      emergencyContact1Phone: '(925) 555-0888',
      allergies: 'Shellfish',
      dietary: 'No dairy',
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
      allergies: 'Tree nuts',
      dietary: 'Vegetarian',
      emergencyContact1: 'Pat Leader',
      emergencyContact1Phone: '(925) 555-0255',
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
      allergies: 'Peanuts',
      dietary: 'Halal',
      emergencyContact1: 'Other Parent',
      emergencyContact1Phone: '(925) 555-0155',
      emergencyContact2: 'Grandma Other',
      emergencyContact2Phone: '(510) 555-0199',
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
      assert.equal(pOther.allergies, undefined);
      assert.equal(pOther.dietary, undefined);
      assert.equal(pOther.relatedAdults[0].cellPhone, '(925) 555-0155');
      assert.equal(pOther.relatedAdults[0].isEmergencyContact, true);
      assert.equal(pOther.emergencyContacts[0].displayName, 'Grandma Other');
      assert.equal(pOwn.cellPhone, '(925) 555-0200');
      assert.ok(pOwn.compliance);
      assert.equal(pOwn.allergies, 'Tree nuts');
      assert.equal(pOwn.dietary, 'Vegetarian');
      assert.equal(pOwn.relatedAdults[0].isEmergencyContact, true);
      assert.equal(pAdult.cellPhone, '(925) 555-0255');
      assert.equal(pAdult.allergies, 'Shellfish');
      assert.equal(pAdult.dietary, 'No dairy');
      assert.equal(pAdult.emergencyContacts[0].displayName, 'Emergency Adult');
      assert.equal(pAdult.photoThumbUrl, 'https://troopwebhost.blob.core.windows.net/troop402/Thumbnails/pat_401.jpg');

      const coordRes = await fetch(`${portBase}/api/roster`, { headers: { Cookie: coordCookie } });
      assert.equal(coordRes.status, 200);
      const coordJson = await coordRes.json();
      assert.equal(coordJson.canSeeScoutContacts, true);
      assert.equal(coordJson.canSeeCompliance, true);
      const cOther = coordJson.members.find((m) => m.memberId === 'scout:502');
      assert.equal(cOther.cellPhone, '(925) 555-0100');
      assert.ok(cOther.compliance);
      assert.equal(cOther.allergies, 'Peanuts');
      assert.equal(cOther.dietary, 'Halal');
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
    assert.equal(DEFAULT_APP_SETTINGS.notifNearTermDays, 14);
    assert.equal(DEFAULT_APP_SETTINGS.notifDefaultDeadlineDaysBefore, 14);
    assert.equal(DEFAULT_APP_SETTINGS.notifDefaultInAppStartDays, 90);
    assert.equal(DEFAULT_APP_SETTINGS.notifDefaultPushStartDays, 90);
    assert.equal(DEFAULT_APP_SETTINGS.notifDefaultEmailStartDays, 60);
    assert.equal(DEFAULT_APP_SETTINGS.notifFarTermCooldownDays, 7);
    assert.equal(DEFAULT_APP_SETTINGS.notifNearTermCooldownDays, 2);
    assert.equal(DEFAULT_APP_SETTINGS.notifDigestIntervalDays, 2);
    assert.equal(DEFAULT_APP_SETTINGS.notifQuietHoursEnabled, true);
    assert.equal(DEFAULT_APP_SETTINGS.notifQuietHoursStart, '22:00');
    assert.equal(DEFAULT_APP_SETTINGS.notifQuietHoursEnd, '06:00');
    assert.equal(DEFAULT_APP_SETTINGS.notifDigestCadence, 'daily');
    assert.equal(DEFAULT_APP_SETTINGS.notifDigestTime, '06:00');
    assert.equal(DEFAULT_APP_SETTINGS.notifTypePolicies.logistics_change.enabled, false);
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
      if (key === 'notifications') memAudits.push(entry);
      return { ok: true, entry };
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

      const prevRes = await fetch(`${portBase}/api/admin/notifications/preview`, { headers: { Cookie: coordCookie } });
      assert.equal(prevRes.status, 200);
      const prevJson = await prevRes.json();
      assert.equal(prevJson.digestTime, '06:00');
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

  it('evaluates per-channel lead windows (90d in-app / 60d push+email / 14d near-term), quiet hours, cooldowns, unified digest email, and UI markers', async () => {
    const {
      DEFAULT_APP_SETTINGS,
      normalizeAppSettings,
      evaluateNotificationEligibility,
      isWithinQuietHoursPT,
      canSendWithCooldown,
      buildUnifiedDigestEmail,
      runNotificationSweep,
      cache,
    } = await import('../server.js');

    const now = new Date('2026-12-26T18:00:00Z'); // 10:00 AM PT
    const daysFromNow = (d) => new Date(now.getTime() + d * 86400000);

    // 180d Summer Camp: silent on all 3 channels
    const r180InApp = evaluateNotificationEligibility({ type: 'travel_plan', appSettings: DEFAULT_APP_SETTINGS, eventStartDate: daysFromNow(180), now, channel: 'inApp' });
    const r180Push = evaluateNotificationEligibility({ type: 'travel_plan', appSettings: DEFAULT_APP_SETTINGS, eventStartDate: daysFromNow(180), now, channel: 'push' });
    const r180Email = evaluateNotificationEligibility({ type: 'travel_plan', appSettings: DEFAULT_APP_SETTINGS, eventStartDate: daysFromNow(180), now, channel: 'email' });
    assert.equal(r180InApp.eligible, false);
    assert.equal(r180InApp.reason, 'too_early');
    assert.equal(r180Push.eligible, false);
    assert.equal(r180Email.eligible, false);

    // 85d event: In-App & Push eligible (90d default), Email still quiet (60d default)
    const r85InApp = evaluateNotificationEligibility({ type: 'travel_plan', appSettings: DEFAULT_APP_SETTINGS, eventStartDate: daysFromNow(85), now, channel: 'inApp' });
    const r85Push = evaluateNotificationEligibility({ type: 'travel_plan', appSettings: DEFAULT_APP_SETTINGS, eventStartDate: daysFromNow(85), now, channel: 'push' });
    const r85Email = evaluateNotificationEligibility({ type: 'travel_plan', appSettings: DEFAULT_APP_SETTINGS, eventStartDate: daysFromNow(85), now, channel: 'email' });
    assert.equal(r85InApp.eligible, true);
    assert.equal(r85Push.eligible, true);
    assert.equal(r85Email.eligible, false);
    assert.equal(r85Email.reason, 'too_early');

    // 55d event: Push & Email eligible (far-term, isNearTerm=false)
    const r55Email = evaluateNotificationEligibility({ type: 'travel_plan', appSettings: DEFAULT_APP_SETTINGS, eventStartDate: daysFromNow(55), now, channel: 'email' });
    assert.equal(r55Email.eligible, true);
    assert.equal(r55Email.isNearTerm, false);

    // 12d event: near-term (<=14d)
    const r12Push = evaluateNotificationEligibility({ type: 'travel_plan', appSettings: DEFAULT_APP_SETTINGS, eventStartDate: daysFromNow(12), now, channel: 'push' });
    assert.equal(r12Push.eligible, true);
    assert.equal(r12Push.isNearTerm, true);

    // Past cutoff (-5d for travel_plan where stopAfterDays=0)
    const rPast = evaluateNotificationEligibility({ type: 'travel_plan', appSettings: DEFAULT_APP_SETTINGS, eventStartDate: daysFromNow(-5), now, channel: 'inApp' });
    assert.equal(rPast.eligible, false);
    assert.equal(rPast.reason, 'past_cutoff');

    // signup_deadline anchor evaluated against deadline date, not event start
    const rDeadline = evaluateNotificationEligibility({
      type: 'signup_deadline',
      appSettings: DEFAULT_APP_SETTINGS,
      eventStartDate: daysFromNow(40),
      signupDeadlineDate: daysFromNow(10),
      now,
      channel: 'email',
    });
    assert.equal(rDeadline.eligible, true);
    assert.equal(rDeadline.isNearTerm, true);

    // Quiet hours: 22:30 PT (06:30 UTC) IS quiet; 10:00 AM PT (18:00 UTC) is NOT quiet; inApp never quiet
    assert.equal(isWithinQuietHoursPT(DEFAULT_APP_SETTINGS, new Date('2026-12-27T06:30:00Z')), true);
    assert.equal(isWithinQuietHoursPT(DEFAULT_APP_SETTINGS, now), false);
    const qhInApp = evaluateNotificationEligibility({ type: 'travel_plan', appSettings: DEFAULT_APP_SETTINGS, eventStartDate: daysFromNow(10), now: new Date('2026-12-27T06:30:00Z'), channel: 'inApp' });
    assert.equal(qhInApp.inQuietHours, false);

    // Cooldown ledger: 7d far-term, 2d near-term (no max-reminders blackout cap)
    const ledger = { entries: { 'a:travel_plan:1': { lastSentAt: new Date(now.getTime() - 3 * 86400000).toISOString(), count: 2 }, 'a:travel_plan:2': { lastSentAt: new Date(now.getTime() - 30 * 86400000).toISOString(), count: 12 } } };
    assert.equal(canSendWithCooldown(ledger, 'a:travel_plan:1', { isNearTerm: false, appSettings: DEFAULT_APP_SETTINGS, nowMs: now.getTime() }).allowed, false);
    assert.equal(canSendWithCooldown(ledger, 'a:travel_plan:1', { isNearTerm: true, appSettings: DEFAULT_APP_SETTINGS, nowMs: now.getTime() }).allowed, true);
    assert.equal(canSendWithCooldown(ledger, 'a:travel_plan:2', { isNearTerm: true, appSettings: DEFAULT_APP_SETTINGS, nowMs: now.getTime() }).allowed, true);

    // Per-channel normalization preserves nested overrides and clamps bounds
    const norm = normalizeAppSettings({
      notifFarTermCooldownDays: 999,
      notifQuietHoursStart: 'bad',
      notifTypePolicies: { travel_plan: { inApp: { startDaysBefore: 120, dismissable: true }, push: { enabled: true, startDaysBefore: 45, mode: 'digest_near' } } },
    });
    assert.equal(norm.notifFarTermCooldownDays, 90);
    assert.equal(norm.notifQuietHoursStart, '22:00');
    assert.equal(norm.notifTypePolicies.travel_plan.inApp.startDaysBefore, 120);
    assert.equal(norm.notifTypePolicies.travel_plan.inApp.dismissable, true);
    assert.equal(norm.notifTypePolicies.travel_plan.push.startDaysBefore, 45);

    // Unified multi-section HTML digest email
    const digest = buildUnifiedDigestEmail({
      recipient: { memberId: 'adult:1', email: 'p@example.com', displayName: 'Pat Parent' },
      items: [
        { type: 'travel_plan', title: 'Travel Plan Needed', body: 'Specify ride', url: '/carpool?id=1980' },
        { type: 'carpool_shortfall', title: 'Shortfall', body: 'Need 3 seats', url: '/coordinator?id=1980' },
        { type: 'announcement', title: 'AB 435', body: 'Booster guide', url: '/seatbelt-law' },
      ],
      compliance: { bsa: { status: 'expired', expiresAt: '12/31/2026' } },
      appSettings: DEFAULT_APP_SETTINGS,
    });
    assert.ok(digest.html.includes('Upcoming Events &amp; Travel Plans'));
    assert.ok(digest.html.includes('Driving &amp; Carpool Alerts'));
    assert.ok(digest.html.includes('Troop Updates'));
    assert.ok(digest.html.includes('BSA registration expired'));
    assert.ok(digest.headers['List-Unsubscribe-Post'] === 'List-Unsubscribe=One-Click');
    assert.equal(digest.sectionCounts.hasCompliance, true);

    // runNotificationSweep dry-run evaluates events >45 days out (no hardcoded 45d cap) & returns runnerStatus
    const origEvents = cache.events;
    const origMap = new Map(cache.carpoolByEventId);
    try {
      const ev55Date = daysFromNow(55).toISOString().slice(0, 10);
      const ev180Date = daysFromNow(180).toISOString().slice(0, 10);
      cache.events = [
        { id: 9901, title: 'Trip at 55d', start: ev55Date },
        { id: 9902, title: 'Summer Camp 180d', start: ev180Date },
      ];
      cache.carpoolByEventId.set('9901', { data: { stats: { unassignedScoutsCount: 2, seatBalance: -2 }, scouts: [{ name: 'Kid, A', attending: 'Y', travelPlan: { answered: false } }], drivers: [] } });
      cache.carpoolByEventId.set('9902', { data: { stats: { unassignedScoutsCount: 5, seatBalance: -5 }, scouts: [{ name: 'Kid, B', attending: 'Y', travelPlan: { answered: false } }], drivers: [] } });
      const sweepPreview = await runNotificationSweep({ dryRun: true, now });
      assert.ok(sweepPreview.runnerStatus);
      assert.ok(sweepPreview.runnerStatus.maxLookaheadDays >= 90);
      assert.ok(sweepPreview.items.some((x) => x.eventId === '9901' && x.type === 'travel_plan'));
      assert.ok(sweepPreview.items.some((x) => x.eventId === '9901' && x.type === 'carpool_shortfall'));
      assert.equal(sweepPreview.items.some((x) => x.eventId === '9902'), false, '180d Summer Camp must NOT trigger alerts yet');
    } finally {
      cache.events = origEvents;
      cache.carpoolByEventId.clear();
      for (const [k, v] of origMap.entries()) cache.carpoolByEventId.set(k, v);
    }

    // Frontend parity checks
    const publicDir = path.join(__dirname, '..', 'public');
    const adminHtml = fs.readFileSync(path.join(publicDir, 'admin.html'), 'utf8');
    for (const marker of ['notifRunnerStatusStrip', 'settingNotifFarTermCooldownDays', 'settingNotifNearTermCooldownDays', 'settingNotifQuietHoursEnabled', 'settingNotifWeeklyDigestDay', 'settingNotifPushCollapseThreshold', 'data-nr-inapp-days', 'data-nr-push-mode', 'data-nr-email-mode']) {
      assert.ok(adminHtml.includes(marker), `admin.html must include ${marker}`);
    }
    assert.ok(fs.readFileSync(path.join(publicDir, 'sw.js'), 'utf8').includes('collapseThreshold'));
    assert.ok(fs.readFileSync(path.join(publicDir, 'setup.html'), 'utf8').includes('/api/health'));
    assert.ok(adminHtml.includes('/api/health'));
  });
});

describe('Step B3: Canonical Driver Source-of-Truth, Comment Bridge Isolation & Dual-Role ID Hydration', () => {
  it('truncates long formatDriverSelfServiceComment output cleanly to <=100 chars with ellipsis', async () => {
    const { formatDriverSelfServiceComment } = await import('../server.js');
    const longNames = [
      'Alexanderson, Christopher',
      'Bartholomew, Maximilian',
      'Cunningham, Elizabeth',
      'Fitzgerald, Genevieve',
      'Montgomery, Penelope',
      'Washington, Alexandria',
      'Rockefeller, Nathaniel',
      'Kensington, Evangeline',
      'Henderson, Sebastian',
      'Merriweather, Anastasia',
    ];
    const out = formatDriverSelfServiceComment({
      toRiders: longNames,
      fromRiders: longNames,
      drivingToFrom: 'To and From',
      shortNote: 'Depart promptly from Scout Cabin parking lot',
    });
    assert.ok(out.length <= 100, `Expected <= 100 chars, got ${out.length}: ${out}`);
    assert.ok(out.endsWith('…'), `Expected trailing ellipsis on truncated output, got: ${out}`);
  });

  it('mergeCanonicalDriverStateIntoCarpool gives source: app precedence, detects twhExternalDrift, and honors twhCommentImportEnabled: false', async () => {
    const { mergeCanonicalDriverStateIntoCarpool, areCommentsFunctionallyEquivalent } = await import('../server.js');
    const rosterSummary = {
      membersByName: new Map([
        ['parent, dana', { memberId: 'adult:10', twhMemberId: 'adult:10', name: 'Parent, Dana', isAdult: true }],
        ['scout, sam', { memberId: 'scout:20', twhMemberId: 'scout:20', name: 'Scout, Sam', isAdult: false }],
        ['scout, alex', { memberId: 'scout:21', twhMemberId: 'scout:21', name: 'Scout, Alex', isAdult: false }],
      ]),
      membersById: new Map([
        ['adult:10', { memberId: 'adult:10', twhMemberId: 'adult:10', name: 'Parent, Dana', isAdult: true }],
        ['scout:20', { memberId: 'scout:20', twhMemberId: 'scout:20', name: 'Scout, Sam', isAdult: false }],
        ['scout:21', { memberId: 'scout:21', twhMemberId: 'scout:21', name: 'Scout, Alex', isAdult: false }],
      ]),
    };

    const baseDrivers = [{
      memberId: 'adult:10',
      twhMemberId: 'adult:10',
      name: 'Parent, Dana',
      attending: 'Y',
      drivingToFrom: 'To and From',
      seats: 4,
      comment: 'Sam S (edited externally on TWH)',
      claimedRidersTo: [{ name: 'Scout, Sam', isAdult: false }],
      claimedRidersFrom: [{ name: 'Scout, Sam', isAdult: false }],
      claimedScoutsTo: [{ name: 'Scout, Sam', isAdult: false }],
      claimedScoutsFrom: [{ name: 'Scout, Sam', isAdult: false }],
      clarificationNeeded: true,
    }];
    const baseScouts = [
      { memberId: 'scout:20', twhMemberId: 'scout:20', name: 'Scout, Sam', attending: 'Y' },
      { memberId: 'scout:21', twhMemberId: 'scout:21', name: 'Scout, Alex', attending: 'Y' },
    ];
    const eventState = {
      drivers: {
        'adult:10': {
          schemaVersion: 2,
          source: 'app',
          driverId: 'adult:10',
          twhMemberId: 'adult:10',
          driverName: 'Parent, Dana',
          attending: 'Y',
          drivingToFrom: 'To and From',
          passengerSeats: 3,
          toSeats: 3,
          fromSeats: 3,
          toRiderIds: ['scout:21'],
          fromRiderIds: ['scout:21'],
          toRiders: ['Scout, Alex'],
          fromRiders: ['Scout, Alex'],
          twhComment: 'Alex S',
          twhProjection: { lastProjectedComment: 'Alex S' },
        },
      },
    };

    // 1. Import ON: canonical app record overrides TWH riders AND surfaces twhExternalDrift
    const mergedOn = mergeCanonicalDriverStateIntoCarpool({
      drivers: baseDrivers,
      scouts: baseScouts,
      adults: [],
      eventState,
      rosterSummary,
      twhCommentImportEnabled: true,
      areCommentsFunctionallyEquivalent,
    });
    assert.ok(mergedOn);
    assert.equal(mergedOn.drivers[0].source, 'app');
    assert.deepEqual(mergedOn.drivers[0].assignedScoutsTo, ['Scout, Alex']);
    assert.equal(mergedOn.drivers[0].clarificationNeeded, false);
    assert.equal(mergedOn.drivers[0].twhExternalDrift?.detected, true);
    assert.equal(mergedOn.scouts.find((s) => s.name === 'Scout, Alex').assignedDriverTo, 'Parent, Dana');
    assert.equal(mergedOn.scouts.find((s) => s.name === 'Scout, Sam').assignedDriverTo, '');

    // 2. Import OFF: no twhExternalDrift; canonical records remain authoritative
    const mergedOff = mergeCanonicalDriverStateIntoCarpool({
      drivers: baseDrivers,
      scouts: baseScouts,
      adults: [],
      eventState,
      rosterSummary,
      twhCommentImportEnabled: false,
      areCommentsFunctionallyEquivalent,
    });
    assert.ok(mergedOff);
    assert.equal(mergedOff.drivers[0].twhExternalDrift, undefined);
    assert.deepEqual(mergedOff.drivers[0].assignedScoutsTo, ['Scout, Alex']);
    assert.equal(mergedOff.assignedScoutsCount, 1);
  });

  it('PUT /api/events/:id/drivers/:driverId enforces RBAC, persists canonical schemaVersion 2, and skips TWH writeback when disabled', async () => {
    const { app, cache, storage, saveAppSettings, resetAppSettingsCache, createSignedToken } = await import('../server.js');
    const origRoster = cache.rosterSummary;
    const origGetEventState = storage.getEventState;
    const origUpdateEventState = storage.updateEventState;
    const origAppendAudit = storage.appendAuditEntry;
    const eventStates = new Map();

    const adultDana = { memberId: 'adult:10', twhMemberId: 'adult:10', userId: 'dana1', name: 'Parent, Dana', isAdult: true };
    const adultOther = { memberId: 'adult:99', twhMemberId: 'adult:99', userId: 'other1', name: 'Other, Pat', isAdult: true };
    const scoutSam = { memberId: 'scout:20', twhMemberId: 'scout:20', userId: 'sam1', name: 'Scout, Sam', isAdult: false };

    cache.rosterSummary = {
      members: [adultDana, adultOther, scoutSam],
      membersByName: new Map([
        ['parent, dana', adultDana],
        ['dana parent', adultDana],
        ['other, pat', adultOther],
        ['scout, sam', scoutSam],
      ]),
      membersById: new Map([
        ['adult:10', adultDana],
        ['adult:99', adultOther],
        ['scout:20', scoutSam],
      ]),
      membersByUserId: new Map([
        ['dana1', adultDana],
        ['other1', adultOther],
        ['sam1', scoutSam],
      ]),
    };

    storage.getEventState = async (evId) => eventStates.get(String(evId)) || null;
    storage.updateEventState = async (evId, mutator) => {
      const prev = eventStates.get(String(evId)) || { eventId: String(evId), drivers: {} };
      const next = await mutator(prev);
      eventStates.set(String(evId), next);
      return next;
    };
    storage.appendAuditEntry = async () => ({ ok: true });

    const origReadJson = storage.readJson;
    const origWriteJson = storage.writeJson;
    let savedSettings = { twhCommentImportEnabled: false, twhCommentWritebackEnabled: false };
    storage.readJson = async (p) => (p === 'config/app-settings.json' ? savedSettings : origReadJson.call(storage, p));
    storage.writeJson = async (p, d) => {
      if (p === 'config/app-settings.json') { savedSettings = d; return d; }
      return origWriteJson.call(storage, p, d);
    };
    resetAppSettingsCache();

    try {
      await saveAppSettings({ twhCommentImportEnabled: false, twhCommentWritebackEnabled: false });
      const driverCookie = `twh_session=${encodeURIComponent(createSignedToken({
        userId: 'dana1',
        memberId: 'adult:10',
        twhMemberId: 'adult:10',
        name: 'Parent, Dana',
        authMethod: 'demo',
        capabilities: { canView: true, canDrive: true, canCoordinate: false, canAdmin: false },
      }))}`;
      const coordCookie = `twh_session=${encodeURIComponent(createSignedToken({
        userId: 'coord1',
        memberId: 'adult:55',
        twhMemberId: 'adult:55',
        name: 'Coord, Kim',
        authMethod: 'demo',
        capabilities: { canView: true, canDrive: true, canCoordinate: true, canAdmin: false },
      }))}`;

      await withTestServer(app, async (baseUrl) => {
        // 1. Driver can edit own plan via 'me' alias
        const selfRes = await fetch(`${baseUrl}/api/events/4242/drivers/me`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Cookie: driverCookie },
          body: JSON.stringify({
            attending: 'Y',
            drivingToFrom: 'To and From',
            toSeats: 3,
            fromSeats: 3,
            toRiderIds: ['scout:20'],
            fromRiderIds: ['scout:20'],
            shortNote: 'Leaving 5pm',
          }),
        });
        assert.equal(selfRes.status, 200);
        const selfJson = await selfRes.json();
        assert.equal(selfJson.success, true);
        assert.equal(selfJson.driverId, 'adult:10');
        assert.equal(selfJson.driver.schemaVersion, 2);
        assert.equal(selfJson.driver.source, 'app');
        assert.deepEqual(selfJson.driver.toRiderIds, ['scout:20']);
        assert.equal(selfJson.twhWriteback.skipped, true);

        // 2. Driver CANNOT edit another driver -> 403
        const forbidRes = await fetch(`${baseUrl}/api/events/4242/drivers/adult:99`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Cookie: driverCookie },
          body: JSON.stringify({ attending: 'Y', toSeats: 2, fromSeats: 2 }),
        });
        assert.equal(forbidRes.status, 403);

        // 3. Coordinator CAN edit another driver -> 200 & persisted canonically
        const coordRes = await fetch(`${baseUrl}/api/events/4242/drivers/adult:99`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Cookie: coordCookie },
          body: JSON.stringify({ attending: 'Y', drivingToFrom: 'To Only', toSeats: 2, fromSeats: 0 }),
        });
        assert.equal(coordRes.status, 200);
        const stored = eventStates.get('4242');
        assert.equal(stored.drivers['adult:10'].source, 'app');
        assert.equal(stored.drivers['adult:99'].schemaVersion, 2);
        assert.equal(stored.drivers['adult:99'].drivingToFrom, 'To Only');

        // 4. Partial Coordinator Mobile update preserves Driver Wizard extended fields
        const wizRes = await fetch(`${baseUrl}/api/events/4242/drivers/me`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Cookie: driverCookie },
          body: JSON.stringify({
            attending: 'Y',
            drivingToFrom: 'To and From',
            toSeats: 3,
            fromSeats: 3,
            departureToTime: '5:15 PM',
            departureToPlace: 'Scout Cabin',
            departureFromTime: '11:30 AM',
            departureFromPlace: 'Trailhead',
            cargoNotes: 'Roof box for tents',
            extendedNotes: 'Can carry 2 extra backpacks',
            shortNote: 'Leaving 5:15pm',
          }),
        });
        assert.equal(wizRes.status, 200);

        const partialCoordRes = await fetch(`${baseUrl}/api/events/4242/drivers/adult:10`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Cookie: coordCookie },
          body: JSON.stringify({
            attending: 'Y',
            drivingToFrom: 'To and From',
            toSeats: 4,
            fromSeats: 4,
            shortNote: 'Seats bumped to 4',
          }),
        });
        assert.equal(partialCoordRes.status, 200);
        const afterPartial = eventStates.get('4242').drivers['adult:10'];
        assert.equal(afterPartial.toSeats, 4);
        assert.equal(afterPartial.shortNote, 'Seats bumped to 4');
        assert.equal(afterPartial.departureToTime, '5:15 PM');
        assert.equal(afterPartial.departureToPlace, 'Scout Cabin');
        assert.equal(afterPartial.departureFromTime, '11:30 AM');
        assert.equal(afterPartial.departureFromPlace, 'Trailhead');
        assert.equal(afterPartial.cargoNotes, 'Roof box for tents');
        assert.equal(afterPartial.extendedNotes, 'Can carry 2 extra backpacks');

        // 5. Explicit empty string from Driver Wizard clears departure/cargo fields
        const clearRes = await fetch(`${baseUrl}/api/events/4242/drivers/me`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Cookie: driverCookie },
          body: JSON.stringify({
            attending: 'Y',
            drivingToFrom: 'To and From',
            toSeats: 4,
            fromSeats: 4,
            cargoNotes: '',
          }),
        });
        assert.equal(clearRes.status, 200);
        assert.equal(eventStates.get('4242').drivers['adult:10'].cargoNotes, '');
        assert.equal(eventStates.get('4242').drivers['adult:10'].departureToTime, '5:15 PM');

        // 6. Not Driving clears departure/cargo fields while preserving omitted extendedNotes
        const notDrvRes = await fetch(`${baseUrl}/api/events/4242/drivers/adult:10`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Cookie: coordCookie },
          body: JSON.stringify({ attending: 'Y', drivingToFrom: 'Not Driving' }),
        });
        assert.equal(notDrvRes.status, 200);
        const afterNotDrv = eventStates.get('4242').drivers['adult:10'];
        assert.equal(afterNotDrv.departureToTime, '');
        assert.equal(afterNotDrv.departureToPlace, '');
        assert.equal(afterNotDrv.departureFromTime, '');
        assert.equal(afterNotDrv.departureFromPlace, '');
        assert.equal(afterNotDrv.cargoNotes, '');
        assert.equal(afterNotDrv.extendedNotes, 'Can carry 2 extra backpacks');
      });
    } finally {
      cache.rosterSummary = origRoster;
      storage.getEventState = origGetEventState;
      storage.updateEventState = origUpdateEventState;
      storage.appendAuditEntry = origAppendAudit;
      storage.readJson = origReadJson;
      storage.writeJson = origWriteJson;
      resetAppSettingsCache();
    }
  });

  it('hydrates partial adult-only twh-member-ids cache without clobbering existing scout role entries', async () => {
    const { cache, storage, getTwhMemberIdMap } = await import('../server.js');
    const origGetCache = storage.getCache;
    const origMap = cache.twhMemberIdMap;
    const origTs = cache.twhMemberIdMapTimestamp;
    const origRoles = new Set(cache.twhMemberIdRolesLoaded);
    const origItems = new Map(cache.twhMemberIdItemsByKey);

    try {
      // Simulate scout role already loaded in memory, while storage has adult-only cache
      cache.twhMemberIdItemsByKey.clear();
      cache.twhMemberIdRolesLoaded.clear();
      cache.twhMemberIdItemsByKey.set('scout:77', { memberId: '77', name: 'Kid, Jamie', isAdult: false, menuItemId: 45882, formId: 110 });
      cache.twhMemberIdRolesLoaded.add('scout');
      cache.twhMemberIdMapTimestamp = Date.now();
      cache.twhMemberIdMap = new Map([['scout:jamie kid', { memberId: '77', name: 'Kid, Jamie', isAdult: false }]]);

      storage.getCache = async (k) => (k === 'twh-member-ids'
        ? {
          cachedAt: new Date().toISOString(),
          roles: ['adult'],
          items: [{ memberId: '88', name: 'Adult, Jordan', isAdult: true, menuItemId: 45883, formId: 127 }],
        }
        : null);

      const mergedMap = await getTwhMemberIdMap({ role: 'all', forceRefresh: false });
      assert.equal(mergedMap.get('adult:jordan adult')?.memberId, '88');
      assert.equal(mergedMap.get('scout:jamie kid')?.memberId, '77');
      assert.ok(cache.twhMemberIdRolesLoaded.has('adult'));
      assert.ok(cache.twhMemberIdRolesLoaded.has('scout'));
    } finally {
      storage.getCache = origGetCache;
      cache.twhMemberIdMap = origMap;
      cache.twhMemberIdMapTimestamp = origTs;
      cache.twhMemberIdRolesLoaded.clear();
      for (const r of origRoles) cache.twhMemberIdRolesLoaded.add(r);
      cache.twhMemberIdItemsByKey.clear();
      for (const [k, v] of origItems.entries()) cache.twhMemberIdItemsByKey.set(k, v);
    }
  });

  it('hydrates stale (>24h) twh-member-photos and stale (>7d) twh-member-ids caches on cold start and serves photos in /api/auth/me and /api/roster', async () => {
    const http = await import('node:http');
    const {
      app,
      cache,
      storage,
      createSignedToken,
      hydrateMemberPhotosFromStorage,
      hydrateTwhMemberIdMapFromStorage,
      resolveMemberPhotoUrls,
    } = await import('../server.js');

    const origGetCache = storage.getCache;
    const origReadJson = storage.readJson;
    const origPhotosByKey = cache.memberPhotosByKey;
    const origPhotosByName = cache.memberPhotosByName;
    const origPhotosTs = cache.memberPhotosTimestamp;
    const origRosterSummary = cache.rosterSummary;
    const origRosterTs = cache.rosterTimestamp;
    const origMap = cache.twhMemberIdMap;
    const origIdTs = cache.twhMemberIdMapTimestamp;
    const origRoles = new Set(cache.twhMemberIdRolesLoaded);
    const origItems = new Map(cache.twhMemberIdItemsByKey);

    const stalePhotoIso = new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString(); // 4 days old (>24h)
    const staleIdIso = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString(); // 10 days old (>7d)
    const photo642 = 'https://troopwebhost.blob.core.windows.net/troop402lafayette/Thumbnails/elena_642.JPG';
    const photoJason = 'https://troopwebhost.blob.core.windows.net/troop402lafayette/Thumbnails/jason_simone.JPG';

    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const portBase = `http://127.0.0.1:${server.address().port}`;

    try {
      cache.memberPhotosByKey = new Map();
      cache.memberPhotosByName = new Map();
      cache.memberPhotosTimestamp = 0;
      cache.twhMemberIdItemsByKey.clear();
      cache.twhMemberIdRolesLoaded.clear();
      cache.twhMemberIdMap = null;
      cache.twhMemberIdMapTimestamp = 0;

      storage.getCache = async (key) => {
        if (key === 'twh-member-photos') {
          return {
            cachedAt: stalePhotoIso,
            byKey: { 'adult:642': photo642 },
            byName: { 'adult:simone jason': photoJason },
          };
        }
        if (key === 'twh-member-ids') {
          return {
            cachedAt: staleIdIso,
            roles: ['adult'],
            items: [{ memberId: '642', name: 'Ayers, Elena', isAdult: true, menuItemId: 45883, formId: 127 }],
          };
        }
        return null;
      };
      storage.readJson = async (p) => {
        if (p === 'users/member-profiles.json') return { members: {}, updatedAt: null };
        return origReadJson.call(storage, p);
      };

      const hydratedPhotos = await hydrateMemberPhotosFromStorage();
      assert.equal(hydratedPhotos, true, 'Stale >24h photo cache should still hydrate immediately');
      assert.equal(cache.memberPhotosByKey.get('adult:642'), photo642);
      assert.equal(cache.memberPhotosByName.get('adult:simone jason'), photoJason);
      assert.equal(cache.memberPhotosTimestamp, Date.parse(stalePhotoIso));

      const hydratedIds = await hydrateTwhMemberIdMapFromStorage();
      assert.equal(hydratedIds, true, 'Stale >7d member ID cache should still hydrate immediately');
      assert.equal(cache.twhMemberIdItemsByKey.get('adult:642')?.name, 'Ayers, Elena');
      assert.equal(cache.twhMemberIdMapTimestamp, Date.parse(staleIdIso));

      // Verify ID and name matching without double-prefix misses
      assert.equal(resolveMemberPhotoUrls({ isAdult: true, twhMemberId: 'adult:642', name: 'Unknown' }).photoThumbUrl, photo642);
      assert.equal(resolveMemberPhotoUrls({ isAdult: true, twhNumericId: '642', name: 'Unknown' }).photoThumbUrl, photo642);
      assert.equal(resolveMemberPhotoUrls({ isAdult: true, name: 'Simone, Jason' }).photoThumbUrl, photoJason);
      assert.equal(resolveMemberPhotoUrls({ isAdult: true, name: 'Jason Simone' }).photoThumbUrl, photoJason);

      // Reset RAM photo cache to verify /api/auth/me and /api/roster hydrate stale photos automatically
      cache.memberPhotosByKey = new Map();
      cache.memberPhotosByName = new Map();
      cache.memberPhotosTimestamp = 0;

      const jasonMember = {
        memberId: 'adult:999',
        twhMemberId: 'adult:999',
        userId: 'jsimone',
        name: 'Simone, Jason',
        displayName: 'Jason Simone',
        isAdult: true,
      };
      cache.rosterSummary = {
        totalMembers: 1,
        adultsCount: 1,
        scoutsCount: 0,
        members: [jasonMember],
        membersById: new Map([[jasonMember.memberId, jasonMember]]),
        membersByName: new Map([['simone, jason', jasonMember]]),
        membersByUserId: new Map([['jsimone', jasonMember]]),
        crossRef: { adultToScouts: new Map(), scoutToParents: new Map() },
        security: { usersByUserId: new Map(), usersByName: new Map(), rolesByTask: new Map() },
      };
      cache.rosterTimestamp = Date.now();

      const cookie = `twh_session=${encodeURIComponent(createSignedToken({
        userId: 'jsimone',
        name: 'Jason Simone',
        displayName: 'Jason Simone',
        isAdult: true,
        authMethod: 'twh',
        capabilities: { canView: true, canDrive: true, canCoordinate: false, canAdmin: false },
      }))}`;

      const meRes = await fetch(`${portBase}/api/auth/me`, { headers: { Cookie: cookie } });
      assert.equal(meRes.status, 200);
      const meJson = await meRes.json();
      assert.equal(meJson.user?.photoThumbUrl, photoJason);

      // Also verify /api/roster hydrates from cold RAM photo cache
      cache.memberPhotosByKey = new Map();
      cache.memberPhotosByName = new Map();
      cache.memberPhotosTimestamp = 0;

      const rosterRes = await fetch(`${portBase}/api/roster`, { headers: { Cookie: cookie } });
      assert.equal(rosterRes.status, 200);
      const rosterJson = await rosterRes.json();
      const jasonRow = rosterJson.members.find((m) => m.memberId === 'adult:999');
      assert.equal(jasonRow?.photoThumbUrl, photoJason);
      assert.equal(rosterJson.photosCachedAt, stalePhotoIso);
    } finally {
      storage.getCache = origGetCache;
      storage.readJson = origReadJson;
      cache.memberPhotosByKey = origPhotosByKey;
      cache.memberPhotosByName = origPhotosByName;
      cache.memberPhotosTimestamp = origPhotosTs;
      cache.rosterSummary = origRosterSummary;
      cache.rosterTimestamp = origRosterTs;
      cache.twhMemberIdMap = origMap;
      cache.twhMemberIdMapTimestamp = origIdTs;
      cache.twhMemberIdRolesLoaded.clear();
      for (const r of origRoles) cache.twhMemberIdRolesLoaded.add(r);
      cache.twhMemberIdItemsByKey.clear();
      for (const [k, v] of origItems.entries()) cache.twhMemberIdItemsByKey.set(k, v);
      await new Promise((r) => server.close(r));
    }
  });

  it('hydrates cache/roster/* mock-CDN snapshot within 14 days, attaches photos/IDs onto rosterSummary, enforces 14-day hard expiry, and guards partial scrapes', async () => {
    const http = await import('node:http');
    const {
      app,
      cache,
      storage,
      createSignedToken,
      hydrateRosterFromStorage,
      hydrateMemberDirectoryFromStorage,
      hydrateAdultTrainingFromStorage,
      ensureRosterSnapshotHydrated,
      mergeDirectorySnapshotSafely,
    } = await import('../server.js');

    const origGetRosterCache = storage.getRosterCache;
    const origGetCache = storage.getCache;
    const origReadJson = storage.readJson;
    const origPhotosByKey = cache.memberPhotosByKey;
    const origPhotosByName = cache.memberPhotosByName;
    const origPhotosTs = cache.memberPhotosTimestamp;
    const origRosterSummary = cache.rosterSummary;
    const origRosterBuffer = cache.rosterBuffer;
    const origRosterTs = cache.rosterTimestamp;
    const origTrainingMap = cache.adultTrainingMap;
    const origTrainingTs = cache.adultTrainingTimestamp;
    const origMap = cache.twhMemberIdMap;
    const origIdTs = cache.twhMemberIdMapTimestamp;
    const origRoles = new Set(cache.twhMemberIdRolesLoaded);
    const origItems = new Map(cache.twhMemberIdItemsByKey);

    const fourDaysAgo = new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString();
    const fifteenDaysAgo = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString();
    const photoUrl = 'https://troopwebhost.blob.core.windows.net/troop402lafayette/Thumbnails/mock_cdn_901.JPG';
    const rosterCsv = [
      'Name,Adult,Patrol,Cell Phone,E-mail Address,Leadership Position,Rank,Age,Grade,Left Unit,BSA Reg Ends',
      '"Simone, Jason",Y,,916-555-0199,jsimone@example.com,Driver,,,, ,12/31/2027'.replace(', ,', ',,'),
    ].join('\n');
    const trainingCsv = [
      'Name,Training Course,Last Completed,Expires',
      '"Simone, Jason",California AB-506 Mandated Reporter,01/15/2026,01/15/2028',
      '"Simone, Jason",Live Scan Fingerprinting,02/01/2026,',
    ].join('\n');

    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const portBase = `http://127.0.0.1:${server.address().port}`;

    try {
      // 1. Test 14-day HARD expiry ceiling rejects 15-day-old files
      storage.getCache = async () => null;
      storage.getRosterCache = async (key) => {
        if (key === 'roster-bundle') return { cachedAt: fifteenDaysAgo, rosterCsv };
        if (key === 'member-directory') {
          return {
            cachedAt: fifteenDaysAgo,
            roles: ['adult'],
            items: [{ memberId: '901', name: 'Simone, Jason', isAdult: true, menuItemId: 45883, formId: 127 }],
            photos: { byKey: { 'adult:901': photoUrl }, byName: { 'adult:simone jason': photoUrl } },
          };
        }
        if (key === 'adult-training') return { cachedAt: fifteenDaysAgo, csvText: trainingCsv };
        return null;
      };
      cache.rosterSummary = null;
      cache.rosterTimestamp = 0;
      cache.adultTrainingMap = null;
      cache.adultTrainingTimestamp = 0;
      cache.memberPhotosByKey = new Map();
      cache.memberPhotosByName = new Map();
      cache.memberPhotosTimestamp = 0;
      cache.twhMemberIdItemsByKey.clear();
      cache.twhMemberIdRolesLoaded.clear();
      cache.twhMemberIdMap = null;
      cache.twhMemberIdMapTimestamp = 0;

      assert.equal(await hydrateRosterFromStorage(), null, '15-day-old roster-bundle should be hard-rejected');
      assert.equal(await hydrateMemberDirectoryFromStorage(), false, '15-day-old member-directory should be hard-rejected');
      assert.equal(await hydrateAdultTrainingFromStorage(), false, '15-day-old adult-training should be hard-rejected');

      // 2. Test 4-day-old cache/roster/* snapshot hydrates cleanly and attaches IDs + photos onto rosterSummary
      storage.getRosterCache = async (key) => {
        if (key === 'roster-bundle') return { cachedAt: fourDaysAgo, rosterCsv };
        if (key === 'member-directory') {
          return {
            cachedAt: fourDaysAgo,
            roles: ['adult'],
            items: [{ memberId: '901', name: 'Simone, Jason', isAdult: true, menuItemId: 45883, formId: 127 }],
            photos: { byKey: { 'adult:901': photoUrl }, byName: { 'adult:simone jason': photoUrl } },
          };
        }
        if (key === 'adult-training') return { cachedAt: fourDaysAgo, csvText: trainingCsv };
        return null;
      };
      storage.readJson = async (p) => {
        if (p === 'users/member-profiles.json') return { members: {}, updatedAt: null };
        return origReadJson.call(storage, p);
      };

      const status = await ensureRosterSnapshotHydrated({ includeTraining: true, backgroundRefresh: false });
      assert.equal(status.hasRoster, true);
      assert.equal(status.hasDirectory, true);
      assert.equal(status.hasTraining, true);

      const jason = cache.rosterSummary.members.find((m) => m.name === 'Simone, Jason');
      assert.ok(jason);
      assert.equal(jason.twhMemberId, 'adult:901');
      assert.equal(jason.photoThumbUrl, photoUrl, 'Photo URL should be attached directly on rosterSummary member');
      assert.equal(jason.photoUrl, photoUrl.replace('/Thumbnails/', '/'));

      const coordCookie = `twh_session=${encodeURIComponent(createSignedToken({
        userId: 'jsimone',
        name: 'Jason Simone',
        displayName: 'Jason Simone',
        isAdult: true,
        authMethod: 'twh',
        capabilities: { canView: true, canDrive: true, canCoordinate: true, canAdmin: false },
      }))}`;

      const meRes = await fetch(`${portBase}/api/auth/me`, { headers: { Cookie: coordCookie } });
      assert.equal(meRes.status, 200);
      const meJson = await meRes.json();
      assert.equal(meJson.user?.photoThumbUrl, photoUrl);

      const rosterRes = await fetch(`${portBase}/api/roster`, { headers: { Cookie: coordCookie } });
      assert.equal(rosterRes.status, 200);
      const rosterJson = await rosterRes.json();
      const row = rosterJson.members.find((m) => m.twhMemberId === 'adult:901');
      assert.equal(row?.photoThumbUrl, photoUrl);
      assert.equal(row?.compliance?.training?.ab506?.status, 'current');
      assert.equal(row?.compliance?.training?.liveScan?.status, 'current');

      // 3. Test monotonic partial-scrape protection (0-result and >50% drop preserve prior entries)
      const prevItemsMap = new Map();
      const prevPhotosByKey = new Map();
      const prevPhotosByName = new Map();
      for (let i = 1; i <= 20; i += 1) {
        prevItemsMap.set(`adult:${i}`, { memberId: String(i), name: `Member ${i}, Test`, isAdult: true, menuItemId: 45883, formId: 127 });
        prevPhotosByKey.set(`adult:${i}`, `https://troopwebhost.blob.core.windows.net/t/Thumbnails/m${i}.jpg`);
        prevPhotosByName.set(`adult:member ${i} test`, `https://troopwebhost.blob.core.windows.net/t/Thumbnails/m${i}.jpg`);
      }

      const emptyMerged = mergeDirectorySnapshotSafely({
        prevItemsMap,
        prevPhotosByKey,
        prevPhotosByName,
        nextItems: [],
        nextPhotosByKey: {},
        nextPhotosByName: {},
      });
      assert.equal(emptyMerged.preservedPreviousPhotos, true);
      assert.equal(emptyMerged.preservedPreviousIds, true);
      assert.equal(Object.keys(emptyMerged.byKey).length, 20);
      assert.equal(emptyMerged.items.length, 20);

      const partialMerged = mergeDirectorySnapshotSafely({
        prevItemsMap,
        prevPhotosByKey,
        prevPhotosByName,
        nextItems: [{ memberId: '999', name: 'New, Person', isAdult: true, menuItemId: 45883, formId: 127 }],
        nextPhotosByKey: { 'adult:999': 'https://troopwebhost.blob.core.windows.net/t/Thumbnails/new.jpg' },
        nextPhotosByName: { 'adult:new person': 'https://troopwebhost.blob.core.windows.net/t/Thumbnails/new.jpg' },
      });
      assert.equal(partialMerged.preservedPreviousPhotos, true);
      assert.equal(partialMerged.preservedPreviousIds, true);
      assert.equal(Object.keys(partialMerged.byKey).length, 21);
      assert.equal(partialMerged.items.length, 21);

      const fullNextItems = Array.from({ length: 15 }, (_, idx) => ({
        memberId: String(100 + idx),
        name: `Full ${idx}, Test`,
        isAdult: true,
        menuItemId: 45883,
        formId: 127,
      }));
      const fullNextPhotos = Object.fromEntries(
        fullNextItems.map((it) => [`adult:${it.memberId}`, `https://troopwebhost.blob.core.windows.net/t/Thumbnails/f${it.memberId}.jpg`]),
      );
      const fullMerged = mergeDirectorySnapshotSafely({
        prevItemsMap,
        prevPhotosByKey,
        prevPhotosByName,
        nextItems: fullNextItems,
        nextPhotosByKey: fullNextPhotos,
        nextPhotosByName: {},
      });
      assert.equal(fullMerged.preservedPreviousPhotos, false);
      assert.equal(fullMerged.preservedPreviousIds, false);
      assert.equal(Object.keys(fullMerged.byKey).length, 15);
      assert.equal(fullMerged.items.length, 15);

      // Prod incident regression: 193 adults (43 photos incl. adult:591) + 127 scouts (68 photos).
      // When adult pagination fails (100 adults, 16 photos) while scouts succeed (127/68),
      // per-role guarding must NOT let healthy scouts mask the adult drop.
      const incPrevItems = new Map();
      const incPrevPhotos = new Map();
      for (let i = 1; i <= 193; i += 1) {
        const id = i === 150 ? '591' : String(1000 + i);
        incPrevItems.set(`adult:${id}`, { memberId: id, name: `Adult ${i}, Test`, isAdult: true, menuItemId: 45883, formId: 127 });
        if (i <= 42 || id === '591') {
          incPrevPhotos.set(`adult:${id}`, `https://troopwebhost.blob.core.windows.net/t/Thumbnails/a${id}.jpg`);
        }
      }
      for (let i = 1; i <= 127; i += 1) {
        const id = String(2000 + i);
        incPrevItems.set(`scout:${id}`, { memberId: id, name: `Scout ${i}, Test`, isAdult: false, menuItemId: 45882, formId: 110 });
        if (i <= 68) {
          incPrevPhotos.set(`scout:${id}`, `https://troopwebhost.blob.core.windows.net/t/Thumbnails/s${id}.jpg`);
        }
      }
      const incNextItems = [];
      const incNextPhotos = {};
      for (let i = 1; i <= 100; i += 1) {
        const id = String(1000 + i);
        incNextItems.push({ memberId: id, name: `Adult ${i}, Test`, isAdult: true, menuItemId: 45883, formId: 127 });
        if (i <= 16) incNextPhotos[`adult:${id}`] = `https://troopwebhost.blob.core.windows.net/t/Thumbnails/a${id}.jpg`;
      }
      for (let i = 1; i <= 127; i += 1) {
        const id = String(2000 + i);
        incNextItems.push({ memberId: id, name: `Scout ${i}, Test`, isAdult: false, menuItemId: 45882, formId: 110 });
        if (i <= 68) incNextPhotos[`scout:${id}`] = `https://troopwebhost.blob.core.windows.net/t/Thumbnails/s${id}.jpg`;
      }
      const incMerged = mergeDirectorySnapshotSafely({
        prevItemsMap: incPrevItems,
        prevPhotosByKey: incPrevPhotos,
        prevPhotosByName: new Map(),
        nextItems: incNextItems,
        nextPhotosByKey: incNextPhotos,
        nextPhotosByName: {},
        rolesScraped: ['adult', 'scout'],
      });
      assert.equal(incMerged.preservedPreviousPhotos, true);
      assert.equal(incMerged.preservedPreviousIds, true);
      assert.equal(incMerged.items.length, 320);
      assert.equal(incMerged.byKey['adult:591'], 'https://troopwebhost.blob.core.windows.net/t/Thumbnails/a591.jpg');

      // Explicit stillPaginatedRoles preserves adult entries even on a small drop while updating scouts
      const pagMerged = mergeDirectorySnapshotSafely({
        prevItemsMap: incPrevItems,
        prevPhotosByKey: incPrevPhotos,
        prevPhotosByName: new Map(),
        nextItems: incNextItems.slice(0, 99).concat(incNextItems.slice(100)),
        nextPhotosByKey: incNextPhotos,
        nextPhotosByName: {},
        rolesScraped: ['adult', 'scout'],
        stillPaginatedRoles: ['adult'],
      });
      assert.equal(pagMerged.preservedPreviousPhotos, true);
      assert.equal(pagMerged.preservedPreviousIds, true);
      assert.equal(pagMerged.byKey['adult:591'], 'https://troopwebhost.blob.core.windows.net/t/Thumbnails/a591.jpg');
    } finally {
      storage.getRosterCache = origGetRosterCache;
      storage.getCache = origGetCache;
      storage.readJson = origReadJson;
      cache.memberPhotosByKey = origPhotosByKey;
      cache.memberPhotosByName = origPhotosByName;
      cache.memberPhotosTimestamp = origPhotosTs;
      cache.rosterSummary = origRosterSummary;
      cache.rosterBuffer = origRosterBuffer;
      cache.rosterTimestamp = origRosterTs;
      cache.adultTrainingMap = origTrainingMap;
      cache.adultTrainingTimestamp = origTrainingTs;
      cache.twhMemberIdMap = origMap;
      cache.twhMemberIdMapTimestamp = origIdTs;
      cache.twhMemberIdRolesLoaded.clear();
      for (const r of origRoles) cache.twhMemberIdRolesLoaded.add(r);
      cache.twhMemberIdItemsByKey.clear();
      for (const [k, v] of origItems.entries()) cache.twhMemberIdItemsByKey.set(k, v);
      await new Promise((r) => server.close(r));
    }
  });

  it('detects stale cache/roster/* components in maybeRefreshStaleRosterCaches and defaults adult training TTL to 12h (720m)', async () => {
    const {
      cache,
      DEFAULT_APP_SETTINGS,
      maybeRefreshStaleRosterCaches,
    } = await import('../server.js');

    assert.equal(DEFAULT_APP_SETTINGS.rosterCacheTtlHours, 24);
    assert.equal(DEFAULT_APP_SETTINGS.adultTrainingCacheTtlMinutes, 720);

    const prevUrl = process.env.TWH_TROOP_URL;
    const prevUser = process.env.TWH_USERNAME;
    const prevPass = process.env.TWH_PASSWORD;
    const origRosterBuffer = cache.rosterBuffer;
    const origRosterSummary = cache.rosterSummary;
    const origRosterTs = cache.rosterTimestamp;
    const origRosterTtl = cache.rosterTtlMs;
    const origTrainingMap = cache.adultTrainingMap;
    const origTrainingTs = cache.adultTrainingTimestamp;
    const origTrainingTtl = cache.adultTrainingTtlMs;
    const origPhotosByKey = cache.memberPhotosByKey;
    const origPhotosTs = cache.memberPhotosTimestamp;
    const origIdMap = cache.twhMemberIdMap;
    const origIdTs = cache.twhMemberIdMapTimestamp;
    const origRoles = new Set(cache.twhMemberIdRolesLoaded);

    try {
      process.env.TWH_TROOP_URL = 'https://example.troopwebhost.com';
      process.env.TWH_USERNAME = 'bot';
      process.env.TWH_PASSWORD = 'secret';

      const now = Date.now();
      cache.rosterBuffer = Buffer.from('Name,Adult\n"A, B",Y');
      cache.rosterSummary = { members: [], membersByName: new Map(), security: {} };
      cache.rosterTimestamp = now;
      cache.rosterTtlMs = 24 * 60 * 60 * 1000;
      cache.adultTrainingMap = new Map([['a, b', { hasAb506: true }]]);
      cache.adultTrainingTimestamp = now;
      cache.adultTrainingTtlMs = 12 * 60 * 60 * 1000;
      cache.memberPhotosByKey = new Map([['adult:1', 'https://troopwebhost.blob.core.windows.net/t/Thumbnails/1.jpg']]);
      cache.memberPhotosTimestamp = now;
      cache.twhMemberIdMap = new Map([['adult:b a', { memberId: '1' }]]);
      cache.twhMemberIdMapTimestamp = now;
      cache.twhMemberIdRolesLoaded.clear();
      cache.twhMemberIdRolesLoaded.add('adult');
      cache.twhMemberIdRolesLoaded.add('scout');

      const freshRes = await maybeRefreshStaleRosterCaches({ dryRun: true });
      assert.equal(freshRes.skipped, false);
      assert.deepEqual(freshRes.staleKeys, []);

      // Expire only adult-training (>12h) and verify only adult-training is flagged stale
      cache.adultTrainingTimestamp = now - 13 * 60 * 60 * 1000;
      const trainingOnly = await maybeRefreshStaleRosterCaches({ dryRun: true });
      assert.deepEqual(trainingOnly.staleKeys, ['adult-training']);

      // Expire roster (>24h) and member-directory (>24h) as well
      cache.rosterTimestamp = now - 25 * 60 * 60 * 1000;
      cache.memberPhotosTimestamp = now - 25 * 60 * 60 * 1000;
      const allStale = await maybeRefreshStaleRosterCaches({ dryRun: true });
      assert.deepEqual(allStale.staleKeys, ['roster', 'member-directory', 'adult-training']);
    } finally {
      if (prevUrl === undefined) delete process.env.TWH_TROOP_URL;
      else process.env.TWH_TROOP_URL = prevUrl;
      if (prevUser === undefined) delete process.env.TWH_USERNAME;
      else process.env.TWH_USERNAME = prevUser;
      if (prevPass === undefined) delete process.env.TWH_PASSWORD;
      else process.env.TWH_PASSWORD = prevPass;
      cache.rosterBuffer = origRosterBuffer;
      cache.rosterSummary = origRosterSummary;
      cache.rosterTimestamp = origRosterTs;
      cache.rosterTtlMs = origRosterTtl;
      cache.adultTrainingMap = origTrainingMap;
      cache.adultTrainingTimestamp = origTrainingTs;
      cache.adultTrainingTtlMs = origTrainingTtl;
      cache.memberPhotosByKey = origPhotosByKey;
      cache.memberPhotosTimestamp = origPhotosTs;
      cache.twhMemberIdMap = origIdMap;
      cache.twhMemberIdMapTimestamp = origIdTs;
      cache.twhMemberIdRolesLoaded.clear();
      for (const r of origRoles) cache.twhMemberIdRolesLoaded.add(r);
    }
  });

  it('does not block cache/roster/roster-bundle.json migration after hydrating from legacy cache/', async () => {
    const {
      storage,
      hydrateRosterFromStorage,
      getRosterData,
      cache,
    } = await import('../server.js');
    const crypto = await import('node:crypto');

    const origGetRosterCache = storage.getRosterCache;
    const origGetCache = storage.getCache;
    const origSetRosterCache = storage.setRosterCache;
    const origRosterSummary = cache.rosterSummary;
    const origRosterBuffer = cache.rosterBuffer;
    const origRosterTs = cache.rosterTimestamp;
    const origFetch = globalThis.fetch;

    const csv = 'Name,Adult,Cell Phone\n"Simone, Jason",Y,916-555-0100\n';
    const hash = crypto.createHash('sha256')
      .update(csv).update('\0').update('').update('\0').update('').update('\0').update('').update('\0').update('')
      .digest('hex');
    const legacyBundle = {
      cachedAt: new Date().toISOString(),
      contentHash: hash,
      rosterCsv: csv,
      crossRef52053Csv: null,
      crossRef52055Csv: null,
      userPerm45973Csv: null,
      taskRole46073Csv: null,
    };

    const writes = [];
    try {
      storage.getRosterCache = async () => null;
      storage.getCache = async (k) => (k === 'roster-bundle' ? legacyBundle : null);
      storage.setRosterCache = async (k, payload) => {
        writes.push({ key: k, payload });
        return { ok: true };
      };
      const hydrated = await hydrateRosterFromStorage();
      assert.ok(hydrated && hydrated.hydratedFromStorage);

      // Simulate source check by verifying getRosterData(true) writes via mock is not easy without TWH HTTP,
      // so assert that legacy hash was not locked by checking source behavior & cache fields directly.
      const rosterSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'twh', 'roster.js'), 'utf8');
      assert.match(rosterSrc, /let hydratedFromLegacy = false;/);
      assert.match(rosterSrc, /lastRosterBundleHash = hydratedFromLegacy\s*\?\s*null/);
      assert.equal(typeof getRosterData, 'function');
    } finally {
      storage.getRosterCache = origGetRosterCache;
      storage.getCache = origGetCache;
      storage.setRosterCache = origSetRosterCache;
      cache.rosterSummary = origRosterSummary;
      cache.rosterBuffer = origRosterBuffer;
      cache.rosterTimestamp = origRosterTs;
      globalThis.fetch = origFetch;
    }
  });

  it('preserves stored photos in persistTwhMemberIdMapToStorage() when RAM photo maps are empty', async () => {
    const {
      storage,
      persistTwhMemberIdMapToStorage,
      cache,
    } = await import('../server.js');

    const origGetRosterCache = storage.getRosterCache;
    const origSetRosterCache = storage.setRosterCache;
    const origPhotosByKey = cache.memberPhotosByKey;
    const origPhotosByName = cache.memberPhotosByName;
    const origItems = new Map(cache.twhMemberIdItemsByKey);
    const origRoles = new Set(cache.twhMemberIdRolesLoaded);
    const prevAllow = process.env.ALLOW_DIRECTORY_PERSIST_IN_TEST;

    const storedPhoto = 'https://troopwebhost.blob.core.windows.net/t/Thumbnails/keepme.jpg';
    let written = null;
    try {
      process.env.ALLOW_DIRECTORY_PERSIST_IN_TEST = 'true';
      cache.memberPhotosByKey = new Map();
      cache.memberPhotosByName = new Map();
      cache.twhMemberIdItemsByKey.clear();
      cache.twhMemberIdItemsByKey.set('adult:99', { memberId: '99', name: 'Simone, Jason', isAdult: true });
      cache.twhMemberIdRolesLoaded.clear();
      cache.twhMemberIdRolesLoaded.add('adult');

      storage.getRosterCache = async (k) => (k === 'member-directory'
        ? {
          cachedAt: new Date().toISOString(),
          roles: ['adult'],
          items: [{ memberId: '1', name: 'Old, Person', isAdult: true }],
          photos: {
            byKey: { 'adult:99': storedPhoto },
            byName: { 'adult:simone jason': storedPhoto },
          },
        }
        : null);
      storage.setRosterCache = async (k, payload) => {
        if (k === 'member-directory') written = payload;
        return { ok: true };
      };

      const persisted = await persistTwhMemberIdMapToStorage();
      assert.equal(persisted, true);
      assert.ok(written, 'expected member-directory write');
      assert.equal(written.photos.byKey['adult:99'], storedPhoto);
      assert.equal(written.photos.byName['adult:simone jason'], storedPhoto);
      assert.equal(cache.memberPhotosByKey.get('adult:99'), storedPhoto);
    } finally {
      if (prevAllow === undefined) delete process.env.ALLOW_DIRECTORY_PERSIST_IN_TEST;
      else process.env.ALLOW_DIRECTORY_PERSIST_IN_TEST = prevAllow;
      storage.getRosterCache = origGetRosterCache;
      storage.setRosterCache = origSetRosterCache;
      cache.memberPhotosByKey = origPhotosByKey;
      cache.memberPhotosByName = origPhotosByName;
      cache.twhMemberIdItemsByKey.clear();
      for (const [k, v] of origItems.entries()) cache.twhMemberIdItemsByKey.set(k, v);
      cache.twhMemberIdRolesLoaded.clear();
      for (const r of origRoles) cache.twhMemberIdRolesLoaded.add(r);
    }
  });

  it('exposes photosCount and hardMaxAgeMs in buildCachePolicyReport()', async () => {
    const { buildCachePolicyReport, ROSTER_CACHE_HARD_MAX_AGE_MS, cache } = await import('../server.js');
    const origPhotosByKey = cache.memberPhotosByKey;
    try {
      cache.memberPhotosByKey = new Map([
        ['adult:1', 'https://troopwebhost.blob.core.windows.net/t/Thumbnails/1.jpg'],
        ['scout:2', 'https://troopwebhost.blob.core.windows.net/t/Thumbnails/2.jpg'],
      ]);
      const report = buildCachePolicyReport();
      const dirEntry = report.server.find((e) => e.id === 'member_directory');
      const rosterEntry = report.server.find((e) => e.id === 'roster');
      const trainingEntry = report.server.find((e) => e.id === 'adult_training');
      assert.equal(dirEntry?.photosCount, 2);
      assert.equal(dirEntry?.hardMaxAgeMs, ROSTER_CACHE_HARD_MAX_AGE_MS);
      assert.equal(rosterEntry?.hardMaxAgeMs, ROSTER_CACHE_HARD_MAX_AGE_MS);
      assert.equal(trainingEntry?.hardMaxAgeMs, ROSTER_CACHE_HARD_MAX_AGE_MS);
    } finally {
      cache.memberPhotosByKey = origPhotosByKey;
    }
  });

  it('exposes adult vehicle and seatBelts in GET /api/roster (omitted for scouts) and renders/searches them in roster.html', async () => {
    const { app, createSignedToken, cache } = await import('../server.js');
    const origSummary = cache.rosterSummary;
    const origTs = cache.rosterTimestamp;
    const server = app.listen(0);
    await new Promise((r) => server.once('listening', r));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    try {
      cache.rosterSummary = {
        members: [
          {
            memberId: 'adult:1',
            twhMemberId: 'adult:1',
            name: 'Driver, Alex',
            displayName: 'Alex Driver',
            isAdult: true,
            vehicle: '2022 Subaru Ascent',
            seatBelts: 7,
          },
          {
            memberId: 'scout:2',
            twhMemberId: 'scout:2',
            name: 'Scout, Taylor',
            displayName: 'Taylor Scout',
            isAdult: false,
            patrol: 'Fox',
            vehicle: 'ShouldNotExpose',
            seatBelts: 5,
          },
        ],
        membersByName: new Map(),
        crossRef: { adultToScouts: new Map(), scoutToParents: new Map() },
      };
      cache.rosterTimestamp = Date.now();
      const cookie = `twh_session=${encodeURIComponent(createSignedToken({
        userId: 'alex1',
        name: 'Driver, Alex',
        authMethod: 'demo',
        capabilities: { canView: true, canDrive: true, canCoordinate: false, canAdmin: false },
      }))}`;
      const res = await fetch(`${baseUrl}/api/roster`, { headers: { Cookie: cookie } });
      assert.equal(res.status, 200);
      const data = await res.json();
      const adult = data.members.find((m) => m.isAdult);
      const scout = data.members.find((m) => !m.isAdult);
      assert.equal(adult.vehicle, '2022 Subaru Ascent');
      assert.equal(adult.seatBelts, 7);
      assert.equal(scout.vehicle, undefined);
      assert.equal(scout.seatBelts, undefined);

      const rosterHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'roster.html'), 'utf8');
      assert.ok(rosterHtml.includes('m.isAdult ? m.vehicle'));
      assert.ok(rosterHtml.includes('roster-vehicle-line'));
      assert.ok(rosterHtml.includes('Vehicle &amp; Seats'));
    } finally {
      cache.rosterSummary = origSummary;
      cache.rosterTimestamp = origTs;
      await new Promise((r) => server.close(r));
    }
  });

  it('PR #80 audit regressions: scoutMemberId alias, reassignment purge, roster sanitization, family-att driver sync, and seat-request schemaVersion 2', async () => {
    const { app, createSignedToken, cache, storage, resetAppSettingsCache, sanitizeCarpoolForViewer } = await import('../server.js');
    const origRoster = cache.rosterSummary;
    const origGetEventState = storage.getEventState;
    const origUpdateEventState = storage.updateEventState;
    const origSaveEventState = storage.saveEventState;
    const origAppendAudit = storage.appendAuditEntry;
    const origReadJson = storage.readJson;
    const origWriteJson = storage.writeJson;
    const origCarpoolEntry = cache.carpoolByEventId.get('5151');

    const eventStates = new Map();
    const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
    try {
      cache.rosterSummary = {
        members: [
          { memberId: 'adult:10', twhMemberId: 'adult:10', name: 'Alpha, Alex', displayName: 'Alex Alpha', isAdult: true, email: 'a@example.com' },
          { memberId: 'adult:20', twhMemberId: 'adult:20', name: 'Beta, Bailey', displayName: 'Bailey Beta', isAdult: true, email: 'b@example.com' },
          { memberId: 'scout:30', twhMemberId: 'scout:30', name: 'Alpha, Avery', displayName: 'Avery Alpha', isAdult: false, parentNames: 'Alex Alpha' },
        ],
        membersByName: new Map([
          ['alpha, alex', { memberId: 'adult:10', twhMemberId: 'adult:10', name: 'Alpha, Alex', displayName: 'Alex Alpha', isAdult: true }],
          ['beta, bailey', { memberId: 'adult:20', twhMemberId: 'adult:20', name: 'Beta, Bailey', displayName: 'Bailey Beta', isAdult: true }],
          ['alpha, avery', { memberId: 'scout:30', twhMemberId: 'scout:30', name: 'Alpha, Avery', displayName: 'Avery Alpha', isAdult: false, parentNames: 'Alex Alpha' }],
        ]),
        crossRef: {
          adultToScouts: new Map([['alpha alex', [{ memberId: 'scout:30', twhMemberId: 'scout:30', name: 'Alpha, Avery' }]], ['alex alpha', [{ memberId: 'scout:30', twhMemberId: 'scout:30', name: 'Alpha, Avery' }]]]),
          scoutToParents: new Map([['alpha avery', [{ memberId: 'adult:10', twhMemberId: 'adult:10', name: 'Alpha, Alex' }]], ['avery alpha', [{ memberId: 'adult:10', twhMemberId: 'adult:10', name: 'Alpha, Alex' }]]]),
        },
      };
      storage.readJson = async (p) => (p === 'config/app-settings.json' ? { twhCommentWritebackEnabled: false, twhCommentImportEnabled: true } : null);
      storage.writeJson = async () => ({ ok: true });
      storage.appendAuditEntry = async () => ({ ok: true });
      storage.getEventState = async (evId) => clone(eventStates.get(String(evId)) || { eventId: String(evId), drivers: {} });
      storage.saveEventState = async (evId, st) => { eventStates.set(String(evId), clone(st)); return { ok: true }; };
      storage.updateEventState = async (evId, fn) => {
        const cur = clone(eventStates.get(String(evId)) || { eventId: String(evId), drivers: {} });
        const next = await fn(cur);
        if (next !== undefined) eventStates.set(String(evId), clone(next));
        return { ok: true, value: next };
      };
      resetAppSettingsCache();

      eventStates.set('5151', {
        eventId: '5151',
        drivers: {
          'adult:10': {
            schemaVersion: 2,
            source: 'app',
            driverId: 'adult:10',
            twhMemberId: 'adult:10',
            driverName: 'Alpha, Alex',
            attending: 'Y',
            drivingToFrom: 'To and From',
            passengerSeats: 3,
            toSeats: 3,
            fromSeats: 3,
            toRiderIds: ['scout:30'],
            fromRiderIds: ['scout:30'],
            toRiders: ['Alpha, Avery'],
            fromRiders: ['Alpha, Avery'],
          },
        },
      });
      cache.carpoolByEventId.set('5151', {
        timestamp: Date.now(),
        hasTraining: true,
        hasDetails: true,
        data: {
          eventId: '5151',
          meta: { id: '5151', title: 'Audit Camp', start: '12/31/2099 8:00 AM', end: '01/02/2100 12:00 PM' },
          drivers: [
            {
              memberId: 'adult:10', twhMemberId: 'adult:10', name: 'Alpha, Alex', attending: 'Y',
              drivingToFrom: 'To and From', seats: 4, passengerSeats: 3, toSeats: 3, fromSeats: 3,
              claimedScoutsTo: [{ memberId: 'scout:30', twhMemberId: 'scout:30', name: 'Alpha, Avery' }],
              claimedScoutsFrom: [{ memberId: 'scout:30', twhMemberId: 'scout:30', name: 'Alpha, Avery' }],
              claimedRidersTo: [{ memberId: 'scout:30', twhMemberId: 'scout:30', name: 'Alpha, Avery' }],
              claimedRidersFrom: [{ memberId: 'scout:30', twhMemberId: 'scout:30', name: 'Alpha, Avery' }],
            },
          ],
          adults: [],
          scouts: [{ memberId: 'scout:30', twhMemberId: 'scout:30', name: 'Alpha, Avery', attending: 'Y' }],
          roster: [{ memberId: 'adult:10', isAdult: true, name: 'Alpha, Alex', sytStatus: 'Current', stateTraining: 'Current', photoThumbUrl: 'https://troopwebhost.blob.core.windows.net/t/1.jpg' }],
        },
      });

      const driverCookie = `twh_session=${encodeURIComponent(createSignedToken({
        userId: 'alex', name: 'Alpha, Alex', isAdult: true, twhMemberId: 'adult:10', memberId: 'adult:10',
        relatedScouts: [{ twhMemberId: 'scout:30', name: 'Alpha, Avery' }],
        authMethod: 'demo', capabilities: { canView: true, canDrive: true, canCoordinate: false, canAdmin: false },
      }))}`;
      const coordCookie = `twh_session=${encodeURIComponent(createSignedToken({
        userId: 'coord', name: 'Coord, Sam', twhMemberId: 'adult:99', memberId: 'adult:99',
        authMethod: 'demo', capabilities: { canView: true, canDrive: true, canCoordinate: true, canAdmin: false },
      }))}`;

      const server = app.listen(0);
      await new Promise((r) => server.once('listening', r));
      const baseUrl = `http://127.0.0.1:${server.address().port}`;
      try {
        // 1. POST /scout-travel accepts scoutMemberId alias (Driver Wizard) & bumps revision
        const revBefore = cache.eventRevisionByEventId.get('5151') || 0;
        const tpRes = await fetch(`${baseUrl}/api/events/5151/scout-travel`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: driverCookie },
          body: JSON.stringify({ scoutMemberId: 'scout:30', toPlan: 'needs_ride', fromPlan: 'own_ride' }),
        });
        assert.equal(tpRes.status, 200);
        assert.equal(eventStates.get('5151').scoutTravel['scout:30'].fromPlan, 'own_ride');
        assert.ok((cache.eventRevisionByEventId.get('5151') || 0) > revBefore, 'scout-travel must bump eventRevisionByEventId');

        // 2. PUT /drivers/:id with confirmReassignment: true purges reassigned scout from previous driver's sidecar (TO only)
        const moveRes = await fetch(`${baseUrl}/api/events/5151/drivers/adult:20`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Cookie: coordCookie },
          body: JSON.stringify({
            attending: 'Y',
            drivingToFrom: 'To Only',
            toSeats: 3,
            fromSeats: 0,
            toRiderIds: ['scout:30'],
            fromRiderIds: [],
            confirmReassignment: true,
          }),
        });
        assert.equal(moveRes.status, 200);
        const alphaAfter = eventStates.get('5151').drivers['adult:10'];
        const betaAfter = eventStates.get('5151').drivers['adult:20'];
        assert.deepEqual(alphaAfter.toRiderIds, [], 'reassigned scout must be removed from previous driver TO leg');
        assert.deepEqual(alphaAfter.fromRiderIds, ['scout:30'], 'previous driver FROM leg must stay intact');
        assert.deepEqual(betaAfter.toRiderIds, ['scout:30']);

        // 3. sanitizeCarpoolForViewer strips group compliance from carpool.roster for non-coordinators
        const rawRoster = [{ memberId: 'adult:10', isAdult: true, name: 'Alpha, Alex', sytStatus: 'Current', stateTraining: 'Current', photoThumbUrl: 'https://troopwebhost.blob.core.windows.net/t/1.jpg' }];
        const viewerSan = sanitizeCarpoolForViewer({ roster: rawRoster, drivers: [], adults: [], scouts: [] }, {
          name: 'Other, Viewer', capabilities: { canView: true, canDrive: true, canCoordinate: false, canAdmin: false },
        });
        assert.equal(viewerSan.roster[0].sytStatus, undefined);
        assert.equal(viewerSan.roster[0].stateTraining, undefined);
        assert.equal(viewerSan.roster[0].photoThumbUrl, 'https://troopwebhost.blob.core.windows.net/t/1.jpg');
        const coordSan = sanitizeCarpoolForViewer({ roster: rawRoster, drivers: [], adults: [], scouts: [] }, {
          name: 'Coord, Sam', capabilities: { canView: true, canDrive: true, canCoordinate: true, canAdmin: false },
        });
        assert.equal(coordSan.roster[0].sytStatus, 'Current');
        assert.equal(coordSan.roster[0].stateTraining, 'Current');
      } finally {
        await new Promise((r) => server.close(r));
      }
    } finally {
      cache.rosterSummary = origRoster;
      storage.getEventState = origGetEventState;
      storage.updateEventState = origUpdateEventState;
      storage.saveEventState = origSaveEventState;
      storage.appendAuditEntry = origAppendAudit;
      storage.readJson = origReadJson;
      storage.writeJson = origWriteJson;
      if (origCarpoolEntry) cache.carpoolByEventId.set('5151', origCarpoolEntry);
      else cache.carpoolByEventId.delete('5151');
      resetAppSettingsCache();
    }
  });

  it('persists and hydrates cache/event-details.json with content-hash gating, 15m SWR / 14d hard cap, cache report, and Next-Outing prewarm guard', async () => {
    const {
      cache,
      storage,
      EVENT_DETAILS_HARD_MAX_AGE_MS,
      computeEventDetailsHash,
      hydrateEventDetailsCache,
      persistEventDetailsCache,
      resetEventDetailsCacheState,
      fetchEventTwhDetails,
      buildCachePolicyReport,
      maybePrewarmNextCarpoolOuting,
    } = await import('../server.js');

    const prevMap = new Map(cache.eventDetailsByEventId);
    const prevCarpool9901 = cache.carpoolByEventId.get('9901');
    const origGetCache = storage.getCache;
    const origSetCache = storage.setCache;
    const memCache = new Map();
    let setCacheCalls = 0;

    try {
      storage.getCache = async (k) => (memCache.has(k) ? JSON.parse(JSON.stringify(memCache.get(k))) : null);
      storage.setCache = async (k, v) => {
        setCacheCalls += 1;
        memCache.set(k, JSON.parse(JSON.stringify(v)));
      };

      cache.eventDetailsByEventId.clear();
      resetEventDetailsCacheState();

      const now = Date.now();
      const freshDetails = { eventId: '9901', title: 'Yosemite Trip', signupDeadline: '05/01/2027' };
      const staleDetails = { eventId: '9902', title: 'Coast Hike', signupDeadline: '06/01/2027' };
      const expiredDetails = { eventId: '9903', title: 'Ancient Outing', signupDeadline: '01/01/2025' };

      cache.eventDetailsByEventId.set('9901', {
        data: freshDetails,
        ts: now - 60_000,
        checkedAt: now - 60_000,
        contentHash: computeEventDetailsHash(freshDetails),
      });
      cache.eventDetailsByEventId.set('9902', {
        data: staleDetails,
        ts: now - (2 * 60 * 60 * 1000), // 2h old -> SWR window (15m..14d)
        checkedAt: now - (2 * 60 * 60 * 1000),
        contentHash: computeEventDetailsHash(staleDetails),
      });
      cache.eventDetailsByEventId.set('9903', {
        data: expiredDetails,
        ts: now - EVENT_DETAILS_HARD_MAX_AGE_MS - 60_000, // >14d hard-expired
        checkedAt: now - EVENT_DETAILS_HARD_MAX_AGE_MS - 60_000,
        contentHash: computeEventDetailsHash(expiredDetails),
      });

      // 1. Persist writes non-expired entries once and skips unchanged re-writes (content-hash gated)
      const firstWrite = await persistEventDetailsCache();
      assert.equal(firstWrite.written, true);
      assert.equal(firstWrite.count, 2, 'Hard-expired >14d entry must be pruned before persisting');
      assert.equal(setCacheCalls, 1);
      const savedDoc = memCache.get('event-details');
      assert.ok(savedDoc?.events?.['9901'] && savedDoc?.events?.['9902'] && !savedDoc?.events?.['9903']);

      const secondWrite = await persistEventDetailsCache();
      assert.equal(secondWrite.written, false);
      assert.equal(secondWrite.skippedUnchanged, true);
      assert.equal(setCacheCalls, 1, 'Unchanged event-details hash must not trigger another GitHub write');

      // 2. Cold hydration restores both entries from storage into RAM
      cache.eventDetailsByEventId.clear();
      resetEventDetailsCacheState();
      const hydratedCount = await hydrateEventDetailsCache();
      assert.equal(hydratedCount, 2);
      assert.equal(cache.eventDetailsByEventId.get('9901')?.data?.title, 'Yosemite Trip');
      assert.equal(cache.eventDetailsByEventId.get('9902')?.data?.title, 'Coast Hike');

      // 3. Fresh (<15m) and SWR (15m..14d) hits both return cached immediately without blocking on TWH
      const hitFresh = await fetchEventTwhDetails({ eventId: '9901', allowBackgroundRevalidate: false });
      assert.equal(hitFresh.signupDeadline, '05/01/2027');
      const hitSwr = await fetchEventTwhDetails({ eventId: '9902', allowBackgroundRevalidate: false });
      assert.equal(hitSwr.signupDeadline, '06/01/2027');

      // 4. buildCachePolicyReport reports count, cachedAt, and 14d hardMaxAgeMs for event_details
      const report = buildCachePolicyReport();
      const evEntry = report.server.find((e) => e.id === 'event_details');
      assert.ok(evEntry, 'event_details entry must exist in cachePolicyReport');
      assert.equal(evEntry.count, 2);
      assert.ok(evEntry.cachedAt, 'event_details report should include cachedAt ISO timestamp');
      assert.equal(evEntry.hardMaxAgeMs, EVENT_DETAILS_HARD_MAX_AGE_MS);

      // 5. maybePrewarmNextCarpoolOuting stays disabled in tests by default and skips already-warm outings
      assert.equal(maybePrewarmNextCarpoolOuting([{ id: '9901', isCarpoolCandidate: true }]), false);
      cache.carpoolByEventId.set('9901', {
        data: { drivers: [] },
        timestamp: Date.now(),
        hasDetails: true,
        hasTraining: true,
      });
      assert.equal(
        maybePrewarmNextCarpoolOuting([{ id: '9901', isCarpoolCandidate: true }], { allowInTests: true }),
        false,
        'Already-warm event with details must not re-trigger prewarm',
      );

      // 6. Cold partial persist merges with existing stored cache/event-details.json instead of clobbering it
      cache.eventDetailsByEventId.clear();
      resetEventDetailsCacheState();
      const extraDetails = { eventId: '9904', title: 'Desert Camp', signupDeadline: '07/01/2027' };
      cache.eventDetailsByEventId.set('9904', {
        data: extraDetails,
        ts: now,
        checkedAt: now,
        contentHash: computeEventDetailsHash(extraDetails),
      });
      const mergedWrite = await persistEventDetailsCache();
      assert.equal(mergedWrite.written, true);
      assert.equal(mergedWrite.count, 3, 'Cold partial write must merge with existing persisted events');
      const mergedDoc = memCache.get('event-details');
      assert.ok(mergedDoc?.events?.['9901'] && mergedDoc?.events?.['9902'] && mergedDoc?.events?.['9904']);
    } finally {
      storage.getCache = origGetCache;
      storage.setCache = origSetCache;
      cache.eventDetailsByEventId.clear();
      for (const [k, v] of prevMap.entries()) cache.eventDetailsByEventId.set(k, v);
      if (prevCarpool9901) cache.carpoolByEventId.set('9901', prevCarpool9901);
      else cache.carpoolByEventId.delete('9901');
      resetEventDetailsCacheState();
    }
  });

  it('decouples Next-Outing pre-warm into parallel lite CSV + details warm followed by in-place upgrade with dedupe and error cleanup', async () => {
    const {
      cache,
      maybePrewarmNextCarpoolOuting,
    } = await import('../server.js');

    const prevUrl = process.env.TWH_TROOP_URL;
    const prevUser = process.env.TWH_USERNAME;
    const prevPass = process.env.TWH_PASSWORD;
    const prev9905 = cache.carpoolByEventId.get('9905');
    const prev9906 = cache.carpoolByEventId.get('9906');

    const makeDeferred = () => {
      let resolve;
      let reject;
      const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
      return { promise, resolve, reject };
    };
    const flushMicrotasks = async (ticks = 5) => {
      for (let i = 0; i < ticks; i += 1) await Promise.resolve();
    };

    try {
      process.env.TWH_TROOP_URL = 'https://www.troopwebhost.org/Troop000/Index.htm';
      process.env.TWH_USERNAME = 'test-user';
      process.env.TWH_PASSWORD = 'test-password';
      cache.carpoolByEventId.delete('9905');
      cache.carpoolByEventId.delete('9906');

      const carpoolCalls = [];
      const detailsCalls = [];
      const stage1Def = makeDeferred();
      const detailsDef = makeDeferred();
      const stage2Def = makeDeferred();

      const fetchCarpoolFn = (opts) => {
        carpoolCalls.push(opts);
        if (carpoolCalls.length === 1) return stage1Def.promise;
        return stage2Def.promise;
      };
      const fetchDetailsFn = (opts) => {
        detailsCalls.push(opts);
        return detailsDef.promise;
      };

      const started = maybePrewarmNextCarpoolOuting(
        [{ id: '9905', title: 'Sierra Hike', isCarpoolCandidate: true }],
        {
          canSeeGroupComp: true,
          allowInTests: true,
          fetchCarpoolFn,
          fetchDetailsFn,
        },
      );
      assert.equal(started, true);
      await flushMicrotasks();

      // Stage 1 (lite CSV) and details warm start immediately in parallel
      assert.equal(carpoolCalls.length, 1);
      assert.deepEqual(carpoolCalls[0], {
        eventId: '9905',
        forceRefresh: false,
        skipTraining: true,
        includeDetails: false,
      });
      assert.equal(detailsCalls.length, 1);
      assert.deepEqual(detailsCalls[0], {
        eventId: '9905',
        forceRefresh: false,
        eventTitle: 'Sierra Hike',
      });

      // Duplicate in-flight call is single-flight deduped
      const duplicateStarted = maybePrewarmNextCarpoolOuting(
        [{ id: '9905', title: 'Sierra Hike', isCarpoolCandidate: true }],
        {
          canSeeGroupComp: true,
          allowInTests: true,
          fetchCarpoolFn,
          fetchDetailsFn,
        },
      );
      assert.equal(duplicateStarted, false);
      assert.equal(carpoolCalls.length, 1);

      // Resolving Stage 1 alone does NOT start Stage 2 while details are still in flight
      stage1Def.resolve({});
      await flushMicrotasks();
      assert.equal(carpoolCalls.length, 1);

      // Once details resolve, Stage 2 runs the full in-place upgrade
      detailsDef.resolve({ eventId: '9905', title: 'Sierra Hike' });
      await flushMicrotasks();
      assert.equal(carpoolCalls.length, 2);
      assert.deepEqual(carpoolCalls[1], {
        eventId: '9905',
        forceRefresh: false,
        skipTraining: false,
        includeDetails: true,
      });

      stage2Def.resolve({});
      await flushMicrotasks();

      // Error cleanup: if Stage 1 rejects, Stage 2 is NOT called and in-flight key is cleared
      const errCalls = [];
      let shouldFail = true;
      const errCarpoolFn = (opts) => {
        errCalls.push(opts);
        if (shouldFail) return Promise.reject(new Error('transient csv failure'));
        return Promise.resolve({});
      };
      const errDetailsFn = () => {
        throw new Error('sync details boom');
      };

      const errStarted = maybePrewarmNextCarpoolOuting(
        [{ id: '9906', title: 'Coastal Camp', isCarpoolCandidate: true }],
        {
          canSeeGroupComp: false,
          allowInTests: true,
          fetchCarpoolFn: errCarpoolFn,
          fetchDetailsFn: errDetailsFn,
        },
      );
      assert.equal(errStarted, true);
      await flushMicrotasks(10);
      assert.equal(errCalls.length, 1, 'Stage 2 must not run when Stage 1 rejects');

      shouldFail = false;
      const retried = maybePrewarmNextCarpoolOuting(
        [{ id: '9906', title: 'Coastal Camp', isCarpoolCandidate: true }],
        {
          canSeeGroupComp: false,
          allowInTests: true,
          fetchCarpoolFn: errCarpoolFn,
          fetchDetailsFn: () => Promise.resolve(null),
        },
      );
      assert.equal(retried, true, 'In-flight guard must clear in finally after Stage 1 failure');
      await flushMicrotasks(10);
      assert.equal(errCalls.length, 3, 'Retry should run Stage 1 (lite) then Stage 2 (upgrade)');
      assert.deepEqual(errCalls[1], {
        eventId: '9906',
        forceRefresh: false,
        skipTraining: true,
        includeDetails: false,
      });
      assert.deepEqual(errCalls[2], {
        eventId: '9906',
        forceRefresh: false,
        skipTraining: true,
        includeDetails: true,
      });
    } finally {
      if (prevUrl === undefined) delete process.env.TWH_TROOP_URL; else process.env.TWH_TROOP_URL = prevUrl;
      if (prevUser === undefined) delete process.env.TWH_USERNAME; else process.env.TWH_USERNAME = prevUser;
      if (prevPass === undefined) delete process.env.TWH_PASSWORD; else process.env.TWH_PASSWORD = prevPass;
      if (prev9905) cache.carpoolByEventId.set('9905', prev9905); else cache.carpoolByEventId.delete('9905');
      if (prev9906) cache.carpoolByEventId.set('9906', prev9906); else cache.carpoolByEventId.delete('9906');
    }
  });
});
