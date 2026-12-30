import './helpers/isolate-env.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { app, createSignedToken } from '../server.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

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
      assert.equal(completeJson.redirectTo, '/admin?tab=settings&welcome=1');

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
      // 1. Auth config advertises email + twh (phone login retired, no hasBootstrapAdmin)
      const cfgRes = await fetch(`${baseUrl}/api/auth/config`);
      assert.equal(cfgRes.status, 200);
      const cfgJson = await cfgRes.json();
      assert.equal(cfgJson.enableEmailLogin, true);
      assert.equal(cfgJson.enablePhoneLogin, undefined);
      assert.equal(cfgJson.hasBootstrapAdmin, undefined);

      const phoneRetired = await fetch(`${baseUrl}/api/auth/login/phone/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: '925-555-1001' }),
      });
      assert.equal(phoneRetired.status, 404);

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
      assert.equal(sentEmails[0].threadKey, 'otp');
      const startOtpCookie = (startSingle.headers.getSetCookie ? startSingle.headers.getSetCookie() : [startSingle.headers.get('set-cookie')])
        .filter(Boolean)
        .map((c) => c.split(';')[0])
        .join('; ');
      assert.ok(startOtpCookie.includes('twh_email_otp='), 'OTP start must set signed HttpOnly twh_email_otp backup cookie');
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
      assert.ok(!JSON.stringify(secretPostJson).includes('super-secret-smtp-value-9999'));
      assert.ok(!JSON.stringify(auditLogs).includes('super-secret-smtp-value-9999'), 'Audit logs must never include plaintext secrets');
      const secAudit = auditLogs.find((a) => a.action === 'app_secrets_update');
      assert.ok(secAudit && secAudit.updatedSecrets.includes('smtpPass'));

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

  it('serves owl emoji favicon, PWA manifest, and icons without auth redirects or setup gate blocking', async () => {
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
      cachedAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(),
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

  it('does not permanently cache an empty vault on transient read failure or null and recovers without forceRefresh', async () => {
    const {
      generateMasterKey,
      encryptSecret,
      createSecretsVault,
    } = await import('../secrets-vault.js');

    const masterKey = generateMasterKey();
    const validVaultDoc = {
      version: 1,
      secrets: {
        twhPassword: encryptSecret('twh-secret-password-2026', masterKey),
      },
      updatedAt: '2026-12-06T07:54:33.033Z',
    };

    let callCount = 0;
    const flakyStorage = {
      async readJson() {
        callCount += 1;
        if (callCount === 1) throw new Error('Simulated transient GitHub 502');
        if (callCount === 2) return null;
        return validVaultDoc;
      },
      async writeJson() {
        return { ok: true };
      },
    };

    const vault = createSecretsVault(flakyStorage, { APP_SECRETS_MASTER_KEY: masterKey });

    // Call 1: transient error -> returns empty without caching empty doc
    const attempt1 = await vault.getAllDecryptedSecrets();
    assert.deepEqual(attempt1.secrets, {});
    assert.equal(callCount, 1);

    // Call 2: null response -> returns empty without caching empty doc
    const attempt2 = await vault.getAllDecryptedSecrets();
    assert.deepEqual(attempt2.secrets, {});
    assert.equal(callCount, 2);

    // Call 3: vault now succeeds without forceRefresh
    const attempt3 = await vault.getAllDecryptedSecrets();
    assert.equal(attempt3.secrets.twhPassword, 'twh-secret-password-2026');
    assert.deepEqual(attempt3.decryptErrors, []);
    assert.equal(callCount, 3);

    // Call 4: valid vault IS cached
    const attempt4 = await vault.getAllDecryptedSecrets();
    assert.equal(attempt4.secrets.twhPassword, 'twh-secret-password-2026');
    assert.equal(callCount, 3);
  });

  it('retries transient GitHub 502/503 GET errors before succeeding', async () => {
    const { createStorage } = await import('../storage.js');

    let attempts = 0;
    const payload = JSON.stringify({ hello: 'world' });
    const fakeFetch = async () => {
      attempts += 1;
      if (attempts === 1) {
        return { ok: false, status: 502, async text() { return 'Bad Gateway'; } };
      }
      if (attempts === 2) {
        return { ok: false, status: 503, async text() { return 'Service Unavailable'; } };
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => '"etag-1"' },
        async json() {
          return {
            sha: 'abc123',
            content: Buffer.from(payload, 'utf8').toString('base64'),
          };
        },
      };
    };

    const ghStore = createStorage({
      dataDir: '',
      githubRepo: 'org/repo',
      githubToken: 'fake-token',
      githubRetryDelayMs: 0,
      fetchImpl: fakeFetch,
    });

    const data = await ghStore.readJson('config/secrets.enc.json');
    assert.deepEqual(data, { hello: 'world' });
    assert.equal(attempts, 3);
  });

  it('caches GitHub listEventStateIds and invalidates on saveEventState, with 5-min default TTL on config/*', async () => {
    const { createStorage } = await import('../storage.js');

    let dirCalls = 0;
    let configCalls = 0;
    let eventCalls = 0;
    const fakeFetch = async (url, opts = {}) => {
      const method = (opts.method || 'GET').toUpperCase();
      const u = String(url);
      if (method === 'GET' && u.includes('/contents/events?')) {
        dirCalls += 1;
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          async json() {
            return [{ type: 'file', path: 'events/event-1980-state.json', name: 'event-1980-state.json', sha: 's1', size: 12 }];
          },
        };
      }
      if (method === 'PUT' && u.includes('/contents/events/event-1980-state.json')) {
        return { ok: true, status: 200, headers: { get: () => null }, async json() { return { content: { sha: 's2' } }; } };
      }
      if (method === 'GET' && u.includes('/contents/events/event-1980-state.json')) {
        eventCalls += 1;
        return {
          ok: true,
          status: 200,
          headers: { get: () => '"ev-1"' },
          async json() { return { sha: 's1', content: Buffer.from('{"eventId":"1980"}', 'utf8').toString('base64') }; },
        };
      }
      if (method === 'GET' && u.includes('/contents/config/app-settings.json')) {
        configCalls += 1;
        return {
          ok: true,
          status: 200,
          headers: { get: () => '"cfg-1"' },
          async json() { return { sha: 'c1', content: Buffer.from('{"ok":true}', 'utf8').toString('base64') }; },
        };
      }
      return { ok: false, status: 404, headers: { get: () => null }, async text() { return ''; } };
    };

    const st = createStorage({
      dataDir: '',
      githubRepo: 'org/repo',
      githubToken: 'fake-token',
      githubCacheTtlMs: 25,
      githubSlowCacheTtlMs: 5 * 60 * 1000,
      githubDirCacheTtlMs: 60 * 1000,
      fetchImpl: fakeFetch,
    });

    const ids1 = await st.listEventStateIds();
    const ids2 = await st.listEventStateIds();
    assert.deepEqual(Array.from(ids1), ['1980']);
    assert.deepEqual(Array.from(ids2), ['1980']);
    assert.equal(dirCalls, 1, 'Second listEventStateIds call must hit dir cache');

    await st.readJson('config/app-settings.json');
    await st.readJson('events/event-1980-state.json');
    assert.equal(configCalls, 1);
    assert.equal(eventCalls, 1);

    await new Promise((r) => setTimeout(r, 40));
    await st.readJson('config/app-settings.json');
    await st.readJson('events/event-1980-state.json');
    assert.equal(configCalls, 1, 'config/* must stay cached under 5-min slow TTL');
    assert.equal(eventCalls, 2, 'events/* must revalidate after short TTL');

    await st.saveEventState('1980', { drivers: {} });
    await st.listEventStateIds();
    assert.equal(dirCalls, 2, 'saveEventState must invalidate dir cache');
  });

  it('loads canonical config/cache-policy.json & config/security-policy.json and exposes live reports in GET /api/admin/overview', async () => {
    const {
      CACHE_POLICY,
      SECURITY_POLICY,
      evaluateCapabilitiesFromPolicy,
      buildSecurityPolicyReport,
    } = await import('../src/config/policies.js');
    const { app, storage, cache, createSignedToken } = await import('../server.js');

    assert.equal(CACHE_POLICY.browser.nonEditMaxAgeMs, 2 * 24 * 60 * 60 * 1000);
    assert.equal(CACHE_POLICY.browser.rosterMaxAgeMs, 14 * 24 * 60 * 60 * 1000);
    assert.equal(CACHE_POLICY.server.carpoolTtlMs, 3 * 60 * 1000);
    assert.ok(CACHE_POLICY.browser.pages.some((p) => p.id === 'carpool'));
    assert.ok(CACHE_POLICY.server.entries.some((e) => e.id === 'planned_participation'));

    assert.equal(SECURITY_POLICY.sources.userPermissionsMenuItemId, 45973);
    assert.equal(SECURITY_POLICY.sources.taskRoleMenuItemId, 46073);
    const mockSec = {
      rolesByTask: new Map([
        ['maintain events', new Set(['Event Planner'])],
        ['sign myself up for events', new Set(['Adult'])],
      ]),
      tasksByRole: new Map([
        ['event planner', new Set(['Maintain Events'])],
        ['adult', new Set(['Sign Myself Up For Events'])],
      ]),
      usersByUserId: new Map([
        ['adm1', { userId: 'adm1', name: 'Admin, One', isAdult: true, roles: ['Site Administrator', 'Adult'] }],
        ['crd1', { userId: 'crd1', name: 'Coord, One', isAdult: true, roles: ['Event Planner', 'Adult'] }],
        ['sct1', { userId: 'sct1', name: 'Scout, One', isAdult: false, roles: ['Scout'] }],
      ]),
      usersByName: new Map(),
      usersByRoleName: new Map(),
    };
    assert.deepEqual(
      evaluateCapabilitiesFromPolicy(mockSec.usersByUserId.get('adm1'), mockSec),
      { canView: true, canDrive: true, canCoordinate: false, canAdmin: true },
    );
    assert.deepEqual(
      evaluateCapabilitiesFromPolicy(mockSec.usersByUserId.get('crd1'), mockSec),
      { canView: true, canDrive: true, canCoordinate: true, canAdmin: false },
    );
    assert.deepEqual(
      evaluateCapabilitiesFromPolicy(mockSec.usersByUserId.get('sct1'), mockSec),
      { canView: true, canDrive: false, canCoordinate: false, canAdmin: false },
    );

    const secReport = buildSecurityPolicyReport(mockSec, { members: [{}, {}, {}] });
    assert.equal(secReport.totalTwhAccounts, 3);
    assert.equal(secReport.capabilities.length, 4);
    assert.ok(secReport.twhRoles.some((r) => r.role === 'Event Planner' && r.grantedCapabilities.includes('canCoordinate')));

    const prevSummary = cache.rosterSummary;
    const origListFiles = storage.listFiles;
    const origReadJson = storage.readJson;
    cache.rosterSummary = { members: [{ name: 'Coord, One', isAdult: true }], membersByName: new Map(), security: mockSec };
    storage.listFiles = async () => [];
    storage.readJson = async () => null;

    const server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    try {
      const coordCookie = `twh_session=${encodeURIComponent(createSignedToken({
        userId: 'crd1',
        name: 'Coord, One',
        authMethod: 'demo',
        capabilities: { canView: true, canDrive: true, canCoordinate: true, canAdmin: false },
      }))}`;
      const res = await fetch(`${baseUrl}/api/admin/overview`, { headers: { Cookie: coordCookie } });
      assert.equal(res.status, 200);
      const ov = await res.json();
      assert.equal(ov.cachePolicyReport.configFile, 'config/cache-policy.json');
      assert.ok(ov.cachePolicyReport.browser.pages.length >= 9);
      assert.ok(ov.cachePolicyReport.server.length >= 10);
      assert.equal(ov.securityPolicyReport.configFile, 'config/security-policy.json');
      assert.equal(ov.securityPolicyReport.capabilities.length, 4);
      assert.ok(ov.securityPolicyReport.twhRoles.some((r) => r.role === 'Site Administrator'));
    } finally {
      cache.rosterSummary = prevSummary;
      storage.listFiles = origListFiles;
      storage.readJson = origReadJson;
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('persists and reads roster mock-CDN cache files under cache/roster/<key>.json', async () => {
    const { createStorage } = await import('../storage.js');
    const mem = createStorage({ dataDir: '', githubRepo: '', githubToken: '' });
    await mem.setRosterCache('member-directory', { cachedAt: '2026-12-28T00:00:00.000Z', items: [{ memberId: '1' }] });
    const readBack = await mem.getRosterCache('member-directory');
    assert.deepEqual(readBack, { cachedAt: '2026-12-28T00:00:00.000Z', items: [{ memberId: '1' }] });
    const directRead = await mem.readJson('cache/roster/member-directory.json');
    assert.deepEqual(directRead, readBack);
    assert.equal(await mem.getCache('member-directory'), null);
  });

  it('invalidates nested GitHub directory caches (e.g. cache/roster) on setRosterCache', async () => {
    const { createStorage } = await import('../storage.js');
    const calls = [];
    let rosterDirItems = [];
    const fakeFetch = async (url, opts = {}) => {
      const u = String(url);
      const method = String(opts.method || 'GET').toUpperCase();
      calls.push(`${method} ${u}`);
      if (method === 'GET' && u.includes('/contents/cache/roster?')) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          json: async () => rosterDirItems,
        };
      }
      if (method === 'GET' && u.includes('/contents/cache?')) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          json: async () => [],
        };
      }
      if (method === 'GET' && u.includes('/contents/cache/roster/roster-bundle.json?')) {
        return { ok: false, status: 404, headers: { get: () => null }, text: async () => '' };
      }
      if (method === 'PUT' && u.includes('/contents/cache/roster/roster-bundle.json')) {
        rosterDirItems = [{
          type: 'file',
          name: 'roster-bundle.json',
          path: 'cache/roster/roster-bundle.json',
          sha: 'sha_bundle_1',
          size: 42,
        }];
        return {
          ok: true,
          status: 201,
          headers: { get: () => null },
          json: async () => ({ content: { sha: 'sha_bundle_1' } }),
        };
      }
      return { ok: false, status: 404, headers: { get: () => null }, text: async () => '' };
    };

    const gh = createStorage({
      dataDir: '',
      githubRepo: 'org/repo',
      githubToken: 'tok',
      githubDirCacheTtlMs: 60_000,
      fetchImpl: fakeFetch,
    });

    const before = await gh.listFiles('cache/roster');
    assert.equal(before.length, 0);

    await gh.setRosterCache('roster-bundle', { cachedAt: new Date().toISOString(), rosterCsv: 'a,b' });

    const after = await gh.listFiles('cache/roster');
    assert.equal(after.length, 1);
    assert.equal(after[0].path, 'cache/roster/roster-bundle.json');
  });

  it('storage.deleteFile removes files cleanly across memory and GitHub modes', async () => {
    const { createStorage } = await import('../storage.js');
    const mem = createStorage({ dataDir: '', githubRepo: '', githubToken: '' });
    await mem.writeText('logs/diagnostics-2026-01-01.jsonl', '{"level":"warn"}\n');
    assert.equal((await mem.listFiles('logs')).length, 1);
    const delMem = await mem.deleteFile('logs/diagnostics-2026-01-01.jsonl');
    assert.equal(delMem.ok, true);
    assert.equal((await mem.listFiles('logs')).length, 0);

    const calls = [];
    const gh = createStorage({
      dataDir: '',
      githubRepo: 'org/repo',
      githubToken: 'tok',
      fetchImpl: async (url, opts = {}) => {
        const method = String(opts.method || 'GET').toUpperCase();
        calls.push({ method, url });
        if (method === 'GET' && url.includes('diagnostics-2026-01-01.jsonl')) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            json: async () => ({
              sha: 'sha_old_log',
              content: Buffer.from('{"level":"warn"}\n').toString('base64'),
            }),
          };
        }
        if (method === 'DELETE' && url.includes('diagnostics-2026-01-01.jsonl')) {
          const body = JSON.parse(opts.body);
          assert.equal(body.sha, 'sha_old_log');
          return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({}) };
        }
        return { ok: false, status: 404, headers: { get: () => null }, text: async () => '' };
      },
    });
    const delGh = await gh.deleteFile('logs/diagnostics-2026-01-01.jsonl');
    assert.equal(delGh.ok, true);
    assert.equal(delGh.deleted, true);
    assert.ok(calls.some((c) => c.method === 'DELETE'));
  });

  it('storage.squashGithubHistory creates a parentless root commit with identical treeSha and skips single-commit repos', async () => {
    const { createStorage } = await import('../storage.js');
    const requests = [];
    let parents = [{ sha: 'parent_1' }];
    const gh = createStorage({
      dataDir: '',
      githubRepo: 'org/data-repo',
      githubToken: 'tok',
      githubBranch: 'main',
      fetchImpl: async (url, opts = {}) => {
        const method = String(opts.method || 'GET').toUpperCase();
        requests.push({ method, url, body: opts.body ? JSON.parse(opts.body) : null });
        if (method === 'GET' && url.endsWith('/git/ref/heads/main')) {
          return { ok: true, status: 200, json: async () => ({ object: { sha: 'head_old' } }) };
        }
        if (method === 'GET' && url.endsWith('/git/commits/head_old')) {
          return { ok: true, status: 200, json: async () => ({ tree: { sha: 'tree_abc' }, parents }) };
        }
        if (method === 'POST' && url.endsWith('/git/commits')) {
          return { ok: true, status: 201, json: async () => ({ sha: 'head_new' }) };
        }
        if (method === 'PATCH' && url.endsWith('/git/refs/heads/main')) {
          return { ok: true, status: 200, json: async () => ({ object: { sha: 'head_new' } }) };
        }
        return { ok: false, status: 404, text: async () => 'not found' };
      },
    });

    const sq = await gh.squashGithubHistory({ message: 'squash test' });
    assert.equal(sq.ok, true);
    assert.equal(sq.alreadySquashed, false);
    assert.equal(sq.previousHeadSha, 'head_old');
    assert.equal(sq.newHeadSha, 'head_new');
    assert.equal(sq.treeSha, 'tree_abc');
    const postReq = requests.find((r) => r.method === 'POST');
    assert.deepEqual(postReq.body.parents, []);
    assert.equal(postReq.body.tree, 'tree_abc');
    const patchReq = requests.find((r) => r.method === 'PATCH');
    assert.equal(patchReq.body.sha, 'head_new');
    assert.equal(patchReq.body.force, true);

    parents = [];
    const sqAgain = await gh.squashGithubHistory();
    assert.equal(sqAgain.ok, true);
    assert.equal(sqAgain.alreadySquashed, true);
  });

  it('diagnosticsLogger deduplicates, redacts secrets, rotates segments, alerts on critical, and prunes expired files', async () => {
    const { createStorage } = await import('../storage.js');
    const { createDiagnosticsLogger, redactSensitiveText } = await import('../src/diagnostics/logger.js');
    assert.ok(!redactSensitiveText('token github_pat_abc12345 enc:v1:AAAA Security Code: 123456 twh_session=xyz').includes('github_pat_abc12345'));
    assert.ok(!redactSensitiveText('Security Code: 123456').includes('123456'));

    const mem = createStorage({ dataDir: '', githubRepo: '', githubToken: '' });
    const alerts = [];
    let fakeNow = Date.parse('2026-06-15T12:00:00.000Z');
    const logger = createDiagnosticsLogger({
      storage: mem,
      now: () => fakeNow,
      isTest: true,
      maxSegmentBytes: 1200,
      emitStructuredStderr: false,
      getSettings: () => ({
        diagLoggingEnabled: true,
        diagRetentionDays: 30,
        diagFlushIntervalMinutes: 30,
        diagAdminAlertLevel: 'critical',
        diagAlertCooldownHours: 6,
      }),
      onAdminAlert: (entry) => alerts.push(entry),
    });

    // Duplicate warn coalesces in RAM
    logger.record({ level: 'warn', source: 'twh', category: 'retry', route: '/api/events/1/driver-update', message: 'Retry #1 with Bearer secretToken123' });
    logger.record({ level: 'warn', source: 'twh', category: 'retry', route: '/api/events/2/driver-update', message: 'Retry #2 with Bearer secretToken456' });
    assert.equal(logger.getUnflushedCount(), 1);
    const snap = logger.getBufferSnapshot()[0];
    assert.equal(snap.count, 2);
    assert.ok(!snap.message.includes('secretToken456'));

    // Flush writes segmented daily file
    const f1 = await logger.flush({ reason: 'test' });
    assert.equal(f1.ok, true);
    assert.equal(f1.path, 'logs/diagnostics-2026-06-15.jsonl');

    // Fill segment past maxSegmentBytes to force rotation to -part2
    await mem.writeText('logs/diagnostics-2026-06-15.jsonl', 'x'.repeat(1300) + '\n');
    logger.record({ level: 'error', source: 'server', route: '/api/test', message: 'Overflow entry' });
    const f2 = await logger.flush({ reason: 'test_rotate' });
    assert.equal(f2.path, 'logs/diagnostics-2026-06-15-part2.jsonl');

    // Critical triggers alert with cooldown
    logger.record({ level: 'critical', source: 'twh', category: 'auth', message: 'Master TWH login failed' });
    logger.record({ level: 'critical', source: 'twh', category: 'auth', message: 'Master TWH login failed' });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(alerts.length, 1);

    // Pruning deletes files older than 30 days and keeps recent files
    await mem.writeText('logs/diagnostics-2026-04-01.jsonl', '{"level":"warn"}\n');
    await mem.writeText('logs/diagnostics-2026-06-10.jsonl', '{"level":"warn"}\n');
    const pruned = await logger.pruneExpiredLogs({ retentionDays: 30 });
    assert.equal(pruned.ok, true);
    assert.deepEqual(pruned.deletedFiles, ['logs/diagnostics-2026-04-01.jsonl']);
    const remaining = await mem.listFiles('logs');
    assert.ok(remaining.some((f) => f.path === 'logs/diagnostics-2026-06-10.jsonl'));
  });

  it('diagnosticsLogger respects diagLogLevel, auto-expires diagVerboseUntil, and sanitizes HTTP headers', async () => {
    const { createStorage } = await import('../storage.js');
    const { createDiagnosticsLogger, sanitizeHeaders } = await import('../src/diagnostics/logger.js');

    const safeHdrs = sanitizeHeaders({
      request: { 'user-agent': 'TestUA', cookie: 'twh_session=SUPERSECRET', authorization: 'Bearer tok', cookiePresent: true },
      response: { 'set-cookie': 'twh_session=abc', 'cache-control': 'no-store' },
    });
    assert.equal(safeHdrs.request.cookie, '[REDACTED]');
    assert.equal(safeHdrs.request.authorization, '[REDACTED]');
    assert.equal(safeHdrs.request.cookiePresent, true);
    assert.equal(safeHdrs.response['set-cookie'], '[REDACTED]');
    assert.equal(safeHdrs.response['cache-control'], 'no-store');

    const mem = createStorage({ dataDir: '', githubRepo: '', githubToken: '' });
    let fakeNow = Date.parse('2026-06-15T12:00:00.000Z');
    let cfg = {
      diagLoggingEnabled: true,
      diagLogLevel: 'warn',
      diagVerboseUntil: null,
      diagFlushIntervalMinutes: 10,
    };
    const logger = createDiagnosticsLogger({
      storage: mem,
      now: () => fakeNow,
      isTest: true,
      emitStructuredStderr: false,
      getSettings: () => cfg,
    });

    // Under 'warn', system info & verbose drop, but auth_login is retained
    assert.equal(logger.record({ level: 'info', source: 'twh', category: 'roster_refresh', message: 'Routine refresh' }), null);
    assert.equal(logger.record({ level: 'verbose', source: 'http', category: 'http_request', message: 'GET /events' }), null);
    assert.ok(logger.record({ level: 'info', source: 'server', category: 'auth_login', noCoalesce: true, message: 'Parent signed in' }));

    // Enable 15m timed verbose capture
    cfg = { ...cfg, diagVerboseUntil: new Date(fakeNow + 15 * 60_000).toISOString() };
    assert.ok(logger.record({ level: 'verbose', source: 'http', category: 'http_request', noCoalesce: true, message: 'GET /roster' }));

    // Advance past window expiry -> verbose automatically rejected again
    fakeNow += 16 * 60_000;
    assert.equal(logger.record({ level: 'verbose', source: 'http', category: 'http_request', noCoalesce: true, message: 'GET /after' }), null);
    const sum = logger.getSummary24h();
    assert.equal(sum.info24h, 1);
    assert.equal(sum.verbose24h, 1);
  });

  it('storage.appendLines retries GitHub 409 conflicts without clobbering concurrent lines and getOverviewSummary24h survives cold start', async () => {
    const { createStorage } = await import('../storage.js');
    const { createDiagnosticsLogger } = await import('../src/diagnostics/logger.js');

    let remoteContent = '{"id":"d1","level":"warn","timestamp":"2026-06-15T10:00:00.000Z"}\n';
    let remoteSha = 'sha_1';
    let putCount = 0;

    const gh = createStorage({
      dataDir: '',
      githubRepo: 'org/data',
      githubToken: 'tok',
      fetchImpl: async (url, opts = {}) => {
        const method = String(opts.method || 'GET').toUpperCase();
        if (method === 'GET' && url.includes('diagnostics-2026-06-15.jsonl')) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            json: async () => ({
              sha: remoteSha,
              content: Buffer.from(remoteContent).toString('base64'),
            }),
          };
        }
        if (method === 'PUT' && url.includes('diagnostics-2026-06-15.jsonl')) {
          putCount += 1;
          if (putCount === 1) {
            // Simulate concurrent write from another Cloud Run container
            remoteContent += '{"id":"d2_concurrent","level":"error","timestamp":"2026-06-15T11:00:00.000Z"}\n';
            remoteSha = 'sha_2';
            return { ok: false, status: 409, headers: { get: () => null }, text: async () => 'sha mismatch' };
          }
          const body = JSON.parse(opts.body);
          assert.equal(body.sha, 'sha_2');
          remoteContent = Buffer.from(body.content, 'base64').toString('utf8');
          remoteSha = 'sha_3';
          return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ content: { sha: remoteSha } }) };
        }
        return { ok: false, status: 404, headers: { get: () => null }, text: async () => '' };
      },
    });

    const appRes = await gh.appendLines('logs/diagnostics-2026-06-15.jsonl', '{"id":"d3_local","level":"error","timestamp":"2026-06-15T11:30:00.000Z"}', 'flush');
    assert.equal(appRes.ok, true);
    assert.equal(putCount, 2);
    assert.ok(remoteContent.includes('d1'));
    assert.ok(remoteContent.includes('d2_concurrent'));
    assert.ok(remoteContent.includes('d3_local'));

    // Dev hybrid guard: logs/* blocked from pushToGithub when configLocalOnly is true
    const devHybrid = createStorage({
      dataDir: '/tmp/nonexistent-dev-hybrid-check',
      githubRepo: 'org/data',
      githubToken: 'tok',
      isProduction: false,
    });
    const blockedPush = await devHybrid.pushToGithub('logs/diagnostics-2026-06-15.jsonl');
    assert.equal(blockedPush.ok, false);
    assert.equal(blockedPush.configLocalOnly, true);

    // Cold-start 24h overview summary hydrates from persisted logs even after RAM reset
    const mem = createStorage({ dataDir: '', githubRepo: '', githubToken: '' });
    const fakeNow = Date.parse('2026-06-15T12:00:00.000Z');
    await mem.writeText('logs/diagnostics-2026-06-15.jsonl', [
      JSON.stringify({ id: 'p1', level: 'error', count: 2, lastSeenAt: '2026-06-15T11:00:00.000Z' }),
      JSON.stringify({ id: 'p2', level: 'critical', count: 1, lastSeenAt: '2026-06-15T11:30:00.000Z' }),
    ].join('\n') + '\n');
    const logger = createDiagnosticsLogger({ storage: mem, now: () => fakeNow, isTest: true, emitStructuredStderr: false });
    logger.resetForTests();
    const overviewSum = await logger.getOverviewSummary24h();
    assert.equal(overviewSum.error24h, 2);
    assert.equal(overviewSum.critical24h, 1);
  });
});

