import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import zlib from 'node:zlib';
import path from 'path';
import { fileURLToPath } from 'url';
import { pathToFileURL } from 'url';
import { buildCarpoolWorkbook, buildTabularWorkbook } from './excel-export.js';
import { createStorage } from './storage.js';
import { createNotifier } from './notifications.js';
import {
  createSecretsVault,
  generateMasterKey,
  SECRET_KEYS,
  getRawMasterKey,
  ENV_ENC_PREFIX,
  encryptEnvValue,
  decryptEnvValue,
  decryptSecret,
  inspectEncryptedEnvVar,
  maskEmail,
} from './secrets-vault.js';
import {
  DEFAULT_APP_SETTINGS,
  clampIntSetting,
  clampFloatSetting,
  normalizeGaMeasurementId,
  normalizePublicBaseUrl,
  normalizeSubdomainRedirects,
  normalizeHostValue,
  isLocalHostname,
  parseSubdomainRedirectRules,
  normalizeAnnualMedFormDeadline,
  resolveCanonicalRedirect,
  getAppBranding,
  getRequestBaseUrl,
  normalizeAppSettings,
  evaluatePhase1EnvChecks,
  isProductionRuntime,
  getOwnerEmail,
} from './src/config/settings.js';
import { createDiagnosticsLogger, redactSensitiveText } from './src/diagnostics/logger.js';
import {
  PUSH_SUBSCRIPTIONS_PATH,
  VAPID_KEYS_PATH,
  DIGEST_QUEUE_PATH,
  DISPATCH_LEDGER_PATH,
  NOTIF_AUDIT_KEY,
  parseHhMmToMinutes,
  getZonedHourMinute,
  isWithinQuietHoursPT,
  resolveNotificationRule,
  evaluateNotificationEligibility,
  canSendWithCooldown,
  recordLedgerDispatch,
  hashPushEndpoint,
  buildVapidSubject,
  buildComplianceFooterForMember,
  parseNotifAllowlistEntries,
  resolveDigestSectionForType,
  createNotificationEngine,
} from './src/notifications/engine.js';
import {
  SESSION_COOKIE_NAME,
  EMAIL_PICK_COOKIE_NAME,
  EMAIL_OTP_COOKIE_NAME,
  VIEWER_SESSION_TIMEOUT_MS,
  SESSION_MAX_AGE_DAYS,
  SESSION_MAX_AGE_MS,
  isPlaintextTestEnvAllowed,
  parseCookies,
  appendSetCookie,
  setScopedCookie,
  clearScopedCookie,
  extractBearerToken,
  extractSessionToken,
  checkRequirement,
  getPrimaryRoleInfo,
  createAuthSessions,
} from './src/auth/sessions.js';
import {
  parseCsv,
  makeClient,
  getFirstAndLast,
  buildEasyFormBasePayload,
  parseOnLoadRequiredRules,
  applyEasyFormOnLoadRules,
  buildEasyFormSubmitOptions,
  extractTwhFormValidationError,
  createTwhSession,
} from './src/twh/session.js';
import {
  ROSTER_CACHE_HARD_MAX_AGE_MS,
  MEMBER_DIRECTORY_TTL_MS,
  TWH_MEMBER_IDS_TTL_MS,
  TWH_MEMBER_PHOTOS_TTL_MS,
  PROFILE_FORM_WARMUP_TTL_MS,
  TWH_MEMBER_EDIT_ALLOWLIST,
  computeCrossReferenceMaps,
  computeSecurityMaps,
  resolveUserCapabilities,
  computeRosterSummary,
  computeRosterBundleHash,
  isWithinHardCacheAge,
  parseAdultTrainingCsv,
  parseFormListMemberLinks,
  computeMemberPhotosHash,
  computeMemberDirectoryHash,
  mergeDirectorySnapshotSafely,
  parseMemberPhotosFromHtml,
  createTwhRoster,
} from './src/twh/roster.js';
import {
  EVENT_DETAILS_HARD_MAX_AGE_MS,
  computeEventDetailsHash,
  extractTwhDetailPairs,
  parseKeywordList,
  filterEventsByDays,
  normShortParticipationDate,
  normParticipationTitle,
  parsePlannedParticipationCsv,
  extractNumericTwhMemberId,
  indexTwhEventParticipationRows,
  parseTwhEventFormParticipationMap,
  applyFamilyAttendanceToEasyFormHtml,
  createTwhEvents,
} from './src/twh/events.js';
import {
  CACHE_POLICY,
  SECURITY_POLICY,
  evaluateCapabilitiesFromPolicy,
  buildSecurityPolicyReport,
} from './src/config/policies.js';
import {
  NICKNAMES,
  normalizeFullName,
  toDisplayName,
  extract10DigitPhones,
  cleanAndDedupePhones,
  formatCompactDisplayName,
  areExactSamePersonName,
  getNameVariations,
  getOrderedNameLookupKeys,
  buildRoleAwareNameIndex,
  lookupMemberInRoleIndex,
  isCanonicalMemberIdString,
  isTwhMemberIdString,
  normalizeMemberRef,
  matchesMemberIdentity,
  buildCanonicalMemberId,
  resolveRosterMemberByIdentity,
  resolveCanonicalStorageId,
  mergeEmergencyContactsWithRelated,
} from './src/domain/identity.js';
import {
  DEFAULT_TROOP_TIMEZONE,
  evaluateStateTrainingStatus,
  parseEventDate,
  getZonedYmd,
  zonedLocalToEpochMs,
  parseTwhSignupDate,
  evaluateEventSignupWindow,
  parseComplianceDate,
  formatShortDate,
  computeMedFormExpiryDate,
  evaluateExpiryStatus,
  evaluateMemberCompliance,
  resolveAdultTrainingInfo,
  buildDueReminders,
} from './src/domain/compliance.js';
import {
  normalizeAuditDrivingDirection,
  toTwhDrivingDirection,
  getDrivingLegFlags,
  normalizeTwhTotalSeatsToPassengerSeats,
  normalizeEventLogistics,
  findDriverSidecarKey,
  findDriverSidecar,
  findMemberMapKey,
  findFamilyAttendanceKey,
  findFamilyAttendanceEntry,
  findScoutTravelKey,
  findScoutTravelEntry,
  normalizeLegTravelPlan,
  buildDefaultTravelPlanView,
  normalizeSeatRequestsList,
  getPendingSeatRequestsForScout,
  getPendingSeatRequestsForDriver,
  applyScoutTravelAndComputeStats,
  mergeCanonicalDriverStateIntoCarpool,
  buildCanonicalMyCarSummary,
  detectDriverRiderConflicts,
  sanitizeCarpoolForViewer,
} from './src/domain/carpool.js';
import {
  firstMatches,
  buildNameDictionary,
  matchAttendeesInText,
  parseDriverComments,
  normalizeCommentForComparison,
  areCommentsFunctionallyEquivalent,
  formatShortRiderLabel,
  formatDriverSelfServiceComment,
} from './src/twh/comment-bridge.js';

try {
  process.loadEnvFile?.();
} catch {}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const app = express();
app.set('trust proxy', 1);
const PORT = process.env.PORT || 3080;

// Security & Authentication Configuration (dormant unless explicitly configured for future public endpoints)
const TROOP_APP_KEY = String(process.env.TROOP_APP_KEY || '').trim();
const isTestEnvironment = process.env.NODE_ENV === 'test' || Boolean(process.env.NODE_TEST_CONTEXT);

if (!process.env.APP_SECRETS_MASTER_KEY && isTestEnvironment && process.env.FORCE_SETUP_MODE !== 'true') {
  process.env.APP_SECRETS_MASTER_KEY = 'test-master-key-0123456789abcdef0123456789abcdef';
}

const bootGhTokenCheck = inspectEncryptedEnvVar(
  process.env.GITHUB_DATA_TOKEN,
  getRawMasterKey(process.env),
  { strict: true },
);
function canDecryptVaultJson(rawJson) {
  try {
    const doc = JSON.parse(String(rawJson || ''));
    const secrets = doc?.secrets;
    if (!secrets || typeof secrets !== 'object' || Array.isArray(secrets)) return true;
    const entries = Object.values(secrets);
    if (entries.length === 0) return true;
    const masterKey = getRawMasterKey(process.env);
    if (!masterKey) return false;
    for (const envelope of entries) {
      if (envelope && typeof envelope === 'object') {
        decryptSecret(envelope, masterKey);
      }
    }
    return true;
  } catch {
    return false;
  }
}

const storage = createStorage({
  githubToken: bootGhTokenCheck.status === 'ok' ? bootGhTokenCheck.value : '',
  githubTokenStatus: bootGhTokenCheck.status,
  isProduction: isProductionRuntime(),
  validateVaultContent: canDecryptVaultJson,
});
const secretsVault = createSecretsVault(storage, process.env);
const notifier = createNotifier(process.env, {
  resolveEnvSecret: (_varName, rawVal) => inspectEncryptedEnvVar(rawVal, getRawMasterKey(process.env), { strict: true }),
  filterEmailPayload: (payload) => applyDevEmailGuard(payload),
});

async function sendDiagnosticAdminAlert(entry, { cooldownMs } = {}) {
  if (isTestEnvironment && process.env.ALLOW_DIAG_ALERTS_IN_TEST !== 'true') return;
  try {
    const appSettings = cachedAppSettings || await getAppSettings().catch(() => DEFAULT_APP_SETTINGS);
    const emailStatus = notifier.getStatus(appSettings.coordinatorNotifyEmails);
    if (!emailStatus.emailEnabled) return;

    const ownerEmail = getOwnerEmail();
    const coordEmails = Array.isArray(emailStatus.coordinatorRecipients) ? emailStatus.coordinatorRecipients : [];
    const recipients = Array.from(new Set([ownerEmail, ...coordEmails].filter((e) => e && e.includes('@'))));
    if (recipients.length === 0) return;

    // Persist cooldown check in notifications/dispatch-ledger.json so restarts don't re-alert
    const ledgerKey = `diag:${entry.fingerprint}`;
    const nowMs = Date.now();
    let blockedByLedger = false;
    await storage.updateJson('notifications/dispatch-ledger.json', (latest) => {
      const ledger = (latest && typeof latest === 'object') ? latest : { sent: {} };
      ledger.sent = (ledger.sent && typeof ledger.sent === 'object') ? ledger.sent : {};
      const prevAt = Date.parse(ledger.sent[ledgerKey]?.lastSentAt || '') || 0;
      if (prevAt && (nowMs - prevAt) < (cooldownMs || 6 * 3600_000)) {
        blockedByLedger = true;
        return undefined;
      }
      ledger.sent[ledgerKey] = { lastSentAt: new Date(nowMs).toISOString(), level: entry.level, source: entry.source };
      return ledger;
    }, 'notifications: record diagnostic alert cooldown').catch(() => null);
    if (blockedByLedger) return;

    const brandName = getAppBranding(appSettings).displayName;
    const baseUrl = normalizePublicBaseUrl(appSettings.publicBaseUrl || '');
    const diagUrl = baseUrl ? `${baseUrl}/admin?tab=diagnostics` : '';
    const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const levelLabel = String(entry.level || 'error').toUpperCase();
    const subject = `[${brandName}] ${levelLabel} Diagnostic Alert (${entry.source})`;
    const text = [
      `${brandName} recorded a ${levelLabel} diagnostic event:`,
      '',
      `Source: ${entry.source}${entry.category ? ` (${entry.category})` : ''}`,
      entry.route ? `Route: ${entry.route}` : '',
      `Message: ${entry.message}`,
      `Occurrences (this batch): ${entry.count || 1}`,
      `Time: ${entry.lastSeenAt || entry.timestamp}`,
      diagUrl ? `\nInspect in Admin Console: ${diagUrl}` : '',
    ].filter(Boolean).join('\n');
    const html = `
      <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0f172a;line-height:1.5;">
        <h2 style="margin:0 0 10px;color:${entry.level === 'critical' ? '#b91c1c' : '#c2410c'};">🩺 ${esc(levelLabel)} Diagnostic Alert</h2>
        <p style="margin:0 0 8px;"><strong>Source:</strong> ${esc(entry.source)}${entry.category ? ` (${esc(entry.category)})` : ''}</p>
        ${entry.route ? `<p style="margin:0 0 8px;"><strong>Route:</strong> <code>${esc(entry.route)}</code></p>` : ''}
        <p style="margin:0 0 8px;"><strong>Message:</strong> ${esc(entry.message)}</p>
        <p style="margin:0 0 8px;"><strong>Occurrences:</strong> ${Number(entry.count || 1)} · <strong>Fingerprint:</strong> <code>${esc(entry.fingerprint)}</code></p>
        ${diagUrl ? `<p><a href="${esc(diagUrl)}">Open Diagnostics Console &rarr;</a></p>` : ''}
      </div>
    `.trim();

    await notifier.sendEmail({
      to: recipients,
      subject,
      text,
      html,
      threadKey: 'diagnostics',
      threadTopic: `${brandName} Diagnostics`,
    });
  } catch {
    // Never throw from diagnostic alerting
  }
}

const diagnosticsLogger = createDiagnosticsLogger({
  storage,
  getSettings: () => cachedAppSettings || DEFAULT_APP_SETTINGS,
  onAdminAlert: sendDiagnosticAdminAlert,
  isProduction: isProductionRuntime(),
  isTest: isTestEnvironment,
});

function canRecordAutoServerDiag() {
  return !isTestEnvironment || process.env.ALLOW_DIAG_EVENTS_IN_TEST === 'true';
}

function recordAuthLoginDiagnostic({ user, authMethod, detail = '' } = {}) {
  if (!canRecordAutoServerDiag() || !user) return;
  const roleLabel = getPrimaryRoleInfo(user.capabilities || {}).label;
  diagnosticsLogger.record({
    level: 'info',
    source: 'server',
    category: 'auth_login',
    noCoalesce: true,
    route: '/api/auth/login',
    message: `${user.displayName || user.name || user.userId || 'User'} signed in via ${authMethod || 'session'} (${roleLabel})`,
    detail,
    actor: {
      memberId: user.twhMemberId || user.memberId || '',
      displayName: user.displayName || user.name || '',
      role: roleLabel,
    },
  });
}

storage.onAfterWrite(() => diagnosticsLogger.maybeFlushOnStorageWrite());

function getDocsBaseUrl() {
  return String(process.env.DOCS_BASE_URL || 'https://troop402.github.io/troop-api').trim().replace(/\/+$/, '');
}

let runtimeSecrets = {};
const CARPOOL_CACHE_TTL_MS = process.env.CARPOOL_CACHE_TTL_MS !== undefined
  ? Math.max(0, parseInt(process.env.CARPOOL_CACHE_TTL_MS, 10) || 0)
  : CACHE_POLICY.server.carpoolTtlMs; // default from config/cache-policy.json (3 min)

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function parseEmailList(raw) {
  return Array.from(new Set(
    String(raw || '')
      .split(/[,;\s]+/)
      .map((s) => s.trim().toLowerCase())
      .filter((s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)),
  ));
}

const {
  getActiveSessionSecret,
  createSignedToken,
  verifySignedToken,
  getEffectiveSessionMaxAgeDays,
  getSessionMaxAgeMs,
  setSessionCookie,
  clearSessionCookie,
  getRealCapabilities,
  getEffectiveCapabilities,
  isAuthenticatedRealAdmin,
  requireRole,
  requireViewerAuth,
  requireUserAuth,
  requireDriverAuth,
  requireCoordinatorAuth,
  requireAdminAuth,
  renderAccessDeniedHtml,
  globalPageAuthMiddleware,
} = createAuthSessions({
  secretsVault,
  getCachedAppSettings: () => cachedAppSettings,
  getCache: () => cache,
  resolveUserCapabilities: (...args) => resolveUserCapabilities(...args),
  getSetupState: (...args) => getSetupState(...args),
  troopAppKey: TROOP_APP_KEY,
});

const ROSTER_CACHE_TTL_MS = process.env.ROSTER_CACHE_TTL_MS !== undefined
  ? Math.max(0, parseInt(process.env.ROSTER_CACHE_TTL_MS, 10) || 0)
  : 24 * 60 * 60 * 1000; // default 24 hours

const APP_SETTINGS_PATH = 'config/app-settings.json';
let runtimePastEventGraceDays = DEFAULT_APP_SETTINGS.pastEventGraceDays;
let TWH_SESSION_TTL_MS = DEFAULT_APP_SETTINGS.twhSessionTtlMinutes * 60 * 1000; // configurable via app-settings
let EVENT_FORM_TTL_MS = DEFAULT_APP_SETTINGS.eventFormWarmupTtlMinutes * 60 * 1000; // configurable via app-settings
let cachedAppSettings = null;
let activeAppSettingsPromise = null;
let hasAttemptedRuntimeInit = false;
let lastRuntimeVaultRetryAt = 0;
let activeRuntimeConfigPromise = null;

const cache = {
  rosterBuffer: null,
  rosterSummary: null,
  rosterTimestamp: 0,
  rosterTtlMs: ROSTER_CACHE_TTL_MS,

  events: null,
  eventsTimestamp: 0,
  eventsTtlMs: 2 * 60 * 60 * 1000, // 2 hours

  carpoolByEventId: new Map(), // in-memory carpool cache
  carpoolTtlMs: CARPOOL_CACHE_TTL_MS, // 0 = live queries; >0 = configurable TTL in ms
  eventRevisionByEventId: new Map(), // monotonically bumped on in-app writes
  plannedParticipationCsv: null,
  plannedParticipationTimestamp: 0,
  plannedParticipationMenuId: null,
  plannedParticipationTtlMs: CACHE_POLICY.server.plannedParticipationTtlMs, // from config/cache-policy.json (5 min)
  participationByEventId: new Map(), // parsed Form 3707 Y/N/? map cache by eventId

  adultTrainingMap: null,
  adultTrainingTimestamp: 0,
  adultTrainingTtlMs: 12 * 60 * 60 * 1000, // 12 hours default (720 min)

  eventDetailsByEventId: new Map(), // 15-min TTL
  locationById: new Map(), // 60-min TTL
  eventDocumentsList: null, // 30-min TTL
  eventDocumentsTimestamp: 0,
  twhMemberIdMap: null, // 7-day persisted TWH member ID map
  twhMemberIdMapTimestamp: 0,
  twhMemberIdRolesLoaded: new Set(),
  twhMemberIdItemsByKey: new Map(),
  memberPhotosByKey: new Map(), // 24-hr persisted TWH Azure Blob thumbnail URL map
  memberPhotosByName: new Map(),
  memberPhotosTimestamp: 0,
  profileFormWarmupByKey: new Map(), // 2-min pre-warmed TWH profile edit HTML
};

const {
  getTroopWebHostConfig,
  getTroopWebHostRootUrl,
  ensureTwhKeepAlive,
  invalidateTwhSession,
  authenticateTroopWebHost,
  downloadReportExport,
  downloadRosterExport,
  getTwhSessionStatus,
} = createTwhSession({
  getCachedAppSettings: () => cachedAppSettings,
  getRuntimeSecrets: () => runtimeSecrets,
  getTwhSessionTtlMs: () => TWH_SESSION_TTL_MS,
  diagnosticsLogger,
  canRecordAutoServerDiag,
  isTestEnvironment,
  isPlaintextTestEnvAllowed,
});

const {
  isRosterCacheFresh,
  fetchRosterFromTroopWebHost,
  attachTwhMemberIdsToRosterSummary,
  attachMemberDirectoryToRosterSummary,
  hydrateRosterFromStorage,
  getRosterData,
  isAdultTrainingFresh,
  hydrateAdultTrainingFromStorage,
  getAdultTrainingData,
  fetchFormListExpandedHtml,
  fetchAllFormListMembers,
  rebuildTwhMemberIdMapFromItems,
  isMemberPhotosCacheFresh,
  isMemberDirectoryFresh,
  applyLegacyMemberIdsPayload,
  applyLegacyMemberPhotosPayload,
  hydrateMemberDirectoryFromStorage,
  hydrateTwhMemberIdMapFromStorage,
  hydrateMemberPhotosFromStorage,
  ensureRosterSnapshotHydrated,
  ensureMemberPhotosHydrated,
  resolveMemberPhotoUrls,
  refreshMemberDirectoryFromTwh,
  getMemberPhotosMap,
  persistTwhMemberIdMapToStorage,
  getTwhMemberIdMap,
  lookupTwhMemberIdEntry,
  fetchMemberEditFormHtml,
  warmMemberProfileEditForm,
  updateMemberProfileInTWH,
  maybeRefreshStaleRosterCaches,
  resetRosterContentHashes,
} = createTwhRoster({
  storage,
  cache,
  diagnosticsLogger,
  canRecordAutoServerDiag,
  isTestEnvironment,
  getAppSettings: (...args) => getAppSettings(...args),
  getCachedAppSettings: () => cachedAppSettings,
  getTroopWebHostConfig,
  getTroopWebHostRootUrl,
  authenticateTroopWebHost,
  invalidateTwhSession,
  downloadReportExport,
  downloadRosterExport,
});

const {
  cachedEventForms,
  hydrateEventDetailsCache,
  persistEventDetailsCache,
  resetEventDetailsCacheState,
  fetchTwhEventDocuments,
  fetchTwhLocationDetail,
  fetchEventTwhDetails,
  fetchUpcomingEvents,
  fetchPlannedFutureParticipation,
  fetchEventSectionCsvWithStatus,
  fetchEventSectionCsv,
  fetchEventCarpoolDetails,
  getWarmedEventForm,
  updateEventDriverInTWH,
  updateFamilyAttendanceInTWH,
} = createTwhEvents({
  storage,
  cache,
  diagnosticsLogger,
  canRecordAutoServerDiag,
  isTestEnvironment,
  getAppSettings: (...args) => getAppSettings(...args),
  getCachedAppSettings: () => cachedAppSettings,
  getRuntimePastEventGraceDays: () => runtimePastEventGraceDays,
  getEventFormTtlMs: () => EVENT_FORM_TTL_MS,
  getTroopWebHostConfig,
  getTroopWebHostRootUrl,
  authenticateTroopWebHost,
  invalidateTwhSession,
  getRosterData,
  getAdultTrainingData,
  ensureRosterSnapshotHydrated,
  resolveMemberPhotoUrls,
  getTwhMemberIdMap,
  lookupTwhMemberIdEntry,
  readEventSettings: (...args) => readEventSettings(...args),
  readMemberProfiles: (...args) => readMemberProfiles(...args),
  getMemberProfileEntry: (...args) => getMemberProfileEntry(...args),
  maybeRecordEventStateSnapshot: (...args) => maybeRecordEventStateSnapshot(...args),
  invalidateEventCarpoolCache: (...args) => invalidateEventCarpoolCache(...args),
});

function invalidateEventCarpoolCache(eventId) {
  const key = String(eventId || '');
  if (key) {
    cache.carpoolByEventId.delete(key);
    cache.eventRevisionByEventId.set(key, (cache.eventRevisionByEventId.get(key) || 0) + 1);
  }
  cache.plannedParticipationCsv = null;
  cache.plannedParticipationTimestamp = 0;
}

function computePayloadEtag(payload, volatileKeys = ['cachedAt', 'generatedAt']) {
  const src = (payload && typeof payload === 'object') ? payload : {};
  const clean = { ...src };
  for (const k of volatileKeys) {
    if (k in clean) delete clean[k];
  }
  const hash = crypto.createHash('sha256').update(JSON.stringify(clean)).digest('base64url').slice(0, 20);
  return `W/"${hash}"`;
}

function requestMatchesEtag(req, etag) {
  if (!etag) return false;
  const raw = String(req?.headers?.['if-none-match'] || '').trim();
  if (!raw) return false;
  if (raw === '*') return true;
  const norm = (t) => String(t || '').trim().replace(/^W\//i, '');
  const target = norm(etag);
  return raw.split(',').some((part) => norm(part) === target);
}

function sendJsonWithEtag(req, res, payload, { forceRefresh = false, volatileKeys = ['cachedAt', 'generatedAt'] } = {}) {
  const etag = computePayloadEtag(payload, volatileKeys);
  res.setHeader('ETag', etag);
  res.setHeader('Cache-Control', 'private, no-cache');
  res.vary('Cookie');
  if (!forceRefresh && requestMatchesEtag(req, etag)) {
    if (payload?.cachedAt) {
      res.setHeader('X-Data-Cached-At', String(payload.cachedAt));
    }
    return res.status(304).end();
  }
  return res.status(200).json(payload);
}

function applyAppSettingsToRuntime(settings, { overrideRosterEnv = false } = {}) {
  const norm = normalizeAppSettings(settings);
  runtimePastEventGraceDays = norm.pastEventGraceDays;
  cache.eventsTtlMs = norm.eventsCacheTtlMinutes * 60 * 1000;
  cache.adultTrainingTtlMs = norm.adultTrainingCacheTtlMinutes * 60 * 1000;
  if (overrideRosterEnv || process.env.ROSTER_CACHE_TTL_MS === undefined) {
    cache.rosterTtlMs = norm.rosterCacheTtlHours * 3600 * 1000;
  }
  EVENT_FORM_TTL_MS = norm.eventFormWarmupTtlMinutes * 60 * 1000;
  TWH_SESSION_TTL_MS = norm.twhSessionTtlMinutes * 60 * 1000;
  notifier.setOverrides({
    appDisplayName: getAppBranding(norm).displayName,
    emailProvider: norm.emailProvider,
    emailFrom: norm.emailFrom,
    smtpHost: norm.smtpHost,
    smtpPort: norm.smtpPort,
    smtpSecure: norm.smtpSecure,
    smtpUser: norm.smtpUser,
    coordinatorNotifyEmails: norm.coordinatorNotifyEmails,
    resendApiKey: runtimeSecrets?.resendApiKey || '',
    smtpPass: runtimeSecrets?.smtpPass || '',
  });
  return norm;
}

function resetAppSettingsCache() {
  cachedAppSettings = null;
  activeAppSettingsPromise = null;
  hasAttemptedRuntimeInit = false;
  lastRuntimeVaultRetryAt = 0;
  activeRuntimeConfigPromise = null;
  runtimeSecrets = {};
  secretsVault.resetCache();
  notifier.setOverrides({});
}

async function getAppSettings({ forceRefresh = false } = {}) {
  if (!forceRefresh && cachedAppSettings) {
    return cachedAppSettings;
  }
  if (!forceRefresh && activeAppSettingsPromise) {
    return activeAppSettingsPromise;
  }
  activeAppSettingsPromise = (async () => {
    try {
      const stored = await storage.readJson(APP_SETTINGS_PATH);
      const norm = normalizeAppSettings(stored || {});
      cachedAppSettings = norm;
      applyAppSettingsToRuntime(norm);
      return norm;
    } catch (err) {
      console.warn('[Config] Failed to load app settings:', err?.message || err);
      const fallback = cachedAppSettings || normalizeAppSettings(DEFAULT_APP_SETTINGS);
      applyAppSettingsToRuntime(fallback);
      return fallback;
    } finally {
      activeAppSettingsPromise = null;
    }
  })();
  return activeAppSettingsPromise;
}

async function refreshRuntimeConfig({ forceRefresh = false } = {}) {
  const [settings, vaultResult] = await Promise.all([
    getAppSettings({ forceRefresh }),
    secretsVault.getAllDecryptedSecrets({ forceRefresh }).catch((err) => {
      console.warn('[Config] Failed to load encrypted secrets:', err?.message || err);
      return null;
    }),
  ]);
  let secrets = runtimeSecrets || {};
  let decryptErrors = [];
  if (vaultResult && typeof vaultResult === 'object') {
    const nextSecrets = vaultResult.secrets || {};
    decryptErrors = vaultResult.decryptErrors || [];
    if (Object.keys(nextSecrets).length > 0 || Object.keys(secrets).length === 0 || forceRefresh) {
      secrets = nextSecrets;
    }
  }
  runtimeSecrets = secrets;
  hasAttemptedRuntimeInit = true;
  if (!secrets?.twhPassword) {
    lastRuntimeVaultRetryAt = Date.now();
  }
  applyAppSettingsToRuntime(settings);
  return { settings, secrets, decryptErrors };
}

async function ensureRuntimeConfigReady() {
  if (cachedAppSettings && (isTestEnvironment || runtimeSecrets?.twhPassword)) {
    return;
  }
  if (cachedAppSettings && !cachedAppSettings.setupCompletedAt && hasAttemptedRuntimeInit) {
    return;
  }
  if (
    hasAttemptedRuntimeInit
    && cachedAppSettings?.setupCompletedAt
    && !runtimeSecrets?.twhPassword
    && (Date.now() - lastRuntimeVaultRetryAt < 15000)
  ) {
    return;
  }
  if (activeRuntimeConfigPromise) {
    return activeRuntimeConfigPromise;
  }
  const forceRetry = Boolean(cachedAppSettings?.setupCompletedAt && !runtimeSecrets?.twhPassword);
  activeRuntimeConfigPromise = refreshRuntimeConfig({ forceRefresh: forceRetry }).finally(() => {
    activeRuntimeConfigPromise = null;
  });
  return activeRuntimeConfigPromise;
}

function buildHostEnvSummary() {
  const checks = evaluatePhase1EnvChecks(process.env);
  const ghTokenCheck = inspectEncryptedEnvVar(process.env.GITHUB_DATA_TOKEN, getRawMasterKey(process.env), { strict: true });
  return {
    masterKeyConfigured: checks.masterKey.ok,
    masterKeyStatus: checks.masterKey.status,
    ownerEmailConfigured: checks.ownerEmail.ok,
    ownerEmailStatus: checks.ownerEmail.status,
    ownerEmailMasked: checks.ownerEmail.maskedEmail || '',
    storageMode: storage.mode,
    storageStatus: checks.storage.status,
    dataDirConfigured: Boolean(String(process.env.DATA_DIR || '').trim()),
    githubRepo: String(process.env.GITHUB_DATA_REPO || '').trim() || null,
    githubTokenStatus: ghTokenCheck.status,
    envEmailProvider: checks.email.provider || null,
    envEmailStatus: checks.email.status,
  };
}

async function getSetupState({ forceRefresh = false } = {}) {
  const isTestBypass = isPlaintextTestEnvAllowed();
  const checks = evaluatePhase1EnvChecks(process.env);

  if (isTestBypass) {
    return {
      setupRequired: false,
      stage: 'complete',
      phase1Ready: true,
      checks,
      masterKeyConfigured: secretsVault.hasMasterKey(),
      ownerEmailMasked: checks.ownerEmail.maskedEmail || maskEmail(getOwnerEmail()),
      decryptErrors: [],
      storageMode: storage.mode,
      persistentStorageReady: storage.mode !== 'memory',
      envDetected: {
        emailConfigured: Boolean(notifier.getStatus().emailEnabled),
      },
      twhConfigured: true,
      twhPasswordStored: true,
      emailConfigured: Boolean(notifier.getStatus().emailEnabled),
      setupCompletedAt: 'test-bypass',
    };
  }

  if (!checks.phase1Ready) {
    return {
      setupRequired: true,
      stage: 'phase1_env',
      phase1Ready: false,
      checks,
      masterKeyConfigured: checks.masterKey.ok,
      ownerEmailMasked: checks.ownerEmail.maskedEmail || '',
      decryptErrors: [],
      storageMode: checks.storage.mode,
      persistentStorageReady: checks.storage.ok,
      envDetected: {
        emailConfigured: checks.email.ok,
      },
      twhConfigured: false,
      twhPasswordStored: false,
      emailConfigured: checks.email.ok,
      setupCompletedAt: null,
    };
  }

  const { settings, secrets, decryptErrors } = await refreshRuntimeConfig({ forceRefresh });

  const effTwhUrl = String(settings.twhTroopUrl || '').trim();
  const effTwhUser = String(settings.twhUsername || '').trim();
  const effTwhPass = String(secrets.twhPassword || '').trim();
  const twhConfigured = Boolean(effTwhUrl && effTwhUser && effTwhPass);
  const setupCompletedAt = settings.setupCompletedAt || null;
  const setupRequired = !setupCompletedAt;
  const emailConfigured = Boolean(notifier.getStatus(settings.coordinatorNotifyEmails).emailEnabled);

  return {
    setupRequired,
    stage: setupRequired ? 'phase2_verify_and_config' : 'complete',
    phase1Ready: true,
    checks,
    masterKeyConfigured: true,
    ownerEmailMasked: checks.ownerEmail.maskedEmail || '',
    decryptErrors,
    storageMode: checks.storage.mode,
    persistentStorageReady: checks.storage.ok,
    envDetected: {
      emailConfigured: checks.email.ok,
    },
    twhConfigured,
    twhPasswordStored: Boolean(effTwhPass),
    emailConfigured,
    setupCompletedAt,
  };
}

async function saveAppSettings(patch = {}, actor = {}, { allowSetupComplete = false, skipAudit = false } = {}) {
  const prev = await getAppSettings();
  const nextPatch = (patch && typeof patch === 'object') ? { ...patch } : {};
  if (!allowSetupComplete) {
    nextPatch.setupCompletedAt = prev.setupCompletedAt || null;
  }
  const merged = normalizeAppSettings({ ...prev, ...nextPatch });
  const nowIso = new Date().toISOString();
  const actorMeta = {
    userId: actor?.userId || null,
    displayName: actor?.displayName || actor?.name || 'Site Admin',
    authMethod: actor?.authMethod || 'session',
  };
  await storage.writeJson(
    APP_SETTINGS_PATH,
    {
      ...merged,
      updatedAt: nowIso,
      updatedBy: actorMeta,
    },
    `config: update app settings by ${actorMeta.displayName}`,
  );
  cachedAppSettings = merged;
  applyAppSettingsToRuntime(merged, { overrideRosterEnv: true });

  if (
    prev.carpoolExcludeLocations !== merged.carpoolExcludeLocations
    || prev.carpoolExcludeEventTypes !== merged.carpoolExcludeEventTypes
    || prev.eventHorizonDays !== merged.eventHorizonDays
    || prev.pastEventGraceDays !== merged.pastEventGraceDays
  ) {
    cache.events = null;
    cache.eventsTimestamp = 0;
  }
  if (prev.twhTroopUrl !== merged.twhTroopUrl || prev.twhUsername !== merged.twhUsername) {
    invalidateTwhSession();
  }

  const changes = [];
  for (const key of Object.keys(DEFAULT_APP_SETTINGS)) {
    if (prev[key] !== merged[key]) {
      changes.push({ field: key, from: prev[key], to: merged[key] });
    }
  }
  if (!skipAudit && changes.length > 0) {
    storage.appendAuditEntry('settings', {
      eventId: 'app-settings',
      entryType: 'setting',
      action: 'app_settings_update',
      timestamp: nowIso,
      actor: actorMeta,
      changes,
      summary: `${actorMeta.displayName} updated ${changes.length} app setting(s): ${changes.map((c) => c.field).join(', ')}`,
    }).catch(() => {});
  }

  return merged;
}

async function canonicalHostRedirectMiddleware(req, res, next) {
  try {
    if (!isProductionRuntime(process.env)) return next();
    if (String(process.env.DISABLE_CANONICAL_REDIRECT || '').trim().toLowerCase() === 'true') return next();
    const method = String(req.method || '').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') return next();
    const p = req.path || '/';
    if (p === '/healthz' || p === '/api/health') return next();

    const settings = cachedAppSettings || await getAppSettings().catch(() => DEFAULT_APP_SETTINGS);
    const redirectUrl = resolveCanonicalRedirect(req, settings, process.env);
    if (redirectUrl) {
      return res.redirect(302, redirectUrl);
    }
    return next();
  } catch {
    return next();
  }
}

app.use(express.json());

// Record API 5xx responses into diagnostics buffer with minimal overhead
app.use((req, res, next) => {
  if (!req.path || !req.path.startsWith('/api/') || req.path === '/api/telemetry/client-errors') {
    return next();
  }
  const startMs = Date.now();
  res.on('finish', () => {
    if (res.statusCode < 500) return;
    if (isTestEnvironment && process.env.ALLOW_DIAG_5XX_IN_TEST !== 'true') return;
    const tok = extractSessionToken(req);
    const actorPayload = tok ? verifySignedToken(tok) : null;
    diagnosticsLogger.record({
      level: 'error',
      source: 'server',
      category: 'http_5xx',
      method: req.method,
      route: req.originalUrl || req.path,
      statusCode: res.statusCode,
      durationMs: Date.now() - startMs,
      message: `API ${req.method} ${req.path} returned HTTP ${res.statusCode}`,
      actor: actorPayload ? {
        memberId: actorPayload.twhMemberId || actorPayload.memberId || '',
        displayName: actorPayload.displayName || actorPayload.name || '',
        role: getPrimaryRoleInfo(getEffectiveCapabilities(actorPayload)).label,
      } : null,
    });
  });
  return next();
});

// Zero-dependency gzip compression for text/JSON/CSS/JS/SVG/manifest payloads >= 1 KB
const COMPRESSIBLE_CT_RE = /^(?:text\/|application\/(?:json|javascript|manifest\+json|xml)|image\/svg\+xml)/i;
app.use((req, res, next) => {
  if (req.method === 'HEAD') return next();
  const acceptEnc = String(req.headers['accept-encoding'] || '');
  if (!/\bgzip\b/i.test(acceptEnc)) return next();

  const origWrite = res.write.bind(res);
  const origEnd = res.end.bind(res);
  const chunks = [];
  let buffering = null; // null = undecided, true = buffer for gzip, false = pass through

  function decideMode() {
    if (buffering !== null) return buffering;
    if (res.getHeader('content-encoding')) {
      buffering = false;
      return false;
    }
    const ct = String(res.getHeader('content-type') || '');
    const status = res.statusCode || 200;
    if (status === 204 || status === 304 || !COMPRESSIBLE_CT_RE.test(ct)) {
      buffering = false;
      return false;
    }
    buffering = true;
    return true;
  }

  res.write = (chunk, encoding, cb) => {
    if (decideMode()) {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
      if (typeof encoding === 'function') encoding();
      else if (typeof cb === 'function') cb();
      return true;
    }
    return origWrite(chunk, encoding, cb);
  };

  res.end = (chunk, encoding, cb) => {
    if (decideMode()) {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
      const full = Buffer.concat(chunks);
      res.vary('Accept-Encoding');
      if (full.length >= 1024 && !res.headersSent) {
        zlib.gzip(full, { level: 6 }, (err, gzipped) => {
          if (!err && gzipped && !res.headersSent) {
            res.removeHeader('Content-Length');
            res.setHeader('Content-Encoding', 'gzip');
            res.setHeader('Content-Length', gzipped.length);
            return origEnd(gzipped, cb);
          }
          return origEnd(full, cb);
        });
        return true;
      }
      return origEnd(full, cb);
    }
    return origEnd(chunk, encoding, cb);
  };

  return next();
});

// Server-side smart view-mode routing (User-Agent + sticky troop_view_mode cookie)
const VIEW_MODE_COOKIE_NAME = 'troop_view_mode';

function parseViewModeCookie(req) {
  const cookies = parseCookies(req);
  const raw = String(cookies[VIEW_MODE_COOKIE_NAME] || '').trim().toLowerCase();
  return (raw === 'mobile' || raw === 'desktop') ? raw : '';
}

function isMobilePhoneUserAgent(req) {
  const chMobile = String(req?.headers?.['sec-ch-ua-mobile'] || '').trim();
  if (chMobile === '?1') return true;
  if (chMobile === '?0') return false;
  const ua = String(req?.headers?.['user-agent'] || '');
  if (!ua) return false;
  if (/iPad|Tablet|PlayBook|Silk/i.test(ua)) return false;
  if (/Macintosh/i.test(ua)) return false;
  return /iPhone|iPod|Android.*Mobile|Windows Phone|IEMobile|Opera Mini|BlackBerry|BB10|CriOS|FxiOS|EdgiOS|SamsungBrowser.*Mobile|\bMobile\b/i.test(ua);
}

function setViewModeCookie(res, mode) {
  if (mode !== 'mobile' && mode !== 'desktop') return;
  res.append('Set-Cookie', `${VIEW_MODE_COOKIE_NAME}=${mode}; Path=/; Max-Age=31536000; SameSite=Lax`);
}

function resolvePreferredViewMode(req, res) {
  const qView = String(req?.query?.view || '').trim().toLowerCase();
  if (qView === 'mobile' || qView === 'desktop') {
    setViewModeCookie(res, qView);
    return qView;
  }
  const cookieMode = parseViewModeCookie(req);
  if (cookieMode) return cookieMode;
  return isMobilePhoneUserAgent(req) ? 'mobile' : 'desktop';
}

app.use(canonicalHostRedirectMiddleware);
// Reject retired *.html page URLs immediately with 404 (use clean extensionless routes)
app.use((req, res, next) => {
  if (/\.html$/i.test(req.path || '')) {
    return res.status(404).type('text/plain').send('Not Found');
  }
  return next();
});
app.use(globalPageAuthMiddleware);

// Timed / permanent verbose HTTP request & sanitized header capture (zero overhead when off)
const VERBOSE_SKIP_PREFIXES = ['/shared/', '/icons/', '/images/', '/favicon', '/api/admin/diagnostics', '/api/telemetry/client-errors'];
app.use((req, res, next) => {
  if (!canRecordAutoServerDiag()) return next();
  const s = cachedAppSettings;
  const verboseAlways = s?.diagLogLevel === 'verbose';
  const verboseTimed = Boolean(s?.diagVerboseUntil && Date.parse(s.diagVerboseUntil) > Date.now());
  if (!verboseAlways && !verboseTimed) return next();

  const p = req.path || '';
  if (p === '/manifest.webmanifest' || p === '/sw.js' || VERBOSE_SKIP_PREFIXES.some((pfx) => p.startsWith(pfx))) {
    return next();
  }
  if ((p === '/healthz' || p === '/api/health') && req.query && req.query._probe !== undefined) {
    return next();
  }

  const startMs = Date.now();
  res.on('finish', () => {
    const durationMs = Date.now() - startMs;
    const tok = extractSessionToken(req);
    const actorPayload = req.user || (tok ? verifySignedToken(tok) : null);
    const reqHdrs = req.headers || {};
    const sanitizedHeaders = {
      request: {
        'user-agent': reqHdrs['user-agent'],
        referer: reqHdrs.referer,
        accept: reqHdrs.accept,
        'accept-language': reqHdrs['accept-language'],
        'sec-ch-ua': reqHdrs['sec-ch-ua'],
        'sec-ch-ua-mobile': reqHdrs['sec-ch-ua-mobile'],
        'sec-ch-ua-platform': reqHdrs['sec-ch-ua-platform'],
        'if-none-match': reqHdrs['if-none-match'],
        'x-forwarded-for': reqHdrs['x-forwarded-for'],
        'content-type': reqHdrs['content-type'],
        cookiePresent: Boolean(reqHdrs.cookie),
      },
      response: {
        'content-type': res.getHeader('content-type'),
        'cache-control': res.getHeader('cache-control'),
        etag: res.getHeader('etag'),
        'content-encoding': res.getHeader('content-encoding'),
        location: res.getHeader('location'),
      },
    };
    diagnosticsLogger.record({
      level: 'verbose',
      source: 'http',
      category: 'http_request',
      noCoalesce: true,
      method: req.method,
      route: req.originalUrl || p,
      statusCode: res.statusCode,
      durationMs,
      message: `${req.method} ${p} → HTTP ${res.statusCode} (${durationMs}ms)`,
      actor: actorPayload ? {
        memberId: actorPayload.twhMemberId || actorPayload.memberId || '',
        displayName: actorPayload.displayName || actorPayload.name || '',
        role: getPrimaryRoleInfo(getEffectiveCapabilities(actorPayload)).label,
      } : null,
      headers: sanitizedHeaders,
    });
  });
  return next();
});
app.use('/api', async (req, _res, next) => {
  if (req.path === '/health') return next();
  if (!cachedAppSettings || (!isTestEnvironment && !runtimeSecrets?.twhPassword)) {
    await ensureRuntimeConfigReady().catch(() => {});
  }
  return next();
});
const cachedHtmlTemplates = new Map();

function buildStaticGa4HeadSnippet(appSettings, { sendPageView = false } = {}) {
  if (!appSettings?.analyticsEnabled) return '';
  const mid = String(appSettings.gaMeasurementId || '').trim().toUpperCase();
  if (!/^G-[A-Z0-9]{4,24}$/.test(mid)) return '';
  const safeMid = escapeHtml(mid);
  const encodedMid = encodeURIComponent(mid);
  return `  <script async src="https://www.googletagmanager.com/gtag/js?id=${encodedMid}"></script>
  <script>
    window.dataLayer = window.dataLayer || [];
    window.gtag = window.gtag || function gtag(){window.dataLayer.push(arguments);};
    window.__troopStaticGaId = '${safeMid}';
    window.gtag('js', new Date());
    window.gtag('config', '${safeMid}', { allow_google_signals: false, allow_ad_personalization_signals: false, send_page_view: ${sendPageView ? 'true' : 'false'} });
  </script>\n`;
}

async function sendHtmlWithOptionalGa4(res, filename, { sendPageView = false } = {}) {
  if (!cachedAppSettings) {
    await ensureRuntimeConfigReady().catch(() => {});
  }
  const appSettings = cachedAppSettings || DEFAULT_APP_SETTINGS;
  const filePath = path.join(__dirname, 'public', filename);
  let template = isProductionRuntime() ? cachedHtmlTemplates.get(filename) : null;
  if (!template) {
    template = await fs.promises.readFile(filePath, 'utf8');
    if (isProductionRuntime()) cachedHtmlTemplates.set(filename, template);
  }
  const snippet = buildStaticGa4HeadSnippet(appSettings, { sendPageView });
  res.setHeader('Cache-Control', 'private, no-cache');
  if (!snippet) {
    return res.type('html').send(template);
  }
  const html = template.replace('</head>', `${snippet}</head>`);
  return res.type('html').send(html);
}

app.get('/', async (_req, res, next) => {
  try {
    return await sendHtmlWithOptionalGa4(res, 'index.html', { sendPageView: false });
  } catch (err) {
    return next(err);
  }
});
app.get('/setup', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'setup.html')));
app.get('/login', async (_req, res, next) => {
  try {
    return await sendHtmlWithOptionalGa4(res, 'login.html', { sendPageView: true });
  } catch (err) {
    return next(err);
  }
});
app.get('/coordinator', (req, res) => {
  const mode = resolvePreferredViewMode(req, res);
  res.setHeader('Vary', 'User-Agent, Sec-CH-UA-Mobile, Cookie');
  res.setHeader('Cache-Control', 'private, no-cache');
  const file = mode === 'mobile' ? 'coordinator-mobile.html' : 'coordinator.html';
  return res.sendFile(path.join(__dirname, 'public', file));
});
app.get('/coordinator-mobile', (_req, res) => {
  res.setHeader('Cache-Control', 'private, no-cache');
  return res.sendFile(path.join(__dirname, 'public', 'coordinator-mobile.html'));
});
let cachedCarpoolHtmlTemplate = null;

app.get('/carpool', async (req, res, next) => {
  try {
    const mode = resolvePreferredViewMode(req, res);
    res.setHeader('Vary', 'User-Agent, Sec-CH-UA-Mobile, Cookie');
    res.setHeader('Cache-Control', 'private, no-cache');
    const filePath = path.join(__dirname, 'public', 'carpool.html');
    const template = (isProductionRuntime() && cachedCarpoolHtmlTemplate)
      ? cachedCarpoolHtmlTemplate
      : await fs.promises.readFile(filePath, 'utf8');
    if (isProductionRuntime() && !cachedCarpoolHtmlTemplate) {
      cachedCarpoolHtmlTemplate = template;
    }
    const html = template.replace(
      '<div id="carpoolContent"',
      `<div id="carpoolContent" data-server-view-mode="${mode}" data-view-mode="${mode}"`,
    );
    return res.type('html').send(html);
  } catch (err) {
    return next(err);
  }
});
app.get('/events', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'events.html')));
app.get('/driver', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'driver.html')));
app.get('/roster', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'roster.html')));
app.get('/faq', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'faq.html')));
app.get('/notifications', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'notifications.html')));
app.get('/admin', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.get('/style-guide', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'style-guide.html')));
app.get('/seatbelt-law', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'seatbelt-law.html')));
app.get('/unsubscribe', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'unsubscribe.html')));
app.get('/driver/:id', (req, res) => {
  const eventId = req.params.id;
  if (!eventId || !/^\d+$/.test(eventId)) {
    return res.status(400).send('Invalid event ID');
  }
  return res.redirect(302, `/driver?id=${encodeURIComponent(eventId)}`);
});
app.get('/manifest.webmanifest', async (_req, res) => {
  try {
    const settings = await getAppSettings().catch(() => DEFAULT_APP_SETTINGS);
    const branding = getAppBranding(settings);
    const isDevManifest = !isProductionRuntime() && !isTestEnvironment;
    const manifestName = isDevManifest ? `${branding.displayName} (Dev)` : branding.displayName;
    const manifestShortName = isDevManifest
      ? `${branding.shortName.replace(/^Troop\s+/i, 'T')} Dev`
      : branding.shortName;
    res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    return res.json({
      id: '/',
      name: manifestName,
      short_name: manifestShortName,
      description: `${manifestName} — troop events, carpool coordination, compliance, and member logistics.`,
      start_url: '/',
      scope: '/',
      display: 'standalone',
      orientation: 'portrait-primary',
      background_color: '#f8fafc',
      theme_color: '#0f172a',
      icons: [
        { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
        { src: '/icons/icon-maskable-192.png', sizes: '192x192', type: 'image/png', purpose: 'maskable' },
        { src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      ],
    });
  } catch {
    return res.sendFile(path.join(__dirname, 'public', 'manifest.webmanifest'));
  }
});
app.use(express.static(path.join(__dirname, 'public'), {
  index: false,
  setHeaders(res, filePath) {
    if (filePath.endsWith('.webmanifest')) {
      res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      return;
    }
    if (filePath.endsWith('sw.js')) {
      res.setHeader('Cache-Control', 'no-cache');
      return;
    }
    const norm = filePath.replace(/\\/g, '/');
    if (norm.includes('/public/icons/') || norm.includes('/public/images/')) {
      res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
      return;
    }
    if (norm.includes('/public/shared/')) {
      res.setHeader('Cache-Control', 'no-cache');
    }
  },
}));

app.get(['/healthz', '/api/health'], async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const isFastClientProbe = Boolean(req.query && (req.query._probe !== undefined || req.query.fast === '1'));
  const sweepPromise = isFastClientProbe ? null : maybeRunOpportunisticJobs(req);
  const ua = String(req.headers?.['user-agent'] || '');
  const isGoogleProbe = /^GoogleHC\b/i.test(ua);
  // Keep Cloud Run startup/liveness probes and browser signal probes fast; external uptime monitors
  // wait for a due sweep so scale-to-zero containers keep CPU allocated until notifications/digests finish.
  if (sweepPromise && !isGoogleProbe && !isFastClientProbe) {
    await Promise.race([
      sweepPromise,
      new Promise((resolve) => {
        const t = setTimeout(resolve, 20000);
        if (t.unref) t.unref();
      }),
    ]);
  }
  res.status(200).send('OK');
});

// Host-agnostic opportunistic background notification sweep hook (zero-cron)
let lastOpportunisticCheckMs = 0;
let activeOpportunisticSweepPromise = null;

function maybeRunOpportunisticJobs(req) {
  if (!req || req.method !== 'GET') return null;
  const p = req.path || '';
  if (p === '/manifest.webmanifest' || p.startsWith('/shared/') || p.startsWith('/icons/') || p.startsWith('/setup') || p.startsWith('/login')) {
    return null;
  }
  if (isTestEnvironment && process.env.ALLOW_OPPORTUNISTIC_JOBS_IN_TEST !== 'true') {
    return null;
  }
  const now = Date.now();
  const checkIntervalMs = clampIntSetting(
    cachedAppSettings?.notifSweepCheckMinutes,
    DEFAULT_APP_SETTINGS.notifSweepCheckMinutes,
    1,
    1440,
  ) * 60 * 1000;
  if (activeOpportunisticSweepPromise) {
    return activeOpportunisticSweepPromise;
  }
  if (now - lastOpportunisticCheckMs < checkIntervalMs) {
    return null;
  }
  lastOpportunisticCheckMs = now;
  activeOpportunisticSweepPromise = (async () => {
    try {
      const settingsNow = await getAppSettings().catch(() => DEFAULT_APP_SETTINGS);
      if (settingsNow?.diagVerboseUntil && Date.parse(settingsNow.diagVerboseUntil) <= Date.now()) {
        await diagnosticsLogger.flush({ reason: 'verbose_window_expired' }).catch(() => null);
        await saveAppSettings({ diagVerboseUntil: null }, { userId: 'system', displayName: 'System Timer' }, { skipAudit: true }).catch(() => null);
      }
      // Unified notification digest sweep + proactive background refresh of stale cache/roster/* files + diagnostic log flush/prune
      await Promise.allSettled([
        runNotificationSweep({ source: 'opportunistic', dryRun: false, req }).catch(() => null),
        maybeRefreshStaleRosterCaches().catch(() => null),
        diagnosticsLogger.maybeRunMaintenance().catch(() => null),
      ]);
    } catch {
      // Never impact live user requests
    } finally {
      activeOpportunisticSweepPromise = null;
    }
  })();
  return activeOpportunisticSweepPromise;
}

app.use((req, _res, next) => {
  maybeRunOpportunisticJobs(req);
  next();
});

function sendDownload(res, buffer, cacheHit) {
  res.setHeader('X-Cache-Hit', String(cacheHit));
  res.setHeader('Content-Disposition', 'attachment; filename="troop_roster.csv"');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  return res.send(buffer);
}

// ============================================================
// Domain Storage Models & Compliance Engine (v0.3.1-alpha)
// ============================================================
const FAQS_PATH = 'config/faqs.json';
const MEMBER_PROFILES_PATH = 'users/member-profiles.json';

const DEFAULT_FAQS = [
  {
    slug: 'carpool-gas-reimbursement',
    category: 'Carpool',
    audience: 'Parents',
    pinned: true,
    title: 'Gas Cost Sharing & Driver Venmo Opt-In',
    body: [
      'Adult drivers can check the optional **Venmo reimbursement consent box** inside **Member & Driver Profile** on [Home](/) to share their Venmo handle with troop families for gas sharing.',
      '- When your Scout is placed in an opted-in driver\'s car, a dismissable **Venmo prompt** appears in your top notifications strip with a direct payment link.',
      '- Drivers who prefer not to share a Venmo handle remain opted out — their handle is never requested or displayed.',
    ].join('\n\n'),
  },
  {
    slug: 'annual-medical-forms',
    category: 'Compliance',
    audience: 'All',
    pinned: true,
    title: 'Annual Health & Medical Forms (Parts A, B & C)',
    body: [
      'Scouting America **Annual Health & Medical Record Parts A and B** are required for every troop outing and expire **12 months** from the completion month (last day of that month).',
      '- Forms must remain valid through the **end date** of every attended trip, not only departure.',
      '- **Part C** (physician physical exam) is required for trips lasting longer than **72 hours** such as summer camp or high-adventure treks.',
    ].join('\n\n'),
  },
  {
    slug: 'adult-driver-training',
    category: 'Compliance',
    audience: 'Adults',
    pinned: false,
    title: 'Adult Driver Safety & Training Requirements (SYT, AB-506, Live Scan)',
    body: [
      'All adults transporting scouts or staying overnight must hold current:',
      '- **BSA Safeguarding Youth Training (`SYT` / `YPT`)**',
      '- **California AB-506** mandated reporter training',
      '- **DOJ Live Scan** background fingerprinting',
      'Adult compliance must remain current through the end of each attended outing and appears on [Home](/) as well as on event carpool rosters.',
    ].join('\n\n'),
  },
  {
    slug: 'updating-contact-info',
    category: 'Account',
    audience: 'All',
    pinned: false,
    title: 'Updating Contact, Vehicle & Email Information',
    body: [
      'Adults can edit phone numbers, street address, vehicle details, seat belt count, allergies, and linked scouts\' contact details directly from **Member & Driver Profile** on [Home](/) — saves write straight back to TroopWebHost.',
      'Because primary email addresses control troop accounts and 6-digit login codes, click **Request Email Change** in your profile when an email address needs updating.',
    ].join('\n\n'),
  },
];

function sanitizeFaqSlug(raw, fallbackTitle = '') {
  const base = String(raw || fallbackTitle || 'faq-item')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return base || `faq-${Date.now()}`;
}

function normalizeFaqsList(list) {
  const arr = Array.isArray(list) ? list : [];
  const seen = new Set();
  const clean = [];
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue;
    const title = String(item.title || '').trim().slice(0, 180);
    const body = String(item.body || '').trim().slice(0, 4000);
    if (!title || !body) continue;
    let slug = sanitizeFaqSlug(item.slug, title);
    while (seen.has(slug)) {
      slug = `${slug.slice(0, 70)}-${clean.length + 1}`;
    }
    seen.add(slug);
    clean.push({
      slug,
      title,
      body,
      category: String(item.category || 'General').trim().slice(0, 60) || 'General',
      audience: ['All', 'Parents', 'Adults', 'Scouts'].includes(item.audience) ? item.audience : 'All',
      pinned: Boolean(item.pinned),
      membersOnly: Boolean(item.membersOnly),
      updatedAt: item.updatedAt || null,
      updatedBy: item.updatedBy || null,
    });
  }
  return clean;
}

async function readFaqs() {
  try {
    const data = await storage.readJson(FAQS_PATH);
    if (Array.isArray(data)) {
      return normalizeFaqsList(data);
    }
    if (data && Array.isArray(data.faqs)) {
      return normalizeFaqsList(data.faqs);
    }
  } catch {
    // Fall back to pre-seeded defaults only if storage read fails
  }
  return DEFAULT_FAQS.map((f) => ({ ...f, membersOnly: Boolean(f.membersOnly) }));
}

async function saveFaqs(faqs, actor = {}) {
  const normalized = normalizeFaqsList(faqs);
  const nowIso = new Date().toISOString();
  const actorMeta = {
    userId: actor?.userId || null,
    displayName: actor?.displayName || actor?.name || 'Coordinator',
    authMethod: actor?.authMethod || 'session',
  };
  await storage.writeJson(
    FAQS_PATH,
    {
      faqs: normalized,
      updatedAt: nowIso,
      updatedBy: actorMeta,
    },
    `config: update FAQs by ${actorMeta.displayName}`,
  );
  return normalized;
}

function normalizeVenmoHandle(raw) {
  const clean = String(raw || '').trim().replace(/^@+/, '').replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 39);
  return clean ? `@${clean}` : '';
}

async function readMemberProfiles() {
  try {
    const data = await storage.readJson(MEMBER_PROFILES_PATH);
    if (data && typeof data === 'object' && data.members && typeof data.members === 'object') {
      return { members: data.members, updatedAt: data.updatedAt || null };
    }
  } catch {
    // Default empty doc
  }
  return { members: {}, updatedAt: null };
}

function getCanonicalPersonKey(memberName) {
  return normalizeFullName(memberName).split(' ').filter(Boolean).sort().join(' ');
}

function findMemberProfileKey(profilesDoc, memberRef) {
  const members = profilesDoc?.members;
  if (!members || typeof members !== 'object') return null;
  const ref = normalizeMemberRef(memberRef);
  if (!ref.twhMemberId && !ref.memberId && !ref.userId && !ref.name) return null;

  if (ref.twhMemberId && Object.prototype.hasOwnProperty.call(members, ref.twhMemberId)) {
    return ref.twhMemberId;
  }
  if (ref.memberId && Object.prototype.hasOwnProperty.call(members, ref.memberId)) {
    return ref.memberId;
  }
  if (ref.userId) {
    const uidKey = `user:${ref.userId.toLowerCase()}`;
    if (Object.prototype.hasOwnProperty.call(members, uidKey)) {
      return uidKey;
    }
  }

  for (const [k, entry] of Object.entries(members)) {
    if (!entry || typeof entry !== 'object') continue;
    if (ref.twhMemberId && entry.twhMemberId === ref.twhMemberId) return k;
    if (ref.memberId && (entry.memberId === ref.memberId || entry.twhMemberId === ref.memberId)) return k;
    if (ref.userId && entry.userId && String(entry.userId).trim().toLowerCase() === ref.userId.toLowerCase()) return k;
  }

  if (!ref.name) return null;

  const directKey = normalizeFullName(ref.name);
  if (directKey && Object.prototype.hasOwnProperty.call(members, directKey)) {
    return directKey;
  }

  for (const variation of getNameVariations(ref.name)) {
    const varKey = normalizeFullName(variation);
    if (varKey && Object.prototype.hasOwnProperty.call(members, varKey)) {
      return varKey;
    }
  }

  for (const [k, entry] of Object.entries(members)) {
    if (entry?.name && areExactSamePersonName(entry.name, ref.name)) {
      return k;
    }
    if (!entry?.name && !isCanonicalMemberIdString(k) && areExactSamePersonName(k, ref.name)) {
      return k;
    }
  }
  return null;
}

function getMemberProfileEntry(profilesDoc, memberRef) {
  const ref = normalizeMemberRef(memberRef);
  const matchedKey = findMemberProfileKey(profilesDoc, ref);
  const raw = matchedKey && profilesDoc?.members ? profilesDoc.members[matchedKey] : null;
  if (!raw || typeof raw !== 'object') {
    return {
      memberId: ref.twhMemberId || ref.memberId || null,
      twhMemberId: ref.twhMemberId || null,
      userId: ref.userId || null,
      name: ref.name,
      venmoShareConsent: false,
      venmoHandle: '',
      boosterStatus: '',
      dismissedNotifications: {},
      notificationPrefs: {},
      updatedAt: null,
    };
  }
  const consent = Boolean(raw.venmoShareConsent);
  return {
    memberId: raw.memberId || ref.twhMemberId || ref.memberId || matchedKey,
    twhMemberId: raw.twhMemberId || ref.twhMemberId || null,
    userId: raw.userId || ref.userId || null,
    name: raw.name || ref.name,
    venmoShareConsent: consent,
    venmoHandle: consent ? normalizeVenmoHandle(raw.venmoHandle || '') : '',
    boosterStatus: raw.boosterStatus === 'needs_booster' ? 'needs_booster' : '',
    dismissedNotifications: (raw.dismissedNotifications && typeof raw.dismissedNotifications === 'object')
      ? raw.dismissedNotifications
      : {},
    notificationPrefs: (raw.notificationPrefs && typeof raw.notificationPrefs === 'object')
      ? raw.notificationPrefs
      : {},
    updatedAt: raw.updatedAt || null,
  };
}

async function updateMemberProfileEntry({
  memberId = '',
  twhMemberId = '',
  userId = '',
  memberName = '',
  patch = {},
  actor = {},
}) {
  const ref = normalizeMemberRef({ memberId, twhMemberId, userId, name: memberName });
  const canonicalIdKey = ref.twhMemberId || ref.memberId || (ref.userId ? `user:${ref.userId.toLowerCase()}` : '');
  const fallbackKey = normalizeFullName(ref.name);
  if (!canonicalIdKey && !fallbackKey) throw new Error('Member ID or name is required.');

  let resultEntry = null;
  await storage.updateJson(
    MEMBER_PROFILES_PATH,
    (latestDoc) => {
      const doc = (latestDoc && typeof latestDoc === 'object')
        ? { members: { ...(latestDoc.members && typeof latestDoc.members === 'object' ? latestDoc.members : {}) }, updatedAt: latestDoc.updatedAt || null }
        : { members: {}, updatedAt: null };
      const existingKey = findMemberProfileKey(doc, ref);
      const prev = getMemberProfileEntry(doc, ref);
      const preferredKey = canonicalIdKey || existingKey || fallbackKey;
      const nowIso = new Date().toISOString();

      const nextConsent = patch.venmoShareConsent !== undefined
        ? Boolean(patch.venmoShareConsent)
        : prev.venmoShareConsent;
      const rawHandle = patch.venmoHandle !== undefined ? patch.venmoHandle : prev.venmoHandle;
      const nextHandle = nextConsent ? normalizeVenmoHandle(rawHandle) : '';
      const nextBooster = patch.boosterStatus !== undefined
        ? (patch.boosterStatus === 'needs_booster' ? 'needs_booster' : '')
        : prev.boosterStatus;
      const nextDismissed = (patch.dismissedNotifications && typeof patch.dismissedNotifications === 'object')
        ? { ...prev.dismissedNotifications, ...patch.dismissedNotifications }
        : prev.dismissedNotifications;
      // Prune stale notification dismissals older than 90 days to keep profile storage compact
      const dismissCutoffMs = Date.now() - 90 * 86400000;
      for (const [dk, dv] of Object.entries(nextDismissed)) {
        const ts = dv?.dismissedAt ? Date.parse(dv.dismissedAt) : (typeof dv === 'string' ? Date.parse(dv) : NaN);
        if (Number.isFinite(ts) && ts < dismissCutoffMs) delete nextDismissed[dk];
      }
      const nextNotifPrefs = (patch.notificationPrefs && typeof patch.notificationPrefs === 'object')
        ? { ...(prev.notificationPrefs || {}), ...patch.notificationPrefs }
        : (prev.notificationPrefs || {});

      const consentChanged = nextConsent !== prev.venmoShareConsent;
      const handleChanged = nextHandle !== prev.venmoHandle;
      const boosterChanged = nextBooster !== prev.boosterStatus;
      const dismissedChanged = Boolean(
        patch.dismissedNotifications && typeof patch.dismissedNotifications === 'object'
        && Object.keys(patch.dismissedNotifications).some((dk) => prev.dismissedNotifications[dk] !== nextDismissed[dk]),
      );
      const notifChanged = Boolean(
        patch.notificationPrefs && typeof patch.notificationPrefs === 'object'
        && JSON.stringify(prev.notificationPrefs || {}) !== JSON.stringify(nextNotifPrefs),
      );

      const needsMigration = Boolean(existingKey && preferredKey && existingKey !== preferredKey);
      if (existingKey && !needsMigration && !consentChanged && !handleChanged && !boosterChanged && !dismissedChanged && !notifChanged) {
        resultEntry = prev;
        return undefined; // No change — skip write
      }

      const entry = {
        memberId: canonicalIdKey || prev.memberId || preferredKey,
        twhMemberId: ref.twhMemberId || prev.twhMemberId || null,
        userId: ref.userId || prev.userId || null,
        name: prev.name || ref.name || '',
        venmoShareConsent: nextConsent,
        venmoHandle: nextHandle,
        boosterStatus: nextBooster,
        dismissedNotifications: nextDismissed,
        notificationPrefs: nextNotifPrefs,
        updatedAt: nowIso,
        updatedBy: {
          userId: actor?.userId || null,
          displayName: actor?.displayName || actor?.name || ref.name || canonicalIdKey,
        },
      };

      if (needsMigration) {
        delete doc.members[existingKey];
      }
      doc.members[preferredKey] = entry;
      doc.updatedAt = nowIso;
      resultEntry = entry;
      return doc;
    },
    `users: update profile for ${ref.name || canonicalIdKey}`,
  );
  return resultEntry;
}

// --- Milestone 2 Global Authentication Routes ---
function buildUserSessionPayload(userRecord, securityMaps, crossRefMaps, authMethod, opts = {}) {
  const baseCaps = resolveUserCapabilities(userRecord, securityMaps);
  const isOwnerEmail = Boolean(opts?.isOwnerEmail);
  const verifiedEmail = String(opts?.verifiedEmail || '').trim().toLowerCase();
  const capabilities = isOwnerEmail
    ? {
      ...baseCaps,
      canView: true,
      canCoordinate: true,
      canAdmin: true,
    }
    : baseCaps;

  const rosterSummary = cache.rosterSummary;
  const rosterMember = resolveRosterMemberByIdentity(rosterSummary, {
    userId: userRecord.userId,
    memberId: userRecord.memberId,
    twhMemberId: userRecord.twhMemberId,
    name: userRecord.name,
  });

  let relatedScouts = [];
  if (crossRefMaps?.adultToScouts && userRecord.name) {
    for (const v of getNameVariations(userRecord.name)) {
      const found = crossRefMaps.adultToScouts.get(v);
      if (found && found.length > 0) {
        relatedScouts = found.map((s) => {
          const sRoster = resolveRosterMemberByIdentity(rosterSummary, s) || s;
          return {
            memberId: sRoster.memberId || s.memberId || null,
            twhMemberId: sRoster.twhMemberId || s.twhMemberId || null,
            userId: sRoster.userId || s.userId || null,
            name: s.name,
            displayName: s.displayName || toDisplayName(s.name),
            patrol: s.patrol || '',
          };
        });
        break;
      }
    }
  }

  const now = Date.now();
  return {
    sessionType: 'user_session',
    authMethod,
    userId: userRecord.userId,
    memberId: rosterMember?.memberId || userRecord.memberId || buildCanonicalMemberId(userRecord),
    twhMemberId: rosterMember?.twhMemberId || userRecord.twhMemberId || null,
    name: userRecord.name,
    displayName: userRecord.displayName || toDisplayName(userRecord.name),
    isAdult: Boolean(userRecord.isAdult),
    roles: userRecord.roles || [],
    capabilities,
    ...(isOwnerEmail ? { isOwnerEmail: true, email: verifiedEmail || null } : {}),
    relatedScouts,
    role: capabilities.canCoordinate ? 'coordinator' : 'viewer',
    authAt: now,
    exp: now + getSessionMaxAgeMs(),
  };
}

function computeAnalyticsUserId(memberLike) {
  if (!memberLike || !memberLike.isAdult) return null;
  const rawTwhId = String(memberLike.twhMemberId || '').trim();
  const rawMemberId = String(memberLike.memberId || '').trim();
  const twhMatch = rawTwhId.match(/^adult:(\d+)$/i) || rawMemberId.match(/^adult:(\d+)$/i);
  if (twhMatch) {
    return `twh_${twhMatch[1]}`;
  }
  const seed = String(rawMemberId || memberLike.userId || memberLike.name || '').trim();
  if (!seed) return null;
  const digest = crypto.createHmac('sha256', getActiveSessionSecret()).update(`ga4-adult:${seed}`).digest('hex').slice(0, 10);
  return `u_${digest}`;
}

function buildAdultAnalyticsDirectory(summary) {
  const uniqueMembers = Array.isArray(summary?.members)
    ? summary.members
    : (summary?.membersByName instanceof Map
      ? Array.from(new Set(summary.membersByName.values()))
      : []);
  const out = [];
  for (const m of uniqueMembers) {
    if (!m || !m.isAdult) continue;
    const nameLower = String(m.name || '').toLowerCase();
    const rawSecUser = summary?.security?.usersByRoleName?.get(`adult:${nameLower}`)
      || summary?.security?.usersByName?.get(nameLower)
      || null;
    const secUser = (rawSecUser && rawSecUser.isAdult) ? rawSecUser : null;
    const caps = secUser
      ? resolveUserCapabilities(secUser, summary?.security)
      : { canView: true, canDrive: false, canCoordinate: false, canAdmin: false };
    const roleInfo = getPrimaryRoleInfo(caps);
    const analyticsUserId = computeAnalyticsUserId(m);
    if (!analyticsUserId) continue;
    out.push({
      displayName: m.displayName || toDisplayName(m.name),
      primaryRole: roleInfo.label,
      twhMemberId: m.twhMemberId || null,
      analyticsUserId,
    });
  }
  out.sort((a, b) => String(a.displayName || '').localeCompare(String(b.displayName || '')));
  return out;
}

function issueUserSession(res, userRecord, securityMaps, crossRefMaps, authMethod, opts = {}) {
  const payload = buildUserSessionPayload(userRecord, securityMaps, crossRefMaps, authMethod, opts);
  const token = createSignedToken(payload);
  setSessionCookie(res, token);
  const primaryRole = getPrimaryRoleInfo(payload.capabilities);
  recordAuthLoginDiagnostic({ user: payload, authMethod });
  return { token, user: { ...payload, primaryRole } };
}

function issueOwnerEmailSession(res, ownerEmail) {
  const cleanEmail = String(ownerEmail || '').trim().toLowerCase();
  const now = Date.now();
  const capabilities = { canView: true, canDrive: false, canCoordinate: true, canAdmin: true };
  const payload = {
    sessionType: 'user_session',
    authMethod: 'owner_email',
    isOwnerEmail: true,
    userId: 'owner',
    name: 'Site Owner',
    displayName: 'Site Owner',
    email: cleanEmail,
    isAdult: true,
    roles: ['Site Administrator'],
    capabilities,
    relatedScouts: [],
    role: 'coordinator',
    authAt: now,
    exp: now + getSessionMaxAgeMs(),
  };
  const token = createSignedToken(payload);
  setSessionCookie(res, token);
  const primaryRole = getPrimaryRoleInfo(capabilities);
  recordAuthLoginDiagnostic({ user: payload, authMethod: 'owner_email' });
  return { token, user: { ...payload, primaryRole } };
}

const emailOtpChallenges = new Map();
const consumedOtpJtis = new Map(); // jti -> expiresAt (replay protection for stateless OTP cookies)
const emailRateByAddr = new Map();
const emailRateByIp = new Map();
const twhLoginRateByKey = new Map();
const AUTH_MAP_MAX_ENTRIES = 2000;
const AUTH_RATE_WINDOW_MS = 15 * 60 * 1000;

function pruneAuthMaps(now = Date.now()) {
  for (const [key, ch] of emailOtpChallenges.entries()) {
    if (!ch || (ch.expiresAt && now > ch.expiresAt)) {
      emailOtpChallenges.delete(key);
    }
  }
  for (const [jti, exp] of consumedOtpJtis.entries()) {
    if (!exp || now > exp) consumedOtpJtis.delete(jti);
  }
  for (const store of [emailRateByAddr, emailRateByIp, twhLoginRateByKey]) {
    for (const [key, hits] of store.entries()) {
      const fresh = Array.isArray(hits) ? hits.filter((ts) => now - ts < AUTH_RATE_WINDOW_MS) : [];
      if (fresh.length === 0) store.delete(key);
      else if (fresh.length !== hits.length) store.set(key, fresh);
    }
  }
  // Safety cap against memory spikes on small containers
  for (const store of [emailOtpChallenges, consumedOtpJtis, emailRateByAddr, emailRateByIp, twhLoginRateByKey]) {
    while (store.size > AUTH_MAP_MAX_ENTRIES) {
      const oldestKey = store.keys().next().value;
      if (oldestKey === undefined) break;
      store.delete(oldestKey);
    }
  }
}

const authPruneInterval = setInterval(() => pruneAuthMaps(), 10 * 60 * 1000);
if (authPruneInterval.unref) authPruneInterval.unref();

function resetAuthRateLimits() {
  emailOtpChallenges.clear();
  consumedOtpJtis.clear();
  emailRateByAddr.clear();
  emailRateByIp.clear();
  twhLoginRateByKey.clear();
}

function getClientIp(req) {
  const fwd = req.headers?.['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0].trim();
  }
  return String(req.ip || req.socket?.remoteAddress || 'unknown');
}

function checkSlidingRateLimit(store, key, maxHits, windowMs) {
  const now = Date.now();
  if (store.size > 250) pruneAuthMaps(now);
  const prev = (store.get(key) || []).filter((ts) => now - ts < windowMs);
  if (prev.length >= maxHits) {
    const oldest = prev[0];
    const retryAfterSeconds = Math.max(1, Math.ceil((windowMs - (now - oldest)) / 1000));
    store.set(key, prev);
    return { allowed: false, retryAfterSeconds };
  }
  prev.push(now);
  store.set(key, prev);
  return { allowed: true, retryAfterSeconds: 0 };
}

app.get('/api/setup/status', async (req, res) => {
  try {
    const state = await getSetupState();
    const settings = cachedAppSettings || DEFAULT_APP_SETTINGS;
    return res.json({
      ...state,
      ownerVerified: state.phase1Ready ? isAuthenticatedRealAdmin(req) : false,
      docsBaseUrl: getDocsBaseUrl(),
      branding: getAppBranding(settings),
      hostEnvSummary: buildHostEnvSummary(),
      defaults: {
        organizationName: settings.organizationName || '',
        appName: settings.appName || '',
        publicBaseUrl: settings.publicBaseUrl || '',
        twhTroopUrl: settings.twhTroopUrl || '',
        twhUsername: settings.twhUsername || '',
        eventHorizonDays: settings.eventHorizonDays || DEFAULT_APP_SETTINGS.eventHorizonDays,
        defaultDepartureLocation: settings.defaultDepartureLocation || DEFAULT_APP_SETTINGS.defaultDepartureLocation,
        coordinatorNotifyEmails: settings.coordinatorNotifyEmails || process.env.NOTIFY_COORDINATOR_EMAILS || '',
        emailProvider: settings.emailProvider || 'auto',
        emailFrom: settings.emailFrom || process.env.EMAIL_FROM || '',
        smtpHost: settings.smtpHost || process.env.SMTP_HOST || '',
        smtpPort: settings.smtpPort || process.env.SMTP_PORT || '',
        smtpSecure: settings.smtpSecure || 'auto',
        smtpUser: settings.smtpUser || process.env.SMTP_USER || process.env.GMAIL_USER || '',
        dataDir: String(process.env.DATA_DIR || '').trim(),
        githubRepo: String(process.env.GITHUB_DATA_REPO || '').trim(),
        githubBranch: String(process.env.GITHUB_DATA_BRANCH || 'main').trim() || 'main',
        analyticsEnabled: Boolean(settings.analyticsEnabled),
        gaMeasurementId: settings.gaMeasurementId || '',
      },
    });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to inspect setup status.' });
  }
});

app.get('/api/setup/generate-key', async (req, res) => {
  try {
    const state = await getSetupState();
    if (!state.setupRequired && !isAuthenticatedRealAdmin(req)) {
      return res.status(403).json({ error: 'Initial setup has already been completed. Use /admin instead.' });
    }
    return res.json({ key: generateMasterKey() });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to generate master key.' });
  }
});

app.post('/api/setup/encrypt-env', async (req, res) => {
  try {
    const state = await getSetupState();
    if (!state.setupRequired) {
      return res.status(403).json({ error: 'Initial setup has already been completed. Use /admin instead.' });
    }
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const plaintext = String(body.value ?? '');
    if (!plaintext.trim()) {
      return res.status(400).json({ error: 'A non-empty secret value is required to encrypt.' });
    }
    const useServerKey = body.useServerKey === true;
    const effectiveKey = useServerKey && secretsVault.hasMasterKey()
      ? getRawMasterKey(process.env)
      : String(body.masterKey || '').trim();
    if (effectiveKey.length < 16) {
      return res.status(400).json({ error: 'Master key (min 16 characters) is required to encrypt environment values.' });
    }
    return res.json({
      ok: true,
      encrypted: encryptEnvValue(plaintext, effectiveKey),
    });
  } catch (error) {
    return res.status(400).json({ error: error.message || 'Failed to encrypt environment value.' });
  }
});

app.post('/api/setup/email/test', async (req, res) => {
  try {
    const state = await getSetupState();
    if (!state.setupRequired) {
      return res.status(403).json({ ok: false, error: 'Initial setup has already been completed. Use /admin instead.' });
    }
    if (!state.phase1Ready) {
      return res.status(400).json({ ok: false, error: 'Please complete all Phase 1 environment variables before testing outbound email.' });
    }

    const ipRate = checkSlidingRateLimit(emailRateByIp, getClientIp(req), 15, 15 * 60 * 1000);
    if (!ipRate.allowed) {
      return res.status(429).json({
        ok: false,
        error: `Too many connection test attempts from this network. Try again in ${ipRate.retryAfterSeconds}s.`,
        retryAfterSeconds: ipRate.retryAfterSeconds,
      });
    }

    const result = await notifier.verifyConnection();
    return res.status(result.ok ? 200 : 400).json(result);
  } catch (error) {
    return res.status(500).json({ ok: false, error: error.message || 'Unable to test email connection.' });
  }
});

app.post('/api/setup/owner-email/start', async (req, res) => {
  try {
    const state = await getSetupState();
    if (!state.setupRequired) {
      return res.status(403).json({ error: 'Initial setup has already been completed. Use /admin instead.' });
    }
    if (!state.phase1Ready) {
      return res.status(400).json({ error: 'Please complete all Phase 1 environment variables before verifying Owner Email.' });
    }

    const ownerEmail = getOwnerEmail();
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'Please enter a valid email address.' });
    }
    if (!ownerEmail || email !== ownerEmail) {
      return res.status(403).json({ error: 'Entered email does not match OWNER_EMAIL configured in host environment variables.' });
    }

    const ipRate = checkSlidingRateLimit(emailRateByIp, getClientIp(req), 20, 15 * 60 * 1000);
    if (!ipRate.allowed) {
      return res.status(429).json({
        error: `Too many verification attempts from this network. Try again in ${ipRate.retryAfterSeconds}s.`,
        retryAfterSeconds: ipRate.retryAfterSeconds,
      });
    }

    const now = Date.now();
    const addrKey = `setup:${email}`;
    const prevAddrHits = (emailRateByAddr.get(addrKey) || []).filter((ts) => now - ts < 15 * 60 * 1000);
    if (prevAddrHits.length > 0 && now - prevAddrHits[prevAddrHits.length - 1] < 30 * 1000) {
      const waitSec = Math.max(1, Math.ceil((30 * 1000 - (now - prevAddrHits[prevAddrHits.length - 1])) / 1000));
      return res.status(429).json({
        error: `Please wait ${waitSec}s before requesting another verification code.`,
        retryAfterSeconds: waitSec,
      });
    }
    if (prevAddrHits.length >= 5) {
      return res.status(429).json({
        error: 'Too many verification code requests. Please wait 15 minutes and try again.',
        retryAfterSeconds: 900,
      });
    }

    const code = String(crypto.randomInt(100000, 1000000));
    const codeHash = crypto.createHmac('sha256', getActiveSessionSecret()).update(`setup:${email}:${code}`).digest();
    emailOtpChallenges.set(addrKey, {
      codeHash,
      expiresAt: now + 15 * 60 * 1000,
      attempts: 0,
      createdAt: now,
    });

    const brandName = getAppBranding(await getAppSettings().catch(() => DEFAULT_APP_SETTINGS)).displayName;
    const brandEsc = brandName.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const sendRes = await notifier.sendEmail({
      to: email,
      subject: `Security Code: ${code}`,
      text: [
        `Your ${brandName} initial setup security code is:`,
        '',
        code,
        '',
        `Enter this 6-digit one-time passcode (OTP) in the setup wizard within 15 minutes to confirm Owner Email (${ownerEmail}) and continue setup.`,
      ].join('\n'),
      html: `
        <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0f172a;line-height:1.5;max-width:460px;">
          <h2 style="margin:0 0 12px;color:#1e3a8a;">${brandEsc} Setup Security Code</h2>
          <p style="margin:0 0 14px;">Your ${brandEsc} initial setup security code is:</p>
          <div style="font-size:28px;font-weight:800;letter-spacing:4px;padding:14px 18px;background:#f1f5f9;border-radius:10px;text-align:center;color:#0f172a;font-family:ui-monospace,monospace;">${code}</div>
          <p style="margin:14px 0 0;font-size:13px;color:#64748b;">This 6-digit one-time passcode (OTP) expires in 15 minutes and can only be used once.</p>
        </div>
      `.trim(),
      threadKey: 'otp',
      threadTopic: `${brandName} Sign-In`,
    });

    if (!sendRes || !sendRes.delivered) {
      emailOtpChallenges.delete(addrKey);
      return res.status(502).json({
        error: sendRes?.error || sendRes?.skippedReason || 'Unable to deliver verification email.',
        providerError: sendRes?.error || sendRes?.skippedReason || null,
        provider: sendRes?.provider || 'in-app',
      });
    }

    prevAddrHits.push(now);
    emailRateByAddr.set(addrKey, prevAddrHits);
    return res.json({
      ok: true,
      status: 'code_sent',
      maskedEmail: maskEmail(ownerEmail),
      expiresInMinutes: 15,
      resendCooldownSeconds: 30,
    });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Unable to send owner verification code.' });
  }
});

app.post('/api/setup/owner-email/verify', async (req, res) => {
  try {
    const state = await getSetupState();
    if (!state.setupRequired) {
      return res.status(403).json({ error: 'Initial setup has already been completed. Use /admin instead.' });
    }
    if (!state.phase1Ready) {
      return res.status(400).json({ error: 'Please complete all Phase 1 environment variables before verifying Owner Email.' });
    }

    const ownerEmail = getOwnerEmail();
    const email = String(req.body?.email || '').trim().toLowerCase();
    const code = String(req.body?.code || '').replace(/[\s-]+/g, '');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !/^\d{6}$/.test(code)) {
      return res.status(400).json({ error: 'Valid email address and 6-digit code are required.' });
    }
    if (!ownerEmail || email !== ownerEmail) {
      return res.status(403).json({ error: 'Entered email does not match OWNER_EMAIL configured in host environment variables.' });
    }

    const addrKey = `setup:${email}`;
    const challenge = emailOtpChallenges.get(addrKey);
    if (!challenge || Date.now() > challenge.expiresAt) {
      if (challenge) emailOtpChallenges.delete(addrKey);
      return res.status(401).json({ error: 'Verification code is invalid or expired. Please request a new code.' });
    }

    const expectedHash = crypto.createHmac('sha256', getActiveSessionSecret()).update(`setup:${email}:${code}`).digest();
    const matchesCode = expectedHash.length === challenge.codeHash.length
      && crypto.timingSafeEqual(expectedHash, challenge.codeHash);

    if (!matchesCode) {
      challenge.attempts += 1;
      if (challenge.attempts >= 5) {
        emailOtpChallenges.delete(addrKey);
        return res.status(429).json({ error: 'Too many incorrect code attempts. Please request a new 6-digit code.' });
      }
      return res.status(401).json({ error: 'Incorrect 6-digit code. Please check your email and try again.' });
    }

    emailOtpChallenges.delete(addrKey);
    const { user } = issueOwnerEmailSession(res, ownerEmail);

    await storage.appendAuditEntry('settings', {
      eventId: 'app-settings',
      entryType: 'setting',
      action: 'owner_email_verified',
      timestamp: new Date().toISOString(),
      actor: { userId: 'owner', displayName: 'Site Owner', authMethod: 'owner_email' },
      maskedEmail: maskEmail(ownerEmail),
      summary: `Bootstrap owner email verified (${maskEmail(ownerEmail)}) during initial setup.`,
    }).catch(() => {});

    return res.json({ ok: true, ownerVerified: true, user });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to verify owner email code.' });
  }
});

function resolveSetupTwhCredentials(body, currentSettings) {
  const troopUrlInput = String(body?.twhTroopUrl || '').trim();
  const usernameInput = String(body?.twhUsername || '').trim();
  const passwordInput = String(body?.twhPassword || '');
  const effUrl = troopUrlInput || currentSettings?.twhTroopUrl || '';
  const effUser = usernameInput || currentSettings?.twhUsername || '';
  const effPass = passwordInput || String(runtimeSecrets?.twhPassword || '').trim();
  return { troopUrlInput, usernameInput, passwordInput, effUrl, effUser, effPass };
}

app.post('/api/setup/twh/test', async (req, res) => {
  try {
    const state = await getSetupState();
    if (!state.setupRequired) {
      return res.status(403).json({ ok: false, connected: false, error: 'Initial setup has already been completed. Use /admin instead.' });
    }
    if (!state.phase1Ready) {
      return res.status(400).json({ ok: false, connected: false, error: 'Please complete Phase 1 environment variables first.' });
    }
    if (!isAuthenticatedRealAdmin(req)) {
      return res.status(401).json({ ok: false, connected: false, error: 'Please verify your OWNER_EMAIL first before testing TroopWebHost.' });
    }

    const currentSettings = await getAppSettings();
    const { effUrl, effUser, effPass } = resolveSetupTwhCredentials(req.body, currentSettings);
    if (!effUrl || !effUser || !effPass) {
      return res.status(400).json({ ok: false, connected: false, error: 'TroopWebHost URL, service username, and password are required.' });
    }

    const testSess = await authenticateTroopWebHost(
      { troopUrl: effUrl, username: effUser, password: effPass },
      true,
      false,
    );
    if (!testSess || !testSess.isLoggedIn) {
      return res.status(400).json({
        ok: false,
        connected: false,
        error: 'TroopWebHost rejected those credentials. Please check your URL, username, and password.',
      });
    }
    return res.json({ ok: true, connected: true, troopUrl: effUrl, username: effUser });
  } catch (error) {
    return res.status(400).json({ ok: false, connected: false, error: error.message || 'TroopWebHost connection test failed.' });
  }
});

app.post('/api/setup/twh', async (req, res) => {
  try {
    const state = await getSetupState();
    if (!state.setupRequired) {
      return res.status(403).json({ ok: false, saved: false, error: 'Initial setup has already been completed. Use /admin instead.' });
    }
    if (!state.phase1Ready) {
      return res.status(400).json({ ok: false, saved: false, error: 'Please complete Phase 1 environment variables first.' });
    }
    if (!isAuthenticatedRealAdmin(req)) {
      return res.status(401).json({ ok: false, saved: false, error: 'Please verify your OWNER_EMAIL first before configuring TroopWebHost.' });
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const currentSettings = await getAppSettings();
    const { passwordInput, effUrl, effUser, effPass } = resolveSetupTwhCredentials(body, currentSettings);

    if (!effUrl || !effUser || !effPass) {
      return res.status(400).json({ ok: false, saved: false, error: 'TroopWebHost URL, service username, and password are required.' });
    }

    const actor = { userId: 'owner', displayName: 'Site Owner', authMethod: 'owner_email' };
    const twhPatch = {
      twhTroopUrl: effUrl,
      twhUsername: effUser,
    };
    if (typeof body.organizationName === 'string') {
      twhPatch.organizationName = body.organizationName.trim();
    }
    if (typeof body.appName === 'string') {
      twhPatch.appName = body.appName.trim();
    }
    if (typeof body.publicBaseUrl === 'string') {
      twhPatch.publicBaseUrl = body.publicBaseUrl.trim();
    }
    await saveAppSettings(twhPatch, actor);

    if (passwordInput.trim()) {
      await secretsVault.saveSecrets({ twhPassword: passwordInput }, { actor });
      await storage.appendAuditEntry('settings', {
        eventId: 'app-settings',
        entryType: 'setting',
        action: 'app_secrets_update',
        timestamp: new Date().toISOString(),
        actor,
        updatedSecrets: ['twhPassword'],
        summary: 'Initial Setup saved encrypted secrets: twhPassword',
      }).catch(() => {});
    }

    await refreshRuntimeConfig({ forceRefresh: true });
    invalidateTwhSession();

    let connected = false;
    let testError = null;
    if (body.skipTest !== true) {
      try {
        const testSess = await authenticateTroopWebHost(
          { troopUrl: effUrl, username: effUser, password: effPass },
          true,
          false,
        );
        if (testSess && testSess.isLoggedIn) {
          connected = true;
        } else {
          testError = 'TroopWebHost rejected those credentials. Please check your URL, username, and password.';
        }
      } catch (err) {
        testError = err?.message || 'TroopWebHost connection test failed.';
      }
    }

    return res.json({
      ok: true,
      saved: true,
      connected,
      testError,
      twhConfigured: true,
    });
  } catch (error) {
    return res.status(400).json({ ok: false, saved: false, error: error.message || 'Failed to save TroopWebHost credentials.' });
  }
});

app.post('/api/setup/complete', async (req, res) => {
  try {
    const state = await getSetupState({ forceRefresh: true });
    if (!state.setupRequired) {
      return res.status(403).json({ error: 'Initial setup has already been completed. Use /admin instead.' });
    }
    if (!state.phase1Ready) {
      return res.status(400).json({ error: 'Please complete Phase 1 environment variables first.' });
    }
    if (!isAuthenticatedRealAdmin(req)) {
      return res.status(401).json({ error: 'Please verify your OWNER_EMAIL first before finishing setup.' });
    }
    if (!state.twhConfigured) {
      return res.status(400).json({ error: 'Please configure your TroopWebHost connection before finishing setup.' });
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const patch = { setupCompletedAt: new Date().toISOString() };
    if (typeof body.organizationName === 'string') {
      patch.organizationName = body.organizationName.trim();
    }
    if (typeof body.appName === 'string') {
      patch.appName = body.appName.trim();
    }
    if (typeof body.publicBaseUrl === 'string') {
      patch.publicBaseUrl = body.publicBaseUrl.trim();
    }
    if (body.eventHorizonDays !== undefined && body.eventHorizonDays !== '') {
      patch.eventHorizonDays = body.eventHorizonDays;
    }
    if (typeof body.defaultDepartureLocation === 'string' && body.defaultDepartureLocation.trim()) {
      patch.defaultDepartureLocation = body.defaultDepartureLocation.trim();
    }
    if (typeof body.coordinatorNotifyEmails === 'string') {
      patch.coordinatorNotifyEmails = body.coordinatorNotifyEmails.trim();
    }
    if (body.gaMeasurementId !== undefined) {
      const normGaId = normalizeGaMeasurementId(body.gaMeasurementId);
      patch.gaMeasurementId = normGaId;
      patch.analyticsEnabled = body.analyticsEnabled !== undefined
        ? Boolean(body.analyticsEnabled && normGaId)
        : Boolean(normGaId);
    } else if (body.analyticsEnabled !== undefined) {
      patch.analyticsEnabled = Boolean(body.analyticsEnabled);
    }

    const actor = { userId: 'owner', displayName: 'Site Owner', authMethod: 'owner_email' };
    await saveAppSettings(patch, actor, { allowSetupComplete: true });
    return res.json({ ok: true, redirectTo: '/admin?tab=settings&welcome=1' });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to complete setup.' });
  }
});

app.get('/api/auth/config', async (_req, res) => {
  try {
    const appSettings = await getAppSettings().catch(() => DEFAULT_APP_SETTINGS);
    const enableEmailLogin = Boolean(notifier.getStatus(appSettings.coordinatorNotifyEmails).emailEnabled);
    const methods = [];
    if (enableEmailLogin) methods.push('email');
    methods.push('twh');
    return res.json({
      enableDemoLogin: process.env.ENABLE_DEMO_LOGIN === 'true',
      enableEmailLogin,
      sessionMaxAgeDays: getEffectiveSessionMaxAgeDays(),
      branding: getAppBranding(appSettings),
      methods,
    });
  } catch {
    return res.json({
      enableDemoLogin: process.env.ENABLE_DEMO_LOGIN === 'true',
      enableEmailLogin: false,
      sessionMaxAgeDays: SESSION_MAX_AGE_DAYS,
      branding: getAppBranding(DEFAULT_APP_SETTINGS),
      methods: ['twh'],
    });
  }
});

app.get('/api/auth/me', async (req, res) => {
  const token = extractSessionToken(req);
  if (!token) {
    return res.status(401).json({ authenticated: false, error: 'Not signed in.' });
  }
  const payload = verifySignedToken(token);
  if (!payload) {
    clearSessionCookie(res);
    return res.status(401).json({ authenticated: false, error: 'Session expired.' });
  }
  const appSettings = await getAppSettings().catch(() => DEFAULT_APP_SETTINGS);
  await ensureRosterSnapshotHydrated({ includeTraining: false }).catch(() => null);
  const rosterMember = cache.rosterSummary ? resolveRosterMemberByIdentity(cache.rosterSummary, payload) : null;
  const photos = resolveMemberPhotoUrls({
    twhMemberId: payload.twhMemberId || rosterMember?.twhMemberId,
    memberId: payload.memberId || rosterMember?.memberId,
    name: payload.name || rosterMember?.name,
    isAdult: Boolean(payload.isAdult),
  });
  const realCaps = getRealCapabilities(payload);
  const capabilities = getEffectiveCapabilities(payload);
  const primaryRole = getPrimaryRoleInfo(capabilities);
  const analyticsActive = Boolean(appSettings.analyticsEnabled && appSettings.gaMeasurementId);
  const isPreviewingRole = Boolean(realCaps.canAdmin && payload.previewRole);
  const analyticsUserId = (analyticsActive && appSettings.analyticsSendUserId && payload.isAdult && !isPreviewingRole)
    ? computeAnalyticsUserId({
      ...payload,
      twhMemberId: payload.twhMemberId || rosterMember?.twhMemberId || '',
      memberId: payload.memberId || rosterMember?.memberId || '',
    })
    : null;
  return res.json({
    authenticated: true,
    branding: getAppBranding(appSettings),
    clientConfig: {
      autoRefreshMinutes: appSettings.clientAutoRefreshMinutes,
      notifPromptCooldownDays: appSettings.notifPromptCooldownDays,
      notifAdoptionPreset: appSettings.notifAdoptionPreset,
      cachePolicy: {
        nonEditMaxAgeMs: CACHE_POLICY.browser.nonEditMaxAgeMs,
        rosterMaxAgeMs: CACHE_POLICY.browser.rosterMaxAgeMs,
      },
      analytics: {
        enabled: analyticsActive,
        measurementId: analyticsActive ? appSettings.gaMeasurementId : '',
        userId: analyticsUserId,
      },
    },
    user: {
      userId: payload.userId || null,
      name: payload.name || (capabilities.canCoordinate ? 'Coordinator' : 'Member'),
      displayName: payload.displayName || payload.name || (capabilities.canCoordinate ? 'Coordinator' : 'Member'),
      isAdult: Boolean(payload.isAdult),
      roles: payload.roles || [],
      capabilities,
      primaryRole,
      isRealAdmin: Boolean(realCaps.canAdmin),
      previewRole: (realCaps.canAdmin && payload.previewRole) ? String(payload.previewRole) : null,
      relatedScouts: payload.relatedScouts || [],
      photoThumbUrl: photos.photoThumbUrl || '',
      photoUrl: photos.photoUrl || '',
      authMethod: payload.authMethod || 'token',
      exp: payload.exp || null,
    },
  });
});

app.post('/api/auth/preview-role', (req, res) => {
  const token = extractSessionToken(req);
  if (!token) {
    return res.status(401).json({ error: 'Authentication required.' });
  }
  const payload = verifySignedToken(token);
  if (!payload) {
    return res.status(401).json({ error: 'Invalid or expired session.' });
  }
  const realCaps = getRealCapabilities(payload);
  if (!realCaps.canAdmin) {
    return res.status(403).json({ error: 'Forbidden: Site Admin privileges required to switch preview role.' });
  }

  const rawRole = String(req.body?.role || 'admin').trim().toLowerCase();
  const allowed = new Set(['admin', 'coordinator', 'driver', 'viewer']);
  if (!allowed.has(rawRole)) {
    return res.status(400).json({ error: 'Invalid preview role. Use admin, coordinator, driver, or viewer.' });
  }

  const nextPayload = {
    ...payload,
    previewRole: rawRole === 'admin' ? null : rawRole,
    exp: Date.now() + getSessionMaxAgeMs(),
  };
  delete nextPayload.iat;
  const newToken = createSignedToken(nextPayload);
  setSessionCookie(res, newToken);

  const capabilities = getEffectiveCapabilities(nextPayload);
  return res.json({
    ok: true,
    previewRole: nextPayload.previewRole,
    capabilities,
  });
});

app.post('/api/auth/logout', (_req, res) => {
  clearSessionCookie(res);
  clearScopedCookie(res, EMAIL_PICK_COOKIE_NAME);
  return res.json({ ok: true });
});

app.post('/api/auth/login/email/start', async (req, res) => {
  const appSettings = await getAppSettings().catch(() => DEFAULT_APP_SETTINGS);
  const emailStatus = notifier.getStatus(appSettings.coordinatorNotifyEmails);
  if (!emailStatus.emailEnabled) {
    return res.status(503).json({ error: 'Email sign-in is not configured yet. Please use TroopWebHost Login.' });
  }

  const email = String(req.body?.email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: 'Please enter a valid email address.' });
  }

  const ipRate = checkSlidingRateLimit(emailRateByIp, getClientIp(req), 20, 15 * 60 * 1000);
  if (!ipRate.allowed) {
    return res.status(429).json({
      error: `Too many sign-in attempts from this network. Try again in ${ipRate.retryAfterSeconds}s.`,
      retryAfterSeconds: ipRate.retryAfterSeconds,
    });
  }

  const now = Date.now();
  const prevAddrHits = (emailRateByAddr.get(email) || []).filter((ts) => now - ts < 15 * 60 * 1000);
  if (prevAddrHits.length > 0 && now - prevAddrHits[prevAddrHits.length - 1] < 30 * 1000) {
    const waitSec = Math.max(1, Math.ceil((30 * 1000 - (now - prevAddrHits[prevAddrHits.length - 1])) / 1000));
    return res.status(429).json({
      error: `Please wait ${waitSec}s before requesting another verification code.`,
      retryAfterSeconds: waitSec,
    });
  }
  if (prevAddrHits.length >= 5) {
    return res.status(429).json({
      error: 'Too many sign-in code requests for this email. Please wait 15 minutes and try again.',
      retryAfterSeconds: 900,
    });
  }

  try {
    const ownerEmail = getOwnerEmail();
    const isOwner = Boolean(ownerEmail && email === ownerEmail);
    let matches = [];
    let rosterError = null;
    try {
      const rosterData = await getRosterData(false);
      const security = rosterData.summary?.security;
      matches = security?.usersByEmail?.get(email) || [];
    } catch (err) {
      rosterError = err;
    }

    if (rosterError && !isOwner) {
      throw rosterError;
    }
    if (matches.length === 0 && !isOwner) {
      return res.status(404).json({
        error: 'We could not find that email address on the troop roster. Check for typos or sign in with TroopWebHost Login.',
      });
    }

    const code = String(crypto.randomInt(100000, 1000000));
    const codeHash = crypto.createHmac('sha256', getActiveSessionSecret()).update(`${email}:${code}`).digest();
    const jti = crypto.randomBytes(12).toString('hex');
    const expiresAt = now + 15 * 60 * 1000;
    emailOtpChallenges.set(email, {
      jti,
      codeHash,
      expiresAt,
      attempts: 0,
      createdAt: now,
    });

    const brandName = getAppBranding(await getAppSettings().catch(() => DEFAULT_APP_SETTINGS)).displayName;
    const brandEsc = brandName.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const sendRes = await notifier.sendEmail({
      to: email,
      subject: `Security Code: ${code}`,
      text: [
        `Your ${brandName} security code is:`,
        '',
        code,
        '',
        'This 6-digit one-time passcode (OTP) expires in 15 minutes and can only be used once.',
        '',
        'If you did not request this code, you can safely ignore this email.',
      ].join('\n'),
      html: `
        <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0f172a;line-height:1.5;max-width:460px;">
          <h2 style="margin:0 0 12px;color:#1e3a8a;">${brandEsc} Security Code</h2>
          <p style="margin:0 0 14px;">Your ${brandEsc} security code is:</p>
          <div style="font-size:28px;font-weight:800;letter-spacing:4px;padding:14px 18px;background:#f1f5f9;border-radius:10px;text-align:center;color:#0f172a;font-family:ui-monospace,monospace;">${code}</div>
          <p style="margin:14px 0 0;font-size:13px;color:#64748b;">This 6-digit one-time passcode (OTP) expires in 15 minutes and can only be used once. If you did not request it, you can ignore this email.</p>
        </div>
      `.trim(),
      threadKey: 'otp',
      threadTopic: `${brandName} Sign-In`,
    });

    if (!sendRes || !sendRes.delivered) {
      emailOtpChallenges.delete(email);
      return res.status(502).json({
        error: sendRes?.error || sendRes?.skippedReason || 'Unable to deliver verification email.',
      });
    }

    // Stateless signed HttpOnly challenge cookie survives rolling container restarts / cold starts
    const otpCookieToken = createSignedToken({
      purpose: 'email_otp',
      email,
      jti,
      codeHashHex: codeHash.toString('hex'),
      exp: expiresAt,
    });
    setScopedCookie(res, EMAIL_OTP_COOKIE_NAME, otpCookieToken, 900);

    prevAddrHits.push(now);
    emailRateByAddr.set(email, prevAddrHits);
    return res.json({
      ok: true,
      status: 'code_sent',
      email,
      expiresInMinutes: 15,
      resendCooldownSeconds: 30,
    });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Unable to send sign-in code.' });
  }
});

app.post('/api/auth/login/email/verify', async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const code = String(req.body?.code || '').replace(/[\s-]+/g, '');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !/^\d{6}$/.test(code)) {
    return res.status(400).json({ error: 'Valid email address and 6-digit code are required.' });
  }

  const cookies = parseCookies(req);
  const rawOtpCookie = cookies[EMAIL_OTP_COOKIE_NAME];
  const cookiePayload = rawOtpCookie ? verifySignedToken(rawOtpCookie) : null;
  const memChallenge = emailOtpChallenges.get(email) || null;
  let challenge = memChallenge;
  let fromCookieOnly = false;

  if (!challenge && cookiePayload && cookiePayload.purpose === 'email_otp' && cookiePayload.email === email && cookiePayload.codeHashHex && cookiePayload.jti) {
    if (consumedOtpJtis.has(cookiePayload.jti)) {
      clearScopedCookie(res, EMAIL_OTP_COOKIE_NAME);
      return res.status(401).json({ error: 'Verification code has already been used. Please request a new code.' });
    }
    challenge = {
      jti: cookiePayload.jti,
      codeHash: Buffer.from(cookiePayload.codeHashHex, 'hex'),
      expiresAt: cookiePayload.exp,
      attempts: 0,
    };
    fromCookieOnly = true;
  }

  if (!challenge || Date.now() > challenge.expiresAt) {
    if (memChallenge) emailOtpChallenges.delete(email);
    clearScopedCookie(res, EMAIL_OTP_COOKIE_NAME);
    return res.status(401).json({ error: 'Verification code is invalid or expired. Please request a new code.' });
  }
  if (challenge.jti && consumedOtpJtis.has(challenge.jti)) {
    emailOtpChallenges.delete(email);
    clearScopedCookie(res, EMAIL_OTP_COOKIE_NAME);
    return res.status(401).json({ error: 'Verification code has already been used. Please request a new code.' });
  }

  const expectedHash = crypto.createHmac('sha256', getActiveSessionSecret()).update(`${email}:${code}`).digest();
  const matchesCode = expectedHash.length === challenge.codeHash.length
    && crypto.timingSafeEqual(expectedHash, challenge.codeHash);

  if (!matchesCode) {
    challenge.attempts += 1;
    if (fromCookieOnly) {
      emailOtpChallenges.set(email, challenge);
    }
    if (challenge.attempts >= 5) {
      if (challenge.jti) consumedOtpJtis.set(challenge.jti, challenge.expiresAt || (Date.now() + 15 * 60 * 1000));
      emailOtpChallenges.delete(email);
      clearScopedCookie(res, EMAIL_OTP_COOKIE_NAME);
      return res.status(429).json({ error: 'Too many incorrect code attempts. Please request a new 6-digit code.' });
    }
    return res.status(401).json({ error: 'Incorrect 6-digit code. Please check your email and try again.' });
  }

  // Single-use: consume challenge immediately on successful verification
  if (challenge.jti) {
    consumedOtpJtis.set(challenge.jti, challenge.expiresAt || (Date.now() + 15 * 60 * 1000));
  }
  emailOtpChallenges.delete(email);
  clearScopedCookie(res, EMAIL_OTP_COOKIE_NAME);

  try {
    const ownerEmail = getOwnerEmail();
    const isOwner = Boolean(ownerEmail && email === ownerEmail);
    let security = null;
    let crossRef = null;
    let matches = [];
    let rosterError = null;
    try {
      const rosterData = await getRosterData(false);
      security = rosterData.summary?.security || null;
      crossRef = rosterData.summary?.crossRef || null;
      matches = security?.usersByEmail?.get(email) || [];
    } catch (err) {
      rosterError = err;
    }

    if (rosterError && !isOwner) {
      throw rosterError;
    }

    if (matches.length === 0) {
      if (isOwner) {
        const { user } = issueOwnerEmailSession(res, email);
        return res.json({ ok: true, status: 'authenticated', user });
      }
      return res.status(404).json({ error: 'No troop account is associated with this email address.' });
    }

    if (matches.length === 1) {
      const { user } = issueUserSession(res, matches[0], security, crossRef, 'email', {
        isOwnerEmail: isOwner,
        verifiedEmail: email,
      });
      return res.json({ ok: true, status: 'authenticated', user });
    }

    const pickToken = createSignedToken({
      purpose: 'email_pick',
      email,
      exp: Date.now() + 10 * 60 * 1000,
    });
    setScopedCookie(res, EMAIL_PICK_COOKIE_NAME, pickToken, 600);

    return res.json({
      ok: true,
      status: 'disambiguate',
      email,
      matches: matches.map((u) => {
        const caps = resolveUserCapabilities(u, security);
        const primaryRole = getPrimaryRoleInfo(caps);
        return {
          userId: u.userId,
          displayName: u.displayName,
          isAdult: Boolean(u.isAdult),
          primaryRole,
          roleLabel: primaryRole.label,
        };
      }),
    });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Unable to verify email code.' });
  }
});

app.post('/api/auth/login/email/select', async (req, res) => {
  const cookies = parseCookies(req);
  const pickToken = cookies[EMAIL_PICK_COOKIE_NAME];
  const pickPayload = pickToken ? verifySignedToken(pickToken) : null;
  if (!pickPayload || pickPayload.purpose !== 'email_pick' || !pickPayload.email) {
    return res.status(401).json({ error: 'Your email verification expired. Please request a new 6-digit code.' });
  }

  const userId = String(req.body?.userId || '').trim();
  if (!userId) {
    return res.status(400).json({ error: 'Selected userId is required.' });
  }

  try {
    const pickedEmail = String(pickPayload.email).toLowerCase();
    const ownerEmail = getOwnerEmail();
    const isOwner = Boolean(ownerEmail && pickedEmail === ownerEmail);
    const rosterData = await getRosterData(false);
    const security = rosterData.summary?.security;
    const crossRef = rosterData.summary?.crossRef;
    const matches = security?.usersByEmail?.get(pickedEmail) || [];
    const selected = matches.find((u) => u.userId.toLowerCase() === userId.toLowerCase());
    if (!selected) {
      return res.status(403).json({ error: 'Selected account is not linked to the verified email address.' });
    }

    clearScopedCookie(res, EMAIL_PICK_COOKIE_NAME);
    const { user } = issueUserSession(res, selected, security, crossRef, 'email', {
      isOwnerEmail: isOwner,
      verifiedEmail: pickedEmail,
    });
    return res.json({ ok: true, status: 'authenticated', user });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Unable to complete email sign-in.' });
  }
});

app.post('/api/auth/login/twh', async (req, res) => {
  const username = String(req.body?.username || '').trim();
  const password = String(req.body?.password || '');

  if (!username || !password) {
    return res.status(400).json({ error: 'TroopWebHost User ID and password are required.' });
  }

  const clientIp = getClientIp(req);
  const rl = checkSlidingRateLimit(twhLoginRateByKey, `${clientIp}:${username.toLowerCase()}`, 10, AUTH_RATE_WINDOW_MS);
  if (!rl.allowed) {
    return res.status(429).json({
      error: `Too many sign-in attempts. Please wait ${Math.ceil(rl.retryAfterSeconds / 60)} minute(s) and try again.`,
      retryAfterSeconds: rl.retryAfterSeconds,
    });
  }

  let config;
  try {
    config = getTroopWebHostConfig();
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }

  try {
    // 1. Verify user's credentials against TroopWebHost in an isolated disposable CookieJar
    const testSession = await authenticateTroopWebHost(
      { troopUrl: config.troopUrl, username, password },
      true,
      false, // NEVER overwrite shared service-account session!
    );

    if (!testSession || !testSession.isLoggedIn) {
      return res.status(401).json({ error: 'Invalid TroopWebHost User ID or password.' });
    }

    // 2. Look up authoritative user record & roles from cached 45973/46073 maps
    const rosterData = await getRosterData(false);
    const security = rosterData.summary.security;
    const crossRef = rosterData.summary.crossRef;
    let userRecord = security?.usersByUserId?.get(username.toLowerCase()) || null;

    if (!userRecord) {
      // Fallback if user was added to TWH after last cache refresh: trigger fresh roster fetch once
      const freshRoster = await getRosterData(true);
      userRecord = freshRoster.summary.security?.usersByUserId?.get(username.toLowerCase()) || {
        userId: username,
        name: username,
        displayName: username,
        isAdult: false,
        roles: [],
      };
      const { user } = issueUserSession(res, userRecord, freshRoster.summary.security, freshRoster.summary.crossRef, 'twh');
      return res.json({ ok: true, status: 'authenticated', user });
    }

    const { user } = issueUserSession(res, userRecord, security, crossRef, 'twh');
    return res.json({ ok: true, status: 'authenticated', user });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'TroopWebHost login verification failed.' });
  }
});

app.post('/api/auth/login/demo', (req, res) => {
  if (process.env.ENABLE_DEMO_LOGIN !== 'true') {
    return res.status(403).json({ error: 'Demo login is disabled.' });
  }

  const preset = String(req.body?.preset || '').toLowerCase();
  const presets = {
    scout: {
      userId: 'demo-scout',
      name: 'Demo, Scout',
      displayName: 'Demo Scout',
      isAdult: false,
      roles: ['Scout'],
      capabilities: { canView: true, canDrive: false, canCoordinate: false, canAdmin: false },
    },
    driver: {
      userId: 'demo-driver',
      name: 'Demo, Driver',
      displayName: 'Demo Driver',
      isAdult: true,
      roles: ['Adult'],
      capabilities: { canView: true, canDrive: true, canCoordinate: false, canAdmin: false },
    },
    coordinator: {
      userId: 'demo-coordinator',
      name: 'Demo, Coordinator',
      displayName: 'Demo Coordinator',
      isAdult: true,
      roles: ['Adult', 'Event Planner'],
      capabilities: { canView: true, canDrive: true, canCoordinate: true, canAdmin: false },
    },
    admin: {
      userId: 'demo-admin',
      name: 'Demo, Admin',
      displayName: 'Demo Site Admin',
      isAdult: true,
      roles: ['Adult', 'Event Planner', 'Site Administrator'],
      capabilities: { canView: true, canDrive: true, canCoordinate: true, canAdmin: true },
    },
  };

  const chosen = presets[preset];
  if (!chosen) {
    return res.status(400).json({ error: 'Invalid demo preset. Use scout, driver, coordinator, or admin.' });
  }

  const now = Date.now();
  const payload = {
    sessionType: 'user_session',
    authMethod: 'demo',
    ...chosen,
    relatedScouts: [],
    role: chosen.capabilities.canCoordinate ? 'coordinator' : 'viewer',
    authAt: now,
    exp: now + getSessionMaxAgeMs(),
  };
  const token = createSignedToken(payload);
  setSessionCookie(res, token);
  recordAuthLoginDiagnostic({ user: payload, authMethod: 'demo', detail: `preset=${preset}` });
  return res.json({ ok: true, status: 'authenticated', user: payload });
});

// Dormant programmatic app-key token exchange (disabled unless TROOP_APP_KEY is explicitly configured)
app.post('/api/auth/token', (req, res) => {
  const expectedKey = String(process.env.TROOP_APP_KEY || TROOP_APP_KEY || '').trim();
  if (!expectedKey) {
    return res.status(403).json({ error: 'Programmatic app-key authentication is not configured.' });
  }
  const { appKey } = req.body || {};

  if (!appKey || typeof appKey !== 'string') {
    return res.status(400).json({ error: 'appKey is required.' });
  }

  const keyBuf = Buffer.from(appKey);
  const expKeyBuf = Buffer.from(expectedKey);
  const isValid = keyBuf.length === expKeyBuf.length && crypto.timingSafeEqual(keyBuf, expKeyBuf);

  if (!isValid) {
    return res.status(401).json({ error: 'Incorrect troop application key.' });
  }

  const now = Date.now();
  const expiresInMs = VIEWER_SESSION_TIMEOUT_MS;
  const payload = {
    role: 'viewer',
    authMethod: 'app_key',
    roles: ['Adult'],
    authAt: now,
    exp: now + expiresInMs,
  };
  const token = createSignedToken(payload);

  return res.status(200).json({
    ok: true,
    token,
    role: 'viewer',
    roles: payload.roles,
    expiresIn: Math.floor(expiresInMs / 1000),
    expiresInMs,
    expiresAt: payload.exp,
    authAt: payload.authAt,
  });
});

app.post('/api/export-roster', requireAdminAuth, async (req, res) => {
  const { forceRefresh } = req.body || {};

  try {
    getTroopWebHostConfig();
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }

  try {
    const data = await getRosterData(Boolean(forceRefresh));
    return sendDownload(res, data.buffer, data.fresh);
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Scrape failed.' });
  }
});

app.get('/api/roster', requireUserAuth, async (req, res) => {
  try {
    const forceRefresh = req.query.forceRefresh === 'true';
    const user = req.user || {};
    const canSeeGroupComp = Boolean(user?.capabilities?.canCoordinate || user?.capabilities?.canAdmin);

    const [profilesDoc, appSettings] = forceRefresh
      ? await Promise.all([
        readMemberProfiles().catch(() => ({ members: {} })),
        getAppSettings().catch(() => DEFAULT_APP_SETTINGS),
        getRosterData(true),
        refreshMemberDirectoryFromTwh({ forceRefresh: true }).catch(() => null),
        canSeeGroupComp ? getAdultTrainingData(true).catch(() => null) : Promise.resolve(null),
      ])
      : await Promise.all([
        readMemberProfiles().catch(() => ({ members: {} })),
        getAppSettings().catch(() => DEFAULT_APP_SETTINGS),
        ensureRosterSnapshotHydrated({ includeTraining: canSeeGroupComp })
          .then((status) => (!status.hasRoster ? getRosterData(false).catch(() => null) : null))
          .catch(() => null),
      ]);

    if (cache.rosterSummary) {
      attachMemberDirectoryToRosterSummary(cache.rosterSummary);
    }

    const summary = cache.rosterSummary;
    const uniqueMembers = Array.isArray(summary?.members)
      ? summary.members
      : (summary?.membersByName instanceof Map
        ? Array.from(new Set(summary.membersByName.values()))
        : []);
    const crossRef = summary?.crossRef || { adultToScouts: new Map(), scoutToParents: new Map() };
    const trainingMap = (canSeeGroupComp && cache.adultTrainingMap instanceof Map) ? cache.adultTrainingMap : new Map();

    const myName = String(user.name || user.displayName || '').trim();
    const myEmail = String(user.verifiedEmail || user.email || '').trim().toLowerCase();
    const linked = Array.isArray(user.relatedScouts) ? user.relatedScouts : [];
    const isOwnFamilyMember = (m) => {
      if (myName && areExactSamePersonName(m.name, myName)) return true;
      if (user.userId && m.userId && String(m.userId).toLowerCase() === String(user.userId).toLowerCase()) return true;
      if (!m.isAdult && linked.some((sc) => areExactSamePersonName(typeof sc === 'string' ? sc : (sc?.name || sc?.displayName || ''), m.name))) {
        return true;
      }
      if (!m.isAdult) {
        const sVars = getNameVariations(m.name);
        for (const v of sVars) {
          const parents = crossRef.scoutToParents?.get(v) || [];
          if (parents.some((p) => (myName && areExactSamePersonName(p.name, myName)) || (myEmail && String(p.email || '').toLowerCase() === myEmail))) {
            return true;
          }
        }
      }
      return false;
    };

    const members = uniqueMembers
      .filter((m) => m && m.name)
      .map((m) => {
        const isAdult = Boolean(m.isAdult);
        const ownFamily = isOwnFamilyMember(m);
        const canSeeDirectContact = isAdult || canSeeGroupComp || ownFamily;
        const mId = m.memberId || buildCanonicalMemberId(m) || '';
        const prof = getMemberProfileEntry(profilesDoc, {
          memberId: mId,
          twhMemberId: m.twhMemberId,
          userId: m.userId,
          name: m.name,
        });
        const photos = resolveMemberPhotoUrls(m);

        const base = {
          memberId: mId || null,
          twhMemberId: m.twhMemberId || null,
          name: m.name,
          displayName: m.displayName || toDisplayName(m.name),
          isAdult,
          isOwnFamily: ownFamily,
          patrol: m.patrol || '',
          rank: m.rank || '',
          leadership: m.leadership || '',
          age: isAdult ? '' : (m.age || ''),
          grade: isAdult ? '' : (m.grade || ''),
          photoThumbUrl: photos.photoThumbUrl,
          photoUrl: photos.photoUrl,
        };

        if (canSeeDirectContact) {
          base.cellPhone = m.cellPhone || '';
          base.homePhone = m.homePhone || '';
          base.workPhone = m.workPhone || '';
          base.email = m.email || '';
          base.email2 = m.email2 || '';
        }

        if (isAdult) {
          base.vehicle = m.vehicle || '';
          base.seatBelts = Number(m.seatBelts) || 0;
          if (prof.venmoShareConsent && prof.venmoHandle) {
            base.venmoHandle = prof.venmoHandle;
          }
          const aVars = getNameVariations(m.name);
          let relScouts = [];
          for (const v of aVars) {
            const hit = crossRef.adultToScouts?.get(v);
            if (Array.isArray(hit) && hit.length > 0) {
              relScouts = hit;
              break;
            }
          }
          base.relatedScouts = relScouts.map((sc) => {
            const scRoster = resolveRosterMemberByIdentity(summary, sc, { isAdult: false }) || sc;
            return {
              memberId: scRoster.memberId || null,
              twhMemberId: scRoster.twhMemberId || null,
              name: scRoster.name || sc.name,
              displayName: scRoster.displayName || sc.displayName || toDisplayName(sc.name),
              patrol: scRoster.patrol || sc.patrol || '',
              relationship: String(sc.relationship || '').trim() || 'Related',
            };
          });
          const adultEc = mergeEmergencyContactsWithRelated({
            relatedAdults: [],
            emergencyContact1: m.emergencyContact1,
            emergencyContact1Phone: m.emergencyContact1Phone,
            emergencyContact2: m.emergencyContact2,
            emergencyContact2Phone: m.emergencyContact2Phone,
          });
          base.emergencyContacts = adultEc.emergencyContacts;
        } else {
          base.boosterStatus = prof.boosterStatus || '';
          const sVars = getNameVariations(m.name);
          let rawParents = [];
          for (const v of sVars) {
            const hit = crossRef.scoutToParents?.get(v);
            if (Array.isArray(hit) && hit.length > 0) {
              rawParents = hit;
              break;
            }
          }
          const mappedAdults = rawParents.map((p) => {
            const pRoster = resolveRosterMemberByIdentity(summary, p, { isAdult: true }) || {};
            const pPhotos = resolveMemberPhotoUrls({
              twhMemberId: p.twhMemberId || pRoster.twhMemberId,
              memberId: p.memberId || pRoster.memberId,
              name: p.name,
              isAdult: true,
            });
            const pEmail = String(p.email || pRoster.email || '').trim();
            const pEmail2Raw = String(p.email2 || pRoster.email2 || '').trim();
            const pEmail2 = (pEmail2Raw && pEmail && pEmail2Raw.toLowerCase() === pEmail.toLowerCase()) ? '' : pEmail2Raw;
            return {
              memberId: p.memberId || pRoster.memberId || null,
              twhMemberId: p.twhMemberId || pRoster.twhMemberId || null,
              name: p.name,
              displayName: p.displayName || toDisplayName(p.name),
              relationship: String(p.relationship || '').trim() || 'Related',
              cellPhone: p.cellPhone || pRoster.cellPhone || '',
              homePhone: p.homePhone || pRoster.homePhone || '',
              workPhone: p.workPhone || pRoster.workPhone || '',
              email: pEmail,
              email2: pEmail2,
              photoThumbUrl: pPhotos.photoThumbUrl,
            };
          });
          const scoutEc = mergeEmergencyContactsWithRelated({
            relatedAdults: mappedAdults,
            emergencyContact1: m.emergencyContact1,
            emergencyContact1Phone: m.emergencyContact1Phone,
            emergencyContact2: m.emergencyContact2,
            emergencyContact2Phone: m.emergencyContact2Phone,
          });
          base.relatedAdults = scoutEc.relatedAdults;
          base.emergencyContacts = scoutEc.emergencyContacts;
        }

        if (canSeeGroupComp || ownFamily) {
          base.allergies = String(m.allergies || '').trim();
          base.dietary = String(m.dietary || '').trim();
          const tInfo = isAdult ? resolveAdultTrainingInfo(trainingMap, m.name) : null;
          base.compliance = evaluateMemberCompliance(
            { ...m, boosterStatus: prof.boosterStatus || '' },
            {
              adultTrainingInfo: tInfo,
              targetDate: new Date(),
              annualMedFormDeadline: appSettings.annualMedFormDeadline,
            },
          );
        }

        return base;
      })
      .sort((a, b) => String(a.displayName || a.name).localeCompare(String(b.displayName || b.name)));

    return sendJsonWithEtag(req, res, {
      cachedAt: cache.rosterTimestamp ? new Date(cache.rosterTimestamp).toISOString() : new Date().toISOString(),
      photosCachedAt: cache.memberPhotosTimestamp ? new Date(cache.memberPhotosTimestamp).toISOString() : null,
      canSeeScoutContacts: canSeeGroupComp,
      canSeeCompliance: canSeeGroupComp,
      totalMembers: members.length,
      adultsCount: members.filter((m) => m.isAdult).length,
      scoutsCount: members.filter((m) => !m.isAdult).length,
      members,
    }, { forceRefresh, volatileKeys: ['cachedAt', 'photosCachedAt'] });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to load troop roster.' });
  }
});

app.get('/api/roster/summary', requireUserAuth, async (req, res) => {
  const { forceRefresh } = req.query;

  try {
    getTroopWebHostConfig();
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }

  try {
    const data = await getRosterData(forceRefresh === 'true');
    return res.status(200).json({
      totalMembers: data.summary.totalMembers,
      scoutsCount: data.summary.scoutsCount,
      adultsCount: data.summary.adultsCount,
      cachedAt: data.cachedAt,
      fresh: data.fresh,
    });
  } catch (error) {
    console.warn('[Roster Summary] Failed to retrieve roster summary:', error.message || error);
    return res.status(500).json({ error: error.message || 'Failed to retrieve roster summary.' });
  }
});

const EVENT_SETTINGS_PATH = 'events/event-settings.json';

async function readEventSettings() {
  try {
    const data = await storage.readJson(EVENT_SETTINGS_PATH);
    return (data && typeof data === 'object' && !Array.isArray(data)) ? data : {};
  } catch {
    return {};
  }
}

function getUserMatchIdentity(user) {
  const myName = String(user?.name || user?.displayName || '').trim();
  const myTwhId = String(user?.twhMemberId || '').trim();
  const myUserId = String(user?.userId || '').trim();
  const myId = myTwhId || String(user?.memberId || '').trim() || (myUserId ? `user:${myUserId.toLowerCase()}` : '');
  const relatedScouts = (Array.isArray(user?.relatedScouts) ? user.relatedScouts : [])
    .map((r) => (typeof r === 'string' ? { name: r } : (r || {})))
    .filter((r) => r.name || r.twhMemberId || r.memberId);
  const relatedIds = relatedScouts.map((r) => r.twhMemberId || r.memberId).filter(Boolean);
  const relatedNames = relatedScouts.map((r) => r.name || r.displayName || '').filter(Boolean);
  return { myId, myTwhId, myUserId, myName, relatedScouts, relatedIds, relatedNames };
}

function enrichEventsWithCarpoolSettings(rawEvents, settings = {}) {
  return (Array.isArray(rawEvents) ? rawEvents : []).map((ev) => {
    const setting = settings[String(ev.id)];
    const isCarpoolHeuristic = Boolean(ev.isCarpoolCandidate);
    const carpoolOverride = typeof setting?.carpoolEnabled === 'boolean' ? setting.carpoolEnabled : null;
    return {
      ...ev,
      isCarpoolHeuristic,
      carpoolOverride,
      isCarpoolCandidate: carpoolOverride !== null ? carpoolOverride : isCarpoolHeuristic,
      pinned: Boolean(setting?.pinned),
      pinnedTitle: setting?.pinnedTitle || '',
      carpoolUpdatedAt: setting?.updatedAt || null,
      carpoolUpdatedBy: setting?.updatedBy || null,
    };
  });
}

const activePrewarmPromises = new Map();

function maybePrewarmNextCarpoolOuting(
  eventsList,
  {
    canSeeGroupComp = false,
    preferredEventId = null,
    allowInTests = false,
    fetchCarpoolFn = fetchEventCarpoolDetails,
    fetchDetailsFn = fetchEventTwhDetails,
  } = {},
) {
  if (isTestEnvironment && !allowInTests) return false;
  try {
    getTroopWebHostConfig();
  } catch {
    return false;
  }
  let targetId = preferredEventId ? String(preferredEventId).trim() : '';
  let chosen = null;
  if (!targetId && Array.isArray(eventsList) && eventsList.length > 0) {
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const carpoolOnly = eventsList.filter((ev) => ev && ev.id && ev.isCarpoolCandidate);
    const upcoming = carpoolOnly.find((ev) => {
      const endOrStart = parseEventDate(ev.end || ev.start);
      return !endOrStart || endOrStart.getTime() >= startOfToday.getTime();
    });
    chosen = upcoming || carpoolOnly[0] || null;
    if (chosen) targetId = String(chosen.id).trim();
  }
  if (!targetId) return false;

  const chosenTitle = chosen?.title
    || (Array.isArray(eventsList) ? eventsList.find((e) => e && String(e.id).trim() === targetId)?.title : '')
    || '';

  const existing = cache.carpoolByEventId.get(targetId);
  const isFresh = Boolean(
    existing?.timestamp
    && cache.carpoolTtlMs > 0
    && (Date.now() - existing.timestamp < cache.carpoolTtlMs)
    && existing.hasDetails
    && (!canSeeGroupComp || existing.hasTraining),
  );
  if (isFresh) return false;

  const prewarmKey = `${targetId}:${canSeeGroupComp ? 'train' : 'notrain'}`;
  if (activePrewarmPromises.has(prewarmKey)) return false;

  const prewarmTask = (async () => {
    // Warm TWH Form 5429/180/45925 details in parallel without blocking fast lite CSV callers (e.g. /api/events/my-summary)
    const detailsWarmPromise = Promise.resolve()
      .then(() => fetchDetailsFn({
        eventId: targetId,
        forceRefresh: false,
        eventTitle: chosenTitle,
      }))
      .catch(() => null);

    // Stage 1: Warm fast 3 CSVs under `notrain:lite` so /api/events/my-summary joins immediately without waiting on HTML/training
    await fetchCarpoolFn({
      eventId: targetId,
      forceRefresh: false,
      skipTraining: true,
      includeDetails: false,
    });

    await detailsWarmPromise;

    // Stage 2: Upgrade the already-warm RAM carpool snapshot in place with twhDetails (+ Adult Training if authorized) — zero duplicate CSV fetches
    await fetchCarpoolFn({
      eventId: targetId,
      forceRefresh: false,
      skipTraining: !canSeeGroupComp,
      includeDetails: true,
    });
  })()
    .catch(() => {})
    .finally(() => {
      if (activePrewarmPromises.get(prewarmKey) === prewarmTask) {
        activePrewarmPromises.delete(prewarmKey);
      }
    });

  activePrewarmPromises.set(prewarmKey, prewarmTask);
  return true;
}

app.get('/api/events', requireUserAuth, async (req, res) => {
  const appSettings = await getAppSettings();
  const days = req.query.days ? parseInt(req.query.days, 10) : appSettings.eventHorizonDays;
  const forceRefresh = req.query.forceRefresh === 'true';

  try {
    getTroopWebHostConfig();
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }

  try {
    const [rawEvents, settings, existingSidecarIds] = await Promise.all([
      fetchUpcomingEvents({ days, forceRefresh, pastEventGraceDays: appSettings.pastEventGraceDays }),
      readEventSettings(),
      storage.listEventStateIds().catch(() => new Set()),
    ]);
    const events = enrichEventsWithCarpoolSettings(rawEvents, settings);

    // Stage 1 Instant Sidecar Pass: immediately hydrate saved My Car cards & event logistics from disk sidecars
    const { myId, myName } = getUserMatchIdentity(req.user);
    const sidecarSummaries = {};
    if (existingSidecarIds.size > 0) {
      const candidateSidecars = events.filter((ev) => existingSidecarIds.has(String(ev.id)));
      await Promise.all(candidateSidecars.map(async (ev) => {
        try {
          const eventState = await storage.getEventState(ev.id);
          if (eventState?.logistics) {
            ev.logistics = normalizeEventLogistics(eventState.logistics, appSettings.defaultGasCostPerMile);
          }
          if ((!myId && !myName) || !ev.isCarpoolCandidate) return;
          const mySidecar = findDriverSidecar(eventState, req.user);
          if (!mySidecar) return;
          const { myCar, isDriving } = buildCanonicalMyCarSummary({
            myDriver: null,
            myAdult: null,
            mySidecar,
            eventMeta: ev,
            nameMap: {},
            defaultDepartureLocation: appSettings.defaultDepartureLocation,
          });
          if (myCar) {
            sidecarSummaries[String(ev.id)] = {
              isSignedUp: Boolean(isDriving || myCar.attending === 'Y'),
              isDriving,
              fromSidecar: true,
              myCar,
              myScouts: [],
            };
          }
        } catch {
          // Non-fatal
        }
      }));
    }

    // Non-blocking background training warmup + single closest Next Outing pre-warm
    if (!isTestEnvironment) {
      if (!cache.adultTrainingMap || Date.now() - cache.adultTrainingTimestamp >= cache.adultTrainingTtlMs) {
        getAdultTrainingData(false).catch(() => {});
      }
      const canSeeComp = Boolean(req.user?.capabilities?.canCoordinate || req.user?.capabilities?.canAdmin);
      maybePrewarmNextCarpoolOuting(events, { canSeeGroupComp: canSeeComp });
    }

    return sendJsonWithEtag(req, res, {
      events,
      sidecarSummaries,
      eventHorizonDays: days,
    }, { forceRefresh });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to retrieve upcoming events.' });
  }
});

app.get('/api/events/my-signups', requireUserAuth, async (req, res) => {
  const appSettings = await getAppSettings();
  const days = req.query.days ? parseInt(req.query.days, 10) : appSettings.eventHorizonDays;

  try {
    getTroopWebHostConfig();
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }

  try {
    const [rawEvents, eventSettings, existingSidecarIds] = await Promise.all([
      fetchUpcomingEvents({ days, forceRefresh: false, pastEventGraceDays: appSettings.pastEventGraceDays }),
      readEventSettings(),
      storage.listEventStateIds().catch(() => new Set()),
    ]);
    const events = enrichEventsWithCarpoolSettings(rawEvents, eventSettings);
    const carpoolEvents = events.filter((ev) => ev.isCarpoolCandidate);
    const carpoolById = new Map(carpoolEvents.map((ev) => [String(ev.id), ev]));
    const carpoolEventIds = carpoolEvents.map((ev) => String(ev.id));

    const { myId, myName, relatedScouts, relatedNames } = getUserMatchIdentity(req.user);
    const participation = await fetchPlannedFutureParticipation({
      eventsList: events,
      menuItemId: appSettings.futureParticipationMenuItemId,
    });

    if (!participation.ok) {
      return res.status(200).json({
        discoverySource: 'fallback',
        matchedEventIds: carpoolEventIds.slice(0, 15),
        preliminarySummaries: {},
        scannedCount: carpoolEventIds.length,
      });
    }

    const matchedSet = new Set();
    const scoutsByEvent = new Map();
    const myAdultPresentByEvent = new Set();

    for (const row of participation.rows) {
      const rowRoster = cache.rosterSummary ? resolveRosterMemberByIdentity(cache.rosterSummary, row.participant) : null;
      const isMe = rowRoster
        ? matchesMemberIdentity(rowRoster, req.user)
        : Boolean(myName && areExactSamePersonName(row.participant, myName));
      const isMyScout = rowRoster
        ? relatedScouts.some((rs) => matchesMemberIdentity(rowRoster, rs))
        : relatedNames.some((rn) => areExactSamePersonName(row.participant, rn));
      if (!isMe && !isMyScout) continue;

      for (const rawEvId of row.eventIds) {
        const evId = String(rawEvId);
        if (!carpoolById.has(evId)) continue;
        matchedSet.add(evId);

        if (isMe && String(row.kind).toLowerCase() === 'adult') {
          myAdultPresentByEvent.add(evId);
        }
        if (isMyScout || String(row.kind).toLowerCase() === 'scout') {
          if (!scoutsByEvent.has(evId)) scoutsByEvent.set(evId, []);
          const list = scoutsByEvent.get(evId);
          const alreadyListed = list.some((s) => (
            rowRoster ? matchesMemberIdentity(s, rowRoster) : areExactSamePersonName(s.name, row.participant)
          ));
          if (!alreadyListed) {
            list.push({
              memberId: rowRoster?.memberId || null,
              twhMemberId: rowRoster?.twhMemberId || null,
              name: row.participant,
              compact: formatCompactDisplayName(row.participant),
              rideStatus: 'unassigned',
              assignedDriverTo: '',
              assignedDriverFrom: '',
            });
          }
        }
      }
    }

    // Also include any event where user has a saved sidecar (e.g., Driving Only with Attending=N)
    const sidecarSummaryById = {};
    if ((myId || myName) && existingSidecarIds.size > 0) {
      const sidecarCandidates = carpoolEventIds.filter((id) => existingSidecarIds.has(id));
      await Promise.all(sidecarCandidates.map(async (evId) => {
        try {
          const eventState = await storage.getEventState(evId);
          const mySidecar = findDriverSidecar(eventState, req.user);
          if (!mySidecar) return;
          const { myCar, isDriving } = buildCanonicalMyCarSummary({
            myDriver: null,
            myAdult: null,
            mySidecar,
            eventMeta: carpoolById.get(evId) || null,
            nameMap: {},
            defaultDepartureLocation: appSettings.defaultDepartureLocation,
          });
          if (isDriving || (myCar && myCar.attending === 'Y')) {
            matchedSet.add(evId);
            sidecarSummaryById[evId] = { myCar, isDriving };
          }
        } catch {
          // Non-fatal
        }
      }));
    }

    const matchedEventIds = carpoolEventIds.filter((id) => matchedSet.has(id));
    const preliminarySummaries = {};
    for (const evId of matchedEventIds) {
      const sideInfo = sidecarSummaryById[evId] || null;
      const myCar = sideInfo?.myCar || null;
      const isDrivingEv = Boolean(sideInfo?.isDriving && myCar);
      const rawScouts = scoutsByEvent.get(evId) || [];
      const myScouts = rawScouts.map((sc) => {
        if (!isDrivingEv) return sc;
        const matchRider = (arr) => (Array.isArray(arr) ? arr : []).some((r) => (
          r && (matchesMemberIdentity(sc, r) || (sc.name && r.name && areExactSamePersonName(sc.name, r.name)))
        ));
        const hasTo = matchRider(myCar.toRiders);
        const hasFrom = matchRider(myCar.fromRiders);
        if (!hasTo && !hasFrom) return sc;
        const drvDisplay = toDisplayName(myName);
        return {
          ...sc,
          rideStatus: (hasTo && hasFrom) ? 'both' : (hasTo ? 'to' : 'from'),
          assignedDriverTo: hasTo ? drvDisplay : sc.assignedDriverTo,
          assignedDriverFrom: hasFrom ? drvDisplay : sc.assignedDriverFrom,
        };
      });
      preliminarySummaries[evId] = {
        isSignedUp: true,
        isDriving: Boolean(sideInfo?.isDriving),
        preliminary: true,
        myCar,
        myScouts,
      };
    }

    return res.status(200).json({
      discoverySource: 'twh_59976',
      matchedEventIds,
      preliminarySummaries,
      scannedCount: carpoolEventIds.length,
    });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to discover planned signups.' });
  }
});

app.get('/api/events/my-summary', requireUserAuth, async (req, res) => {
  const rawIds = String(req.query.ids || '').split(',').map((s) => s.trim()).filter((s) => /^\d+$/.test(s));
  const ids = Array.from(new Set(rawIds)).slice(0, 30);
  if (!ids.length) {
    return res.status(200).json({ summaries: {} });
  }

  try {
    getTroopWebHostConfig();
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }

  const appSettings = await getAppSettings();
  const existingSidecarIds = await storage.listEventStateIds().catch(() => new Set());
  const { relatedScouts } = getUserMatchIdentity(req.user);

  const summaries = {};
  const CONCURRENCY = 3;
  let idx = 0;

  async function worker() {
    while (idx < ids.length) {
      const eventId = ids[idx++];
      try {
        const eventState = existingSidecarIds.has(String(eventId))
          ? await storage.getEventState(eventId).catch(() => null)
          : null;
        const carpool = await fetchEventCarpoolDetails({
          eventId,
          forceRefresh: false,
          skipTraining: true,
          prefetchedEventState: eventState,
        });
        const nameMap = carpool.nameMap || {};
        const drivers = Array.isArray(carpool.drivers) ? carpool.drivers : [];
        const adults = Array.isArray(carpool.adults) ? carpool.adults : [];
        const scouts = Array.isArray(carpool.scouts) ? carpool.scouts : [];

        const myDriver = drivers.find((d) => matchesMemberIdentity(d, req.user)) || null;
        const myAdult = adults.find((a) => matchesMemberIdentity(a, req.user)) || null;
        const mySidecar = findDriverSidecar(eventState, req.user);

        const myScouts = scouts
          .filter((s) => s.attending !== 'N' && (
            matchesMemberIdentity(s, req.user)
            || relatedScouts.some((rs) => matchesMemberIdentity(s, rs))
          ))
          .map((s) => ({
            memberId: s.memberId || null,
            twhMemberId: s.twhMemberId || null,
            name: s.name,
            compact: formatCompactDisplayName(s.name, nameMap),
            rideStatus: s.rideStatus || 'unassigned',
            assignedDriverTo: s.assignedDriverTo ? formatCompactDisplayName(s.assignedDriverTo, nameMap) : '',
            assignedDriverFrom: s.assignedDriverFrom ? formatCompactDisplayName(s.assignedDriverFrom, nameMap) : '',
          }));

        const { myCar, isDriving } = buildCanonicalMyCarSummary({
          myDriver,
          myAdult,
          mySidecar,
          eventMeta: carpool.meta || null,
          nameMap,
          defaultDepartureLocation: appSettings.defaultDepartureLocation,
        });

        const isAdultAttending = Boolean(myAdult && myAdult.attending !== 'N');
        const isSignedUp = Boolean(isDriving || isAdultAttending || myScouts.length > 0 || (myCar && myCar.attending === 'Y'));

        if (isSignedUp || myCar) {
          summaries[eventId] = {
            isSignedUp,
            isDriving,
            myCar,
            myScouts,
          };
        }
      } catch (err) {
        // Non-fatal: skip individual event errors so other summaries still load
        console.warn(`[Events my-summary] Skipping event ${eventId}:`, err.message || err);
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, ids.length) }, () => worker()));
  return res.status(200).json({ summaries });
});

app.post('/api/events/:id/carpool-setting', requireCoordinatorAuth, async (req, res) => {
  const eventId = String(req.params.id || '').trim();
  if (!eventId || !/^\d+$/.test(eventId)) {
    return res.status(400).json({ error: 'Valid numeric event ID is required.' });
  }

  const rawEnabled = req.body?.carpoolEnabled;
  if (rawEnabled !== true && rawEnabled !== false && rawEnabled !== null) {
    return res.status(400).json({ error: 'carpoolEnabled must be true, false, or null (auto).' });
  }

  try {
    const nowIso = new Date().toISOString();
    const actor = {
      userId: req.user?.userId || null,
      displayName: req.user?.displayName || req.user?.name || 'Coordinator',
      authMethod: req.user?.authMethod || 'session',
    };
    let prevValue = null;
    await storage.updateJson(
      EVENT_SETTINGS_PATH,
      (latest) => {
        const settings = (latest && typeof latest === 'object' && !Array.isArray(latest)) ? { ...latest } : {};
        const prevSetting = settings[eventId] || null;
        prevValue = typeof prevSetting?.carpoolEnabled === 'boolean' ? prevSetting.carpoolEnabled : null;
        if (rawEnabled === null) {
          if (prevSetting?.pinned) {
            settings[eventId] = {
              pinned: true,
              pinnedTitle: prevSetting.pinnedTitle || '',
              pinnedAt: prevSetting.pinnedAt || null,
              pinnedBy: prevSetting.pinnedBy || null,
              updatedAt: nowIso,
              updatedBy: actor,
            };
          } else {
            delete settings[eventId];
          }
        } else {
          settings[eventId] = {
            ...prevSetting,
            carpoolEnabled: rawEnabled,
            updatedAt: nowIso,
            updatedBy: actor,
          };
        }
        return settings;
      },
      `events: set carpoolEnabled=${rawEnabled} for event ${eventId} by ${actor.displayName}`,
    );

    // Record timestamped, actor-attributed audit entry in top-level audit/audit-event-event-settings.jsonl
    storage.appendAuditEntry('event-settings', {
      eventId,
      entryType: 'change',
      action: 'carpool_setting_update',
      timestamp: nowIso,
      actor,
      changes: [
        {
          field: 'carpoolEnabled',
          from: prevValue,
          to: rawEnabled,
        },
      ],
      summary: rawEnabled === false
        ? `${actor.displayName} marked event #${eventId} as not providing troop carpool`
        : rawEnabled === true
          ? `${actor.displayName} enabled troop carpool for event #${eventId}`
          : `${actor.displayName} reset event #${eventId} carpool setting to automatic`,
    }).catch((err) => {
      console.warn(`[Audit] Failed to append carpool_setting_update for event ${eventId}:`, err.message || err);
    });

    return res.json({
      ok: true,
      eventId,
      carpoolOverride: rawEnabled,
      updatedAt: nowIso,
      updatedBy: actor,
    });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to save event carpool setting.' });
  }
});

/**
 * Strip group-wide compliance fields from an event carpool payload unless the viewer is a Coordinator or Site Admin.
 * Own-family records remain intact so Parents/Drivers see their own warnings in Family Spotlight.
 */
function resolveAuthorizedFamilyMembers(user = {}, rosterSummary = null) {
  const myName = String(user?.name || user?.displayName || '').trim();
  const isAdult = Boolean(user?.isAdult);
  const crossRef = rosterSummary?.crossRef || { adultToScouts: new Map(), scoutToParents: new Map() };

  const selfRoster = resolveRosterMemberByIdentity(rosterSummary, {
    twhMemberId: user?.twhMemberId,
    memberId: user?.memberId,
    userId: user?.userId,
    name: myName,
  });
  const selfCanon = selfRoster?.name || myName;
  const family = [];
  const seenIds = new Set();
  const seenNameKeys = new Set();

  const addMember = (candidateRef, role, memberIsAdult, isSelf) => {
    const refObj = typeof candidateRef === 'string'
      ? (isCanonicalMemberIdString(candidateRef) ? { memberId: candidateRef } : { name: candidateRef })
      : (candidateRef || {});
    const rosterRec = resolveRosterMemberByIdentity(rosterSummary, refObj);
    const canonName = String(rosterRec?.name || refObj.name || refObj.displayName || '').trim();
    const memberId = rosterRec?.memberId || refObj.memberId || buildCanonicalMemberId(rosterRec || { ...refObj, name: canonName });
    const twhMemberId = rosterRec?.twhMemberId || refObj.twhMemberId || null;
    const userId = rosterRec?.userId || refObj.userId || null;
    if (!canonName && !twhMemberId && !memberId) return;

    const dedupId = twhMemberId || memberId;
    const vars = canonName ? getNameVariations(canonName) : [];
    if (dedupId && seenIds.has(dedupId)) return;
    if (!dedupId && vars.some((v) => seenNameKeys.has(v))) return;
    if (dedupId) seenIds.add(dedupId);
    vars.forEach((v) => seenNameKeys.add(v));

    family.push({
      memberId: memberId || null,
      twhMemberId,
      userId,
      name: canonName,
      displayName: rosterRec?.displayName || toDisplayName(canonName),
      compact: formatCompactDisplayName(canonName),
      role,
      isAdult: Boolean(memberIsAdult),
      isSelf: Boolean(isSelf),
    });
  };

  if (selfRoster || selfCanon || user?.twhMemberId || user?.memberId) {
    addMember({
      memberId: selfRoster?.memberId || user?.memberId,
      twhMemberId: selfRoster?.twhMemberId || user?.twhMemberId,
      userId: selfRoster?.userId || user?.userId,
      name: selfCanon,
    }, 'You', isAdult, true);
  }

  if (isAdult && (selfCanon || selfRoster)) {
    const scouts = [];
    const linked = Array.isArray(user?.relatedScouts) ? user.relatedScouts : [];
    linked.forEach((sc) => {
      if (sc) scouts.push(sc);
    });
    if (selfCanon) {
      for (const v of getNameVariations(selfCanon)) {
        const list = crossRef.adultToScouts?.get(v);
        if (Array.isArray(list)) {
          list.forEach((sc) => { if (sc) scouts.push(sc); });
        }
      }
    }

    // Collect household co-parents linked to the same scouts before listing scouts
    for (const sc of scouts) {
      const scObj = typeof sc === 'string' ? { name: sc } : sc;
      const sRoster = resolveRosterMemberByIdentity(rosterSummary, scObj);
      const sKey = sRoster?.name || scObj?.name || '';
      if (!sKey) continue;
      for (const sv of getNameVariations(sKey)) {
        const parents = crossRef.scoutToParents?.get(sv);
        if (Array.isArray(parents)) {
          parents.forEach((p) => {
            if (p && !matchesMemberIdentity(p, selfRoster || { ...user, name: selfCanon })) {
              addMember(p, 'Parent', true, false);
            }
          });
        }
      }
    }

    for (const sc of scouts) {
      addMember(sc, 'Scout', false, false);
    }
  }

  return family;
}

async function buildEventMySummary({
  carpool = {},
  eventState = null,
  warmedHtml = null,
  warmedFetchedAt = null,
  participationMapOverride = null,
  user = {},
  rosterSummary = null,
  appSettings = DEFAULT_APP_SETTINGS,
} = {}) {
  const family = resolveAuthorizedFamilyMembers(user, rosterSummary);
  let participationMap = warmedHtml ? await parseTwhEventFormParticipationMap(warmedHtml) : null;
  if (!participationMap && participationMapOverride) {
    if (participationMapOverride instanceof Map) {
      participationMap = participationMapOverride;
    } else if (typeof participationMapOverride === 'object') {
      participationMap = new Map(Object.entries(participationMapOverride));
    }
  }
  const drivers = Array.isArray(carpool?.drivers) ? carpool.drivers : [];
  const adults = Array.isArray(carpool?.adults) ? carpool.adults : [];
  const scouts = Array.isArray(carpool?.scouts) ? carpool.scouts : [];
  const nameMap = carpool?.nameMap || {};

  const myEmail = String(user?.verifiedEmail || user?.email || '').trim().toLowerCase();
  const findMemberRow = (list, targetRef, fallbackEmail = '') => list.find((r) => (
    matchesMemberIdentity(r, targetRef)
    || (fallbackEmail && String(r.email || '').trim().toLowerCase() === fallbackEmail)
  )) || null;

  const myDriver = findMemberRow(drivers, user, myEmail);
  const myAdult = findMemberRow(adults, user, myEmail);
  const mySidecar = findDriverSidecar(eventState, user);

  const { myCar, isDriving } = buildCanonicalMyCarSummary({
    myDriver,
    myAdult,
    mySidecar,
    eventMeta: carpool?.meta,
    nameMap,
    defaultDepartureLocation: appSettings?.defaultDepartureLocation || DEFAULT_APP_SETTINGS.defaultDepartureLocation,
  });

  const savedFamAtt = (eventState?.familyAttendance && typeof eventState.familyAttendance === 'object')
    ? eventState.familyAttendance
    : {};

  const myFamily = family.map((m) => {
    let attending = '';
    const storedEntry = findFamilyAttendanceEntry(savedFamAtt, m);
    const storedAtt = ['Y', 'N', '?'].includes(storedEntry?.attending) ? storedEntry.attending : '';
    const storedMs = storedEntry?.updatedAt ? Date.parse(storedEntry.updatedAt) : NaN;
    const isStoredNewerThanWarmup = Boolean(
      storedAtt
      && Number.isFinite(storedMs)
      && (!Number.isFinite(warmedFetchedAt) || storedMs > warmedFetchedAt),
    );

    if (isStoredNewerThanWarmup) {
      attending = storedAtt;
    } else if (participationMap) {
      const idCandidates = [m.twhMemberId, m.memberId].filter(Boolean);
      for (const idKey of idCandidates) {
        if (participationMap.has(idKey)) {
          attending = participationMap.get(idKey);
          break;
        }
      }
      if (!attending && m.name) {
        for (const v of getNameVariations(m.name)) {
          if (participationMap.has(v)) {
            attending = participationMap.get(v);
            break;
          }
        }
      }
    }
    const scoutRow = !m.isAdult ? findMemberRow(scouts, m) : null;
    const drvRow = m.isAdult ? findMemberRow(drivers, m) : null;
    const adultRow = m.isAdult ? findMemberRow(adults, m) : null;

    if (!attending) {
      if (drvRow?.attending === 'N' || adultRow?.attending === 'N' || scoutRow?.attending === 'N') {
        attending = 'N';
      } else if (drvRow || adultRow || scoutRow) {
        attending = 'Y';
      } else {
        attending = storedAtt || '?';
      }
    }

    let assignedDriverTo = '';
    let assignedDriverFrom = '';
    if (scoutRow) {
      const rawTo = scoutRow.assignedDriverTo
        || ((!scoutRow.rideDirection || scoutRow.rideDirection === 'Both' || scoutRow.rideDirection === 'To') ? scoutRow.assignedDriver : '');
      const rawFrom = scoutRow.assignedDriverFrom
        || ((!scoutRow.rideDirection || scoutRow.rideDirection === 'Both' || scoutRow.rideDirection === 'From') ? scoutRow.assignedDriver : '');
      assignedDriverTo = rawTo ? formatCompactDisplayName(rawTo, nameMap) : '';
      assignedDriverFrom = rawFrom ? formatCompactDisplayName(rawFrom, nameMap) : '';
    }

    const rawTravel = !m.isAdult ? findScoutTravelEntry(eventState?.scoutTravel, m) : null;
    const travelPlan = !m.isAdult
      ? (scoutRow?.travelPlan || buildDefaultTravelPlanView(rawTravel))
      : null;
    const pendingSeatRequests = !m.isAdult
      ? getPendingSeatRequestsForScout(eventState?.seatRequests, m, assignedDriverTo, assignedDriverFrom)
      : [];

    return {
      ...m,
      attending,
      assignedDriverTo,
      assignedDriverFrom,
      ...(travelPlan ? { travelPlan, pendingSeatRequests } : {}),
    };
  });

  const myPendingSeatRequests = getPendingSeatRequestsForDriver(eventState?.seatRequests, user).map((reqItem) => {
    const reqRoster = reqItem.requestedByUserId && rosterSummary
      ? resolveRosterMemberByIdentity(rosterSummary, { userId: reqItem.requestedByUserId })
      : null;
    return {
      ...reqItem,
      requestedByPhone: reqItem.requestedByPhone || cleanAndDedupePhones(reqRoster?.cellPhone || reqRoster?.phone || reqRoster?.homePhone || ''),
      requestedByEmail: reqItem.requestedByEmail || reqRoster?.email || '',
    };
  });

  return {
    isSignedUp: Boolean(isDriving || myFamily.some((m) => m.attending === 'Y')),
    isDriving,
    myCar,
    myFamily,
    myPendingSeatRequests,
  };
}

app.get('/api/events/:id/carpool', requireUserAuth, async (req, res) => {
  const eventId = req.params.id;
  const forceAll = req.query.forceAll === 'true';
  const forceRefresh = req.query.forceRefresh === 'true' || forceAll;

  if (!eventId || !/^\d+$/.test(eventId)) {
    return res.status(400).json({ error: 'Valid numeric event ID is required.' });
  }

  let twhConfig;
  try {
    twhConfig = getTroopWebHostConfig();
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }

  try {
    const evKey = String(eventId);
    const includeDetails = req.query.includeDetails !== '0' && req.query.includeDetails !== 'false';
    const canSeeGroupComp = Boolean(req.user?.capabilities?.canCoordinate || req.user?.capabilities?.canAdmin);
    const skipTraining = !includeDetails && !canSeeGroupComp;
    const warmedEntry = cachedEventForms.get(evKey);
    const existingCarpool = !forceRefresh ? cache.carpoolByEventId.get(evKey) : null;
    const carpoolCacheWarm = Boolean(
      existingCarpool?.data
      && existingCarpool.timestamp
      && cache.carpoolTtlMs > 0
      && (Date.now() - existingCarpool.timestamp < cache.carpoolTtlMs),
    );

    // Overlap TWH session auth with storage hydration (roster, event details cache, settings, state, participation)
    if (!carpoolCacheWarm && !isTestEnvironment) {
      authenticateTroopWebHost(twhConfig).catch(() => null);
    }

    const diskPartPromise = (!warmedEntry && !cache.participationByEventId.get(evKey) && !isTestEnvironment)
      ? storage.getCache(`event-participation-${evKey}`).catch(() => null)
      : Promise.resolve(null);

    const [, , settings, eventState, appSettings] = await Promise.all([
      !cache.rosterSummary ? hydrateRosterFromStorage().catch(() => null) : Promise.resolve(null),
      includeDetails ? hydrateEventDetailsCache().catch(() => null) : Promise.resolve(null),
      readEventSettings(),
      storage.getEventState(eventId).catch(() => null),
      getAppSettings().catch(() => DEFAULT_APP_SETTINGS),
    ]);

    const cachedCarpool = await fetchEventCarpoolDetails({
      eventId,
      forceRefresh,
      forceAll,
      skipTraining,
      includeDetails,
      prefetchedEventState: eventState,
      prefetchedAppSettings: appSettings,
    });
    // Always re-apply fresh JSON sidecar (logistics, scoutTravel, seatRequests) onto cached TWH CSVs
    const carpoolScouts = Array.isArray(cachedCarpool.scouts) ? cachedCarpool.scouts.map((s) => ({ ...s })) : [];
    const totalSeatsOffered = (cachedCarpool.drivers || [])
      .filter((d) => d.attending === 'Y' && Number(d.seats) > 0)
      .reduce((sum, d) => sum + Math.max(0, Number(d.seats) - 1), 0);
    const freshCap = applyScoutTravelAndComputeStats({
      scouts: carpoolScouts,
      drivers: cachedCarpool.drivers || [],
      eventState,
      rosterSummary: cache.rosterSummary,
      totalSeatsOffered,
      adultRidersCount: cachedCarpool.stats?.adultRidersCount || 0,
    });
    const freshLogistics = normalizeEventLogistics(eventState?.logistics || {}, appSettings.defaultGasCostPerMile);
    const carpool = {
      ...cachedCarpool,
      logistics: freshLogistics,
      scouts: carpoolScouts,
      scoutTravel: eventState?.scoutTravel || {},
      seatRequests: normalizeSeatRequestsList(eventState?.seatRequests),
      stats: {
        ...(cachedCarpool.stats || {}),
        totalAttendingScouts: freshCap.totalAttendingScouts,
        assignedScoutsCount: freshCap.assignedScoutsCount,
        unassignedScoutsCount: freshCap.unassignedScoutsCount,
        ownRideScoutsCount: freshCap.ownRideScoutsCount,
        totalAttendees: freshCap.totalAttendingScouts + (cachedCarpool.stats?.totalAttendingAdults || 0),
        seatBalance: freshCap.seatBalance,
      },
    };
    const setting = settings[evKey] || null;
    const cachedEv = (Array.isArray(cache.events) ? cache.events : []).find((e) => String(e.id) === evKey);
    const isCarpoolHeuristic = cachedEv
      ? Boolean(cachedEv.isCarpoolCandidate)
      : (carpool.meta && typeof carpool.meta.isCarpoolCandidate === 'boolean' ? carpool.meta.isCarpoolCandidate : true);
    const carpoolOverride = typeof setting?.carpoolEnabled === 'boolean' ? setting.carpoolEnabled : null;
    const isCarpoolCandidate = carpoolOverride !== null ? carpoolOverride : isCarpoolHeuristic;
    let fallbackPart = cache.participationByEventId.get(evKey) || null;
    if (!warmedEntry && !fallbackPart && !isTestEnvironment) {
      const diskPart = await diskPartPromise;
      if (diskPart && diskPart.map && typeof diskPart.map === 'object') {
        fallbackPart = diskPart;
        cache.participationByEventId.set(evKey, diskPart);
      }
    }
    if (!warmedEntry && !isTestEnvironment) {
      getWarmedEventForm(evKey, false).catch(() => {});
    }
    const effectiveFetchedAt = warmedEntry?.fetchedAt ?? (fallbackPart?.fetchedAt ?? null);
    const mySummary = await buildEventMySummary({
      carpool,
      eventState,
      warmedHtml: warmedEntry?.html || null,
      warmedFetchedAt: effectiveFetchedAt,
      participationMapOverride: !warmedEntry ? fallbackPart?.map || null : null,
      user: req.user,
      rosterSummary: cache.rosterSummary,
      appSettings,
    });
    const responseCarpool = sanitizeCarpoolForViewer(carpool, req.user);
    const canCoordForSignup = Boolean(
      req.user?.capabilities?.canCoordinate
      || req.user?.capabilities?.canAdmin
      || req.user?.canCoordinate
      || req.user?.isSiteAdmin,
    );
    const signupWindow = evaluateEventSignupWindow(carpool.twhDetails || null, {
      isCoordinator: canCoordForSignup,
      eventStartDate: carpool.meta?.start || '',
      eventEndDate: carpool.meta?.end || '',
    });

    return sendJsonWithEtag(req, res, {
      ...responseCarpool,
      mySummary,
      signupWindow,
      defaultDepartureLocation: appSettings.defaultDepartureLocation || DEFAULT_APP_SETTINGS.defaultDepartureLocation,
      sidecar: eventState || { eventId: String(eventId), drivers: {} },
      carpoolStatus: {
        isCarpoolHeuristic,
        carpoolOverride,
        isCarpoolCandidate,
      },
    }, { forceRefresh });
  } catch (error) {
    console.error(`[Carpool ${eventId}] Error:`, error?.message || error);
    diagnosticsLogger.record({
      level: 'error',
      source: 'twh',
      category: 'carpool_fetch_failed',
      route: `/api/events/${eventId}/carpool`,
      message: error?.message || 'Failed to retrieve event carpool details.',
      stack: error?.stack || '',
    });
    return res.status(500).json({ error: error.message || 'Failed to retrieve event carpool details.' });
  }
});

app.get('/api/events/:id/carpool.xlsx', requireCoordinatorAuth, async (req, res) => {
  const eventId = req.params.id;
  const forceRefresh = req.query.forceRefresh === 'true';

  if (!eventId || !/^\d+$/.test(eventId)) {
    return res.status(400).json({ error: 'Valid numeric event ID is required.' });
  }

  try {
    getTroopWebHostConfig();
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }

  try {
    const carpool = await fetchEventCarpoolDetails({ eventId, forceRefresh });
    let rosterSummary = null;
    try {
      const rosterData = await getRosterData(false);
      rosterSummary = rosterData.summary;
    } catch {
      // Best-effort roster lookup
    }

    const workbook = await buildCarpoolWorkbook(carpool, rosterSummary);

    const safeTitle = (carpool.meta?.title || 'event').replace(/[^a-zA-Z0-9_-]/g, '_').toLowerCase();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="carpool_${eventId}_${safeTitle}.xlsx"`);

    await workbook.xlsx.write(res);
    res.end();
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to generate carpool spreadsheet.' });
  }
});

app.post('/api/events/:id/carpool.xlsx', requireCoordinatorAuth, async (req, res) => {
  const eventId = req.params.id;
  if (!eventId || !/^\d+$/.test(eventId)) {
    return res.status(400).json({ error: 'Valid numeric event ID is required.' });
  }

  try {
    getTroopWebHostConfig();
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }

  try {
    const carpool = await fetchEventCarpoolDetails({ eventId, forceRefresh: false });
    let rosterSummary = null;
    try {
      const rosterData = await getRosterData(false);
      rosterSummary = rosterData.summary;
    } catch {
      // Best-effort roster lookup
    }

    const customState = req.body || null;
    const workbook = await buildCarpoolWorkbook(carpool, rosterSummary, customState);

    const safeTitle = (carpool.meta?.title || 'event').replace(/[^a-zA-Z0-9_-]/g, '_').toLowerCase();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="carpool_${eventId}_${safeTitle}.xlsx"`);

    await workbook.xlsx.write(res);
    res.end();
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to generate carpool spreadsheet.' });
  }
});

app.get('/api/events/:id/tabular.xlsx', requireCoordinatorAuth, async (req, res) => {
  const eventId = req.params.id;
  const forceRefresh = req.query.forceRefresh === 'true';

  if (!eventId || !/^\d+$/.test(eventId)) {
    return res.status(400).json({ error: 'Valid numeric event ID is required.' });
  }

  try {
    getTroopWebHostConfig();
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }

  try {
    const carpool = await fetchEventCarpoolDetails({ eventId, forceRefresh });
    let rosterSummary = null;
    try {
      const rosterData = await getRosterData(false);
      rosterSummary = rosterData.summary;
    } catch {
      // Best-effort roster lookup
    }

    const columns = req.query.columns ? req.query.columns.split(',').map(c => c.trim()).filter(Boolean) : null;
    const splitTripLegs = req.query.splitTripLegs !== 'false';
    const includeOpenSeats = req.query.includeOpenSeats !== 'false';
    const includeUnassigned = req.query.includeUnassigned !== 'false';

    const workbook = await buildTabularWorkbook(carpool, rosterSummary, null, {
      columns,
      splitTripLegs,
      includeOpenSeats,
      includeUnassigned,
    });

    const safeTitle = (carpool.meta?.title || 'event').replace(/[^a-zA-Z0-9_-]/g, '_').toLowerCase();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="carpool_tabular_${eventId}_${safeTitle}.xlsx"`);

    await workbook.xlsx.write(res);
    res.end();
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to generate tabular carpool spreadsheet.' });
  }
});

app.post('/api/events/:id/tabular.xlsx', requireCoordinatorAuth, async (req, res) => {
  const eventId = req.params.id;
  if (!eventId || !/^\d+$/.test(eventId)) {
    return res.status(400).json({ error: 'Valid numeric event ID is required.' });
  }

  try {
    getTroopWebHostConfig();
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }

  try {
    const carpool = await fetchEventCarpoolDetails({ eventId, forceRefresh: false });
    let rosterSummary = null;
    try {
      const rosterData = await getRosterData(false);
      rosterSummary = rosterData.summary;
    } catch {
      // Best-effort roster lookup
    }

    const { customState, columns, splitTripLegs, includeOpenSeats, includeUnassigned } = req.body || {};

    const workbook = await buildTabularWorkbook(carpool, rosterSummary, customState, {
      columns,
      splitTripLegs: splitTripLegs !== false,
      includeOpenSeats: includeOpenSeats !== false,
      includeUnassigned: includeUnassigned !== false,
    });

    const safeTitle = (carpool.meta?.title || 'event').replace(/[^a-zA-Z0-9_-]/g, '_').toLowerCase();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="carpool_tabular_${eventId}_${safeTitle}.xlsx"`);

    await workbook.xlsx.write(res);
    res.end();
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to generate tabular carpool spreadsheet.' });
  }
});

/**
 * Normalize driver name into a canonical lookup key across "Last, First" and "First Last" formats.
 */
function normalizeAuditDriverKey(name) {
  const disp = toDisplayName(String(name || '').trim());
  return normalizeFullName(disp || name);
}

/**
 * Normalize TroopWebHost and in-app driving direction aliases onto a single vocabulary.
 */
function normalizeAuditComment(comment) {
  return String(comment || '').trim().replace(/\s+/g, ' ');
}

function formatAuditSeatText(passengerSeats) {
  const n = Number(passengerSeats);
  if (!Number.isFinite(n) || n <= 0) return '0 passenger seats';
  return `${n} passenger seat${n === 1 ? '' : 's'}`;
}

function normalizeSnapshotDriversMap(driversObj = {}) {
  const map = new Map();
  for (const [driverName, rawState] of Object.entries(driversObj || {})) {
    const cleanName = String(driverName || '').trim();
    if (!cleanName || !rawState || typeof rawState !== 'object') continue;
    const key = normalizeAuditDriverKey(cleanName);
    const drivingToFrom = normalizeAuditDrivingDirection(rawState.drivingToFrom);
    const passengerSeats = normalizeTwhTotalSeatsToPassengerSeats(rawState.seats, drivingToFrom);
    const attending = String(rawState.attending || '').trim().toUpperCase();
    const comment = String(rawState.comment || '').trim();
    map.set(key, {
      key,
      driverName: cleanName,
      displayName: toDisplayName(cleanName) || cleanName,
      comment,
      commentNorm: normalizeAuditComment(comment),
      passengerSeats,
      drivingToFrom,
      attending,
    });
  }
  return map;
}

/**
 * Diff two normalized driver state Maps (effective prior state vs latest TWH snapshot).
 * Eliminates phantom seat (+1 driver seatbelt) and direction ('Both' vs 'To and From') noise.
 */
function diffNormalizedDriverStates(prevMap = new Map(), nextMap = new Map()) {
  const added = [];
  const removed = [];
  const updated = [];
  const details = [];

  for (const [key, next] of nextMap.entries()) {
    const prev = prevMap.get(key);
    if (!prev) {
      const capParts = [];
      if (next.drivingToFrom) capParts.push(next.drivingToFrom);
      if (next.passengerSeats !== null) capParts.push(formatAuditSeatText(next.passengerSeats));
      if (next.attending === 'N') capParts.push('Not Attending');
      const capLabel = capParts.length ? ` (${capParts.join(', ')})` : '';
      const text = `Added driver ${next.displayName}${capLabel}`;
      const item = {
        kind: 'added',
        driverKey: key,
        driverName: next.driverName,
        displayName: next.displayName,
        drivingToFrom: next.drivingToFrom,
        passengerSeats: next.passengerSeats,
        comment: next.comment,
        attending: next.attending,
        text,
      };
      added.push(item);
      details.push(item);
      continue;
    }

    const fieldChanges = [];
    if (prev.attending && next.attending && prev.attending !== next.attending) {
      fieldChanges.push({
        field: 'attending',
        from: prev.attending,
        to: next.attending,
      });
    }
    if (prev.drivingToFrom !== next.drivingToFrom && (prev.drivingToFrom || next.drivingToFrom)) {
      fieldChanges.push({
        field: 'drivingToFrom',
        from: prev.drivingToFrom || 'None',
        to: next.drivingToFrom || 'None',
      });
    }
    if (
      prev.passengerSeats !== null &&
      next.passengerSeats !== null &&
      prev.passengerSeats !== next.passengerSeats
    ) {
      fieldChanges.push({
        field: 'seats',
        from: prev.passengerSeats,
        to: next.passengerSeats,
      });
    }
    if (prev.commentNorm !== next.commentNorm) {
      fieldChanges.push({
        field: 'comment',
        from: prev.comment,
        to: next.comment,
      });
    }

    if (fieldChanges.length > 0) {
      const descParts = fieldChanges.map((fc) => {
        if (fc.field === 'seats') return `seats (${fc.from} → ${fc.to})`;
        if (fc.field === 'drivingToFrom') return `driving (${fc.from} → ${fc.to})`;
        if (fc.field === 'attending') return `attending (${fc.from} → ${fc.to})`;
        if (fc.field === 'comment') return 'driver comment';
        return fc.field;
      });
      const text = `Updated ${descParts.join(', ')} for ${next.displayName}`;
      const item = {
        kind: 'updated',
        driverKey: key,
        driverName: next.driverName,
        displayName: next.displayName,
        changes: fieldChanges,
        text,
      };
      updated.push(item);
      details.push(item);
    }
  }

  for (const [key, prev] of prevMap.entries()) {
    if (nextMap.has(key)) continue;
    // Skip drivers whose prior app state already explicitly marked them Not Driving with 0 seats & no comment
    if (prev.drivingToFrom === 'Not Driving' && !(prev.passengerSeats > 0) && !prev.comment) {
      continue;
    }
    const text = `Removed driver ${prev.displayName}`;
    const item = {
      kind: 'removed',
      driverKey: key,
      driverName: prev.driverName,
      displayName: prev.displayName,
      before: {
        drivingToFrom: prev.drivingToFrom,
        passengerSeats: prev.passengerSeats,
        comment: prev.comment,
      },
      text,
    };
    removed.push(item);
    details.push(item);
  }

  const hasChanges = details.length > 0;
  let summary = '';
  if (hasChanges) {
    if (details.length <= 2) {
      summary = details.map((d) => d.text).join('; ');
    } else {
      const counts = [];
      if (added.length) counts.push(`${added.length} added`);
      if (updated.length) counts.push(`${updated.length} updated`);
      if (removed.length) counts.push(`${removed.length} removed`);
      summary = `${counts.join(', ')} on TroopWebHost`;
    }
  } else {
    summary = `Verified TroopWebHost state (${nextMap.size} driver${nextMap.size === 1 ? '' : 's'}, no net changes)`;
  }

  return {
    hasChanges,
    totalDrivers: nextMap.size,
    added,
    removed,
    updated,
    details,
    summary,
  };
}

function formatNormalizedFieldDiffSummary(changes = []) {
  return changes.map((c) => {
    if (c.field === 'comment') return c.action === 'cleared' ? 'cleared driver comment' : 'updated driver comment';
    if (c.field === 'seats') return `changed seats (${c.from ?? '?'} → ${c.to})`;
    if (c.field === 'drivingToFrom') return `changed driving (${c.from || '?'} → ${c.to})`;
    if (c.field === 'attending') return `changed attending (${c.from || '?'} → ${c.to})`;
    return `updated ${c.field}`;
  });
}

/**
 * Normalize and enrich raw JSONL event audit entries chronologically.
 * - Reconstructs effective normalized driver state (passenger seats + normalized directions).
 * - Replaces legacy missing baselines ("before: null") with effective state where known.
 * - Classifies TWH state_snapshot entries as baseline, app_sync (unchanged), or external_twh_change with field diffs.
 */
function enrichEventAuditTimeline(rawEntries = []) {
  const effectiveDrivers = new Map();
  let hasBaselineSnapshot = false;
  const enriched = [];

  for (const rawEntry of Array.isArray(rawEntries) ? rawEntries : []) {
    if (!rawEntry || typeof rawEntry !== 'object') continue;

    if (rawEntry.entryType === 'state_snapshot') {
      const snapDrivers = normalizeSnapshotDriversMap(rawEntry.drivers || {});

      if (!hasBaselineSnapshot) {
        hasBaselineSnapshot = true;
        for (const [key, st] of snapDrivers.entries()) {
          effectiveDrivers.set(key, st);
        }
        const driverList = Array.from(snapDrivers.values()).map((st) => ({
          kind: 'baseline',
          driverKey: st.key,
          driverName: st.driverName,
          displayName: st.displayName,
          drivingToFrom: st.drivingToFrom,
          passengerSeats: st.passengerSeats,
          comment: st.comment,
          attending: st.attending,
          text: `${st.displayName}: ${st.drivingToFrom || 'Driver'}, ${formatAuditSeatText(st.passengerSeats)}`,
        }));
        enriched.push({
          ...rawEntry,
          sourceBucket: 'troopwebhost',
          where: 'TroopWebHost',
          sourceLabel: 'TroopWebHost',
          actorLabel: 'TroopWebHost Baseline',
          effectiveReason: rawEntry.reason || 'baseline',
          isBaseline: true,
          isUnchanged: true,
          summary: `Captured initial TroopWebHost baseline (${snapDrivers.size} driver${snapDrivers.size === 1 ? '' : 's'})`,
          diff: {
            hasChanges: false,
            totalDrivers: snapDrivers.size,
            added: [],
            removed: [],
            updated: [],
            details: driverList,
            summary: `Baseline snapshot (${snapDrivers.size} driver${snapDrivers.size === 1 ? '' : 's'})`,
          },
        });
        continue;
      }

      const diff = diffNormalizedDriverStates(effectiveDrivers, snapDrivers);
      // TWH snapshot becomes the ground truth baseline for subsequent events
      effectiveDrivers.clear();
      for (const [key, st] of snapDrivers.entries()) {
        effectiveDrivers.set(key, st);
      }

      const isExternal = diff.hasChanges;
      const effectiveReason = isExternal
        ? 'external_twh_change'
        : (rawEntry.reason === 'manual_checkpoint' ? 'manual_checkpoint' : 'app_sync');

      enriched.push({
        ...rawEntry,
        sourceBucket: 'troopwebhost',
        where: 'TroopWebHost',
        sourceLabel: 'TroopWebHost',
        actorLabel: isExternal ? 'Changed on TroopWebHost' : 'TroopWebHost Sync',
        effectiveReason,
        isBaseline: false,
        isUnchanged: !isExternal,
        summary: diff.summary,
        diff,
      });
      continue;
    }

    if (rawEntry.entryType === 'change') {
      const driverName = rawEntry.driver?.name || '';
      const driverDisplay = rawEntry.driver?.displayName || toDisplayName(driverName) || 'Driver';
      const drvKey = normalizeAuditDriverKey(driverName || driverDisplay);
      const prev = drvKey ? effectiveDrivers.get(drvKey) || null : null;

      const beforeSnap = rawEntry.snapshot?.before || {};
      const afterSnap = rawEntry.snapshot?.after || {};
      const rawChanges = Array.isArray(rawEntry.changes) ? rawEntry.changes : [];
      const seenFields = new Set();
      const normalizedChanges = [];

      for (const c of rawChanges) {
        if (!c || !c.field || seenFields.has(c.field)) continue;
        seenFields.add(c.field);

        if (c.field === 'comment') {
          const rawFrom = c.from !== undefined && c.from !== null
            ? String(c.from)
            : (beforeSnap.comment !== undefined && beforeSnap.comment !== null
              ? String(beforeSnap.comment)
              : (prev ? prev.comment : null));
          const toVal = String(c.to ?? c.after ?? afterSnap.comment ?? '').trim();
          const fromVal = rawFrom !== null ? rawFrom.trim() : null;
          if (fromVal !== null && normalizeAuditComment(fromVal) === normalizeAuditComment(toVal)) {
            continue;
          }
          normalizedChanges.push({
            field: 'comment',
            action: fromVal ? (toVal ? 'updated' : 'cleared') : 'set',
            from: fromVal,
            to: toVal,
          });
        } else if (c.field === 'seats') {
          const rawTo = c.to ?? c.after ?? afterSnap.seats;
          const toNum = rawTo !== undefined && rawTo !== null && rawTo !== '' ? Number(rawTo) : null;
          const rawFrom = c.from ?? c.before ?? beforeSnap.seats;
          const fromNum = rawFrom !== undefined && rawFrom !== null && rawFrom !== ''
            ? Number(rawFrom)
            : (prev && prev.passengerSeats !== null ? prev.passengerSeats : null);
          if (
            fromNum !== null &&
            toNum !== null &&
            Number.isFinite(fromNum) &&
            Number.isFinite(toNum) &&
            fromNum === toNum
          ) {
            continue;
          }
          normalizedChanges.push({
            field: 'seats',
            action: 'updated',
            from: Number.isFinite(fromNum) ? fromNum : null,
            to: Number.isFinite(toNum) ? toNum : toNum,
          });
        } else if (c.field === 'drivingToFrom') {
          const toDir = normalizeAuditDrivingDirection(c.to ?? c.after ?? afterSnap.drivingToFrom ?? '');
          const rawFrom = c.from ?? c.before ?? beforeSnap.drivingToFrom ?? null;
          const fromDir = rawFrom !== null && rawFrom !== undefined && String(rawFrom).trim() !== ''
            ? normalizeAuditDrivingDirection(rawFrom)
            : (prev && prev.drivingToFrom ? prev.drivingToFrom : null);
          if (fromDir && toDir && fromDir === toDir) {
            continue;
          }
          normalizedChanges.push({
            field: 'drivingToFrom',
            action: 'updated',
            from: fromDir,
            to: toDir,
          });
        } else if (c.field === 'attending') {
          const toAtt = String(c.to ?? c.after ?? afterSnap.attending ?? '').trim().toUpperCase();
          const rawFrom = c.from ?? c.before ?? beforeSnap.attending ?? null;
          const fromAtt = rawFrom !== null && rawFrom !== undefined && String(rawFrom).trim() !== ''
            ? String(rawFrom).trim().toUpperCase()
            : (prev && prev.attending ? prev.attending : null);
          if (fromAtt && toAtt && fromAtt === toAtt) {
            continue;
          }
          normalizedChanges.push({
            field: 'attending',
            action: 'updated',
            from: fromAtt,
            to: toAtt,
          });
        }
      }

      if (drvKey && (normalizedChanges.length > 0 || !prev)) {
        const nextComment = afterSnap.comment !== undefined && afterSnap.comment !== null
          ? String(afterSnap.comment).trim()
          : (prev ? prev.comment : '');
        const nextSeats = afterSnap.seats !== undefined && afterSnap.seats !== null && Number.isFinite(Number(afterSnap.seats))
          ? Number(afterSnap.seats)
          : (prev ? prev.passengerSeats : null);
        const nextDriving = afterSnap.drivingToFrom
          ? normalizeAuditDrivingDirection(afterSnap.drivingToFrom)
          : (prev ? prev.drivingToFrom : '');
        const nextAttending = afterSnap.attending
          ? String(afterSnap.attending).trim().toUpperCase()
          : (prev ? prev.attending : '');

        if (nextComment || nextSeats !== null || nextDriving || nextAttending) {
          effectiveDrivers.set(drvKey, {
            key: drvKey,
            driverName: prev?.driverName || driverName || driverDisplay,
            displayName: driverDisplay,
            comment: nextComment,
            commentNorm: normalizeAuditComment(nextComment),
            passengerSeats: nextSeats,
            drivingToFrom: nextDriving,
            attending: nextAttending,
          });
        }
      }

      const actorDisplay =
        rawEntry.actor?.displayName ||
        (rawEntry.actor?.name ? toDisplayName(rawEntry.actor.name) : '') ||
        rawEntry.actor?.userId ||
        'Coordinator';
      const rawSrc = rawEntry.actor?.source || rawEntry.source || 'coordinator';
      const isDriverPortal = rawSrc === 'driver_self_service';
      const where = isDriverPortal ? 'App · Driver Portal' : 'App · Coordinator';
      const isNoOp = rawChanges.length > 0 && normalizedChanges.length === 0;
      const parts = formatNormalizedFieldDiffSummary(normalizedChanges);
      const summary = parts.length > 0
        ? `${actorDisplay} ${parts.join(', ')} for ${driverDisplay}`
        : `${actorDisplay} saved ${driverDisplay} (no changes)`;

      enriched.push({
        ...rawEntry,
        sourceBucket: 'app',
        where,
        sourceLabel: isDriverPortal ? 'Driver Portal' : 'Coordinator App',
        actorLabel: actorDisplay,
        isBaseline: false,
        isNoOp,
        isUnchanged: isNoOp,
        normalizedChanges,
        summary,
      });
      continue;
    }

    if (
      rawEntry.entryType === 'attendance'
      || rawEntry.entryType === 'logistics'
      || rawEntry.entryType === 'scout_travel'
      || rawEntry.entryType === 'seat_request'
    ) {
      const actorDisplay =
        rawEntry.actor?.displayName ||
        (rawEntry.actor?.name ? toDisplayName(rawEntry.actor.name) : '') ||
        rawEntry.actor?.userId ||
        (rawEntry.entryType === 'logistics' ? 'Coordinator' : 'Member');
      let where = 'App · Carpool Page';
      let sourceLabel = 'Attendance';
      if (rawEntry.entryType === 'logistics') {
        where = 'App · Coordinator';
        sourceLabel = 'Logistics';
      } else if (rawEntry.entryType === 'scout_travel') {
        where = 'App · Carpool Page';
        sourceLabel = 'Travel Plan';
      } else if (rawEntry.entryType === 'seat_request') {
        where = (rawEntry.action === 'created' || rawEntry.action === 'cancelled')
          ? 'App · Carpool Page'
          : 'App · Driver Portal';
        sourceLabel = 'Seat Request';
      }
      enriched.push({
        ...rawEntry,
        sourceBucket: 'app',
        where,
        sourceLabel,
        actorLabel: actorDisplay,
        isBaseline: false,
        isUnchanged: false,
      });
      continue;
    }

    const fallbackActor = rawEntry.actor?.displayName || rawEntry.actor?.name || rawEntry.actor?.userId || 'System';
    enriched.push({
      ...rawEntry,
      sourceBucket: 'app',
      where: 'App',
      sourceLabel: 'App',
      actorLabel: fallbackActor,
      isBaseline: false,
      isUnchanged: false,
    });
  }

  return enriched;
}

/**
 * Build a structured timestamped "change" audit entry cleanly separating
 * discrete field-level changes (for UI activity feeds & notifications)
 * from full raw before/after snapshots (for forensic history / rollback).
 */
function buildDriverAuditChangeEntry({
  eventId,
  actor = {},
  driverId = null,
  driverName,
  before = {},
  after = {},
  source = 'coordinator',
}) {
  const actorObj = {
    userId: actor.userId || actor.role || 'coordinator',
    name: actor.name || 'Coordinator',
    displayName: actor.displayName || (actor.name ? toDisplayName(actor.name) : 'Coordinator'),
    source,
  };
  const driverObj = {
    ...(driverId ? { driverId } : {}),
    name: driverName,
    displayName: toDisplayName(driverName),
  };

  const changes = [];
  const beforeComment = before.comment !== undefined ? String(before.comment ?? '') : null;
  const afterComment = after.comment !== undefined ? String(after.comment ?? '') : null;
  if (afterComment !== null && normalizeAuditComment(beforeComment ?? '') !== normalizeAuditComment(afterComment)) {
    changes.push({
      field: 'comment',
      action: beforeComment ? (afterComment ? 'updated' : 'cleared') : 'set',
      from: beforeComment,
      to: afterComment,
    });
  }

  const beforeSeats = before.seats !== undefined && before.seats !== null && before.seats !== '' ? Number(before.seats) : null;
  const afterSeats = after.seats !== undefined && after.seats !== null && after.seats !== '' ? Number(after.seats) : null;
  if (afterSeats !== null && Number.isFinite(afterSeats) && beforeSeats !== afterSeats) {
    changes.push({
      field: 'seats',
      action: 'updated',
      from: Number.isFinite(beforeSeats) ? beforeSeats : null,
      to: afterSeats,
    });
  }

  const beforeDir = before.drivingToFrom !== undefined && before.drivingToFrom !== null && String(before.drivingToFrom).trim() !== ''
    ? normalizeAuditDrivingDirection(before.drivingToFrom)
    : null;
  const afterDir = after.drivingToFrom !== undefined && after.drivingToFrom !== null && String(after.drivingToFrom).trim() !== ''
    ? normalizeAuditDrivingDirection(after.drivingToFrom)
    : null;
  if (afterDir !== null && beforeDir !== afterDir) {
    changes.push({
      field: 'drivingToFrom',
      action: 'updated',
      from: beforeDir,
      to: afterDir,
    });
  }

  const beforeAtt = before.attending !== undefined && before.attending !== null && String(before.attending).trim() !== ''
    ? String(before.attending).trim().toUpperCase()
    : null;
  const afterAtt = after.attending !== undefined && after.attending !== null && String(after.attending).trim() !== ''
    ? String(after.attending).trim().toUpperCase()
    : null;
  if (afterAtt !== null && beforeAtt !== afterAtt) {
    changes.push({
      field: 'attending',
      action: 'updated',
      from: beforeAtt,
      to: afterAtt,
    });
  }

  const summaryParts = formatNormalizedFieldDiffSummary(changes);

  const summary = summaryParts.length > 0
    ? `${actorObj.displayName} ${summaryParts.join(', ')} for ${driverObj.displayName}`
    : `${actorObj.displayName} saved ${driverObj.displayName}`;

  return {
    entryType: 'change',
    eventId: String(eventId),
    timestamp: new Date().toISOString(),
    actor: actorObj,
    driver: driverObj,
    changes,
    summary,
    snapshot: {
      before: {
        comment: beforeComment,
        seats: beforeSeats,
        drivingToFrom: beforeDir,
        attending: beforeAtt,
      },
      after: {
        comment: afterComment,
        seats: afterSeats,
        drivingToFrom: afterDir,
        attending: afterAtt,
      },
    },
  };
}

const lastEventSnapshotSig = new Map();

/**
 * Record a timestamped "state_snapshot" entry in audit/audit-event-<eventId>.jsonl
 * whenever an event's TWH driver state is first observed or changes externally.
 */
async function maybeRecordEventStateSnapshot(eventId, drivers, reason = null, targetStorage = storage) {
  if (!eventId || !Array.isArray(drivers) || drivers.length === 0) return null;
  if (targetStorage.mode === 'memory') return null;

  const driversMap = {};
  const sigParts = [];
  for (const d of drivers) {
    if (!d || !d.name) continue;
    const entry = {
      comment: d.comment || '',
      seats: d.seats || 0,
      drivingToFrom: d.drivingToFrom || '',
      attending: d.attending || '',
    };
    driversMap[d.name] = entry;
    sigParts.push(`${d.name}|${entry.attending}|${entry.drivingToFrom}|${entry.seats}|${entry.comment}`);
  }
  sigParts.sort();
  const signature = crypto.createHash('sha256').update(sigParts.join('\n')).digest('hex').slice(0, 16);

  const evKey = String(eventId);
  const allExisting = await targetStorage.getAuditEntries(evKey);
  const existingSnaps = allExisting.filter((e) => e.entryType === 'state_snapshot' && e.stateSignature);
  let prevSig = lastEventSnapshotSig.get(evKey) || null;
  if (!prevSig && existingSnaps.length > 0) {
    prevSig = existingSnaps[existingSnaps.length - 1].stateSignature;
    lastEventSnapshotSig.set(evKey, prevSig);
  }

  if (prevSig === signature && reason !== 'manual_checkpoint') {
    return null;
  }

  let diff = null;
  let summary = null;
  let effectiveReason = reason || (prevSig ? 'external_twh_change' : 'baseline');

  if (prevSig || existingSnaps.length > 0) {
    const candidate = {
      entryType: 'state_snapshot',
      reason: reason || null,
      stateSignature: signature,
      driverCount: Object.keys(driversMap).length,
      drivers: driversMap,
    };
    const enriched = enrichEventAuditTimeline([...allExisting, candidate]);
    const latest = enriched[enriched.length - 1];
    if (latest && latest.entryType === 'state_snapshot') {
      diff = latest.diff || null;
      summary = latest.summary || null;
      if (!reason) {
        effectiveReason = latest.diff?.hasChanges ? 'external_twh_change' : 'app_sync';
      }
    }
  }

  lastEventSnapshotSig.set(evKey, signature);

  const res = await targetStorage.appendAuditEntry(evKey, {
    entryType: 'state_snapshot',
    reason: effectiveReason,
    stateSignature: signature,
    driverCount: Object.keys(driversMap).length,
    ...(summary ? { summary } : {}),
    ...(diff ? { diff } : {}),
    drivers: driversMap,
  });
  return res.entry;
}

app.post('/api/events/:id/driver-update', requireCoordinatorAuth, async (req, res) => {
  const eventId = req.params.id;
  if (!eventId || !/^\d+$/.test(eventId)) {
    return res.status(400).json({ error: 'Valid numeric event ID is required.' });
  }

  const {
    driverId,
    driverName: rawDriverName,
    updatedComment,
    passengerSeats,
    drivingToFrom,
    isDriver,
    baselineComment,
    baselineSeats,
    baselineDrivingToFrom,
    force,
    toRiderIds,
    fromRiderIds,
    toRiders,
    fromRiders,
    toSeats,
    fromSeats,
    departureToTime,
    departureToPlace,
    departureFromTime,
    departureFromPlace,
    cargoNotes,
    extendedNotes,
    shortNote,
    attending,
  } = req.body || {};

  if (!cache.rosterSummary) {
    await hydrateRosterFromStorage().catch(() => null);
  }

  let driverName = String(rawDriverName || '').trim();
  const requestedDriverId = String(driverId || '').trim();
  const rosterDrv = requestedDriverId
    ? resolveRosterMemberByIdentity(cache.rosterSummary, requestedDriverId)
    : (driverName ? resolveRosterMemberByIdentity(cache.rosterSummary, { name: driverName }) : null);
  if (rosterDrv?.name) {
    driverName = rosterDrv.name;
  }

  if (!driverName) {
    return res.status(400).json({ error: 'driverId or driverName is required.' });
  }

  const appSettings = await getAppSettings().catch(() => DEFAULT_APP_SETTINGS);
  const writebackEnabled = appSettings.twhCommentWritebackEnabled !== false;
  const importEnabled = appSettings.twhCommentImportEnabled !== false;

  if (writebackEnabled && updatedComment && typeof updatedComment === 'string' && updatedComment.length > 100) {
    return res.status(400).json({
      error: `Comment length (${updatedComment.length} characters) exceeds TroopWebHost's 100-character maximum limit. Please trim the comment.`,
    });
  }

  if (writebackEnabled) {
    try {
      getTroopWebHostConfig();
    } catch (error) {
      return res.status(500).json({ error: error.message });
    }
  }

  try {
    let result = {
      success: true,
      driverName,
      updatedComment: typeof updatedComment === 'string' ? updatedComment : '',
      skippedTwhWriteback: !writebackEnabled,
    };
    if (writebackEnabled) {
      result = await updateEventDriverInTWH({
        eventId,
        driverName,
        updatedComment,
        passengerSeats,
        drivingToFrom,
        isDriver,
        baselineComment,
        force: Boolean(force),
      });
      if (result.conflict) {
        return res.status(409).json(result);
      }
    }

    // Derive baseline seats/direction from request or cached carpool state so diffs avoid "? -> N"
    const cachedDrivers = cache.carpoolByEventId.get(String(eventId))?.data?.drivers || [];
    const targetDrvName = result.driverName || driverName;
    const targetDrvKey = normalizeAuditDriverKey(targetDrvName);
    const cachedDrv = cachedDrivers.find((d) =>
      (requestedDriverId && (d.twhMemberId === requestedDriverId || d.memberId === requestedDriverId)) ||
      (targetDrvKey && normalizeAuditDriverKey(d.name) === targetDrvKey),
    ) || null;
    const beforeSeats = baselineSeats !== undefined && baselineSeats !== null && baselineSeats !== ''
      ? Number(baselineSeats)
      : (cachedDrv ? normalizeTwhTotalSeatsToPassengerSeats(cachedDrv.seats, cachedDrv.drivingToFrom) : undefined);
    const beforeDrivingToFrom = baselineDrivingToFrom !== undefined && baselineDrivingToFrom !== null && String(baselineDrivingToFrom).trim() !== ''
      ? baselineDrivingToFrom
      : (cachedDrv ? cachedDrv.drivingToFrom : undefined);

    // Derive canonical structured riders either from explicit arrays or parsed comment (when enabled)
    const dirNorm = isDriver === false ? 'Not Driving' : (drivingToFrom || cachedDrv?.drivingToFrom || 'To and From');
    const isNotDrv = /not\s+driving/i.test(String(dirNorm));
    const clampSeats = (v) => Math.max(0, Math.min(15, parseInt(v, 10) || 0));
    const maxPassSeats = isNotDrv
      ? 0
      : (passengerSeats !== undefined ? clampSeats(passengerSeats) : Math.max(0, Number(beforeSeats) || 0));
    const canonToSeats = isNotDrv ? 0 : (toSeats !== undefined ? clampSeats(toSeats) : maxPassSeats);
    const canonFromSeats = isNotDrv ? 0 : (fromSeats !== undefined ? clampSeats(fromSeats) : maxPassSeats);

    const resolveExplicitRiderList = (rawIds, rawNames) => {
      const ids = [];
      const names = [];
      const seen = new Set();
      const pushRec = (rec, fallbackId, fallbackName) => {
        const id = rec?.twhMemberId || rec?.memberId || fallbackId || '';
        const nm = rec?.name || fallbackName || '';
        const dk = (id || normalizeFullName(nm)).toLowerCase();
        if (!dk || seen.has(dk)) return;
        seen.add(dk);
        if (id) ids.push(id);
        if (nm) names.push(nm);
      };
      for (const rid of (Array.isArray(rawIds) ? rawIds : [])) {
        const clean = String(rid || '').trim();
        if (!clean) continue;
        const rec = resolveRosterMemberByIdentity(cache.rosterSummary, clean);
        pushRec(rec, clean, rec?.name || '');
      }
      for (const nm of (Array.isArray(rawNames) ? rawNames : [])) {
        const clean = String(nm || '').trim();
        if (!clean) continue;
        const rec = isCanonicalMemberIdString(clean)
          ? resolveRosterMemberByIdentity(cache.rosterSummary, clean)
          : resolveRosterMemberByIdentity(cache.rosterSummary, { name: clean });
        pushRec(rec, isCanonicalMemberIdString(clean) ? clean : '', isCanonicalMemberIdString(clean) ? (rec?.name || '') : clean);
      }
      return { ids, names };
    };

    const hasExplicitRiders = Array.isArray(toRiderIds) || Array.isArray(fromRiderIds) || Array.isArray(toRiders) || Array.isArray(fromRiders);
    let parsedTo = { ids: [], names: [] };
    let parsedFrom = { ids: [], names: [] };
    let afterRidersForNotify = [];

    if (hasExplicitRiders) {
      parsedTo = isNotDrv ? { ids: [], names: [] } : resolveExplicitRiderList(toRiderIds, toRiders);
      parsedFrom = isNotDrv ? { ids: [], names: [] } : resolveExplicitRiderList(fromRiderIds, fromRiders);
      afterRidersForNotify = [...parsedTo.names, ...parsedFrom.names];
    } else if (importEnabled && cache.rosterSummary && updatedComment && !isNotDrv) {
      const afterMeta = parseDriverComments(
        [{ name: targetDrvName, attending: 'Y', seats: maxPassSeats + 1, drivingToFrom: dirNorm || 'Both', comment: updatedComment }],
        cachedCarpool?.adults || [],
        cachedCarpool?.scouts || [],
        Array.from(new Set(cache.rosterSummary.membersByName.values())),
      );
      const afterDrv = afterMeta?.enrichedDrivers?.[0];
      const mapRiderArr = (arr) => {
        const ids = [];
        const names = [];
        for (const r of (Array.isArray(arr) ? arr : [])) {
          const rName = (typeof r === 'string' ? r : (r?.originalName || r?.name || '')).trim();
          if (!rName) continue;
          const rec = resolveRosterMemberByIdentity(cache.rosterSummary, { name: rName });
          ids.push(rec?.twhMemberId || rec?.memberId || normalizeFullName(rName));
          names.push(rec?.name || rName);
        }
        return { ids, names };
      };
      parsedTo = mapRiderArr([...(afterDrv?.claimedScoutsTo || []), ...(afterDrv?.claimedAdultsTo || [])]);
      parsedFrom = mapRiderArr([...(afterDrv?.claimedScoutsFrom || []), ...(afterDrv?.claimedAdultsFrom || [])]);
      afterRidersForNotify = [...(afterDrv?.claimedScoutsTo || []), ...(afterDrv?.claimedScoutsFrom || [])]
        .map((r) => (typeof r === 'string' ? r : (r?.originalName || r?.name || '')))
        .filter(Boolean);
    }

    // Persist canonical schemaVersion: 2, source: 'app' record alongside TWH update
    const canonDriverKey = resolveCanonicalStorageId(
      {
        twhMemberId: rosterDrv?.twhMemberId || cachedDrv?.twhMemberId || (isTwhMemberIdString(requestedDriverId) ? requestedDriverId : ''),
        memberId: rosterDrv?.memberId || requestedDriverId || cachedDrv?.memberId || '',
        userId: rosterDrv?.userId || cachedDrv?.userId || '',
        name: targetDrvName,
      },
      cache.rosterSummary,
    ) || normalizeFullName(targetDrvName);
    const actor = req.user || req.coordinator || {};
    const nowIso = new Date().toISOString();
    const projectedComment = String(updatedComment ?? result.updatedComment ?? '').trim();

    await storage.updateEventState(eventId, (prevState) => {
      const base = prevState && typeof prevState === 'object' ? { ...prevState } : { eventId: String(eventId), drivers: {} };
      const driversMap = { ...(base.drivers || {}) };
      const oldKey = findDriverSidecarKey(base, {
        twhMemberId: rosterDrv?.twhMemberId || (isTwhMemberIdString(canonDriverKey) ? canonDriverKey : ''),
        memberId: canonDriverKey,
        userId: rosterDrv?.userId || '',
        name: targetDrvName,
      });
      const prevRec = oldKey ? driversMap[oldKey] : null;
      if (oldKey && oldKey !== canonDriverKey) {
        delete driversMap[oldKey];
      }
      driversMap[canonDriverKey] = {
        ...(prevRec && typeof prevRec === 'object' ? prevRec : {}),
        schemaVersion: 2,
        source: 'app',
        driverId: canonDriverKey,
        twhMemberId: isTwhMemberIdString(canonDriverKey) ? canonDriverKey : (prevRec?.twhMemberId || rosterDrv?.twhMemberId || null),
        userId: rosterDrv?.userId || prevRec?.userId || null,
        driverName: targetDrvName,
        attending: attending !== undefined ? (String(attending).toUpperCase() === 'N' ? 'N' : 'Y') : (prevRec?.attending || cachedDrv?.attending || 'Y'),
        drivingToFrom: dirNorm,
        passengerSeats: maxPassSeats,
        toSeats: canonToSeats,
        fromSeats: canonFromSeats,
        toRiderIds: hasExplicitRiders || (importEnabled && updatedComment !== undefined) ? parsedTo.ids : (prevRec?.toRiderIds || []),
        fromRiderIds: hasExplicitRiders || (importEnabled && updatedComment !== undefined) ? parsedFrom.ids : (prevRec?.fromRiderIds || []),
        toRiders: hasExplicitRiders || (importEnabled && updatedComment !== undefined) ? parsedTo.names : (prevRec?.toRiders || []),
        fromRiders: hasExplicitRiders || (importEnabled && updatedComment !== undefined) ? parsedFrom.names : (prevRec?.fromRiders || []),
        ...(departureToTime !== undefined ? { departureToTime: String(departureToTime || '').trim().slice(0, 120) } : {}),
        ...(departureToPlace !== undefined ? { departureToPlace: String(departureToPlace || '').trim().slice(0, 160) } : {}),
        ...(departureFromTime !== undefined ? { departureFromTime: String(departureFromTime || '').trim().slice(0, 120) } : {}),
        ...(departureFromPlace !== undefined ? { departureFromPlace: String(departureFromPlace || '').trim().slice(0, 160) } : {}),
        ...(cargoNotes !== undefined ? { cargoNotes: String(cargoNotes || '').trim().slice(0, 300) } : {}),
        ...(extendedNotes !== undefined ? { extendedNotes: String(extendedNotes || '').trim().slice(0, 600) } : {}),
        ...(shortNote !== undefined ? { shortNote: String(shortNote || '').trim().slice(0, 100) } : {}),
        twhComment: projectedComment,
        twhProjection: {
          lastSyncedAt: writebackEnabled ? nowIso : (prevRec?.twhProjection?.lastSyncedAt || null),
          lastProjectedComment: projectedComment,
          writebackSkipped: !writebackEnabled,
          writebackError: null,
        },
        updatedAt: nowIso,
        updatedBy: {
          userId: actor.userId || null,
          memberId: actor.twhMemberId || actor.memberId || null,
          name: actor.name || actor.displayName || 'Coordinator',
          role: actor.primaryRole?.label || 'Coordinator',
        },
      };
      return {
        ...base,
        eventId: String(eventId),
        updatedAt: nowIso,
        drivers: driversMap,
      };
    }, `Update driver ${targetDrvName} for event ${eventId}`).catch((err) => {
      console.warn('[Storage] Failed to persist canonical driver state on /driver-update:', err?.message || err);
    });
    invalidateEventCarpoolCache(eventId);

    // Record structured audit entry (best-effort, non-blocking to response)
    const auditEntry = buildDriverAuditChangeEntry({
      eventId,
      actor,
      driverId: canonDriverKey || requestedDriverId || cachedDrv?.twhMemberId || cachedDrv?.memberId || null,
      driverName: targetDrvName,
      before: {
        comment: baselineComment !== undefined ? baselineComment : cachedDrv?.comment,
        seats: beforeSeats,
        drivingToFrom: beforeDrivingToFrom,
      },
      after: {
        comment: updatedComment,
        seats: passengerSeats !== undefined ? passengerSeats : undefined,
        drivingToFrom,
      },
      source: 'coordinator',
    });
    storage.appendAuditEntry(eventId, auditEntry).catch((err) => {
      console.warn('[Audit] Failed to append driver-update audit entry:', err.message);
    });

    // Best-effort ride_assignment / rider_moved dispatch when coordinator comment changes riders
    try {
      const beforeRiders = cachedDrv
        ? [...(cachedDrv.claimedScoutsTo || []), ...(cachedDrv.claimedScoutsFrom || [])].map((r) => (typeof r === 'string' ? r : (r?.originalName || r?.name || ''))).filter(Boolean)
        : [];
      if (beforeRiders.length || afterRidersForNotify.length) {
        const evMeta = Array.isArray(cache.events) ? cache.events.find((e) => String(e.id) === String(eventId)) : null;
        notifyRiderAssignmentDiff({
          eventId,
          eventTitle: evMeta?.title || `Event #${eventId}`,
          eventStartDate: evMeta?.start || null,
          driverName: targetDrvName,
          beforeRiders,
          afterRiders: afterRidersForNotify,
          actor,
          req,
        }).catch(() => {});
      }
    } catch {}

    return res.json(result);
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to update driver in TroopWebHost.' });
  }
});

// ============================================================
// Milestone 3 / Step B3: Unified Canonical Driver Plan Service & Routes
// ============================================================

async function upsertEventDriverPlan({
  eventId,
  targetDriverRef,
  payload = {},
  actor = {},
  source = 'driver_self_service',
  req = null,
  strictTwhWriteback = false,
} = {}) {
  if (!cache.rosterSummary) {
    await hydrateRosterFromStorage().catch(() => null);
  }
  const targetRoster = resolveRosterMemberByIdentity(cache.rosterSummary, targetDriverRef);
  const driverName = targetRoster?.name || String(targetDriverRef?.name || '').trim();
  const targetTwhId = targetRoster?.twhMemberId || targetDriverRef?.twhMemberId || '';
  const targetUserId = targetRoster?.userId || targetDriverRef?.userId || '';
  const canonicalDriverKey = targetTwhId
    || targetRoster?.memberId
    || targetDriverRef?.memberId
    || (targetUserId ? `user:${targetUserId.toLowerCase()}` : '')
    || normalizeFullName(driverName);

  if (!driverName && !canonicalDriverKey) {
    return { status: 403, body: { error: 'Target driver profile is missing a member identity.' } };
  }

  const {
    attending = 'Y',
    drivingToFrom = 'To and From',
    passengerSeats = 0,
    toSeats,
    fromSeats,
    toRiders = [],
    fromRiders = [],
    toRiderIds = [],
    fromRiderIds = [],
    departureToTime,
    departureToPlace,
    departureFromTime,
    departureFromPlace,
    cargoNotes,
    extendedNotes,
    shortNote = '',
    baselineComment,
    confirmReassignment = false,
  } = payload || {};

  const isNotDriving = /not\s+driving/i.test(String(drivingToFrom || ''));
  const isToOnly = /^to(\s*only)?$/i.test(String(drivingToFrom || '').trim());
  const isFromOnly = /^from(\s*only)?$/i.test(String(drivingToFrom || '').trim());
  const clampSeats = (v) => Math.max(0, Math.min(15, parseInt(v, 10) || 0));

  const fallbackSeats = isNotDriving ? 0 : clampSeats(passengerSeats);
  const normalizedToSeats = (isNotDriving || isFromOnly)
    ? 0
    : (toSeats !== undefined ? clampSeats(toSeats) : fallbackSeats);
  const normalizedFromSeats = (isNotDriving || isToOnly)
    ? 0
    : (fromSeats !== undefined ? clampSeats(fromSeats) : fallbackSeats);
  const normalizedSeats = isNotDriving ? 0 : Math.max(normalizedToSeats, normalizedFromSeats);

  const resolveRiderList = (rawIds, rawNames) => {
    if (isNotDriving) return { ids: [], names: [], refs: [] };
    const ids = [];
    const names = [];
    const refs = [];
    const seenIds = new Set();
    const seenNames = new Set();

    const pushItem = (rec, fallbackId, fallbackName) => {
      const rId = rec?.twhMemberId || rec?.memberId || fallbackId || '';
      const rName = rec?.name || fallbackName || '';
      if (!rId && !rName) return;
      const nameKey = rName ? normalizeFullName(rName) : '';
      if (rId && seenIds.has(rId)) return;
      if (!rId && nameKey && seenNames.has(nameKey)) return;
      if (nameKey && seenNames.has(nameKey)) return;
      if (rId) seenIds.add(rId);
      if (nameKey) seenNames.add(nameKey);
      if (rId) ids.push(rId);
      if (rName) names.push(rName);
      refs.push({
        memberId: rId || null,
        twhMemberId: rec?.twhMemberId || (isTwhMemberIdString(rId) ? rId.toLowerCase() : null),
        name: rName,
      });
    };

    for (const rawId of (Array.isArray(rawIds) ? rawIds : [])) {
      const cleanId = String(rawId || '').trim();
      if (!cleanId) continue;
      const rec = resolveRosterMemberByIdentity(cache.rosterSummary, cleanId);
      pushItem(rec, cleanId, rec?.name || '');
    }
    for (const rawNm of (Array.isArray(rawNames) ? rawNames : [])) {
      const cleanNm = String(rawNm || '').trim();
      if (!cleanNm) continue;
      const rec = isCanonicalMemberIdString(cleanNm)
        ? resolveRosterMemberByIdentity(cache.rosterSummary, cleanNm)
        : resolveRosterMemberByIdentity(cache.rosterSummary, { name: cleanNm });
      pushItem(rec, isCanonicalMemberIdString(cleanNm) ? cleanNm : '', isCanonicalMemberIdString(cleanNm) ? (rec?.name || '') : cleanNm);
    }
    return { ids, names, refs };
  };

  const resolvedTo = resolveRiderList(toRiderIds, toRiders);
  const resolvedFrom = resolveRiderList(fromRiderIds, fromRiders);
  const cleanToRiders = resolvedTo.names;
  const cleanFromRiders = resolvedFrom.names;

  // Always <= 100 chars via clean boundary ellipsis truncation; never blocks canonical save
  const updatedComment = formatDriverSelfServiceComment({
    toRiders: cleanToRiders,
    fromRiders: cleanFromRiders,
    toSeats: normalizedToSeats,
    fromSeats: normalizedFromSeats,
    drivingToFrom,
    shortNote,
  });

  const appSettings = await getAppSettings().catch(() => DEFAULT_APP_SETTINGS);
  const writebackEnabled = appSettings.twhCommentWritebackEnabled !== false;

  // Load current carpool state to check for rider reassignment conflicts
  let carpool = null;
  try {
    carpool = await fetchEventCarpoolDetails({ eventId, forceRefresh: false });
  } catch {
    carpool = null;
  }

  let existingDrivers = carpool?.drivers || [];
  if (existingDrivers.length === 0) {
    const fallbackState = await storage.getEventState(eventId).catch(() => null);
    const fbEntries = fallbackState?.drivers && typeof fallbackState.drivers === 'object'
      ? Object.entries(fallbackState.drivers)
      : [];
    const buildFallbackLegRiders = (idsArr, namesArr) => {
      const ids = Array.isArray(idsArr) ? idsArr : [];
      const names = Array.isArray(namesArr) ? namesArr : [];
      const len = Math.max(ids.length, names.length);
      const out = [];
      for (let i = 0; i < len; i += 1) {
        const id = String(ids[i] || '').trim();
        const nm = String(names[i] || '').trim();
        if (!id && !nm) continue;
        out.push({
          ...(id ? { memberId: id, twhMemberId: isTwhMemberIdString(id) ? id.toLowerCase() : null } : {}),
          ...(nm ? { name: nm } : {}),
        });
      }
      return out;
    };
    existingDrivers = fbEntries
      .filter(([, rec]) => rec && typeof rec === 'object' && rec.attending !== 'N' && !/not\s+driving/i.test(String(rec.drivingToFrom || '')))
      .map(([k, rec]) => ({
        memberId: rec.driverId || k,
        twhMemberId: rec.twhMemberId || (isTwhMemberIdString(k) ? k.toLowerCase() : null),
        name: rec.driverName || k,
        attending: rec.attending || 'Y',
        drivingToFrom: rec.drivingToFrom || 'To and From',
        passengerSeats: Number(rec.passengerSeats) || 0,
        toSeats: Number(rec.toSeats ?? rec.passengerSeats) || 0,
        fromSeats: Number(rec.fromSeats ?? rec.passengerSeats) || 0,
        claimedRidersTo: buildFallbackLegRiders(rec.toRiderIds, rec.toRiders),
        claimedRidersFrom: buildFallbackLegRiders(rec.fromRiderIds, rec.fromRiders),
        shortNote: rec.shortNote || '',
      }));
  }
  const conflicts = detectDriverRiderConflicts({
    driverId: canonicalDriverKey,
    driverName,
    toRiders: resolvedTo.refs.length ? resolvedTo.refs : cleanToRiders,
    fromRiders: resolvedFrom.refs.length ? resolvedFrom.refs : cleanFromRiders,
    existingDrivers,
  });

  if (conflicts.length > 0 && !confirmReassignment) {
    return {
      status: 409,
      body: {
        conflict: true,
        requiresConfirmation: true,
        conflicts,
        message: `Reassignment confirmation required: ${conflicts.length} selected scout(s) are already assigned to another driver.`,
      },
    };
  }

  // Best-effort TWH writeback projection (never blocks canonical app save unless strictTwhWriteback is true)
  const nowIso = new Date().toISOString();
  let twhResult = null;
  let twhWriteback = { ok: true, skipped: !writebackEnabled, error: null, projectedComment: updatedComment };
  let twhProjection = {
    lastSyncedAt: null,
    lastProjectedComment: updatedComment,
    writebackSkipped: !writebackEnabled,
    writebackError: null,
  };

  if (writebackEnabled) {
    try {
      getTroopWebHostConfig();
      twhResult = await updateEventDriverInTWH({
        eventId,
        driverName,
        updatedComment,
        passengerSeats: normalizedSeats,
        drivingToFrom: isNotDriving ? '' : toTwhDrivingDirection(drivingToFrom),
        isDriver: !isNotDriving,
        attending,
        baselineComment,
        force: true,
      });
      twhProjection.lastSyncedAt = nowIso;
    } catch (err) {
      if (strictTwhWriteback) {
        return { status: 500, body: { error: err?.message || 'Failed to update driver in TroopWebHost.' } };
      }
      twhWriteback = { ok: false, skipped: false, error: err?.message || 'TWH writeback failed', projectedComment: updatedComment };
      twhProjection.writebackError = twhWriteback.error;
    }
  }

  const canonicalDriverName = twhResult?.driverName || driverName;
  let prevDriverSidecar = null;
  let nextDriverSidecar = null;
  let modifiedPrevDriversMap = new Map();

  await storage.updateEventState(eventId, (prevState) => {
    modifiedPrevDriversMap = new Map();
    const base = prevState && typeof prevState === 'object' ? { ...prevState } : { eventId: String(eventId), drivers: {} };
    const driversSidecar = { ...(base.drivers || {}) };

    // When reassignment is confirmed, purge reassigned rider(s) from the previous driver's sidecar
    if (conflicts.length > 0 && confirmReassignment) {
      const unwrapRef = (val) => {
        if (typeof val === 'string') return { id: '', name: val.trim() };
        return {
          id: String(val?.twhMemberId || val?.memberId || '').trim(),
          name: String(val?.originalName || val?.name || val?.matchedName || '').trim(),
        };
      };
      const matchesConflictRider = (idVal, nameVal, c) => {
        const cId = String(c?.riderId || '').trim().toLowerCase();
        const rId = String(idVal || '').trim().toLowerCase();
        if (cId && rId && cId === rId) return true;
        if (c?.riderName && nameVal && areExactSamePersonName(nameVal, c.riderName)) return true;
        return false;
      };
      for (const c of conflicts) {
        const prevRef = {
          twhMemberId: isTwhMemberIdString(c.previousDriverId) ? c.previousDriverId : '',
          memberId: c.previousDriverId || '',
          name: c.previousDriver || '',
        };
        let prevKey = findDriverSidecarKey(base, prevRef);
        let prevRec = prevKey ? { ...driversSidecar[prevKey] } : null;
        if (!prevRec) {
          const livePrev = existingDrivers.find((d) => matchesMemberIdentity(d, prevRef));
          if (!livePrev) continue;
          prevKey = resolveCanonicalStorageId(livePrev, cache.rosterSummary)
            || livePrev.twhMemberId
            || livePrev.memberId
            || normalizeFullName(livePrev.name);
          if (!prevKey) continue;
          const liveDir = String(livePrev.drivingToFrom || 'To and From');
          const liveTo = (Array.isArray(livePrev.claimedRidersTo) && livePrev.claimedRidersTo.length
            ? livePrev.claimedRidersTo
            : (Array.isArray(livePrev.claimedScoutsTo) ? livePrev.claimedScoutsTo : [])).map(unwrapRef).filter((r) => r.id || r.name);
          const liveFrom = (Array.isArray(livePrev.claimedRidersFrom) && livePrev.claimedRidersFrom.length
            ? livePrev.claimedRidersFrom
            : (Array.isArray(livePrev.claimedScoutsFrom) ? livePrev.claimedScoutsFrom : [])).map(unwrapRef).filter((r) => r.id || r.name);
          const pSeats = Number.isFinite(Number(livePrev.passengerSeats))
            ? Number(livePrev.passengerSeats)
            : (Number(livePrev.seats) > 0 ? Math.max(0, Number(livePrev.seats) - 1) : 0);
          prevRec = {
            schemaVersion: 2,
            source: 'app',
            driverId: prevKey,
            twhMemberId: livePrev.twhMemberId || (isTwhMemberIdString(prevKey) ? prevKey : null),
            userId: livePrev.userId || null,
            driverName: livePrev.name || c.previousDriver,
            attending: livePrev.attending === 'N' ? 'N' : 'Y',
            drivingToFrom: liveDir,
            passengerSeats: pSeats,
            toSeats: Number.isFinite(Number(livePrev.toSeats)) ? Number(livePrev.toSeats) : pSeats,
            fromSeats: Number.isFinite(Number(livePrev.fromSeats)) ? Number(livePrev.fromSeats) : pSeats,
            toRiderIds: liveTo.map((r) => r.id).filter(Boolean),
            fromRiderIds: liveFrom.map((r) => r.id).filter(Boolean),
            toRiders: liveTo.map((r) => r.name).filter(Boolean),
            fromRiders: liveFrom.map((r) => r.name).filter(Boolean),
            departureToTime: String(livePrev.departureToTime || '').trim(),
            departureToPlace: String(livePrev.departureToPlace || '').trim(),
            departureFromTime: String(livePrev.departureFromTime || '').trim(),
            departureFromPlace: String(livePrev.departureFromPlace || '').trim(),
            cargoNotes: String(livePrev.cargoNotes || '').trim(),
            extendedNotes: String(livePrev.extendedNotes || '').trim(),
            shortNote: String(livePrev.shortNote || livePrev.cleanNote || '').trim().slice(0, 100),
          };
        }
        if (prevKey === canonicalDriverKey) continue;
        const filterLeg = (idsArr, namesArr) => {
          const ids = Array.isArray(idsArr) ? idsArr : [];
          const names = Array.isArray(namesArr) ? namesArr : [];
          const nextIds = [];
          const nextNames = [];
          const len = Math.max(ids.length, names.length);
          let removed = false;
          for (let i = 0; i < len; i += 1) {
            const rid = ids[i] || '';
            const rnm = names[i] || '';
            if (matchesConflictRider(rid, rnm, c)) {
              removed = true;
              continue;
            }
            if (rid) nextIds.push(rid);
            if (rnm) nextNames.push(rnm);
          }
          return { nextIds, nextNames, removed };
        };
        let changed = false;
        if (c.leg === 'TO') {
          const f = filterLeg(prevRec.toRiderIds, prevRec.toRiders);
          if (f.removed) {
            prevRec.toRiderIds = f.nextIds;
            prevRec.toRiders = f.nextNames;
            changed = true;
          }
        } else if (c.leg === 'FROM') {
          const f = filterLeg(prevRec.fromRiderIds, prevRec.fromRiders);
          if (f.removed) {
            prevRec.fromRiderIds = f.nextIds;
            prevRec.fromRiders = f.nextNames;
            changed = true;
          }
        }
        if (changed) {
          const prevComment = formatDriverSelfServiceComment({
            toRiders: prevRec.toRiders || [],
            fromRiders: prevRec.fromRiders || [],
            toSeats: Number(prevRec.toSeats ?? prevRec.passengerSeats) || 0,
            fromSeats: Number(prevRec.fromSeats ?? prevRec.passengerSeats) || 0,
            drivingToFrom: prevRec.drivingToFrom || 'To and From',
            shortNote: prevRec.shortNote || '',
          });
          prevRec.twhComment = prevComment;
          prevRec.updatedAt = nowIso;
          prevRec.twhProjection = {
            ...(prevRec.twhProjection || {}),
            lastProjectedComment: prevComment,
            writebackSkipped: !writebackEnabled,
          };
          driversSidecar[prevKey] = prevRec;
          modifiedPrevDriversMap.set(prevKey, prevRec);
        }
      }
    }

    const existingSidecarKey = findDriverSidecarKey(base, {
      twhMemberId: targetTwhId,
      memberId: canonicalDriverKey,
      userId: targetUserId,
      name: canonicalDriverName,
    });
    prevDriverSidecar = existingSidecarKey ? driversSidecar[existingSidecarKey] : null;
    if (existingSidecarKey && existingSidecarKey !== canonicalDriverKey) {
      delete driversSidecar[existingSidecarKey];
    }
    nextDriverSidecar = {
      schemaVersion: 2,
      source: 'app',
      driverId: canonicalDriverKey,
      twhMemberId: targetTwhId || prevDriverSidecar?.twhMemberId || null,
      userId: targetUserId || prevDriverSidecar?.userId || null,
      driverName: canonicalDriverName,
      attending: String(attending).toUpperCase() === 'N' ? 'N' : 'Y',
      drivingToFrom: isNotDriving ? 'Not Driving' : drivingToFrom,
      passengerSeats: normalizedSeats,
      toSeats: normalizedToSeats,
      fromSeats: normalizedFromSeats,
      toRiderIds: resolvedTo.ids,
      fromRiderIds: resolvedFrom.ids,
      toRiders: cleanToRiders,
      fromRiders: cleanFromRiders,
      departureToTime: isNotDriving
        ? ''
        : (departureToTime !== undefined
          ? String(departureToTime || '').trim().slice(0, 120)
          : String(prevDriverSidecar?.departureToTime || '').trim().slice(0, 120)),
      departureToPlace: isNotDriving
        ? ''
        : (departureToPlace !== undefined
          ? String(departureToPlace || '').trim().slice(0, 160)
          : String(prevDriverSidecar?.departureToPlace || '').trim().slice(0, 160)),
      departureFromTime: isNotDriving
        ? ''
        : (departureFromTime !== undefined
          ? String(departureFromTime || '').trim().slice(0, 120)
          : String(prevDriverSidecar?.departureFromTime || '').trim().slice(0, 120)),
      departureFromPlace: isNotDriving
        ? ''
        : (departureFromPlace !== undefined
          ? String(departureFromPlace || '').trim().slice(0, 160)
          : String(prevDriverSidecar?.departureFromPlace || '').trim().slice(0, 160)),
      cargoNotes: isNotDriving
        ? ''
        : (cargoNotes !== undefined
          ? String(cargoNotes || '').trim().slice(0, 300)
          : String(prevDriverSidecar?.cargoNotes || '').trim().slice(0, 300)),
      extendedNotes: extendedNotes !== undefined
        ? String(extendedNotes || '').trim().slice(0, 600)
        : String(prevDriverSidecar?.extendedNotes || '').trim().slice(0, 600),
      shortNote: String(shortNote || '').trim().slice(0, 100),
      twhComment: updatedComment,
      twhProjection,
      conflicts,
      updatedAt: nowIso,
      updatedBy: {
        userId: actor.userId || null,
        memberId: actor.twhMemberId || actor.memberId || canonicalDriverKey,
        name: actor.name || actor.displayName || canonicalDriverName,
        role: actor.primaryRole?.label || (source === 'coordinator' ? 'Coordinator' : 'Driver'),
      },
    };
    driversSidecar[canonicalDriverKey] = nextDriverSidecar;
    return {
      ...base,
      eventId: String(eventId),
      updatedAt: nowIso,
      drivers: driversSidecar,
    };
  }, `Update driver plan ${canonicalDriverKey} for event ${eventId}`);

  if (writebackEnabled && modifiedPrevDriversMap.size > 0) {
    for (const prevRec of modifiedPrevDriversMap.values()) {
      const prevNotDrv = /not\s+driving/i.test(String(prevRec.drivingToFrom || ''));
      updateEventDriverInTWH({
        eventId,
        driverName: prevRec.driverName,
        updatedComment: prevRec.twhComment,
        passengerSeats: Number(prevRec.passengerSeats) || 0,
        drivingToFrom: prevNotDrv ? '' : toTwhDrivingDirection(prevRec.drivingToFrom || 'To and From'),
        isDriver: !prevNotDrv,
        attending: prevRec.attending || 'Y',
        force: true,
      }).catch(() => {});
    }
  }

  invalidateEventCarpoolCache(eventId);

  // Dispatch conflict notification via unified dispatchNotification() (non-blocking)
  let notification = null;
  const evMetaForNotify = Array.isArray(cache.events) ? cache.events.find((e) => String(e.id) === String(eventId)) : null;
  const evTitleForNotify = carpool?.meta?.title || evMetaForNotify?.title || `Event #${eventId}`;
  const evStartForNotify = carpool?.meta?.start || evMetaForNotify?.start || null;
  if (conflicts.length > 0) {
    const appBaseUrl = getRequestBaseUrl(req, appSettings).replace(/\/$/, '');
    const coordLink = appBaseUrl ? `${appBaseUrl}/coordinator?id=${encodeURIComponent(eventId)}` : `/coordinator?id=${encodeURIComponent(eventId)}`;
    const conflictLines = conflicts.map((c) => `• ${c.riderName || 'Scout'} (${c.leg || 'Both'}) — already claimed by ${c.previousDriver || 'another driver'}`);
    const coordEmails = Array.from(new Set(
      String(appSettings.coordinatorNotifyEmails || '')
        .split(/[,;\s]+/)
        .map((e) => e.trim())
        .filter((e) => e.includes('@')),
    ));
    const targets = coordEmails.length > 0 ? coordEmails : [''];
    const outcomes = [];
    for (const email of targets) {
      const resOut = await dispatchNotification({
        type: 'driver_conflict',
        eventId: String(eventId),
        eventStartDate: evStartForNotify,
        recipient: {
          email,
          isCoordinatorOrAdmin: true,
          displayName: 'Coordinator',
        },
        title: `⚠️ Carpool Conflict: ${evTitleForNotify}`,
        body: `${toDisplayName(canonicalDriverName)} updated their carpool and claimed scout(s) already assigned to another driver:\n${conflictLines.join('\n')}`,
        customHtml: `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0f172a;line-height:1.5;max-width:560px;"><h2 style="color:#b91c1c;margin:0 0 10px;">⚠️ Carpool Reassignment Conflict</h2><p><strong>${escapeHtml(toDisplayName(canonicalDriverName))}</strong> updated their carpool for <strong>${escapeHtml(evTitleForNotify)}</strong> and claimed scout(s) already assigned to another driver:</p><ul>${conflicts.map((c) => `<li><strong>${escapeHtml(c.riderName || 'Scout')}</strong> (${escapeHtml(c.leg || 'Both')}) — already claimed by ${escapeHtml(c.previousDriver || 'another driver')}</li>`).join('')}</ul><p><a href="${escapeHtml(coordLink)}" style="display:inline-block;padding:8px 14px;background:#2563eb;color:#fff;text-decoration:none;border-radius:8px;font-weight:700;">Review in Coordinator View &rarr;</a></p></div>`,
        url: `/coordinator?id=${encodeURIComponent(eventId)}`,
        tag: `driver-conflict:${eventId}:${canonicalDriverKey}`,
        threadKey: `event-${eventId}`,
        threadTopic: `${getAppBranding(appSettings).displayName} — ${evTitleForNotify}`,
        skipCooldown: true,
        req,
      }).catch(() => null);
      if (resOut) outcomes.push(resOut);
    }
    notification = outcomes.find((o) => o?.email?.delivered)?.email
      || outcomes[0]?.email
      || { delivered: false, skippedReason: 'No coordinator email configured or filtered by policy.', outcomes };
  }

  // Best-effort ride_assignment / rider_moved dispatch for scout rider changes
  const prevDrvKey = normalizeAuditDriverKey(canonicalDriverName);
  const prevCarpoolDriver = existingDrivers.find((d) =>
    (targetTwhId && d.twhMemberId === targetTwhId) ||
    (canonicalDriverKey && (d.memberId === canonicalDriverKey || d.twhMemberId === canonicalDriverKey)) ||
    (prevDrvKey && normalizeAuditDriverKey(d.name) === prevDrvKey),
  ) || null;
  const beforeRiders = prevDriverSidecar
    ? [...(prevDriverSidecar.toRiders || []), ...(prevDriverSidecar.fromRiders || [])]
    : (prevCarpoolDriver ? [...(prevCarpoolDriver.claimedScoutsTo || []), ...(prevCarpoolDriver.claimedScoutsFrom || [])].map((r) => (typeof r === 'string' ? r : (r?.originalName || r?.name || ''))).filter(Boolean) : []);
  const afterRiders = isNotDriving ? [] : [...cleanToRiders, ...cleanFromRiders];
  if (beforeRiders.length || afterRiders.length) {
    notifyRiderAssignmentDiff({
      eventId,
      eventTitle: evTitleForNotify,
      eventStartDate: evStartForNotify,
      driverName: canonicalDriverName,
      beforeRiders,
      afterRiders,
      actor,
      req,
    }).catch(() => {});
  }

  const knownEventTitle = resolveKnownEventTitle(eventId);
  const auditEntry = buildDriverAuditChangeEntry({
    eventId,
    ...(knownEventTitle ? { eventTitle: knownEventTitle } : {}),
    actor,
    driverId: canonicalDriverKey,
    driverName: canonicalDriverName,
    before: {
      comment: baselineComment !== undefined
        ? baselineComment
        : (prevDriverSidecar?.twhComment ?? prevCarpoolDriver?.comment ?? ''),
      seats: prevDriverSidecar
        ? prevDriverSidecar.passengerSeats
        : (prevCarpoolDriver ? normalizeTwhTotalSeatsToPassengerSeats(prevCarpoolDriver.seats, prevCarpoolDriver.drivingToFrom) : undefined),
      drivingToFrom: prevDriverSidecar
        ? prevDriverSidecar.drivingToFrom
        : prevCarpoolDriver?.drivingToFrom,
    },
    after: {
      comment: updatedComment,
      seats: normalizedSeats,
      drivingToFrom: isNotDriving ? 'Not Driving' : drivingToFrom,
    },
    source,
  });
  if (conflicts.length > 0) {
    auditEntry.conflicts = conflicts;
    auditEntry.notification = notification;
  }
  if (knownEventTitle && !auditEntry.eventTitle) auditEntry.eventTitle = knownEventTitle;
  storage.appendAuditEntry(eventId, auditEntry).catch((err) => {
    console.warn('[Audit] Failed to append driver plan audit entry:', err.message);
  });

  return {
    status: 200,
    body: {
      success: true,
      driverId: canonicalDriverKey,
      driverName: canonicalDriverName,
      driver: nextDriverSidecar,
      updatedComment,
      twhComment: updatedComment,
      passengerSeats: normalizedSeats,
      drivingToFrom: nextDriverSidecar.drivingToFrom,
      conflicts,
      notification,
      sidecar: nextDriverSidecar,
      twh: twhResult,
      twhWriteback,
    },
  };
}

app.put('/api/events/:id/drivers/:driverId', requireDriverAuth, async (req, res) => {
  const eventId = req.params.id;
  if (!eventId || !/^\d+$/.test(eventId)) {
    return res.status(400).json({ error: 'Valid numeric event ID is required.' });
  }
  const rawDriverParam = String(req.params.driverId || '').trim();
  if (!rawDriverParam) {
    return res.status(400).json({ error: 'Valid driverId is required.' });
  }

  if (!cache.rosterSummary) {
    await hydrateRosterFromStorage().catch(() => null);
  }
  const user = req.user || {};
  const rawUserName = String(user.name || user.displayName || '').trim();
  const selfRoster = resolveRosterMemberByIdentity(cache.rosterSummary, {
    twhMemberId: user.twhMemberId,
    memberId: user.memberId,
    userId: user.userId,
    name: rawUserName,
  });
  const selfTwhId = selfRoster?.twhMemberId || user.twhMemberId || '';
  const selfUserId = selfRoster?.userId || user.userId || '';
  const selfDriverId = selfTwhId
    || selfRoster?.memberId
    || user.memberId
    || (selfUserId ? `user:${selfUserId.toLowerCase()}` : '')
    || normalizeFullName(selfRoster?.name || rawUserName);

  const isMeAlias = rawDriverParam.toLowerCase() === 'me';
  const matchesSelf = isMeAlias || Boolean(
    (selfTwhId && rawDriverParam.toLowerCase() === selfTwhId.toLowerCase())
    || (selfDriverId && rawDriverParam === selfDriverId)
    || (user.twhMemberId && rawDriverParam.toLowerCase() === String(user.twhMemberId).toLowerCase())
    || (user.memberId && rawDriverParam === user.memberId)
    || (selfUserId && rawDriverParam.toLowerCase() === `user:${selfUserId.toLowerCase()}`),
  );

  if (!matchesSelf && !user.capabilities?.canCoordinate) {
    return res.status(403).json({
      error: `Drivers may only modify their own entry (${selfDriverId}). Coordinator access is required to modify ${rawDriverParam}.`,
    });
  }

  let targetDriverRef;
  if (matchesSelf) {
    targetDriverRef = {
      twhMemberId: selfTwhId,
      memberId: selfDriverId,
      userId: selfUserId,
      name: selfRoster?.name || rawUserName,
    };
  } else {
    const resolvedTarget = resolveRosterMemberByIdentity(cache.rosterSummary, rawDriverParam);
    targetDriverRef = {
      twhMemberId: resolvedTarget?.twhMemberId || (isTwhMemberIdString(rawDriverParam) ? rawDriverParam.toLowerCase() : ''),
      memberId: resolvedTarget?.memberId || rawDriverParam,
      userId: resolvedTarget?.userId || '',
      name: resolvedTarget?.name || String(req.body?.driverName || '').trim(),
    };
  }

  try {
    const out = await upsertEventDriverPlan({
      eventId,
      targetDriverRef,
      payload: req.body || {},
      actor: user,
      source: matchesSelf ? 'driver_self_service' : 'coordinator',
      req,
      strictTwhWriteback: false,
    });
    return res.status(out.status).json(out.body);
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to save driver plan.' });
  }
});

app.post('/api/events/:id/family-attendance', requireUserAuth, async (req, res) => {
  const eventId = req.params.id;
  if (!eventId || !/^\d+$/.test(eventId)) {
    return res.status(400).json({ error: 'Valid numeric event ID is required.' });
  }

  const rawUpdates = Array.isArray(req.body?.updates) ? req.body.updates : [];
  if (rawUpdates.length === 0) {
    return res.status(400).json({ error: 'At least one attendance update is required.' });
  }

  try {
    const isCoord = Boolean(
      req.user?.capabilities?.canCoordinate
      || req.user?.capabilities?.canAdmin
      || req.user?.canCoordinate
      || req.user?.isSiteAdmin,
    );
    const twhDetails = await fetchEventTwhDetails({ eventId, forceRefresh: false }).catch(() => null);
    const knownEvMeta = (Array.isArray(cache.events) ? cache.events.find((e) => String(e.id) === String(eventId)) : null)
      || cache.carpoolByEventId?.get(String(eventId))?.data?.meta
      || null;
    const signupWindow = evaluateEventSignupWindow(twhDetails, {
      isCoordinator: isCoord,
      eventStartDate: knownEvMeta?.start || '',
      eventEndDate: knownEvMeta?.end || '',
    });
    if (!signupWindow.canEditAttendance) {
      return res.status(403).json({
        error: signupWindow.message || 'Attendance updates are closed for this event.',
        code: signupWindow.isPastDeadline
          ? 'SIGNUP_DEADLINE_PASSED'
          : (signupWindow.isPastEvent ? 'EVENT_ENDED' : 'SIGNUP_NOT_OPEN'),
        signupWindow,
      });
    }

    if (!cache.rosterSummary) {
      await hydrateRosterFromStorage().catch(() => null);
    }
    const family = resolveAuthorizedFamilyMembers(req.user || {}, cache.rosterSummary);
    const canonicalUpdates = [];
    for (const item of rawUpdates) {
      const reqId = String(item?.memberId || '').trim();
      const att = String(item?.attending || '').trim().toUpperCase();
      if (!reqId || !['Y', 'N', '?'].includes(att)) {
        return res.status(400).json({ error: 'Each update requires memberId and attending ("Y", "N", or "?").' });
      }
      const reqIdLower = reqId.toLowerCase();
      const authorizedMember = family.find((m) => (
        (m.twhMemberId && reqIdLower === m.twhMemberId.toLowerCase())
        || (m.memberId && (reqId === m.memberId || (isCanonicalMemberIdString(m.memberId) && reqIdLower === m.memberId.toLowerCase())))
        || (m.userId && reqIdLower === `user:${m.userId.toLowerCase()}`)
      ));
      if (!authorizedMember) {
        return res.status(403).json({
          error: `Forbidden: Member "${reqId}" is not part of your authorized household.`,
        });
      }
      const canonicalId = authorizedMember.twhMemberId || authorizedMember.memberId || buildCanonicalMemberId(authorizedMember);
      canonicalUpdates.push({
        memberId: canonicalId,
        twhMemberId: authorizedMember.twhMemberId || null,
        memberName: authorizedMember.name,
        attending: att,
      });
    }

    getTroopWebHostConfig();
    const twhRes = await updateFamilyAttendanceInTWH({ eventId, updates: canonicalUpdates });

    const nowIso = new Date().toISOString();
    await storage.updateEventState(eventId, (prevState) => {
      const base = prevState && typeof prevState === 'object' ? { ...prevState } : { eventId: String(eventId), drivers: {} };
      const nextFamilyAtt = { ...(base.familyAttendance || {}) };
      const nextDrivers = { ...(base.drivers || {}) };
      for (const u of canonicalUpdates) {
        const oldKey = findFamilyAttendanceKey(nextFamilyAtt, {
          memberId: u.memberId,
          twhMemberId: u.twhMemberId,
          name: u.memberName,
        });
        if (oldKey && oldKey !== u.memberId) {
          delete nextFamilyAtt[oldKey];
        }
        const legacyNameKey = normalizeFullName(u.memberName);
        if (legacyNameKey && legacyNameKey !== u.memberId) {
          delete nextFamilyAtt[legacyNameKey];
        }
        nextFamilyAtt[u.memberId] = {
          memberId: u.memberId,
          twhMemberId: u.twhMemberId || null,
          name: u.memberName,
          attending: u.attending,
          updatedAt: nowIso,
        };
        if (u.attending === 'N' || u.attending === 'Y') {
          const drvKey = findDriverSidecarKey(base, {
            memberId: u.memberId,
            twhMemberId: u.twhMemberId,
            name: u.memberName,
          });
          if (drvKey && nextDrivers[drvKey] && typeof nextDrivers[drvKey] === 'object') {
            nextDrivers[drvKey] = {
              ...nextDrivers[drvKey],
              attending: u.attending,
              updatedAt: nowIso,
            };
          }
        }
      }
      return {
        ...base,
        eventId: String(eventId),
        updatedAt: nowIso,
        familyAttendance: nextFamilyAtt,
        drivers: nextDrivers,
      };
    }, `Update family attendance for event ${eventId}`);
    // Patch cached Form 3707 participation map & avoid invalidating Y-only CSV cache unless someone became Y or was already in CSV
    const evKey = String(eventId);
    const cachedPart = cache.participationByEventId.get(evKey);
    if (cachedPart && cachedPart.map && typeof cachedPart.map === 'object') {
      cachedPart.fetchedAt = Date.now();
      for (const u of canonicalUpdates) {
        const targetKey = u.twhMemberId || u.memberId || normalizeFullName(u.memberName);
        if (!targetKey) continue;
        if (cachedPart.slim) {
          if (u.attending === 'Y' || u.attending === 'N') cachedPart.map[targetKey] = u.attending;
          else delete cachedPart.map[targetKey];
        } else {
          for (const v of getNameVariations(u.memberName)) {
            cachedPart.map[v] = u.attending;
          }
        }
      }
      if (!isTestEnvironment) {
        storage.setCache(`event-participation-${evKey}`, cachedPart).catch(() => {});
      }
    }
    const existingCachedCarpool = cache.carpoolByEventId.get(evKey)?.data || null;
    const touchesCsvRows = Boolean(
      existingCachedCarpool
      && canonicalUpdates.some((u) => (
        u.attending === 'Y'
        || [...(existingCachedCarpool.drivers || []), ...(existingCachedCarpool.adults || []), ...(existingCachedCarpool.scouts || [])]
          .some((row) => matchesMemberIdentity(row, { memberId: u.memberId, twhMemberId: u.twhMemberId, name: u.memberName }))
      )),
    );
    if (touchesCsvRows) {
      invalidateEventCarpoolCache(evKey);
    }

    const user = req.user || {};
    const actorDisplay = user.displayName || user.name || 'Member';
    const attText = canonicalUpdates.map((u) => `${toDisplayName(u.memberName)}: ${u.attending}`).join(', ');
    const famEvTitle = resolveKnownEventTitle(eventId);
    await storage.appendAuditEntry(eventId, {
      eventId: String(eventId),
      ...(famEvTitle ? { eventTitle: famEvTitle } : {}),
      entryType: 'attendance',
      action: 'family_attendance_update',
      timestamp: nowIso,
      ...(signupWindow.coordinatorOverride ? { coordinatorOverride: true } : {}),
      actor: {
        userId: user.userId || null,
        displayName: actorDisplay,
        authMethod: user.authMethod || 'session',
      },
      updates: canonicalUpdates,
      summary: `${actorDisplay} updated family attendance (${attText})${signupWindow.coordinatorOverride ? ' [coordinator override]' : ''}`,
    }).catch(() => {});

    return res.status(200).json({
      ok: true,
      eventId: String(eventId),
      updated: canonicalUpdates,
      signupWindow,
      twh: twhRes,
    });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to update family attendance.' });
  }
});

// Save a scout's travel plan ("own_ride" vs "needs_ride" per leg) in event state JSON
app.post('/api/events/:id/scout-travel', requireUserAuth, async (req, res) => {
  const eventId = req.params.id;
  if (!eventId || !/^\d+$/.test(eventId)) {
    return res.status(400).json({ error: 'Valid numeric event ID is required.' });
  }

  const reqMemberId = String(req.body?.memberId || req.body?.scoutMemberId || '').trim();
  const rawDefaultPlan = normalizeLegTravelPlan(req.body?.plan);
  const toPlan = normalizeLegTravelPlan(req.body?.toPlan) || rawDefaultPlan;
  const fromPlan = normalizeLegTravelPlan(req.body?.fromPlan) || rawDefaultPlan;
  const note = String(req.body?.note || '').trim().slice(0, 240);

  if (!reqMemberId) {
    return res.status(400).json({ error: 'memberId is required.' });
  }
  if (!toPlan || !fromPlan) {
    return res.status(400).json({ error: 'Valid toPlan and fromPlan ("own_ride" or "needs_ride") are required.' });
  }

  try {
    if (!cache.rosterSummary) {
      await hydrateRosterFromStorage().catch(() => null);
    }
    const user = req.user || {};
    const isCoord = Boolean(user.capabilities?.canCoordinate || user.capabilities?.canAdmin);
    let authorizedMember = null;
    if (isCoord) {
      authorizedMember = resolveRosterMemberByIdentity(cache.rosterSummary, reqMemberId);
    } else {
      const family = resolveAuthorizedFamilyMembers(user, cache.rosterSummary);
      const reqIdLower = reqMemberId.toLowerCase();
      authorizedMember = family.find((m) => (
        (m.twhMemberId && reqIdLower === m.twhMemberId.toLowerCase())
        || (m.memberId && (reqMemberId === m.memberId || (isCanonicalMemberIdString(m.memberId) && reqIdLower === m.memberId.toLowerCase())))
        || (m.userId && reqIdLower === `user:${m.userId.toLowerCase()}`)
      ));
      if (!authorizedMember) {
        return res.status(403).json({
          error: `Forbidden: Member "${reqMemberId}" is not part of your authorized household.`,
        });
      }
    }
    if (!authorizedMember) {
      return res.status(404).json({ error: `Scout "${reqMemberId}" was not found.` });
    }
    if (authorizedMember.isAdult) {
      return res.status(400).json({ error: 'Scout travel plans apply only to scouts.' });
    }

    const canonicalId = authorizedMember.twhMemberId || authorizedMember.memberId || buildCanonicalMemberId(authorizedMember) || reqMemberId;
    const nowIso = new Date().toISOString();
    const actorDisplay = user.displayName || user.name || 'Member';
    let entry = null;
    await storage.updateEventState(eventId, (prevState) => {
      const base = prevState && typeof prevState === 'object' ? { ...prevState } : { eventId: String(eventId), drivers: {} };
      const nextScoutTravel = { ...(base.scoutTravel || {}) };
      const oldKey = findScoutTravelKey(nextScoutTravel, {
        memberId: canonicalId,
        twhMemberId: authorizedMember.twhMemberId,
        name: authorizedMember.name,
      });
      if (oldKey && oldKey !== canonicalId) {
        delete nextScoutTravel[oldKey];
      }
      const legacyNameKey = normalizeFullName(authorizedMember.name);
      if (legacyNameKey && legacyNameKey !== canonicalId) {
        delete nextScoutTravel[legacyNameKey];
      }
      entry = {
        memberId: canonicalId,
        twhMemberId: authorizedMember.twhMemberId || null,
        name: authorizedMember.name,
        toPlan,
        fromPlan,
        note,
        updatedAt: nowIso,
        updatedBy: {
          userId: user.userId || null,
          name: actorDisplay,
        },
      };
      nextScoutTravel[canonicalId] = entry;
      return {
        ...base,
        eventId: String(eventId),
        updatedAt: nowIso,
        scoutTravel: nextScoutTravel,
      };
    }, `Update scout travel plan ${canonicalId} for event ${eventId}`);
    invalidateEventCarpoolCache(eventId);

    const scoutDisplay = authorizedMember.displayName || toDisplayName(authorizedMember.name) || 'Scout';
    const planDesc = toPlan === fromPlan
      ? (toPlan === 'own_ride' ? 'Own ride (both ways)' : 'Needs carpool (both ways)')
      : `TO: ${toPlan === 'own_ride' ? 'Own ride' : 'Needs ride'}, FROM: ${fromPlan === 'own_ride' ? 'Own ride' : 'Needs ride'}`;
    const travelEvTitle = resolveKnownEventTitle(eventId);
    await storage.appendAuditEntry(eventId, {
      eventId: String(eventId),
      ...(travelEvTitle ? { eventTitle: travelEvTitle } : {}),
      entryType: 'scout_travel',
      action: 'scout_travel_update',
      timestamp: nowIso,
      actor: {
        userId: user.userId || null,
        displayName: actorDisplay,
        authMethod: user.authMethod || 'session',
      },
      scout: {
        memberId: canonicalId,
        name: authorizedMember.name,
        displayName: scoutDisplay,
      },
      toPlan,
      fromPlan,
      note,
      summary: `${actorDisplay} set travel plan for ${scoutDisplay}: ${planDesc}`,
    }).catch(() => {});

    return res.status(200).json({
      ok: true,
      eventId: String(eventId),
      travelPlan: buildDefaultTravelPlanView(entry),
    });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to save scout travel plan.' });
  }
});

// Create or update a parent's seat request for an open-seat driver
app.post('/api/events/:id/seat-requests', requireUserAuth, async (req, res) => {
  const eventId = req.params.id;
  if (!eventId || !/^\d+$/.test(eventId)) {
    return res.status(400).json({ error: 'Valid numeric event ID is required.' });
  }

  const reqScoutId = String(req.body?.scoutMemberId || req.body?.memberId || '').trim();
  const reqDriverId = String(req.body?.driverId || '').trim();
  const legs = Array.from(new Set(
    (Array.isArray(req.body?.legs) ? req.body.legs : ['TO', 'FROM'])
      .map((l) => String(l || '').trim().toUpperCase())
      .filter((l) => l === 'TO' || l === 'FROM'),
  ));
  const note = String(req.body?.note || '').trim().slice(0, 240);

  if (!reqScoutId || !reqDriverId || legs.length === 0) {
    return res.status(400).json({ error: 'scoutMemberId, driverId, and at least one leg ("TO" or "FROM") are required.' });
  }

  try {
    if (!cache.rosterSummary) {
      await hydrateRosterFromStorage().catch(() => null);
    }
    const user = req.user || {};
    const isCoord = Boolean(user.capabilities?.canCoordinate || user.capabilities?.canAdmin);

    let scoutMember = null;
    if (isCoord) {
      scoutMember = resolveRosterMemberByIdentity(cache.rosterSummary, reqScoutId);
    } else {
      const family = resolveAuthorizedFamilyMembers(user, cache.rosterSummary);
      const reqIdLower = reqScoutId.toLowerCase();
      scoutMember = family.find((m) => (
        (m.twhMemberId && reqIdLower === m.twhMemberId.toLowerCase())
        || (m.memberId && (reqScoutId === m.memberId || (isCanonicalMemberIdString(m.memberId) && reqIdLower === m.memberId.toLowerCase())))
        || (m.userId && reqIdLower === `user:${m.userId.toLowerCase()}`)
      ));
      if (!scoutMember) {
        return res.status(403).json({
          error: `Forbidden: Member "${reqScoutId}" is not part of your authorized household.`,
        });
      }
    }
    if (!scoutMember) {
      return res.status(404).json({ error: `Scout "${reqScoutId}" was not found.` });
    }

    const prevState = (await storage.getEventState(eventId).catch(() => null)) || { eventId: String(eventId), drivers: {} };
    const cachedCarpool = cache.carpoolByEventId.get(String(eventId))?.data || null;
    const cachedDriver = (cachedCarpool?.drivers || []).find((d) => matchesMemberIdentity(d, reqDriverId)) || null;
    const driverRoster = resolveRosterMemberByIdentity(cache.rosterSummary, cachedDriver || reqDriverId);
    const sidecarDriverKey = findDriverSidecarKey(prevState, cachedDriver || driverRoster || reqDriverId);
    const sidecarDriver = sidecarDriverKey ? prevState.drivers?.[sidecarDriverKey] : null;

    if (!driverRoster && !cachedDriver && !sidecarDriver) {
      return res.status(404).json({ error: `Driver "${reqDriverId}" was not found.` });
    }

    const driverCanonicalKey =
      driverRoster?.twhMemberId
      || cachedDriver?.twhMemberId
      || sidecarDriver?.twhMemberId
      || driverRoster?.memberId
      || cachedDriver?.memberId
      || sidecarDriverKey
      || reqDriverId;
    const driverName = driverRoster?.name || cachedDriver?.name || sidecarDriver?.driverName || reqDriverId;
    const driverDisplay = driverRoster?.displayName || toDisplayName(driverName);

    const scoutCanonicalId = scoutMember.twhMemberId || scoutMember.memberId || buildCanonicalMemberId(scoutMember) || reqScoutId;
    const scoutDisplay = scoutMember.displayName || toDisplayName(scoutMember.name);
    const actorRoster = resolveRosterMemberByIdentity(cache.rosterSummary, user) || user;
    const actorDisplay = user.displayName || toDisplayName(user.name) || 'Parent';
    const actorPhone = cleanAndDedupePhones(actorRoster?.cellPhone || actorRoster?.phone || actorRoster?.homePhone || '').split(' / ')[0].trim();
    const actorEmail = String(user.verifiedEmail || actorRoster?.email || '').trim();

    const nowIso = new Date().toISOString();
    const requests = normalizeSeatRequestsList(prevState.seatRequests);
    let existing = requests.find((r) => (
      r.status === 'pending'
      && matchesMemberIdentity({ memberId: r.scoutMemberId, twhMemberId: r.scoutTwhMemberId, name: r.scoutName }, {
        memberId: scoutCanonicalId,
        twhMemberId: scoutMember.twhMemberId,
        name: scoutMember.name,
      })
      && matchesMemberIdentity({ memberId: r.driverId || r.driverKey, twhMemberId: r.driverTwhMemberId, name: r.driverName }, {
        memberId: driverCanonicalKey,
        twhMemberId: driverRoster?.twhMemberId || cachedDriver?.twhMemberId,
        name: driverName,
      })
    ));

    if (existing) {
      existing.legs = legs;
      existing.note = note;
      existing.updatedAt = nowIso;
    } else {
      existing = {
        id: `req_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        scoutMemberId: scoutCanonicalId,
        scoutTwhMemberId: scoutMember.twhMemberId || null,
        scoutName: scoutMember.name,
        requestedByUserId: user.userId || null,
        requestedByName: actorDisplay,
        requestedByPhone: actorPhone,
        requestedByEmail: actorEmail,
        driverKey: driverCanonicalKey,
        driverId: driverRoster?.memberId || cachedDriver?.memberId || driverCanonicalKey,
        driverTwhMemberId: driverRoster?.twhMemberId || cachedDriver?.twhMemberId || null,
        driverName,
        legs,
        note,
        status: 'pending',
        createdAt: nowIso,
        updatedAt: nowIso,
        resolvedAt: null,
        resolvedBy: null,
        responseNote: '',
      };
      requests.push(existing);
    }

    const nextScoutTravel = { ...(prevState.scoutTravel || {}) };
    if (!findScoutTravelEntry(nextScoutTravel, { memberId: scoutCanonicalId, twhMemberId: scoutMember.twhMemberId, name: scoutMember.name })) {
      nextScoutTravel[scoutCanonicalId] = {
        memberId: scoutCanonicalId,
        twhMemberId: scoutMember.twhMemberId || null,
        name: scoutMember.name,
        toPlan: 'needs_ride',
        fromPlan: 'needs_ride',
        note: '',
        updatedAt: nowIso,
        updatedBy: { userId: user.userId || null, name: actorDisplay },
      };
    }

    await storage.updateEventState(eventId, (baseState) => {
      const base = baseState && typeof baseState === 'object' ? { ...baseState } : { eventId: String(eventId), drivers: {} };
      const mergedRequests = normalizeSeatRequestsList(base.seatRequests);
      const matchIdx = mergedRequests.findIndex((r) => r.id === existing.id);
      if (matchIdx >= 0) mergedRequests[matchIdx] = existing;
      else mergedRequests.push(existing);
      const mergedTravel = { ...(base.scoutTravel || {}) };
      if (!findScoutTravelEntry(mergedTravel, { memberId: scoutCanonicalId, twhMemberId: scoutMember.twhMemberId, name: scoutMember.name })) {
        mergedTravel[scoutCanonicalId] = nextScoutTravel[scoutCanonicalId];
      }
      return {
        ...base,
        eventId: String(eventId),
        updatedAt: nowIso,
        scoutTravel: mergedTravel,
        seatRequests: mergedRequests,
      };
    }, `Save seat request ${existing.id} for event ${eventId}`);
    cache.eventRevisionByEventId.set(String(eventId), (cache.eventRevisionByEventId.get(String(eventId)) || 0) + 1);

    const legsLabel = legs.join(' & ');
    const reqCreateEvTitle = resolveKnownEventTitle(eventId);
    await storage.appendAuditEntry(eventId, {
      eventId: String(eventId),
      ...(reqCreateEvTitle ? { eventTitle: reqCreateEvTitle } : {}),
      entryType: 'seat_request',
      action: 'created',
      timestamp: nowIso,
      actor: {
        userId: user.userId || null,
        displayName: actorDisplay,
      },
      scout: {
        memberId: scoutCanonicalId,
        name: scoutMember.name,
        displayName: scoutDisplay,
      },
      driver: {
        driverId: driverCanonicalKey,
        name: driverName,
        displayName: driverDisplay,
      },
      legs,
      note,
      summary: `${actorDisplay} requested seat for ${scoutDisplay} (${legsLabel}) with ${driverDisplay}`,
    }).catch(() => {});

    // Unified dispatch (Web Push + Email via policy, rollout scope, dev guard, quiet hours, unsubscribe)
    let notification = null;
    const appSettings = await getAppSettings().catch(() => DEFAULT_APP_SETTINGS);
    const branding = getAppBranding(appSettings);
    const evMetaForReq = Array.isArray(cache.events) ? cache.events.find((e) => String(e.id) === String(eventId)) : null;
    const evTitle = cachedCarpool?.meta?.title || evMetaForReq?.title || `Event #${eventId}`;
    const evStartForReq = cachedCarpool?.meta?.start || evMetaForReq?.start || null;
    const driverEmails = Array.from(new Set(
      [driverRoster?.email, driverRoster?.email2, cachedDriver?.email]
        .map((e) => String(e || '').trim())
        .filter((e) => e.includes('@')),
    ));
    const appBaseUrl = getRequestBaseUrl(req, appSettings).replace(/\/$/, '');
    const driverPortalUrl = `${appBaseUrl}/driver?id=${encodeURIComponent(eventId)}`;
    const carpoolUrl = `${appBaseUrl}/carpool?id=${encodeURIComponent(eventId)}`;
    const contactLine = [actorPhone ? `Phone: ${actorPhone}` : '', actorEmail ? `Email: ${actorEmail}` : ''].filter(Boolean).join(' • ');
    const textLines = [
      `Hi ${driverDisplay},`,
      '',
      `${actorDisplay} requested a carpool seat for ${scoutDisplay} on ${evTitle} (${legsLabel}).`,
      ...(note ? [`Note: ${note}`] : []),
      ...(contactLine ? [`Parent contact: ${contactLine}`] : []),
      '',
      `Accept or decline in one tap: ${driverPortalUrl}`,
      `Or view the full Event Carpool page: ${carpoolUrl}`,
    ];
    const reqHtml = `
      <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0f172a;line-height:1.5;">
        <h2 style="margin:0 0 10px;font-size:1.05rem;">🙋 Carpool Seat Request — ${escapeHtml(evTitle)}</h2>
        <p><strong>${escapeHtml(actorDisplay)}</strong> requested a seat for <strong>${escapeHtml(scoutDisplay)}</strong> (<strong>${escapeHtml(legsLabel)}</strong>).</p>
        ${note ? `<p style="background:#f8fafc;border-left:3px solid #2563eb;padding:8px 10px;"><strong>Note:</strong> ${escapeHtml(note)}</p>` : ''}
        ${contactLine ? `<p style="font-size:0.9rem;color:#475569;">${escapeHtml(contactLine)}</p>` : ''}
        <p style="margin-top:14px;">
          <a href="${escapeHtml(driverPortalUrl)}" style="display:inline-block;background:#2563eb;color:#ffffff;text-decoration:none;padding:9px 14px;border-radius:8px;font-weight:700;">Review &amp; Accept in My Car &rarr;</a>
        </p>
      </div>
    `.trim();
    const primaryDriverEmail = driverEmails[0] || '';
    const dispatchOut = await dispatchNotification({
      type: 'seat_request',
      eventId: String(eventId),
      eventStartDate: evStartForReq,
      recipient: {
        memberId: driverRoster?.memberId || driverCanonicalKey,
        twhMemberId: driverRoster?.twhMemberId || '',
        userId: driverRoster?.userId || '',
        name: driverName,
        displayName: driverDisplay,
        email: primaryDriverEmail,
      },
      title: `Seat Request: ${scoutDisplay}`,
      body: `${actorDisplay} requested a ${legsLabel} seat for ${evTitle}.`,
      customText: textLines.join('\n'),
      customHtml: reqHtml,
      url: `/driver?id=${encodeURIComponent(eventId)}`,
      tag: `seat-req:${existing.id}`,
      threadKey: `event-${eventId}`,
      threadTopic: `${branding.displayName} — ${evTitle}`,
      skipCooldown: true,
      req,
    }).catch(() => null);
    notification = dispatchOut?.email || null;
    // Also copy secondary driver email address if present
    for (const extraEmail of driverEmails.slice(1)) {
      dispatchNotification({
        type: 'seat_request',
        eventId: String(eventId),
        eventStartDate: evStartForReq,
        recipient: {
          memberId: driverRoster?.memberId || driverCanonicalKey,
          name: driverName,
          displayName: driverDisplay,
          email: extraEmail,
        },
        title: `Seat Request: ${scoutDisplay}`,
        body: `${actorDisplay} requested a ${legsLabel} seat for ${evTitle}.`,
        customText: textLines.join('\n'),
        customHtml: reqHtml,
        url: `/driver?id=${encodeURIComponent(eventId)}`,
        tag: `seat-req:${existing.id}`,
        threadKey: `event-${eventId}`,
        threadTopic: `${branding.displayName} — ${evTitle}`,
        skipCooldown: true,
        suppressPush: true,
        req,
      }).catch(() => null);
    }

    return res.status(200).json({
      ok: true,
      eventId: String(eventId),
      request: existing,
      notification,
    });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to submit seat request.' });
  }
});

// Resolve (accept, decline, or cancel) a pending carpool seat request
app.post('/api/events/:id/seat-requests/:reqId/resolve', requireUserAuth, async (req, res) => {
  const eventId = req.params.id;
  const reqId = String(req.params.reqId || '').trim();
  const action = String(req.body?.action || '').trim().toLowerCase();
  const responseNote = String(req.body?.responseNote || '').trim().slice(0, 240);

  if (!eventId || !/^\d+$/.test(eventId) || !reqId) {
    return res.status(400).json({ error: 'Valid numeric event ID and request ID are required.' });
  }
  if (!['accept', 'decline', 'cancel'].includes(action)) {
    return res.status(400).json({ error: 'action must be "accept", "decline", or "cancel".' });
  }

  try {
    if (!cache.rosterSummary) {
      await hydrateRosterFromStorage().catch(() => null);
    }
    const user = req.user || {};
    const isCoord = Boolean(user.capabilities?.canCoordinate || user.capabilities?.canAdmin);

    const prevState = (await storage.getEventState(eventId).catch(() => null)) || { eventId: String(eventId), drivers: {} };
    const requests = normalizeSeatRequestsList(prevState.seatRequests);
    const reqIndex = requests.findIndex((r) => r.id === reqId);
    if (reqIndex === -1) {
      return res.status(404).json({ error: 'Seat request not found.' });
    }
    const reqObj = requests[reqIndex];
    if (reqObj.status !== 'pending') {
      return res.status(409).json({ error: `Seat request was already ${reqObj.status}.`, request: reqObj });
    }

    const family = resolveAuthorizedFamilyMembers(user, cache.rosterSummary);
    const isRequesterFamily = Boolean(
      (user.userId && reqObj.requestedByUserId && user.userId === reqObj.requestedByUserId)
      || family.some((m) => matchesMemberIdentity(m, {
        memberId: reqObj.scoutMemberId,
        twhMemberId: reqObj.scoutTwhMemberId,
        name: reqObj.scoutName,
      })),
    );
    const isDriverOwner = matchesMemberIdentity(user, {
      memberId: reqObj.driverId || reqObj.driverKey,
      twhMemberId: reqObj.driverTwhMemberId,
      name: reqObj.driverName,
    });

    if (action === 'cancel' && !isRequesterFamily && !isCoord) {
      return res.status(403).json({ error: 'Forbidden: Only the requesting household or a coordinator may cancel this request.' });
    }
    if ((action === 'accept' || action === 'decline') && !isDriverOwner && !isCoord) {
      return res.status(403).json({ error: 'Forbidden: Only the target driver or a coordinator may accept or decline this request.' });
    }

    const nowIso = new Date().toISOString();
    const actorDisplay = user.displayName || toDisplayName(user.name) || 'Member';
    const scoutDisplay = toDisplayName(reqObj.scoutName) || 'Scout';
    const driverDisplay = toDisplayName(reqObj.driverName) || 'Driver';
    const legsLabel = (reqObj.legs || []).join(' & ');

    let twhResult = null;
    const driversSidecar = { ...(prevState.drivers || {}) };

    if (action === 'accept') {
      let carpool = cache.carpoolByEventId.get(String(eventId))?.data || null;
      if (!carpool) {
        try {
          carpool = await fetchEventCarpoolDetails({ eventId, forceRefresh: false });
        } catch {
          carpool = null;
        }
      }
      const targetDriverRef = {
        memberId: reqObj.driverId || reqObj.driverKey,
        twhMemberId: reqObj.driverTwhMemberId,
        name: reqObj.driverName,
      };
      const existingSidecarKey = findDriverSidecarKey(prevState, targetDriverRef);
      const prevDrvSidecar = existingSidecarKey ? driversSidecar[existingSidecarKey] : null;
      const carpoolDrv = (carpool?.drivers || []).find((d) => matchesMemberIdentity(d, targetDriverRef)) || null;
      const driverRoster = resolveRosterMemberByIdentity(cache.rosterSummary, targetDriverRef);

      const canonicalDriverName = prevDrvSidecar?.driverName || carpoolDrv?.name || driverRoster?.name || reqObj.driverName;
      const canonicalDriverKey =
        driverRoster?.twhMemberId
        || carpoolDrv?.twhMemberId
        || prevDrvSidecar?.twhMemberId
        || driverRoster?.memberId
        || carpoolDrv?.memberId
        || existingSidecarKey
        || normalizeFullName(canonicalDriverName);

      const collectExistingRiders = (sideIds, sideNames, claimedItems) => {
        const list = [];
        const seen = new Set();
        const addR = (ref) => {
          const rec = resolveRosterMemberByIdentity(cache.rosterSummary, ref);
          const nm = rec?.name || (typeof ref === 'string' && !isCanonicalMemberIdString(ref) ? ref : ref?.name) || '';
          const id = rec?.twhMemberId || rec?.memberId || (typeof ref === 'object' ? (ref.twhMemberId || ref.memberId) : (isCanonicalMemberIdString(ref) ? ref : null));
          const key = id || normalizeFullName(nm);
          if (!key || seen.has(key) || !nm) return;
          seen.add(key);
          list.push({ id: id || null, name: nm });
        };
        if (Array.isArray(sideIds) && sideIds.length) sideIds.forEach(addR);
        if (Array.isArray(sideNames) && sideNames.length) sideNames.forEach((n) => addR({ name: n }));
        if (!sideIds?.length && !sideNames?.length && Array.isArray(claimedItems)) {
          claimedItems.forEach((c) => addR(typeof c === 'string' ? { name: c } : { memberId: c?.memberId, twhMemberId: c?.twhMemberId, name: c?.originalName || c?.name || '' }));
        }
        return list;
      };

      const toList = collectExistingRiders(prevDrvSidecar?.toRiderIds, prevDrvSidecar?.toRiders, carpoolDrv?.claimedRidersTo || carpoolDrv?.claimedScoutsTo);
      const fromList = collectExistingRiders(prevDrvSidecar?.fromRiderIds, prevDrvSidecar?.fromRiders, carpoolDrv?.claimedRidersFrom || carpoolDrv?.claimedScoutsFrom);
      const scoutRoster = resolveRosterMemberByIdentity(cache.rosterSummary, {
        memberId: reqObj.scoutMemberId,
        twhMemberId: reqObj.scoutTwhMemberId,
        name: reqObj.scoutName,
      });
      const scoutRefToAdd = {
        id: scoutRoster?.twhMemberId || scoutRoster?.memberId || reqObj.scoutTwhMemberId || reqObj.scoutMemberId || null,
        name: scoutRoster?.name || reqObj.scoutName,
      };
      const addIfMissing = (arr) => {
        const already = arr.some((item) => matchesMemberIdentity({ memberId: item.id, name: item.name }, {
          memberId: scoutRefToAdd.id,
          twhMemberId: reqObj.scoutTwhMemberId,
          name: scoutRefToAdd.name,
        }));
        if (!already && scoutRefToAdd.name) arr.push(scoutRefToAdd);
      };
      if (reqObj.legs.includes('TO')) addIfMissing(toList);
      if (reqObj.legs.includes('FROM')) addIfMissing(fromList);

      const fallbackPassengerSeats = prevDrvSidecar?.passengerSeats !== undefined
        ? Number(prevDrvSidecar.passengerSeats) || 0
        : (carpoolDrv?.seats > 0 ? Math.max(0, Number(carpoolDrv.seats) - 1) : 0);
      let nextToSeats = prevDrvSidecar?.toSeats !== undefined ? Number(prevDrvSidecar.toSeats) || 0 : fallbackPassengerSeats;
      let nextFromSeats = prevDrvSidecar?.fromSeats !== undefined ? Number(prevDrvSidecar.fromSeats) || 0 : fallbackPassengerSeats;
      if (reqObj.legs.includes('TO') && nextToSeats < toList.length) nextToSeats = toList.length;
      if (reqObj.legs.includes('FROM') && nextFromSeats < fromList.length) nextFromSeats = fromList.length;
      const nextMaxSeats = Math.max(nextToSeats, nextFromSeats);

      let nextDirection = prevDrvSidecar?.drivingToFrom || carpoolDrv?.drivingToFrom || 'To and From';
      const normDir = normalizeAuditDrivingDirection(nextDirection);
      if (normDir === 'To Only' && reqObj.legs.includes('FROM')) nextDirection = 'To and From';
      else if (normDir === 'From Only' && reqObj.legs.includes('TO')) nextDirection = 'To and From';
      else if (normDir === 'Not Driving' || !normDir) {
        if (reqObj.legs.includes('TO') && reqObj.legs.includes('FROM')) nextDirection = 'To and From';
        else if (reqObj.legs.includes('TO')) nextDirection = 'To Only';
        else nextDirection = 'From Only';
      }

      const shortNote = String(prevDrvSidecar?.shortNote || '').trim();
      const updatedComment = formatDriverSelfServiceComment({
        toRiders: toList.map((r) => r.name),
        fromRiders: fromList.map((r) => r.name),
        toSeats: nextToSeats,
        fromSeats: nextFromSeats,
        drivingToFrom: nextDirection,
        shortNote,
      });

      if (updatedComment.length > 100) {
        return res.status(400).json({
          error: `Adding ${scoutDisplay} would generate a ${updatedComment.length}-character comment (TroopWebHost max is 100). Open Manage My Car or Coordinator to shorten the note.`,
        });
      }

      getTroopWebHostConfig();
      twhResult = await updateEventDriverInTWH({
        eventId,
        driverName: canonicalDriverName,
        updatedComment,
        passengerSeats: nextMaxSeats,
        drivingToFrom: toTwhDrivingDirection(nextDirection),
        isDriver: true,
        attending: 'Y',
        baselineComment: prevDrvSidecar?.twhComment ?? carpoolDrv?.comment,
        force: true,
      });

      if (existingSidecarKey && existingSidecarKey !== canonicalDriverKey) {
        delete driversSidecar[existingSidecarKey];
      }
      driversSidecar[canonicalDriverKey] = {
        ...(prevDrvSidecar || {}),
        schemaVersion: 2,
        source: 'app',
        driverId: canonicalDriverKey,
        twhMemberId: driverRoster?.twhMemberId || carpoolDrv?.twhMemberId || prevDrvSidecar?.twhMemberId || null,
        userId: driverRoster?.userId || carpoolDrv?.userId || prevDrvSidecar?.userId || null,
        driverName: canonicalDriverName,
        attending: 'Y',
        drivingToFrom: nextDirection,
        passengerSeats: nextMaxSeats,
        toSeats: nextToSeats,
        fromSeats: nextFromSeats,
        toRiderIds: toList.map((r) => r.id).filter(Boolean),
        fromRiderIds: fromList.map((r) => r.id).filter(Boolean),
        toRiders: toList.map((r) => r.name),
        fromRiders: fromList.map((r) => r.name),
        twhComment: updatedComment,
        updatedAt: nowIso,
        updatedBy: {
          userId: user.userId || null,
          memberId: canonicalDriverKey,
          name: actorDisplay,
          role: user.primaryRole?.label || 'Driver',
        },
      };

      const changeAudit = buildDriverAuditChangeEntry({
        eventId,
        actor: user,
        driverId: canonicalDriverKey,
        driverName: canonicalDriverName,
        before: {
          comment: prevDrvSidecar?.twhComment ?? carpoolDrv?.comment ?? '',
          seats: fallbackPassengerSeats,
          drivingToFrom: prevDrvSidecar?.drivingToFrom ?? carpoolDrv?.drivingToFrom,
        },
        after: {
          comment: updatedComment,
          seats: nextMaxSeats,
          drivingToFrom: nextDirection,
        },
        source: isDriverOwner ? 'driver_self_service' : 'coordinator',
      });
      storage.appendAuditEntry(eventId, changeAudit).catch(() => {});
    }

    requests[reqIndex] = {
      ...reqObj,
      status: action === 'cancel' ? 'cancelled' : (action === 'decline' ? 'declined' : 'accepted'),
      resolvedAt: nowIso,
      updatedAt: nowIso,
      resolvedBy: { userId: user.userId || null, name: actorDisplay },
      responseNote,
    };

    const resolvedReqEntry = requests[reqIndex];
    const acceptedDriverEntry = action === 'accept' ? driversSidecar[canonicalDriverKey] : null;
    await storage.updateEventState(eventId, (baseState) => {
      const base = baseState && typeof baseState === 'object' ? { ...baseState } : { eventId: String(eventId), drivers: {} };
      const mergedDrivers = { ...(base.drivers || {}) };
      if (action === 'accept' && acceptedDriverEntry) {
        if (existingSidecarKey && existingSidecarKey !== canonicalDriverKey) {
          delete mergedDrivers[existingSidecarKey];
        }
        mergedDrivers[canonicalDriverKey] = acceptedDriverEntry;
      }
      const mergedRequests = normalizeSeatRequestsList(base.seatRequests);
      const rIdx = mergedRequests.findIndex((r) => r.id === reqId);
      if (rIdx >= 0) mergedRequests[rIdx] = resolvedReqEntry;
      else mergedRequests.push(resolvedReqEntry);
      return {
        ...base,
        eventId: String(eventId),
        updatedAt: nowIso,
        drivers: mergedDrivers,
        seatRequests: mergedRequests,
      };
    }, `Resolve seat request ${reqId} (${action}) for event ${eventId}`);
    if (action === 'accept') {
      invalidateEventCarpoolCache(eventId);
    } else {
      cache.eventRevisionByEventId.set(String(eventId), (cache.eventRevisionByEventId.get(String(eventId)) || 0) + 1);
    }

    const reqResolveEvTitle = resolveKnownEventTitle(eventId);
    await storage.appendAuditEntry(eventId, {
      eventId: String(eventId),
      ...(reqResolveEvTitle ? { eventTitle: reqResolveEvTitle } : {}),
      entryType: 'seat_request',
      action: action === 'cancel' ? 'cancelled' : (action === 'decline' ? 'declined' : 'accepted'),
      timestamp: nowIso,
      actor: {
        userId: user.userId || null,
        displayName: actorDisplay,
      },
      scout: {
        memberId: reqObj.scoutMemberId,
        name: reqObj.scoutName,
        displayName: scoutDisplay,
      },
      driver: {
        driverId: reqObj.driverKey,
        name: reqObj.driverName,
        displayName: driverDisplay,
      },
      legs: reqObj.legs,
      responseNote,
      summary: action === 'cancel'
        ? `${actorDisplay} cancelled seat request for ${scoutDisplay} with ${driverDisplay}`
        : `${actorDisplay} ${action === 'accept' ? 'accepted' : 'declined'} seat request for ${scoutDisplay} (${legsLabel})`,
    }).catch(() => {});

    // Best-effort unified notification to requester on accept or decline
    if (action === 'accept' || action === 'decline') {
      const appSettings = await getAppSettings().catch(() => DEFAULT_APP_SETTINGS);
      const branding = getAppBranding(appSettings);
      const evMetaRes = Array.isArray(cache.events) ? cache.events.find((e) => String(e.id) === String(eventId)) : null;
      const evTitle = evMetaRes?.title || reqResolveEvTitle || `Event #${eventId}`;
      const appBaseUrl = getRequestBaseUrl(req, appSettings).replace(/\/$/, '');
      const carpoolUrl = `${appBaseUrl}/carpool?id=${encodeURIComponent(eventId)}`;
      const verb = action === 'accept' ? 'accepted' : 'declined';
      const customText = [
        `${driverDisplay} ${verb} your carpool seat request for ${scoutDisplay} (${legsLabel}) on ${evTitle}.`,
        ...(responseNote ? [`Note: ${responseNote}`] : []),
        '',
        `View Event Carpool: ${carpoolUrl}`,
      ].join('\n');
      const customHtml = `
        <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0f172a;line-height:1.5;">
          <p><strong>${escapeHtml(driverDisplay)}</strong> ${verb} your carpool seat request for <strong>${escapeHtml(scoutDisplay)}</strong> (${escapeHtml(legsLabel)}) on <strong>${escapeHtml(evTitle)}</strong>.</p>
          ${responseNote ? `<p><strong>Note:</strong> ${escapeHtml(responseNote)}</p>` : ''}
          <p><a href="${escapeHtml(carpoolUrl)}">View Event Carpool &rarr;</a></p>
        </div>
      `.trim();
      dispatchNotification({
        type: action === 'accept' ? 'ride_assignment' : 'seat_request',
        eventId: String(eventId),
        eventStartDate: evMetaRes?.start || null,
        recipient: {
          memberId: reqObj.requestedByMemberId || '',
          userId: reqObj.requestedByUserId || '',
          name: reqObj.requestedByName || '',
          displayName: reqObj.requestedByName || '',
          email: reqObj.requestedByEmail || '',
        },
        title: action === 'accept' ? `Ride Confirmed: ${scoutDisplay}` : `Seat Request Declined: ${scoutDisplay}`,
        body: action === 'accept'
          ? `${driverDisplay} accepted ${scoutDisplay} (${legsLabel}) for ${evTitle}.`
          : `${driverDisplay} declined the seat request for ${scoutDisplay} (${legsLabel}).`,
        customText,
        customHtml,
        url: `/carpool?id=${encodeURIComponent(eventId)}`,
        tag: `seat-req-res:${reqObj.id}`,
        threadKey: `event-${eventId}`,
        threadTopic: `${branding.displayName} — ${evTitle}`,
        skipCooldown: true,
        req,
      }).catch(() => {});
    }

    return res.status(200).json({
      ok: true,
      eventId: String(eventId),
      request: requests[reqIndex],
      ...(twhResult ? { twh: twhResult } : {}),
    });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to resolve seat request.' });
  }
});

// ============================================================
// Event Signup Deadline Parsing & Audit Log Title Enrichment
// ============================================================

function resolveKnownEventTitle(eventId) {
  const key = String(eventId || '').trim();
  if (!key || !/^\d+$/.test(key)) return '';
  if (Array.isArray(cache.events)) {
    const ev = cache.events.find((e) => String(e.id) === key);
    if (ev?.title) return String(ev.title).trim();
  }
  const cachedCarpool = cache.carpoolByEventId?.get(key)?.data;
  if (cachedCarpool?.meta?.title) return String(cachedCarpool.meta.title).trim();
  return '';
}

const SYSTEM_AUDIT_TITLES = {
  settings: 'App Settings & Configuration',
  'event-settings': 'Event Overrides & Pins',
  'member-profiles': 'Member Profiles & Booster Plans',
};

async function enrichAuditFilesWithTitles(auditFiles = [], { upcomingEvents = [], eventSettings = {} } = {}) {
  const list = Array.isArray(auditFiles) ? auditFiles : [];
  const upcomingById = new Map();
  for (const ev of (Array.isArray(upcomingEvents) ? upcomingEvents : [])) {
    if (ev?.id !== undefined && ev?.id !== null) {
      upcomingById.set(String(ev.id), ev);
    }
  }

  const enriched = await Promise.all(list.map(async (f) => {
    const filePath = String(f?.path || '');
    const baseName = path.basename(filePath);
    const evMatch = baseName.match(/^audit-event-(\d+)\.jsonl$/);
    if (evMatch) {
      const evId = evMatch[1];
      const up = upcomingById.get(evId) || null;
      let eventTitle = String(
        up?.title
        || eventSettings?.[evId]?.pinnedTitle
        || resolveKnownEventTitle(evId)
        || '',
      ).trim();
      const eventDate = String(up?.start || '').trim();

      if (!eventTitle) {
        try {
          const st = await storage.getEventState(evId);
          eventTitle = String(st?.meta?.title || st?.title || '').trim();
        } catch {
          // Optional fallback
        }
      }
      if (!eventTitle) {
        try {
          const raw = await storage.readText(filePath);
          const lines = String(raw || '').split('\n').map((l) => l.trim()).filter(Boolean);
          for (let i = lines.length - 1; i >= Math.max(0, lines.length - 20); i -= 1) {
            try {
              const obj = JSON.parse(lines[i]);
              const candidate = String(obj?.eventTitle || obj?.meta?.title || obj?.snapshot?.title || '').trim();
              if (candidate) {
                eventTitle = candidate;
                break;
              }
            } catch {
              // Skip malformed line
            }
          }
        } catch {
          // Optional fallback
        }
      }

      return {
        ...f,
        kind: 'event',
        eventId: evId,
        eventTitle: eventTitle || null,
        eventDate: eventDate || null,
        label: eventTitle ? `${eventTitle} (Event #${evId})` : `Event #${evId}`,
      };
    }

    const sysMatch = baseName.match(/^audit-event-([a-zA-Z0-9._-]+)\.jsonl$/);
    const slug = sysMatch ? sysMatch[1] : baseName.replace(/\.jsonl$/, '');
    const sysTitle = SYSTEM_AUDIT_TITLES[slug]
      || slug.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

    return {
      ...f,
      kind: 'system',
      eventId: null,
      eventTitle: sysTitle,
      eventDate: null,
      label: sysTitle,
    };
  }));

  enriched.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'event' ? -1 : 1;
    if (a.kind === 'event' && b.kind === 'event') {
      return Number(b.eventId || 0) - Number(a.eventId || 0);
    }
    return String(a.label || a.path).localeCompare(String(b.label || b.path));
  });

  return enriched;
}

// ============================================================
// Tools & Settings Console (Role-Scoped Coordinator & Admin)
// ============================================================

function buildCachePolicyReport(appSettings = DEFAULT_APP_SETTINGS) {
  const liveByEntry = {
    carpool: { cachedAt: null, count: cache.carpoolByEventId.size, effectiveTtlMs: cache.carpoolTtlMs },
    planned_participation: {
      cachedAt: cache.plannedParticipationTimestamp ? new Date(cache.plannedParticipationTimestamp).toISOString() : null,
      count: cache.plannedParticipationCsv ? 1 : 0,
      effectiveTtlMs: cache.plannedParticipationTtlMs,
    },
    events: {
      cachedAt: cache.eventsTimestamp ? new Date(cache.eventsTimestamp).toISOString() : null,
      count: Array.isArray(cache.events) ? cache.events.length : 0,
      effectiveTtlMs: (appSettings.eventsCacheTtlMinutes || DEFAULT_APP_SETTINGS.eventsCacheTtlMinutes) * 60 * 1000,
    },
    roster: {
      cachedAt: cache.rosterTimestamp ? new Date(cache.rosterTimestamp).toISOString() : null,
      count: Array.isArray(cache.rosterSummary?.members) ? cache.rosterSummary.members.length : 0,
      effectiveTtlMs: cache.rosterTtlMs,
      hardMaxAgeMs: ROSTER_CACHE_HARD_MAX_AGE_MS,
    },
    adult_training: {
      cachedAt: cache.adultTrainingTimestamp ? new Date(cache.adultTrainingTimestamp).toISOString() : null,
      count: cache.adultTrainingMap instanceof Map ? cache.adultTrainingMap.size : 0,
      effectiveTtlMs: (appSettings.adultTrainingCacheTtlMinutes || DEFAULT_APP_SETTINGS.adultTrainingCacheTtlMinutes) * 60 * 1000,
      hardMaxAgeMs: ROSTER_CACHE_HARD_MAX_AGE_MS,
    },
    event_details: (() => {
      let newestTs = 0;
      for (const entry of cache.eventDetailsByEventId.values()) {
        const ts = Number(entry?.ts) || 0;
        if (ts > newestTs) newestTs = ts;
      }
      return {
        cachedAt: newestTs ? new Date(newestTs).toISOString() : null,
        count: cache.eventDetailsByEventId.size,
        effectiveTtlMs: CACHE_POLICY.server.eventDetailsTtlMs,
        hardMaxAgeMs: EVENT_DETAILS_HARD_MAX_AGE_MS,
      };
    })(),
    event_form_warmup: {
      cachedAt: null,
      count: cachedEventForms.size,
      effectiveTtlMs: (appSettings.eventFormWarmupTtlMinutes || DEFAULT_APP_SETTINGS.eventFormWarmupTtlMinutes) * 60 * 1000,
    },
    twh_session: {
      ...getTwhSessionStatus(),
      effectiveTtlMs: (appSettings.twhSessionTtlMinutes || DEFAULT_APP_SETTINGS.twhSessionTtlMinutes) * 60 * 1000,
    },
    member_directory: {
      cachedAt: (cache.memberPhotosTimestamp || cache.twhMemberIdMapTimestamp)
        ? new Date(Math.max(cache.memberPhotosTimestamp || 0, cache.twhMemberIdMapTimestamp || 0)).toISOString()
        : null,
      count: cache.twhMemberIdItemsByKey.size,
      photosCount: cache.memberPhotosByKey.size,
      effectiveTtlMs: MEMBER_DIRECTORY_TTL_MS,
      hardMaxAgeMs: ROSTER_CACHE_HARD_MAX_AGE_MS,
    },
    locations: { cachedAt: null, count: cache.locationById.size, effectiveTtlMs: CACHE_POLICY.server.locationTtlMs },
    event_documents: {
      cachedAt: cache.eventDocumentsTimestamp ? new Date(cache.eventDocumentsTimestamp).toISOString() : null,
      count: Array.isArray(cache.eventDocumentsList) ? cache.eventDocumentsList.length : 0,
      effectiveTtlMs: CACHE_POLICY.server.eventDocumentsTtlMs,
    },
    profile_form_warmup: { cachedAt: null, count: cache.profileFormWarmupByKey.size, effectiveTtlMs: PROFILE_FORM_WARMUP_TTL_MS },
    github_short: { cachedAt: null, count: null, effectiveTtlMs: CACHE_POLICY.server.githubShortTtlMs },
    github_slow: { cachedAt: null, count: null, effectiveTtlMs: CACHE_POLICY.server.githubSlowTtlMs },
    github_dir_list: { cachedAt: null, count: null, effectiveTtlMs: CACHE_POLICY.server.githubDirListTtlMs },
  };

  const serverEntries = (CACHE_POLICY.server?.entries || []).map((entry) => {
    const live = liveByEntry[entry.id] || {};
    const hasEnvOverride = Boolean(entry.envOverride && process.env[entry.envOverride] !== undefined && String(process.env[entry.envOverride]).trim() !== '');
    const sourceKind = hasEnvOverride
      ? 'env_override'
      : (entry.settingKey ? 'admin_setting' : 'policy_file');
    return {
      ...entry,
      sourceKind,
      effectiveTtlMs: live.effectiveTtlMs ?? (entry.policyKey ? CACHE_POLICY.server[entry.policyKey] : null),
      cachedAt: live.cachedAt || null,
      count: live.count ?? null,
      photosCount: live.photosCount ?? null,
      hardMaxAgeMs: live.hardMaxAgeMs ?? null,
    };
  });

  return {
    configFile: CACHE_POLICY.configFile || 'config/cache-policy.json',
    version: CACHE_POLICY.version || 1,
    description: CACHE_POLICY.description || '',
    storageMode: storage.mode,
    browser: {
      nonEditMaxAgeMs: CACHE_POLICY.browser.nonEditMaxAgeMs,
      rosterMaxAgeMs: CACHE_POLICY.browser.rosterMaxAgeMs,
      defaultAutoRefreshMinutes: CACHE_POLICY.browser.defaultAutoRefreshMinutes,
      effectiveAutoRefreshMinutes: appSettings.clientAutoRefreshMinutes ?? CACHE_POLICY.browser.defaultAutoRefreshMinutes,
      pages: CACHE_POLICY.browser.pages || [],
    },
    server: serverEntries,
  };
}

app.get('/api/admin/overview', requireCoordinatorAuth, async (req, res) => {
  try {
    const isSiteAdmin = Boolean(req.user?.capabilities?.canAdmin);
    const [
      cacheFiles,
      rosterCacheFiles,
      eventFiles,
      auditFiles,
      logFiles,
      configFiles,
      usersFiles,
      notificationsFiles,
      eventSettings,
      runtimeCfg,
      secretsStatus,
      faqsList,
    ] = await Promise.all([
      isSiteAdmin ? storage.listFiles('cache') : Promise.resolve([]),
      isSiteAdmin ? storage.listFiles('cache/roster') : Promise.resolve([]),
      storage.listFiles('events'),
      storage.listFiles('audit'),
      isSiteAdmin ? storage.listFiles('logs') : Promise.resolve([]),
      isSiteAdmin ? storage.listFiles('config') : Promise.resolve([]),
      isSiteAdmin ? storage.listFiles('users') : Promise.resolve([]),
      isSiteAdmin ? storage.listFiles('notifications') : Promise.resolve([]),
      readEventSettings(),
      isSiteAdmin ? refreshRuntimeConfig() : Promise.resolve({ settings: await getAppSettings() }),
      isSiteAdmin ? secretsVault.getPublicStatus() : Promise.resolve(null),
      readFaqs().catch(() => DEFAULT_FAQS),
    ]);
    const mergedCacheFilesMap = new Map();
    for (const f of [...cacheFiles, ...rosterCacheFiles]) {
      if (f && f.path) mergedCacheFilesMap.set(f.path, f);
    }
    const mergedCacheFiles = Array.from(mergedCacheFilesMap.values()).sort((a, b) => a.path.localeCompare(b.path));
    const appSettings = runtimeCfg.settings || DEFAULT_APP_SETTINGS;
    const branding = getAppBranding(appSettings);

    if (!cache.rosterSummary) {
      await hydrateRosterFromStorage().catch(() => null);
    }

    const summary = cache.rosterSummary;
    const uniqueMembers = Array.isArray(summary?.members)
      ? summary.members
      : (summary?.membersByName instanceof Map
        ? Array.from(new Set(summary.membersByName.values()))
        : []);
    const roleCounts = { admin: 0, coordinator: 0, driver: 0, viewer: 0 };
    let missingPhone = 0;
    let missingEmail = 0;
    let linkedTwhUsers = 0;
    const missingContactMembers = [];

    for (const m of uniqueMembers) {
      const roleKey = m.isAdult ? 'adult' : 'scout';
      const nameLower = String(m.name || '').toLowerCase();
      const rawSecUser = summary?.security?.usersByRoleName?.get(`${roleKey}:${nameLower}`)
        || summary?.security?.usersByName?.get(nameLower)
        || null;
      const secUser = (rawSecUser && Boolean(rawSecUser.isAdult) === Boolean(m.isAdult)) ? rawSecUser : null;
      const caps = secUser
        ? resolveUserCapabilities(secUser, summary?.security)
        : { canView: true, canDrive: false, canCoordinate: false, canAdmin: false };
      const roleInfo = getPrimaryRoleInfo(caps);
      if (roleInfo.key === 'admin') roleCounts.admin += 1;
      else if (roleInfo.key === 'coordinator') roleCounts.coordinator += 1;
      else if (roleInfo.key === 'driver') roleCounts.driver += 1;
      else roleCounts.viewer += 1;

      const phones = extract10DigitPhones(m.cellPhone, m.homePhone, m.workPhone, m.phone);
      const emails = Array.from(new Set(
        [m.email, m.email2]
          .filter(Boolean)
          .flatMap((v) => String(v).split(/[,;\s]+/))
          .map((e) => e.trim().toLowerCase())
          .filter((e) => e && e.includes('@')),
      ));
      const isMissingPhone = phones.length === 0;
      const isMissingEmail = emails.length === 0;

      if (isMissingPhone) missingPhone += 1;
      if (isMissingEmail) missingEmail += 1;
      if (secUser) linkedTwhUsers += 1;

      if (isMissingEmail || isMissingPhone) {
        missingContactMembers.push({
          memberId: m.memberId || null,
          twhMemberId: m.twhMemberId || null,
          name: m.name,
          displayName: m.displayName || toDisplayName(m.name),
          isAdult: Boolean(m.isAdult),
          patrol: m.patrol || '',
          leadership: m.leadership || '',
          missingEmail: isMissingEmail,
          missingPhone: isMissingPhone,
          hasTwhLogin: Boolean(secUser),
        });
      }
    }
    missingContactMembers.sort((a, b) => String(a.displayName || '').localeCompare(String(b.displayName || '')));

    const upcomingEvents = Array.isArray(cache.events) ? cache.events : [];
    const upcomingIds = new Set(upcomingEvents.map((e) => String(e.id)));
    const upcomingById = new Map(upcomingEvents.map((e) => [String(e.id), e]));
    const enrichedAuditFiles = await enrichAuditFilesWithTitles(auditFiles, { upcomingEvents, eventSettings });
    const settingsEntries = Object.entries(eventSettings || {}).map(([id, cfg]) => ({
      eventId: id,
      carpoolEnabled: cfg?.carpoolEnabled,
      pinned: Boolean(cfg?.pinned),
      pinnedTitle: cfg?.pinnedTitle || '',
      updatedAt: cfg?.updatedAt || null,
      updatedBy: cfg?.updatedBy || null,
      isPastOrMissing: upcomingIds.size > 0 && !upcomingIds.has(String(id)),
    }));
    const pinnedEvents = settingsEntries
      .filter((e) => e.pinned)
      .map((e) => ({
        eventId: e.eventId,
        title: e.pinnedTitle || upcomingById.get(e.eventId)?.title || `Event #${e.eventId}`,
        start: upcomingById.get(e.eventId)?.start || '',
        pinnedAt: eventSettings[e.eventId]?.pinnedAt || e.updatedAt || null,
      }));

    // Load brief logistics summary for events with saved state files
    const eventLogisticsById = {};
    await Promise.all(
      (eventFiles || [])
        .map((f) => String(f.path || '').match(/^events\/event-(\d+)-state\.json$/)?.[1])
        .filter(Boolean)
        .slice(0, 40)
        .map(async (evId) => {
          try {
            const st = await storage.getEventState(evId);
            if (st?.logistics) {
              eventLogisticsById[evId] = normalizeEventLogistics(st.logistics, appSettings.defaultGasCostPerMile);
            }
          } catch {
            // Skip unreadable sidecar
          }
        }),
    );

    const diagnosticsSummary = isSiteAdmin
      ? await diagnosticsLogger.getOverviewSummary24h(logFiles).catch(() => diagnosticsLogger.getSummary24h())
      : null;

    const payload = {
      isSiteAdmin,
      branding,
      docsBaseUrl: getDocsBaseUrl(),
      files: isSiteAdmin
        ? { cache: mergedCacheFiles, events: eventFiles, audit: enrichedAuditFiles, logs: logFiles, config: configFiles, users: usersFiles, notifications: notificationsFiles }
        : { audit: enrichedAuditFiles },
      auditFilesCount: enrichedAuditFiles.length,
      ...(isSiteAdmin ? { diagnosticsSummary } : {}),
      pinnedEvents,
      eventLogisticsById,
      faqsCount: Array.isArray(faqsList) ? faqsList.length : 0,
      appSettings: isSiteAdmin
        ? appSettings
        : {
          organizationName: appSettings.organizationName,
          appName: appSettings.appName,
          annualMedFormDeadline: appSettings.annualMedFormDeadline,
          defaultGasCostPerMile: appSettings.defaultGasCostPerMile,
          defaultDepartureLocation: appSettings.defaultDepartureLocation,
          eventHorizonDays: appSettings.eventHorizonDays,
          pastEventGraceDays: appSettings.pastEventGraceDays,
        },
      rosterCache: {
        hasInMemorySummary: Boolean(summary),
        cachedAt: cache.rosterTimestamp ? new Date(cache.rosterTimestamp).toISOString() : null,
        ageMs: cache.rosterTimestamp ? (Date.now() - cache.rosterTimestamp) : null,
        ttlMs: cache.rosterTtlMs,
        totalMembers: uniqueMembers.length || summary?.totalMembers || 0,
        scoutsCount: summary?.scoutsCount || 0,
        adultsCount: summary?.adultsCount || 0,
        linkedTwhUsers,
        missingPhone,
        missingEmail,
        roleCounts,
        securityUsersCount: summary?.security?.usersByUserId?.size || 0,
        securityTasksCount: summary?.security?.rolesByTask?.size || 0,
        missingContactMembers,
      },
      caches: {
        eventsCachedAt: cache.eventsTimestamp ? new Date(cache.eventsTimestamp).toISOString() : null,
        rosterCachedAt: cache.rosterTimestamp ? new Date(cache.rosterTimestamp).toISOString() : null,
        adultTrainingCachedAt: cache.adultTrainingTimestamp ? new Date(cache.adultTrainingTimestamp).toISOString() : null,
        warmedFormsCount: cachedEventForms.size,
      },
      cachePolicyReport: buildCachePolicyReport(appSettings),
      securityPolicyReport: buildSecurityPolicyReport(summary?.security, summary, SECURITY_POLICY),
      eventSettings: {
        totalOverrides: settingsEntries.filter((e) => typeof e.carpoolEnabled === 'boolean').length,
        prunableCount: settingsEntries.filter((e) => e.isPastOrMissing && !e.pinned).length,
        entries: settingsEntries,
      },
    };

    if (isSiteAdmin) {
      payload.isProduction = isProductionRuntime();
      payload.storage = storage.getStatus();
      payload.hostEnvSummary = buildHostEnvSummary();
      payload.secretsStatus = secretsStatus;
      payload.notifications = notifier.getStatus(appSettings.coordinatorNotifyEmails);
    }

    return res.json(payload);
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to load console overview.' });
  }
});

app.get('/api/admin/audit', requireCoordinatorAuth, async (req, res) => {
  try {
    const [rawAuditFiles, eventSettings] = await Promise.all([
      storage.listFiles('audit'),
      readEventSettings().catch(() => ({})),
    ]);
    const upcomingEvents = Array.isArray(cache.events) ? cache.events : [];
    const auditFiles = await enrichAuditFilesWithTitles(rawAuditFiles, { upcomingEvents, eventSettings });
    const requestedFile = req.query.file ? String(req.query.file).trim() : '';
    const entryType = req.query.entryType ? String(req.query.entryType).trim() : '';
    const query = req.query.q ? String(req.query.q).trim().toLowerCase() : '';
    const limit = Math.min(500, Math.max(1, parseInt(req.query.limit || '100', 10) || 100));

    let selectedFile = requestedFile;
    if (!selectedFile && auditFiles.length > 0) {
      selectedFile = auditFiles[0].path;
    }

    if (selectedFile && !/^audit\/[a-zA-Z0-9._-]+\.jsonl$/.test(selectedFile)) {
      return res.status(400).json({ error: 'Invalid audit file path.' });
    }

    const selectedFileMeta = auditFiles.find((f) => f.path === selectedFile) || null;
    const raw = selectedFile ? await storage.readText(selectedFile) : '';

    if (req.query.download === '1' && selectedFile) {
      const filename = path.basename(selectedFile);
      res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      return res.send(raw || '');
    }

    let entries = (raw || '')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => {
        try {
          const parsed = JSON.parse(l);
          if (parsed && typeof parsed === 'object' && !parsed.eventTitle && selectedFileMeta?.eventTitle) {
            parsed.eventTitle = selectedFileMeta.eventTitle;
          }
          return parsed;
        } catch {
          return null;
        }
      })
      .filter(Boolean);

    if (entryType) {
      entries = entries.filter((e) => e.entryType === entryType);
    }
    if (query) {
      entries = entries.filter((e) => JSON.stringify(e).toLowerCase().includes(query));
    }

    entries = entries.slice(-limit).reverse();

    return res.json({
      files: auditFiles,
      selectedFile: selectedFile || null,
      selectedFileMeta,
      count: entries.length,
      entries,
    });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to read admin audit logs.' });
  }
});

app.post('/api/admin/event-settings/prune', requireCoordinatorAuth, async (req, res) => {
  try {
    let upcomingEvents = Array.isArray(cache.events) ? cache.events : [];
    if (upcomingEvents.length === 0) {
      try {
        const fetched = await fetchUpcomingEvents({ forceRefresh: false });
        upcomingEvents = Array.isArray(fetched) ? fetched : [];
      } catch {
        upcomingEvents = [];
      }
    }

    if (upcomingEvents.length === 0) {
      return res.status(400).json({
        error: 'Cannot prune event settings until upcoming events have been loaded.',
      });
    }

    const upcomingIds = new Set(upcomingEvents.map((e) => String(e.id)));
    let kept = {};
    let prunedIds = [];
    await storage.updateJson(
      EVENT_SETTINGS_PATH,
      (latest) => {
        const current = (latest && typeof latest === 'object' && !Array.isArray(latest)) ? latest : {};
        kept = {};
        prunedIds = [];
        for (const [id, cfg] of Object.entries(current)) {
          if (upcomingIds.has(String(id)) || cfg?.pinned) {
            kept[id] = cfg;
          } else {
            prunedIds.push(id);
          }
        }
        if (prunedIds.length === 0) return undefined;
        return kept;
      },
      'events: prune past event settings',
    );

    if (prunedIds.length > 0) {
      const actor = req.user || {};
      await storage.appendAuditEntry('event-settings', {
        timestamp: new Date().toISOString(),
        entryType: 'prune',
        actor: {
          userId: actor.userId || 'admin',
          name: actor.name || 'Site Admin',
          role: actor.primaryRole?.label || 'Site Admin',
        },
        prunedEventIds: prunedIds,
        remainingCount: Object.keys(kept).length,
      }).catch(() => {});
    }

    return res.json({
      ok: true,
      prunedCount: prunedIds.length,
      prunedEventIds: prunedIds,
      remainingCount: Object.keys(kept).length,
    });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to prune past event settings.' });
  }
});

app.get('/api/admin/settings', requireAdminAuth, async (req, res) => {
  try {
    const { settings } = await refreshRuntimeConfig();
    const secretsStatus = await secretsVault.getPublicStatus();
    return res.json({
      settings,
      defaults: DEFAULT_APP_SETTINGS,
      isProduction: isProductionRuntime(),
      storage: storage.getStatus(),
      docsBaseUrl: getDocsBaseUrl(),
      hostEnvSummary: buildHostEnvSummary(),
      secretsStatus,
      emailStatus: notifier.getStatus(settings.coordinatorNotifyEmails),
    });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to load app settings.' });
  }
});

app.post('/api/admin/settings', requireAdminAuth, async (req, res) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const patch = body.reset === true ? DEFAULT_APP_SETTINGS : (body.settings || body);
    if (body.reset !== true && patch && (patch.analyticsEnabled === true || String(patch.analyticsEnabled).toLowerCase() === 'true')) {
      const prevSettings = await getAppSettings();
      const candidateGaId = normalizeGaMeasurementId(
        patch.gaMeasurementId !== undefined ? patch.gaMeasurementId : prevSettings.gaMeasurementId,
      );
      if (!candidateGaId) {
        return res.status(400).json({
          error: 'Enter a valid GA4 Measurement ID starting with G- (for example, G-XXXXXXXXXX) before enabling Google Analytics 4.',
        });
      }
    }
    const settings = await saveAppSettings(patch, req.user);

    const hasSecretOps = (body.secrets && typeof body.secrets === 'object' && Object.keys(body.secrets).length > 0)
      || (Array.isArray(body.clearSecrets) && body.clearSecrets.length > 0);
    if (hasSecretOps) {
      const result = await secretsVault.saveSecrets(body.secrets || {}, {
        clearKeys: Array.isArray(body.clearSecrets) ? body.clearSecrets : [],
        actor: req.user,
      });
      if (result.updatedKeys.length > 0 || result.clearedKeys.length > 0) {
        if (result.updatedKeys.includes('twhPassword') || result.clearedKeys.includes('twhPassword')) {
          invalidateTwhSession();
        }
        const actor = req.user || {};
        const actorName = actor.displayName || actor.name || 'Site Admin';
        await storage.appendAuditEntry('settings', {
          eventId: 'app-settings',
          entryType: 'setting',
          action: 'app_secrets_update',
          timestamp: new Date().toISOString(),
          actor: {
            userId: actor.userId || null,
            displayName: actorName,
            authMethod: actor.authMethod || 'session',
          },
          updatedSecrets: result.updatedKeys,
          clearedSecrets: result.clearedKeys,
          summary: `${actorName} updated encrypted secrets (${[
            result.updatedKeys.length ? `updated: ${result.updatedKeys.join(', ')}` : '',
            result.clearedKeys.length ? `cleared: ${result.clearedKeys.join(', ')}` : '',
          ].filter(Boolean).join('; ')})`,
        }).catch(() => {});
      }
    }

    const refreshed = await refreshRuntimeConfig({ forceRefresh: true });
    const secretsStatus = await secretsVault.getPublicStatus();
    return res.json({
      ok: true,
      settings: refreshed.settings,
      defaults: DEFAULT_APP_SETTINGS,
      docsBaseUrl: getDocsBaseUrl(),
      hostEnvSummary: buildHostEnvSummary(),
      secretsStatus,
      emailStatus: notifier.getStatus(refreshed.settings.coordinatorNotifyEmails),
    });
  } catch (error) {
    const status = /APP_SECRETS_MASTER_KEY/i.test(error.message || '') ? 400 : 500;
    return res.status(status).json({ error: error.message || 'Failed to save app settings.' });
  }
});

app.post('/api/admin/twh/test', requireAdminAuth, async (_req, res) => {
  try {
    await refreshRuntimeConfig({ forceRefresh: true });
    const cfg = getTroopWebHostConfig();
    const sess = await authenticateTroopWebHost(cfg, true, false);
    if (!sess || !sess.isLoggedIn) {
      return res.status(400).json({ ok: false, error: 'TroopWebHost login failed with current credentials.' });
    }
    return res.json({ ok: true, troopUrl: cfg.troopUrl, username: cfg.username });
  } catch (error) {
    return res.status(400).json({ ok: false, error: error.message || 'TroopWebHost connection test failed.' });
  }
});

app.post('/api/admin/email/test', requireAdminAuth, async (_req, res) => {
  try {
    await refreshRuntimeConfig({ forceRefresh: true });
    const result = await notifier.verifyConnection();
    return res.status(result.ok ? 200 : 400).json(result);
  } catch (error) {
    return res.status(500).json({ ok: false, error: error.message || 'Unable to test email connection.' });
  }
});

app.post('/api/admin/notifications/test', requireAdminAuth, async (req, res) => {
  try {
    const to = req.body?.to || undefined;
    const appSettings = await getAppSettings().catch(() => DEFAULT_APP_SETTINGS);
    const brandName = getAppBranding(appSettings).displayName;
    const brandEsc = brandName.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const status = notifier.getStatus(appSettings.coordinatorNotifyEmails);
    const recipients = to || (status.coordinatorRecipients?.length ? status.coordinatorRecipients : undefined);
    const result = await notifier.sendEmail({
      to: recipients || process.env.NOTIFY_COORDINATOR_EMAILS || '',
      subject: `[${brandName}] Test Email Notification`,
      text: `This is a test notification from ${brandName} Admin Console (provider: ${status.provider}).`,
      html: `<p>This is a <strong>test notification</strong> from ${brandEsc} Admin Console (provider: <code>${status.provider}</code>).</p>`,
      threadKey: 'general',
      threadTopic: `${brandName} Notifications`,
    });
    return res.json({ ok: result.delivered, status: notifier.getStatus(appSettings.coordinatorNotifyEmails), result });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to send test notification.' });
  }
});

app.post('/api/admin/caches/refresh', requireAdminAuth, async (req, res) => {
  try {
    cache.events = null;
    cache.eventsTimestamp = 0;
    cache.adultTrainingMap = null;
    cache.adultTrainingTimestamp = 0;
    resetRosterContentHashes();
    cache.carpoolByEventId.clear();
    cache.eventRevisionByEventId.clear();
    cache.plannedParticipationCsv = null;
    cache.plannedParticipationTimestamp = 0;
    cache.eventDetailsByEventId.clear();
    resetEventDetailsCacheState();
    cache.locationById.clear();
    cache.eventDocumentsList = null;
    cache.eventDocumentsTimestamp = 0;
    cache.twhMemberIdMap = null;
    cache.twhMemberIdMapTimestamp = 0;
    cache.twhMemberIdRolesLoaded.clear();
    cache.twhMemberIdItemsByKey.clear();
    cache.memberPhotosByKey = new Map();
    cache.memberPhotosByName = new Map();
    cache.memberPhotosTimestamp = 0;
    cache.profileFormWarmupByKey.clear();
    cachedEventForms.clear();
    invalidateTwhSession();

    const cleared = ['events', 'adultTraining', 'carpool', 'eventDetails', 'eventFormWarmup', 'memberDirectory', 'twhSession'];
    if (canRecordAutoServerDiag()) {
      diagnosticsLogger.record({
        level: 'info',
        source: 'server',
        category: 'caches_refreshed',
        route: '/api/admin/caches/refresh',
        message: `Admin cleared and refreshed server caches (reload=${req.body?.reload !== false})`,
        actor: {
          memberId: req.user?.twhMemberId || req.user?.memberId || '',
          displayName: req.user?.displayName || req.user?.name || 'Site Admin',
          role: 'Site Admin',
        },
      });
    }
    const refreshed = { roster: null, memberDirectory: null, events: null, adultTraining: null };

    if (req.body?.reload !== false) {
      let hasTwh = false;
      try {
        getTroopWebHostConfig();
        hasTwh = true;
      } catch {
        hasTwh = false;
      }
      if (hasTwh) {
        const [rosterRes, dirRes, eventsRes, trainingRes] = await Promise.allSettled([
          getRosterData(true),
          refreshMemberDirectoryFromTwh({ forceRefresh: true }),
          fetchUpcomingEvents({ forceRefresh: true }),
          getAdultTrainingData(true),
        ]);
        refreshed.roster = rosterRes.status === 'fulfilled'
          ? { ok: true, count: rosterRes.value?.summary?.totalMembers || 0 }
          : { ok: false, error: rosterRes.reason?.message || 'Roster refresh failed' };
        refreshed.memberDirectory = dirRes.status === 'fulfilled'
          ? { ok: true, idsCount: cache.twhMemberIdItemsByKey.size, photosCount: cache.memberPhotosByKey.size }
          : { ok: false, error: dirRes.reason?.message || 'Member directory refresh failed' };
        refreshed.events = eventsRes.status === 'fulfilled'
          ? { ok: true, count: Array.isArray(eventsRes.value) ? eventsRes.value.length : 0 }
          : { ok: false, error: eventsRes.reason?.message || 'Events refresh failed' };
        refreshed.adultTraining = trainingRes.status === 'fulfilled'
          ? { ok: true, count: trainingRes.value instanceof Map ? trainingRes.value.size : 0 }
          : { ok: false, error: trainingRes.reason?.message || 'Adult training refresh failed' };
      }
    }

    return res.json({
      ok: true,
      cleared,
      refreshed,
      caches: {
        eventsCachedAt: cache.eventsTimestamp ? new Date(cache.eventsTimestamp).toISOString() : null,
        rosterCachedAt: cache.rosterTimestamp ? new Date(cache.rosterTimestamp).toISOString() : null,
        adultTrainingCachedAt: cache.adultTrainingTimestamp ? new Date(cache.adultTrainingTimestamp).toISOString() : null,
        warmedFormsCount: cachedEventForms.size,
      },
    });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to clear and refresh caches.' });
  }
});

// Storage & Backup Sync Endpoints (Site Admin ONLY)
app.get('/api/storage/status', requireAdminAuth, (req, res) => {
  return res.json({
    storage: storage.getStatus(),
    rosterCache: {
      hasInMemorySummary: Boolean(cache.rosterSummary),
      cachedAt: cache.rosterTimestamp ? new Date(cache.rosterTimestamp).toISOString() : null,
      ttlMs: cache.rosterTtlMs,
      securityUsersCount: cache.rosterSummary?.security?.usersByUserId?.size || 0,
      securityTasksCount: cache.rosterSummary?.security?.rolesByTask?.size || 0,
    },
  });
});

app.post('/api/storage/pull', requireAdminAuth, async (req, res) => {
  try {
    const paths = Array.isArray(req.body?.paths) ? req.body.paths : null;
    const result = await storage.pullFromGithub(paths);
    if (result.configLocalOnly) {
      return res.status(403).json(result);
    }
    if (!result.ok) {
      return res.status(400).json(result);
    }
    return res.json(result);
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to pull snapshot from GitHub.' });
  }
});

app.post('/api/storage/push', requireAdminAuth, async (req, res) => {
  const { path: relPath, force, message } = req.body || {};
  if (!relPath) {
    return res.status(400).json({ error: 'path is required.' });
  }
  try {
    const result = await storage.pushToGithub(relPath, { force: Boolean(force), message });
    if (result.configLocalOnly) {
      return res.status(403).json(result);
    }
    if (result.conflict) {
      return res.status(409).json(result);
    }
    if (!result.ok) {
      return res.status(400).json(result);
    }
    return res.json(result);
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to push file to GitHub.' });
  }
});

// ============================================================
// Member Home, Notifications, Self-Service Profile, FAQs, Pinning, Logistics & Reminders (v0.3.1-alpha)
// ============================================================

app.get('/api/home', requireUserAuth, async (req, res) => {
  try {
    const [appSettings, profilesDoc, faqs, eventSettings, sidecarIds] = await Promise.all([
      getAppSettings().catch(() => DEFAULT_APP_SETTINGS),
      readMemberProfiles().catch(() => ({ members: {} })),
      readFaqs().catch(() => DEFAULT_FAQS),
      readEventSettings().catch(() => ({})),
      storage.listEventStateIds().catch(() => new Set()),
    ]);
    const branding = getAppBranding(appSettings);

    if (!cache.rosterSummary) {
      await hydrateRosterFromStorage().catch(() => null);
      if (!cache.rosterSummary) {
        try {
          getTroopWebHostConfig();
          await getRosterData(false);
        } catch {
          // Best-effort offline/test safety
        }
      }
    }
    const hasTrainingInCache = cache.adultTrainingMap instanceof Map && cache.adultTrainingMap.size > 0;
    const isTrainingFresh = hasTrainingInCache && (Date.now() - cache.adultTrainingTimestamp < cache.adultTrainingTtlMs);
    // Warm adult training non-blocking (matching /api/events) so /api/home never stalls behind a live TWH CSV fetch
    if (!isTrainingFresh && !isTestEnvironment) {
      try {
        getTroopWebHostConfig();
        getAdultTrainingData(false).catch(() => {});
      } catch {
        // Best-effort offline/test safety
      }
    }
    const rosterSummary = cache.rosterSummary;
    const rosterDataLoaded = Boolean(rosterSummary);
    const trainingDataLoaded = Boolean(cache.adultTrainingMap instanceof Map && cache.adultTrainingMap.size > 0);
    const membersByName = rosterSummary?.membersByName || new Map();
    const trainingMap = trainingDataLoaded ? cache.adultTrainingMap : new Map();
    const crossRef = rosterSummary?.crossRef || { adultToScouts: new Map(), scoutToParents: new Map() };

    const user = req.user || {};
    const myName = String(user.name || user.displayName || '').trim();
    const isAdult = Boolean(user.isAdult);
    const resolvedSelfRoster = resolveRosterMemberByIdentity(rosterSummary, {
      memberId: user.memberId,
      twhMemberId: user.twhMemberId,
      userId: user.userId,
      name: myName,
    });
    const selfRoster = resolvedSelfRoster || {
      memberId: user.memberId || buildCanonicalMemberId({ userId: user.userId, name: myName }),
      twhMemberId: user.twhMemberId || null,
      userId: user.userId || null,
      name: myName,
      displayName: user.displayName || myName,
      isAdult,
      email: user.verifiedEmail || '',
    };
    const selfFromRoster = Boolean(resolvedSelfRoster);
    const selfProfile = getMemberProfileEntry(profilesDoc, {
      memberId: selfRoster.memberId,
      twhMemberId: selfRoster.twhMemberId,
      userId: selfRoster.userId || user.userId,
      name: selfRoster.name || myName,
    });

    const familyRecords = [];
    const buildMemberView = (mInfo, isSelf, fromRoster = true) => {
      const mId = mInfo.memberId || buildCanonicalMemberId(mInfo) || null;
      const mProf = isSelf
        ? selfProfile
        : getMemberProfileEntry(profilesDoc, {
          memberId: mId,
          twhMemberId: mInfo.twhMemberId,
          userId: mInfo.userId,
          name: mInfo.name,
        });
      const tInfo = (mInfo.isAdult && trainingDataLoaded) ? resolveAdultTrainingInfo(trainingMap, mInfo.name) : null;
      const compliance = evaluateMemberCompliance(
        { ...mInfo, boosterStatus: mProf.boosterStatus || '' },
        {
          adultTrainingInfo: tInfo,
          trainingDataLoaded,
          targetDate: new Date(),
          annualMedFormDeadline: appSettings.annualMedFormDeadline,
        },
      );
      return {
        memberId: mId,
        twhMemberId: mInfo.twhMemberId || null,
        userId: mInfo.userId || null,
        name: mInfo.name,
        displayName: mInfo.displayName || toDisplayName(mInfo.name),
        isAdult: Boolean(mInfo.isAdult),
        isSelf,
        dataLoaded: { roster: Boolean(fromRoster), training: trainingDataLoaded },
        patrol: mInfo.patrol || '',
        rank: mInfo.rank || '',
        age: mInfo.age || '',
        leadership: mInfo.leadership || '',
        contact: {
          cellPhone: mInfo.cellPhone || '',
          homePhone: mInfo.homePhone || '',
          workPhone: mInfo.workPhone || '',
          phone: mInfo.phone || '',
          email: mInfo.email || '',
          email2: mInfo.email2 || '',
          address: mInfo.address || '',
          mailingAddress: mInfo.mailingAddress || '',
          city: mInfo.city || '',
          vehicle: mInfo.vehicle || '',
          seatBelts: mInfo.seatBelts || 0,
          licensePlate: mInfo.licensePlate || '',
          allergies: mInfo.allergies || '',
          dietary: mInfo.dietary || '',
          emergencyContact1: mInfo.emergencyContact1 || '',
          emergencyContact1Phone: mInfo.emergencyContact1Phone || '',
          emergencyContact2: mInfo.emergencyContact2 || '',
          emergencyContact2Phone: mInfo.emergencyContact2Phone || '',
        },
        profile: {
          venmoShareConsent: Boolean(mProf.venmoShareConsent),
          venmoHandle: mProf.venmoShareConsent ? mProf.venmoHandle : '',
          boosterStatus: mProf.boosterStatus || '',
        },
        compliance,
      };
    };

    familyRecords.push(buildMemberView({ ...selfRoster, isAdult }, true, selfFromRoster));

    const scoutCanonicalSet = new Set();
    const scoutIdsSet = new Set();
    if (!isAdult && myName) {
      const ck = getCanonicalPersonKey(myName);
      if (ck) scoutCanonicalSet.add(ck);
      if (selfRoster.twhMemberId) scoutIdsSet.add(selfRoster.twhMemberId);
      if (selfRoster.memberId) scoutIdsSet.add(selfRoster.memberId);
    }
    if (isAdult) {
      const linked = Array.isArray(user.relatedScouts) ? user.relatedScouts : [];
      const fromCrossRef = [];
      for (const v of getNameVariations(selfRoster.name || myName)) {
        const list = crossRef.adultToScouts?.get(v);
        if (Array.isArray(list) && list.length > 0) {
          fromCrossRef.push(...list);
          break;
        }
      }
      const combinedScouts = [...linked, ...fromCrossRef];
      const seenScoutIds = new Set();
      const seenScoutKeys = new Set();
      for (const sc of combinedScouts) {
        const scObj = typeof sc === 'string' ? { name: sc } : (sc || {});
        const sName = scObj.name || scObj.displayName || '';
        const resolvedScoutRoster = resolveRosterMemberByIdentity(rosterSummary, scObj);
        const sRoster = resolvedScoutRoster || {
          memberId: scObj.memberId || buildCanonicalMemberId(scObj) || null,
          twhMemberId: scObj.twhMemberId || null,
          userId: scObj.userId || null,
          name: sName,
          displayName: scObj.displayName || toDisplayName(sName),
          isAdult: false,
          patrol: scObj.patrol || '',
          rank: scObj.rank || '',
          age: scObj.age || '',
          phone: scObj.phone || '',
          email: scObj.email || '',
        };
        const dedupId = sRoster.twhMemberId || sRoster.memberId || '';
        const canonKey = getCanonicalPersonKey(sRoster.name || sName);
        if ((dedupId && seenScoutIds.has(dedupId)) || (!dedupId && canonKey && seenScoutKeys.has(canonKey)) || (!dedupId && !canonKey)) {
          continue;
        }
        if (dedupId) seenScoutIds.add(dedupId);
        if (canonKey) {
          seenScoutKeys.add(canonKey);
          scoutCanonicalSet.add(canonKey);
        }
        if (sRoster.twhMemberId) scoutIdsSet.add(sRoster.twhMemberId);
        if (sRoster.memberId) scoutIdsSet.add(sRoster.memberId);
        familyRecords.push(buildMemberView({ ...sRoster, isAdult: false }, false, Boolean(resolvedScoutRoster)));
      }
    }

    // Build events + primary event spotlight + Tier 1/2 notifications
    let upcomingEvents = Array.isArray(cache.events) ? cache.events : [];
    if (upcomingEvents.length === 0) {
      try {
        getTroopWebHostConfig();
        upcomingEvents = await fetchUpcomingEvents({ days: appSettings.eventHorizonDays, pastEventGraceDays: appSettings.pastEventGraceDays });
      } catch {
        upcomingEvents = [];
      }
    }
    const enrichedEvents = enrichEventsWithCarpoolSettings(upcomingEvents, eventSettings);
    const carpoolEvents = enrichedEvents.filter((ev) => Boolean(ev.isCarpoolCandidate));

    // Read any existing sidecars/cached carpool for upcoming carpool events (non-blocking)
    const stateByEventId = new Map();
    await Promise.all(
      carpoolEvents
        .filter((ev) => sidecarIds.has(String(ev.id)))
        .map(async (ev) => {
          const st = await storage.getEventState(ev.id).catch(() => null);
          if (st) stateByEventId.set(String(ev.id), st);
        }),
    );

    let hasTwhConfig = false;
    try {
      getTroopWebHostConfig();
      hasTwhConfig = true;
    } catch {}
    let coldHydrateCount = 0;

    const appSettingsNotifPolicies = appSettings.notifTypePolicies || DEFAULT_APP_SETTINGS.notifTypePolicies;
    const complianceInAppOk = evaluateNotificationEligibility({ type: 'compliance', rule: appSettingsNotifPolicies.compliance, appSettings, channel: 'inApp' }).eligible;
    const announcementInAppOk = evaluateNotificationEligibility({ type: 'announcement', rule: appSettingsNotifPolicies.announcement, appSettings, channel: 'inApp' }).eligible;
    const notifications = [];
    // Tier 1 (Sticky / Non-dismissable compliance & missing contact notifications)
    // Only emit gaps when the authoritative upstream source (roster / adult training) has actively loaded.
    for (const member of familyRecords) {
      if (!complianceInAppOk) continue;
      const comp = member.compliance;
      const hasRoster = Boolean(member.dataLoaded?.roster);
      const hasTraining = Boolean(member.dataLoaded?.training);
      const who = member.isSelf ? 'Your' : `${member.displayName}'s`;
      const mIdKey = member.twhMemberId || member.memberId || normalizeFullName(member.name);
      if (hasRoster && (comp.bsa.status === 'expired' || comp.bsa.status === 'missing')) {
        notifications.push({
          id: `comp:bsa:${mIdKey}`,
          memberId: mIdKey,
          tier: 1,
          dismissable: false,
          severity: 'danger',
          category: 'BSA Registration',
          memberName: member.displayName,
          title: comp.bsa.status === 'expired'
            ? `${who} BSA registration expired${comp.bsa.expiresAt ? ` (${comp.bsa.expiresAt})` : ''}`
            : `${who} BSA registration date is missing`,
          detail: 'Required for all outings and carpools.',
          actionLabel: 'Read more',
          actionHref: '#complianceSection',
        });
      }
      if (hasRoster && (comp.medical.partA.status === 'expired' || comp.medical.partB.status === 'expired' || comp.medical.partA.status === 'missing' || comp.medical.partB.status === 'missing')) {
        const expDate = comp.medical.partA.expiresAt || comp.medical.partB.expiresAt;
        notifications.push({
          id: `comp:med:${mIdKey}`,
          memberId: mIdKey,
          tier: 1,
          dismissable: false,
          severity: 'danger',
          category: 'Medical Forms',
          memberName: member.displayName,
          title: (comp.medical.partA.status === 'expired' || comp.medical.partB.status === 'expired')
            ? `${who} Medical Forms A & B expired${expDate ? ` (${expDate})` : ''}`
            : `${who} Medical Forms A & B are missing`,
          detail: 'Must be valid through the end of every attended event.',
          actionLabel: 'Read more',
          actionHref: '/faq#annual-medical-forms',
        });
      } else if (hasRoster && comp.medical.annualMedDeadlineDue) {
        notifications.push({
          id: `comp:med-deadline:${mIdKey}`,
          memberId: mIdKey,
          tier: 1,
          dismissable: false,
          severity: 'warning',
          category: 'Medical Deadline',
          memberName: member.displayName,
          title: `${who} annual Medical Forms renewal is due by ${comp.medical.annualMedDeadlineLabel}`,
          detail: 'Submit updated Parts A & B before the deadline.',
          actionLabel: 'Read more',
          actionHref: '/faq#annual-medical-forms',
        });
      }
      if (member.isAdult && comp.training) {
        for (const [tk, label] of [['syt', 'SYT (Safeguarding Youth)'], ['ab506', 'CA AB-506 Training'], ['liveScan', 'DOJ Live Scan']]) {
          if (tk === 'syt' && !hasRoster && !hasTraining) continue;
          if ((tk === 'ab506' || tk === 'liveScan') && !hasTraining) continue;
          const item = comp.training[tk];
          if (item && (item.status === 'expired' || item.status === 'missing')) {
            notifications.push({
              id: `comp:${tk}:${mIdKey}`,
              memberId: mIdKey,
              tier: 1,
              dismissable: false,
              severity: 'danger',
              category: 'Adult Safety',
              memberName: member.displayName,
              title: `${who} ${label} is ${item.status}${item.expiresAt ? ` (${item.expiresAt})` : ''}`,
              detail: 'Required for all adult leaders and carpool drivers.',
              actionLabel: 'Read more',
              actionHref: '/faq#adult-driver-training',
            });
          }
        }
      }
      if (hasRoster && (comp.contact.missingPhone || comp.contact.missingEmail)) {
        const missingList = [comp.contact.missingPhone ? 'phone number' : '', comp.contact.missingEmail ? 'email' : ''].filter(Boolean);
        const missingParts = missingList.join(' & ');
        const missingVerb = missingList.length > 1 ? 'are' : 'is';
        notifications.push({
          id: `comp:contact:${mIdKey}`,
          memberId: mIdKey,
          tier: 1,
          dismissable: false,
          severity: 'warning',
          category: 'Contact Info',
          memberName: member.displayName,
          title: `${who} ${missingParts} ${missingVerb} missing on troop roster`,
          detail: 'Add emergency contact details in your profile.',
          actionLabel: isAdult ? 'Update profile' : 'View profile',
          actionHref: '#profileSection',
        });
      }
    }

    // Non-dismissable troop announcement for California Child Seat Belt Law (AB 435)
    if (announcementInAppOk) {
      const annRule = resolveNotificationRule('announcement', appSettings);
      notifications.push({
        id: 'announce:ca-ab-435',
        tier: 1,
        type: 'announcement',
        dismissable: Boolean(annRule.inApp?.dismissable),
        severity: 'announcement',
        category: 'Announcement',
        title: '🚗 California Child Seat Belt Law (AB 435)',
        detail: 'Starting Jan 1, 2027, scouts ages 8–15 must pass the 5-Step Fit Test or use a booster seat.',
        actionLabel: 'Review 5-Step Guide',
        actionHref: '/seatbelt-law',
      });
    }

    // Tier 2 (Dismissable, Audited): Immediate Venmo prompt when Scout rides in an opted-in driver's car
    const dismissedMap = selfProfile.dismissedNotifications || {};
    let drivingFirstEvent = null;
    let signedUpFirstEvent = null;

    for (const ev of carpoolEvents) {
      const evId = String(ev.id);
      const cachedCarpool = cache.carpoolByEventId.get(evId)?.data || null;
      const sidecarState = stateByEventId.get(evId) || null;
      const evLogistics = normalizeEventLogistics(
        sidecarState?.logistics || cachedCarpool?.logistics || {},
        appSettings.defaultGasCostPerMile,
      );

      // Check driver/signed-up priority for primaryEvent spotlight
      const mySidecar = findDriverSidecar(sidecarState, selfRoster);
      const myCachedDriver = cachedCarpool?.drivers?.find((d) => matchesMemberIdentity(d, selfRoster)) || null;
      const isDrivingEv = Boolean(
        mySidecar
          ? (
            !/^not\s*driving$/i.test(mySidecar.drivingToFrom || '')
            && String(mySidecar.attending || '').toUpperCase() !== 'N'
            && Number(mySidecar.passengerSeats) > 0
          )
          : (myCachedDriver && Number(myCachedDriver.seats) > 0 && myCachedDriver.attending === 'Y'),
      );
      if (isDrivingEv && !drivingFirstEvent) {
        drivingFirstEvent = { ...ev, isDriving: true, isSignedUp: true, logistics: evLogistics };
      }

      // Check scout assignments across cached carpool drivers + ID-keyed/legacy sidecar drivers
      const candidateDrivers = [];
      const assignedScoutKeys = new Set();
      const mergeRiderArrays = (baseArr, extraArr) => {
        const out = [...(Array.isArray(baseArr) ? baseArr : [])];
        for (const item of (Array.isArray(extraArr) ? extraArr : [])) {
          if (!item) continue;
          const dup = out.some((x) => (
            matchesMemberIdentity(x, item)
            || (x?.name && item?.name && areExactSamePersonName(x.name, item.name))
          ));
          if (!dup) out.push(item);
        }
        return out;
      };
      const normalizeCachedRiders = (driverObj, primaryKey, fallbackKey) => {
        const rawCombined = [
          ...(Array.isArray(driverObj?.[primaryKey]) ? driverObj[primaryKey] : []),
          ...(Array.isArray(driverObj?.[fallbackKey]) ? driverObj[fallbackKey] : []),
        ];
        const converted = rawCombined
          .filter((r) => !(typeof r === 'object' && r?.type && r.type !== 'scout'))
          .map((r) => (typeof r === 'string'
            ? { name: r }
            : {
              memberId: r?.memberId || null,
              twhMemberId: r?.twhMemberId || null,
              name: r?.originalName || r?.name || '',
            }))
          .filter((r) => Boolean(r.memberId || r.twhMemberId || r.name));
        return mergeRiderArrays([], converted);
      };
      if (Array.isArray(cachedCarpool?.drivers)) {
        for (const d of cachedCarpool.drivers) {
          candidateDrivers.push({
            memberId: d.memberId || null,
            twhMemberId: d.twhMemberId || null,
            userId: d.userId || null,
            name: d.name,
            phone: cleanAndDedupePhones(d.cellPhone || d.phone || ''),
            toRiders: normalizeCachedRiders(d, 'claimedRidersTo', 'claimedScoutsTo'),
            fromRiders: normalizeCachedRiders(d, 'claimedRidersFrom', 'claimedScoutsFrom'),
          });
        }
      }
      if (sidecarState?.drivers && typeof sidecarState.drivers === 'object') {
        for (const [dKey, dSide] of Object.entries(sidecarState.drivers)) {
          if (!dSide || typeof dSide !== 'object') continue;
          const isSideNotDriving = String(dSide.attending || '').toUpperCase() === 'N'
            || /^not\s*driving$/i.test(String(dSide.drivingToFrom || '').trim());
          const sideDriverId = dSide.twhMemberId || dSide.driverId || (isCanonicalMemberIdString(dKey) ? dKey : '');
          const sideRosterDrv = sideDriverId ? resolveRosterMemberByIdentity(rosterSummary, sideDriverId) : null;
          const sideDriverName = dSide.driverName || sideRosterDrv?.name || (!isCanonicalMemberIdString(dKey) ? dKey : '');
          const sideDriverRef = {
            memberId: sideDriverId || sideRosterDrv?.memberId || null,
            twhMemberId: dSide.twhMemberId || sideRosterDrv?.twhMemberId || null,
            userId: dSide.userId || dSide.updatedBy?.userId || sideRosterDrv?.userId || null,
            name: sideDriverName,
          };
          const collectSideRiders = (idArr, nameArr) => {
            const out = [];
            const seenR = new Set();
            for (const rid of (Array.isArray(idArr) ? idArr : [])) {
              const rRec = resolveRosterMemberByIdentity(rosterSummary, rid);
              const keyR = rRec?.twhMemberId || rRec?.memberId || rid;
              if (!keyR || seenR.has(keyR)) continue;
              seenR.add(keyR);
              out.push({ memberId: rRec?.memberId || rid, twhMemberId: rRec?.twhMemberId || (/^(adult|scout):\d+$/i.test(String(rid)) ? String(rid).toLowerCase() : null), name: rRec?.name || '' });
            }
            for (const rNm of (Array.isArray(nameArr) ? nameArr : [])) {
              const rRec = resolveRosterMemberByIdentity(rosterSummary, { name: rNm });
              const keyR = rRec?.twhMemberId || rRec?.memberId || normalizeFullName(rNm);
              if (!keyR || seenR.has(keyR)) continue;
              seenR.add(keyR);
              out.push({ memberId: rRec?.memberId || null, twhMemberId: rRec?.twhMemberId || null, name: rRec?.name || rNm });
            }
            return out;
          };
          const existingCand = candidateDrivers.find((x) => matchesMemberIdentity(x, sideDriverRef));
          if (existingCand) {
            if (isSideNotDriving) {
              existingCand.toRiders = [];
              existingCand.fromRiders = [];
            } else {
              existingCand.toRiders = mergeRiderArrays(
                existingCand.toRiders,
                collectSideRiders(dSide.toRiderIds, dSide.toRiders),
              );
              existingCand.fromRiders = mergeRiderArrays(
                existingCand.fromRiders,
                collectSideRiders(dSide.fromRiderIds, dSide.fromRiders),
              );
            }
            continue;
          }
          if (isSideNotDriving) continue;
          candidateDrivers.push({
            memberId: sideDriverRef.memberId,
            twhMemberId: sideDriverRef.twhMemberId,
            userId: sideDriverRef.userId,
            name: sideDriverName,
            phone: '',
            toRiders: collectSideRiders(dSide.toRiderIds, dSide.toRiders),
            fromRiders: collectSideRiders(dSide.fromRiderIds, dSide.fromRiders),
          });
        }
      }

      for (const drv of candidateDrivers) {
        const rosterDrv = resolveRosterMemberByIdentity(rosterSummary, {
          memberId: drv.memberId,
          twhMemberId: drv.twhMemberId,
          userId: drv.userId,
          name: drv.name,
        });
        const resolvedDrvName = rosterDrv?.name || drv.name || '';
        const drvProf = getMemberProfileEntry(profilesDoc, {
          memberId: rosterDrv?.memberId || drv.memberId,
          twhMemberId: rosterDrv?.twhMemberId || drv.twhMemberId,
          userId: rosterDrv?.userId || drv.userId,
          name: resolvedDrvName,
        });
        const driverPhone = cleanAndDedupePhones(
          drv.phone || rosterDrv?.cellPhone || rosterDrv?.phone || rosterDrv?.homePhone || '',
        ).split(' / ')[0].trim();
        const drvIdKey = rosterDrv?.twhMemberId || rosterDrv?.memberId || drv.twhMemberId || drv.memberId || normalizeFullName(resolvedDrvName);
        const isSelfDriver = matchesMemberIdentity(selfRoster, rosterDrv || drv);
        const allRiders = [...(drv.toRiders || []), ...(drv.fromRiders || [])].filter(Boolean);
        for (const rItem of allRiders) {
          const rName = typeof rItem === 'string' ? rItem : (rItem?.originalName || rItem?.name || '');
          const riderRoster = resolveRosterMemberByIdentity(rosterSummary, rItem);
          const resolvedRName = riderRoster?.name || rName;
          const rCanonKey = getCanonicalPersonKey(resolvedRName);
          const matchesId = Boolean(
            (riderRoster?.twhMemberId && scoutIdsSet.has(riderRoster.twhMemberId))
            || (riderRoster?.memberId && scoutIdsSet.has(riderRoster.memberId))
            || (typeof rItem === 'object' && rItem?.twhMemberId && scoutIdsSet.has(rItem.twhMemberId))
            || (typeof rItem === 'object' && rItem?.memberId && scoutIdsSet.has(rItem.memberId)),
          );
          if (!matchesId && (!rCanonKey || !scoutCanonicalSet.has(rCanonKey))) continue;
          if (!signedUpFirstEvent) {
            signedUpFirstEvent = { ...ev, isDriving: false, isSignedUp: true, logistics: evLogistics };
          }
          const scoutRec = familyRecords.find((f) => matchesMemberIdentity(f, riderRoster || rItem));
          const rIdKey = scoutRec?.twhMemberId || scoutRec?.memberId || riderRoster?.twhMemberId || riderRoster?.memberId || normalizeFullName(scoutRec?.name || resolvedRName);
          for (const k of [rIdKey, scoutRec?.twhMemberId, scoutRec?.memberId, riderRoster?.twhMemberId, riderRoster?.memberId, rCanonKey, scoutRec?.name ? getCanonicalPersonKey(scoutRec.name) : '']) {
            if (k) assignedScoutKeys.add(String(k).toLowerCase());
          }
          if (isSelfDriver) continue;
          const hasVenmo = Boolean(drvProf.venmoShareConsent && drvProf.venmoHandle);
          const notifTypeKey = hasVenmo ? 'venmo' : 'ride_assignment';
          const rideRule = resolveNotificationRule(notifTypeKey, appSettings);
          const rideElig = evaluateNotificationEligibility({
            type: notifTypeKey,
            rule: rideRule,
            appSettings,
            eventStartDate: ev.start || null,
            eventEndDate: ev.end || ev.start || null,
            signupDeadlineDate: ev.signupDeadline || null,
            channel: 'inApp',
          });
          if (!rideElig.eligible) continue;
          const notifKey = hasVenmo ? `venmo:${evId}:${drvIdKey}:${rIdKey}` : `ride:${evId}:${drvIdKey}:${rIdKey}`;
          const legacyDrvKey = normalizeFullName(resolvedDrvName);
          const legacyRiderKey = normalizeFullName(scoutRec ? scoutRec.name : resolvedRName);
          const legacyNotifKey = (legacyDrvKey && legacyRiderKey)
            ? (hasVenmo ? `venmo:${evId}:${legacyDrvKey}:${legacyRiderKey}` : `ride:${evId}:${legacyDrvKey}:${legacyRiderKey}`)
            : '';
          if (dismissedMap[notifKey] || (legacyNotifKey && dismissedMap[legacyNotifKey])) continue;
          if (notifications.some((n) => n.id === notifKey)) continue;
          const drvDisplay = toDisplayName(resolvedDrvName);
          const scoutDisplay = scoutRec ? scoutRec.displayName : toDisplayName(resolvedRName);
          const cleanHandle = hasVenmo ? drvProf.venmoHandle.replace(/^@/, '') : '';
          const riderMatchRef = scoutRec || riderRoster || rItem;
          const legs = [];
          if ((drv.toRiders || []).some((x) => matchesMemberIdentity(x, riderMatchRef) || (rCanonKey && getCanonicalPersonKey(typeof x === 'string' ? x : (x?.originalName || x?.name || '')) === rCanonKey))) legs.push('TO');
          if ((drv.fromRiders || []).some((x) => matchesMemberIdentity(x, riderMatchRef) || (rCanonKey && getCanonicalPersonKey(typeof x === 'string' ? x : (x?.originalName || x?.name || '')) === rCanonKey))) legs.push('FROM');
          const detailParts = [];
          if (driverPhone) detailParts.push(`Phone: ${driverPhone}`);
          if (hasVenmo) {
            detailParts.push(`Driver Venmo for gas share: ${drvProf.venmoHandle}`);
            if (evLogistics.computedGasCost) {
              detailParts.push(`Est. round-trip vehicle gas ~$${evLogistics.computedGasCost.toFixed(2)}`);
            }
          }
          notifications.push({
            id: notifKey,
            tier: 2,
            dismissable: rideRule.inApp?.dismissable !== false,
            type: hasVenmo ? 'venmo' : 'ride',
            severity: 'info',
            category: hasVenmo ? 'Gas Share' : 'Carpool Ride',
            eventId: evId,
            eventTitle: ev.title,
            driverId: drvIdKey,
            driverName: drvDisplay,
            driverPhone,
            scoutId: rIdKey,
            scoutName: scoutDisplay,
            venmoHandle: hasVenmo ? drvProf.venmoHandle : '',
            venmoUrl: hasVenmo ? `https://venmo.com/u/${encodeURIComponent(cleanHandle)}` : '',
            estimatedGasCost: evLogistics.computedGasCost,
            title: `${scoutDisplay} is riding with ${drvDisplay} (${legs.join(' & ')}): ${ev.title}`,
            detail: detailParts.length ? `${detailParts.join(' • ')}.` : '',
          });
        }
      }

      // Prompt non-driving / unanswered attending scouts to specify Own Ride vs Needs Carpool
      const cachedForm = cachedEventForms.get(evId);
      const cachedPartObj = !cachedForm ? cache.participationByEventId.get(evId) : null;
      const cachedParticipation = cachedForm?.html
        ? await parseTwhEventFormParticipationMap(cachedForm.html)
        : (cachedPartObj?.map ? new Map(Object.entries(cachedPartObj.map)) : null);
      const formFetchedAt = cachedForm?.fetchedAt ?? (cachedPartObj?.fetchedAt ?? null);
      let hydratedCarpoolForEv = cachedCarpool;
      let hydrationAttemptedForEv = Boolean(cachedCarpool);
      for (const scoutRec of familyRecords.filter((f) => !f.isAdult)) {
        const sCanonical = scoutRec.twhMemberId || scoutRec.memberId || normalizeFullName(scoutRec.name);
        const sCanonKey = getCanonicalPersonKey(scoutRec.name);
        if (!sCanonical) continue;
        if (
          assignedScoutKeys.has(String(sCanonical).toLowerCase())
          || (scoutRec.twhMemberId && assignedScoutKeys.has(String(scoutRec.twhMemberId).toLowerCase()))
          || (scoutRec.memberId && assignedScoutKeys.has(String(scoutRec.memberId).toLowerCase()))
          || (sCanonKey && assignedScoutKeys.has(String(sCanonKey).toLowerCase()))
        ) {
          continue;
        }

        const famAttEntry = findFamilyAttendanceEntry(sidecarState?.familyAttendance, scoutRec);
        const famAttVal = ['Y', 'N', '?'].includes(famAttEntry?.attending) ? famAttEntry.attending : '';
        const famAttMs = famAttEntry?.updatedAt ? Date.parse(famAttEntry.updatedAt) : NaN;
        let formAttVal = '';
        if (cachedParticipation) {
          for (const idKey of [scoutRec.twhMemberId, scoutRec.memberId].filter(Boolean)) {
            if (cachedParticipation.has(idKey)) {
              formAttVal = cachedParticipation.get(idKey);
              break;
            }
          }
          if (!formAttVal && scoutRec.name) {
            for (const v of getNameVariations(scoutRec.name)) {
              if (cachedParticipation.has(v)) {
                formAttVal = cachedParticipation.get(v);
                break;
              }
            }
          }
        }
        const scoutRow = (hydratedCarpoolForEv?.scouts || []).find((cs) => matchesMemberIdentity(cs, scoutRec)) || null;
        let resolvedAtt = '';
        if (famAttVal && Number.isFinite(famAttMs) && (!Number.isFinite(formFetchedAt) || famAttMs > formFetchedAt)) {
          resolvedAtt = famAttVal;
        } else if (formAttVal) {
          resolvedAtt = formAttVal;
        } else if (scoutRow) {
          resolvedAtt = scoutRow.attending === 'N' ? 'N' : 'Y';
        } else {
          resolvedAtt = famAttVal || '?';
        }
        if (resolvedAtt !== 'Y') continue;

        const existingTravel = findScoutTravelEntry(sidecarState?.scoutTravel, scoutRec);
        if (existingTravel && (normalizeLegTravelPlan(existingTravel.toPlan) || normalizeLegTravelPlan(existingTravel.fromPlan))) {
          continue;
        }

        if (!hydratedCarpoolForEv && hasTwhConfig && !isTestEnvironment) {
          // Cold server cache: never block /api/home on TWH scraping. Warm in background and
          // suppress speculative travel_plan alerts until real carpool data is available.
          if (!hydrationAttemptedForEv && coldHydrateCount < 3) {
            hydrationAttemptedForEv = true;
            coldHydrateCount += 1;
            fetchEventCarpoolDetails({
              eventId: evId,
              forceRefresh: false,
              skipTraining: true,
              includeDetails: false,
              prefetchedEventState: sidecarState,
              prefetchedAppSettings: appSettings,
            }).catch(() => null);
          }
          continue;
        }

        const travelPlanRule = resolveNotificationRule('travel_plan', appSettings);
        const travelPlanElig = evaluateNotificationEligibility({
          type: 'travel_plan',
          rule: travelPlanRule,
          appSettings,
          eventStartDate: ev.start || null,
          eventEndDate: ev.end || ev.start || null,
          signupDeadlineDate: ev.signupDeadline || null,
          channel: 'inApp',
        });
        if (!travelPlanElig.eligible) continue;

        notifications.push({
          id: `travel-plan:${evId}:${sCanonical}`,
          tier: 2,
          dismissable: Boolean(travelPlanRule.inApp?.dismissable),
          type: 'travel_plan',
          severity: 'warning',
          category: 'Travel Plan',
          eventId: evId,
          eventTitle: ev.title,
          scoutMemberId: sCanonical,
          scoutName: scoutRec.displayName,
          title: `🎒 Travel plan needed for ${scoutRec.displayName} (${ev.title})`,
          detail: `Let coordinators know if ${scoutRec.displayName} needs carpool or has their own ride.`,
          actionLabel: 'Set travel plan',
          actionHref: `/carpool?id=${encodeURIComponent(evId)}&travelFor=${encodeURIComponent(sCanonical)}`,
        });
      }

      // Notify driver about pending seat requests awaiting confirmation
      const seatReqRule = resolveNotificationRule('seat_request', appSettings);
      const seatReqElig = evaluateNotificationEligibility({
        type: 'seat_request',
        rule: seatReqRule,
        appSettings,
        eventStartDate: ev.start || null,
        eventEndDate: ev.end || ev.start || null,
        signupDeadlineDate: ev.signupDeadline || null,
        channel: 'inApp',
      });
      const pendingDriverReqs = seatReqElig.eligible ? getPendingSeatRequestsForDriver(sidecarState?.seatRequests, selfRoster) : [];
      for (const reqItem of pendingDriverReqs) {
        const sDisp = toDisplayName(reqItem.scoutName) || 'Scout';
        const rDisp = reqItem.requestedByName || 'Parent';
        const legsText = (reqItem.legs || []).join(' & ') || 'TO & FROM';
        notifications.push({
          id: `seat-req:${evId}:${reqItem.id}`,
          tier: 2,
          dismissable: Boolean(seatReqRule.inApp?.dismissable),
          type: 'seat_request',
          severity: 'info',
          category: 'Seat Request',
          eventId: evId,
          eventTitle: ev.title,
          requestId: reqItem.id,
          title: `🔔 Seat request for ${sDisp} (${ev.title})`,
          detail: `${rDisp} requested ${legsText}${reqItem.note ? ` — "${reqItem.note}"` : ''}.`,
          actionLabel: 'Review in My Car',
          actionHref: `/driver?id=${encodeURIComponent(evId)}`,
        });
      }
    }

    let primaryEvent = drivingFirstEvent || signedUpFirstEvent || (carpoolEvents[0]
      ? {
        ...carpoolEvents[0],
        isDriving: false,
        isSignedUp: false,
        logistics: normalizeEventLogistics(stateByEventId.get(String(carpoolEvents[0].id))?.logistics || {}, appSettings.defaultGasCostPerMile),
      }
      : null);

    if (primaryEvent && stateByEventId.has(String(primaryEvent.id))) {
      const sc = findDriverSidecar(stateByEventId.get(String(primaryEvent.id)), selfRoster);
      if (sc) {
        const { myCar } = buildCanonicalMyCarSummary({
          myDriver: null,
          myAdult: null,
          mySidecar: sc,
          eventMeta: primaryEvent,
          nameMap: {},
          defaultDepartureLocation: appSettings.defaultDepartureLocation,
        });
        primaryEvent = { ...primaryEvent, myCar };
      }
    }

    if (!isTestEnvironment && primaryEvent?.id) {
      const canSeeComp = Boolean(req.user?.capabilities?.canCoordinate || req.user?.capabilities?.canAdmin);
      maybePrewarmNextCarpoolOuting(carpoolEvents, {
        canSeeGroupComp: canSeeComp,
        preferredEventId: primaryEvent.id,
      });
    }

    const pinnedFaqs = (faqs || []).filter((f) => f.pinned).slice(0, 4);

    return sendJsonWithEtag(req, res, {
      branding,
      member: familyRecords[0],
      canSelfEdit: isAdult,
      familyCompliance: familyRecords,
      notifications,
      primaryEvent,
      pinnedFaqs,
      eventsCount: carpoolEvents.length,
      allEventsCount: enrichedEvents.length,
      annualMedFormDeadline: appSettings.annualMedFormDeadline || '',
    }, { forceRefresh: req.query.forceRefresh === 'true' });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to load member home overview.' });
  }
});

app.post('/api/notifications/dismiss', requireUserAuth, async (req, res) => {
  try {
    const key = String(req.body?.key || '').trim();
    const summary = String(req.body?.summary || '').trim().slice(0, 240);
    if (!key) {
      return res.status(400).json({ error: 'Notification key is required.' });
    }
    if (!key.startsWith('venmo:') && !key.startsWith('ride:')) {
      return res.status(400).json({
        error: 'Sticky compliance alerts and announcements cannot be dismissed — compliance clears automatically once resolved in TroopWebHost.',
      });
    }

    if (!cache.rosterSummary) {
      await hydrateRosterFromStorage().catch(() => null);
    }
    const actorName = String(req.user?.name || req.user?.displayName || '').trim();
    const selfRoster = resolveRosterMemberByIdentity(cache.rosterSummary, {
      memberId: req.user?.memberId,
      twhMemberId: req.user?.twhMemberId,
      userId: req.user?.userId,
      name: actorName,
    });
    const nowIso = new Date().toISOString();
    const updated = await updateMemberProfileEntry({
      memberId: selfRoster?.memberId || req.user?.memberId || '',
      twhMemberId: selfRoster?.twhMemberId || req.user?.twhMemberId || '',
      userId: selfRoster?.userId || req.user?.userId || '',
      memberName: selfRoster?.name || actorName,
      patch: {
        dismissedNotifications: {
          [key]: {
            dismissedAt: nowIso,
            actorName: req.user?.displayName || actorName,
            actorUserId: req.user?.userId || null,
            summary,
          },
        },
      },
      actor: req.user,
    });

    storage.appendAuditEntry('member-profiles', {
      eventId: 'member-profiles',
      entryType: 'notification_dismiss',
      action: 'dismiss_notification',
      timestamp: nowIso,
      actor: {
        userId: req.user?.userId || null,
        displayName: req.user?.displayName || actorName,
        authMethod: req.user?.authMethod || 'session',
      },
      notificationKey: key,
      summary: `${req.user?.displayName || actorName} marked / dismissed Venmo prompt (${key})${summary ? `: ${summary}` : ''}`,
    }).catch(() => {});

    return res.json({
      ok: true,
      key,
      dismissedAt: nowIso,
      dismissedCount: Object.keys(updated.dismissedNotifications || {}).length,
    });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to dismiss notification.' });
  }
});

function resolveAuthorizedProfileTarget(user = {}, body = {}, rosterSummary = null) {
  const myName = String(user.name || user.displayName || '').trim();
  const isAdult = Boolean(user.isAdult);
  const selfRoster = resolveRosterMemberByIdentity(rosterSummary, {
    memberId: user.memberId,
    twhMemberId: user.twhMemberId,
    userId: user.userId,
    name: myName,
  });
  const selfCanonicalName = selfRoster?.name || myName;
  const selfTwhId = selfRoster?.twhMemberId || user.twhMemberId || '';
  const selfMemberId = selfRoster?.memberId || user.memberId || buildCanonicalMemberId({ userId: user.userId, name: selfCanonicalName });
  const selfUserId = selfRoster?.userId || user.userId || '';
  const selfNumericId = selfRoster?.twhNumericId || (selfTwhId.match(/^(?:adult|scout):(\d+)$/)?.[1] || '');

  const reqId = String(body?.targetMemberId || '').trim();
  const legacyName = String(body?.targetMemberName || '').trim();
  if (!reqId && legacyName) {
    return {
      authorized: false,
      statusCode: 400,
      error: 'targetMemberName is no longer supported; pass targetMemberId.',
    };
  }

  const reqIdLower = reqId.toLowerCase();
  const matchesSelfById = Boolean(reqId && (
    (selfTwhId && reqIdLower === selfTwhId.toLowerCase())
    || (selfMemberId && (reqId === selfMemberId || (isCanonicalMemberIdString(selfMemberId) && reqIdLower === selfMemberId.toLowerCase())))
    || (selfUserId && reqIdLower === `user:${selfUserId.toLowerCase()}`)
  ));
  if (!reqId || matchesSelfById) {
    return {
      authorized: true,
      isTargetSelf: true,
      targetIsAdult: isAdult,
      memberId: selfMemberId,
      twhMemberId: selfTwhId || null,
      twhNumericId: selfNumericId || null,
      userId: selfUserId || null,
      name: selfCanonicalName,
      displayName: selfRoster?.displayName || user.displayName || toDisplayName(selfCanonicalName),
    };
  }

  if (!isAdult) {
    return { authorized: false, statusCode: 403, error: 'Forbidden: You may only edit your own profile.' };
  }

  const linked = Array.isArray(user.relatedScouts) ? [...user.relatedScouts] : [];
  const crossRef = rosterSummary?.crossRef;
  if (crossRef?.adultToScouts && selfCanonicalName) {
    for (const v of getNameVariations(selfCanonicalName)) {
      const list = crossRef.adultToScouts.get(v);
      if (Array.isArray(list)) linked.push(...list);
    }
  }

  let matchedScout = null;
  for (const sc of linked) {
    if (!sc) continue;
    const scObj = typeof sc === 'string' ? { name: sc } : sc;
    const scRoster = resolveRosterMemberByIdentity(rosterSummary, {
      twhMemberId: scObj.twhMemberId,
      memberId: scObj.memberId,
      userId: scObj.userId,
      name: scObj.name || scObj.displayName || '',
    }) || scObj;
    const scTwhId = scRoster.twhMemberId || scObj.twhMemberId || '';
    const scMemberId = scRoster.memberId || scObj.memberId || buildCanonicalMemberId(scRoster);
    const scUserId = scRoster.userId || scObj.userId || '';
    const scName = scRoster.name || scObj.name || scObj.displayName || '';

    if (
      (scTwhId && reqIdLower === scTwhId.toLowerCase())
      || (scMemberId && (reqId === scMemberId || (isCanonicalMemberIdString(scMemberId) && reqIdLower === scMemberId.toLowerCase())))
      || (scUserId && reqIdLower === `user:${scUserId.toLowerCase()}`)
    ) {
      matchedScout = { scRoster, scTwhId, scMemberId, scUserId, scName };
      break;
    }
  }

  if (!matchedScout) {
    return { authorized: false, statusCode: 403, error: 'Forbidden: Target member is not your linked scout.' };
  }
  const scoutNumericId = matchedScout.scRoster?.twhNumericId || (matchedScout.scTwhId.match(/^scout:(\d+)$/)?.[1] || '');
  return {
    authorized: true,
    isTargetSelf: false,
    targetIsAdult: false,
    memberId: matchedScout.scMemberId,
    twhMemberId: matchedScout.scTwhId || null,
    twhNumericId: scoutNumericId || null,
    userId: matchedScout.scUserId || null,
    name: matchedScout.scName,
    displayName: matchedScout.scRoster?.displayName || toDisplayName(matchedScout.scName),
  };
}

// Lightweight household scouts endpoint (no TWH training/event scrapes — fast for Seat Belt Law page)
app.get('/api/me/scouts', requireUserAuth, async (req, res) => {
  try {
    if (!cache.rosterSummary) {
      await hydrateRosterFromStorage().catch(() => null);
    }
    const profilesDoc = await readMemberProfiles().catch(() => ({ members: {}, updatedAt: null }));
    const family = resolveAuthorizedFamilyMembers(req.user || {}, cache.rosterSummary);
    const scouts = family
      .filter((m) => !m.isAdult)
      .map((m) => {
        const mId = m.memberId || buildCanonicalMemberId(m) || null;
        const prof = getMemberProfileEntry(profilesDoc, {
          memberId: mId,
          twhMemberId: m.twhMemberId,
          userId: m.userId,
          name: m.name,
        });
        return {
          memberId: mId,
          twhMemberId: m.twhMemberId || null,
          name: m.name,
          displayName: m.displayName || toDisplayName(m.name),
          age: m.age || '',
          grade: m.grade || '',
          patrol: m.patrol || '',
          profile: {
            boosterStatus: prof.boosterStatus || '',
          },
        };
      });

    return res.json({
      canSelfEdit: Boolean(req.user?.isAdult),
      scouts,
    });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to load linked scouts.' });
  }
});

app.post('/api/me/profile', requireUserAuth, async (req, res) => {
  try {
    const user = req.user || {};
    const myName = String(user.name || user.displayName || '').trim();
    const isAdult = Boolean(user.isAdult);
    const body = (req.body && typeof req.body === 'object') ? req.body : {};

    if (!cache.rosterSummary) {
      await hydrateRosterFromStorage().catch(() => null);
    }
    const target = resolveAuthorizedProfileTarget(user, body, cache.rosterSummary);
    if (!target.authorized) {
      return res.status(target.statusCode || 403).json({ error: target.error });
    }
    const { isTargetSelf, targetIsAdult } = target;
    const resolvedTargetName = target.name;

    // Validate all inputs and permissions before performing ANY write
    const profilePatch = {};
    if (body.venmoShareConsent !== undefined) {
      if (!isTargetSelf || !isAdult) {
        return res.status(403).json({ error: 'Venmo reimbursement sharing applies only to adult driver profiles.' });
      }
      profilePatch.venmoShareConsent = Boolean(body.venmoShareConsent);
      profilePatch.venmoHandle = profilePatch.venmoShareConsent ? String(body.venmoHandle || '').trim() : '';
    } else if (body.venmoHandle !== undefined && isTargetSelf && isAdult) {
      profilePatch.venmoHandle = String(body.venmoHandle || '').trim();
    }
    if (body.boosterStatus !== undefined) {
      if (targetIsAdult) {
        return res.status(400).json({ error: 'CA AB 435 booster status applies to scout profiles.' });
      }
      profilePatch.boosterStatus = String(body.boosterStatus || '').trim();
    }

    const twhUpdates = (body.twhUpdates && typeof body.twhUpdates === 'object' && !Array.isArray(body.twhUpdates))
      ? body.twhUpdates
      : null;
    if (twhUpdates && Object.keys(twhUpdates).length > 0) {
      if (!isAdult) {
        return res.status(403).json({ error: 'Scouts cannot edit TroopWebHost records directly. Ask a parent/guardian.' });
      }
      if (twhUpdates.email !== undefined || twhUpdates.email2 !== undefined) {
        return res.status(400).json({
          error: 'Email addresses cannot be edited directly. Use "Request Email Change" to notify a coordinator.',
        });
      }
    }

    // Execute external TroopWebHost update FIRST so failed TWH writes never leave partial profile saves
    let twhResult = null;
    if (twhUpdates && Object.keys(twhUpdates).length > 0) {
      twhResult = await updateMemberProfileInTWH({
        memberName: resolvedTargetName,
        isAdult: targetIsAdult,
        twhNumericId: target.twhNumericId,
        twhMemberId: target.twhMemberId,
        updates: twhUpdates,
      });
    }

    let savedProfile = null;
    let profileChanged = false;
    if (Object.keys(profilePatch).length > 0) {
      const targetRef = {
        memberId: target.memberId,
        twhMemberId: target.twhMemberId,
        userId: target.userId,
        name: resolvedTargetName,
      };
      const profilesBefore = await readMemberProfiles().catch(() => ({ members: {} }));
      const prevKey = findMemberProfileKey(profilesBefore, targetRef);
      const prevUpdatedAt = prevKey ? profilesBefore.members[prevKey]?.updatedAt : null;
      savedProfile = await updateMemberProfileEntry({
        memberId: target.memberId,
        twhMemberId: target.twhMemberId,
        userId: target.userId,
        memberName: resolvedTargetName,
        patch: profilePatch,
        actor: user,
      });
      profileChanged = !prevKey || Boolean(savedProfile?.updatedAt && savedProfile.updatedAt !== prevUpdatedAt);
    }

    if ((twhResult && twhResult.changedFields?.length > 0) || profileChanged) {
      if (twhResult && twhResult.changedFields?.length > 0) {
        cache.carpoolByEventId.clear();
      } else if (savedProfile) {
        for (const entry of cache.carpoolByEventId.values()) {
          const data = entry?.data;
          if (!data) continue;
          if (Array.isArray(data.drivers)) {
            for (const d of data.drivers) {
              if (matchesMemberIdentity(d, target)) {
                d.venmoShareConsent = savedProfile.venmoShareConsent;
                d.venmoHandle = savedProfile.venmoShareConsent ? savedProfile.venmoHandle : '';
              }
            }
          }
          if (Array.isArray(data.scouts)) {
            for (const s of data.scouts) {
              if (matchesMemberIdentity(s, target)) {
                s.boosterStatus = savedProfile.boosterStatus || '';
              }
            }
          }
        }
      }
      const actorDisplay = user.displayName || myName;
      const details = [];
      if (twhResult?.changedFields?.length) details.push(`TWH fields: ${twhResult.changedFields.join(', ')}`);
      if (profileChanged && profilePatch.venmoShareConsent !== undefined) details.push(`Venmo consent: ${profilePatch.venmoShareConsent ? 'opted in' : 'opted out'}`);
      if (profileChanged && profilePatch.boosterStatus !== undefined) details.push(`Booster: ${profilePatch.boosterStatus || 'unset'}`);
      storage.appendAuditEntry('member-profiles', {
        eventId: 'member-profiles',
        entryType: 'profile',
        action: 'member_profile_update',
        timestamp: new Date().toISOString(),
        actor: {
          userId: user.userId || null,
          displayName: actorDisplay,
          authMethod: user.authMethod || 'session',
        },
        targetMember: resolvedTargetName,
        targetMemberId: target.twhMemberId || target.memberId || null,
        changedFields: twhResult?.changedFields || [],
        summary: `${actorDisplay} updated profile for ${toDisplayName(resolvedTargetName)} (${details.join('; ') || 'updated'})`,
      }).catch(() => {});
    }

    return res.json({
      ok: true,
      targetMember: resolvedTargetName,
      targetMemberId: target.twhMemberId || target.memberId || null,
      profile: savedProfile,
      twh: twhResult,
    });
  } catch (error) {
    const status = Number.isInteger(error?.statusCode)
      ? error.statusCode
      : (/Email addresses cannot/i.test(error.message || '') ? 400 : 500);
    return res.status(status).json({ error: error.message || 'Failed to update profile.' });
  }
});

app.post('/api/me/profile/warmup', requireUserAuth, async (req, res) => {
  try {
    const user = req.user || {};
    if (!user.isAdult) {
      return res.json({ ok: true, skipped: true, reason: 'not_adult' });
    }
    if (!cache.rosterSummary) {
      await hydrateRosterFromStorage().catch(() => null);
    }
    const target = resolveAuthorizedProfileTarget(user, req.body || {}, cache.rosterSummary);
    if (!target.authorized) {
      return res.status(target.statusCode || 403).json({ error: target.error });
    }

    try {
      getTroopWebHostConfig();
    } catch {
      return res.json({ ok: true, skipped: true, reason: 'twh_unconfigured' });
    }

    const result = await warmMemberProfileEditForm({
      memberName: target.name,
      isAdult: target.targetIsAdult,
      twhNumericId: target.twhNumericId,
    });
    return res.json({ ok: true, ...result });
  } catch (error) {
    console.warn('[Profile Warmup] Non-fatal warmup warning:', error?.message || error);
    return res.json({ ok: false, warmed: false, error: error?.message || 'Warmup failed' });
  }
});

app.post('/api/me/email-change-request', requireUserAuth, async (req, res) => {
  try {
    const user = req.user || {};
    const myName = String(user.name || user.displayName || '').trim();
    const requestedEmail = String(req.body?.requestedEmail || '').trim().toLowerCase();
    const reason = String(req.body?.reason || '').trim().slice(0, 400);

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(requestedEmail)) {
      return res.status(400).json({ error: 'A valid new email address is required.' });
    }

    if (!cache.rosterSummary) {
      await hydrateRosterFromStorage().catch(() => null);
    }
    const target = resolveAuthorizedProfileTarget(user, req.body || {}, cache.rosterSummary);
    if (!target.authorized) {
      return res.status(target.statusCode || 403).json({
        error: target.statusCode === 400 ? target.error : 'Forbidden: Target member must be yourself or your linked scout.',
      });
    }
    const targetMemberName = target.name || myName;
    const targetMemberId = target.twhMemberId || target.memberId || null;

    const appSettings = await getAppSettings().catch(() => DEFAULT_APP_SETTINGS);
    const branding = getAppBranding(appSettings);
    const status = notifier.getStatus(appSettings.coordinatorNotifyEmails);
    const recipients = status.coordinatorRecipients?.length ? status.coordinatorRecipients : parseEmailList(process.env.NOTIFY_COORDINATOR_EMAILS || '');
    const ownerEmail = appSettings.notifyOwnerOnAdminEmails ? getOwnerEmail() : '';
    const allRecips = Array.from(new Set([...recipients, ...(ownerEmail ? [ownerEmail] : [])]));

    const actorDisplay = user.displayName || myName;
    const targetDisplay = toDisplayName(targetMemberName);
    const nowIso = new Date().toISOString();

    let sendRes = { delivered: false, provider: 'in-app' };
    if (allRecips.length > 0) {
      sendRes = await notifier.sendEmail({
        to: allRecips,
        subject: `[${branding.displayName}] Email Change Request: ${targetDisplay}`,
        text: [
          `${actorDisplay} requested an email address update in TroopWebHost for ${targetDisplay}.`,
          '',
          `Requested New Email: ${requestedEmail}`,
          reason ? `Notes: ${reason}` : '',
          '',
          `Submitted at ${nowIso}`,
        ].filter(Boolean).join('\n'),
        html: `
          <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0f172a;line-height:1.5;">
            <h2 style="margin:0 0 10px;color:#1e3a8a;">✉️ Email Change Request</h2>
            <p><strong>${escapeHtml(actorDisplay)}</strong> requested a TroopWebHost email update for <strong>${escapeHtml(targetDisplay)}</strong>.</p>
            <p><strong>Requested Email:</strong> <code>${escapeHtml(requestedEmail)}</code></p>
            ${reason ? `<p><strong>Notes:</strong> ${escapeHtml(reason)}</p>` : ''}
          </div>
        `.trim(),
        threadKey: 'general',
        threadTopic: `${branding.displayName} Admin Requests`,
      });
    }

    await storage.appendAuditEntry('member-profiles', {
      eventId: 'member-profiles',
      entryType: 'email_change_request',
      action: 'email_change_request',
      timestamp: nowIso,
      actor: {
        userId: user.userId || null,
        displayName: actorDisplay,
        authMethod: user.authMethod || 'session',
      },
      targetMember: targetMemberName,
      targetMemberId,
      requestedEmail,
      reason,
      emailDelivered: Boolean(sendRes?.delivered),
      summary: `${actorDisplay} requested email change for ${targetDisplay} -> ${requestedEmail}`,
    });

    return res.json({
      ok: true,
      emailDelivered: Boolean(sendRes?.delivered),
      targetMember: targetDisplay,
      targetMemberId,
      requestedEmail,
    });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to submit email change request.' });
  }
});

app.get('/api/faqs', async (req, res) => {
  try {
    const token = extractSessionToken(req);
    const payload = token ? verifySignedToken(token) : null;
    const authenticated = Boolean(payload);
    const allFaqs = await readFaqs();
    const visibleFaqs = authenticated ? allFaqs : allFaqs.filter((f) => !f.membersOnly);
    const hasPrivateFaqs = !authenticated && allFaqs.some((f) => Boolean(f.membersOnly));
    const categories = Array.from(new Set(visibleFaqs.map((f) => f.category || 'General')));
    res.setHeader('Vary', 'Cookie');
    res.setHeader('Cache-Control', 'private, no-cache');
    return res.json({ faqs: visibleFaqs, categories, authenticated, hasPrivateFaqs });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to load FAQs.' });
  }
});

app.post('/api/faqs', requireCoordinatorAuth, async (req, res) => {
  try {
    const action = String(req.body?.action || 'upsert').toLowerCase();
    if (action === 'reset') {
      return res.status(400).json({ error: 'Restoring default FAQs is no longer supported.' });
    }
    if (!['upsert', 'delete', 'reorder'].includes(action)) {
      return res.status(400).json({ error: 'Unsupported FAQ action.' });
    }
    const current = await readFaqs();
    const nowIso = new Date().toISOString();
    const actor = req.user || {};
    const actorMeta = {
      userId: actor.userId || null,
      displayName: actor.displayName || actor.name || 'Coordinator',
    };
    let nextList = [...current];
    let summaryMsg = '';

    if (action === 'delete') {
      const slug = sanitizeFaqSlug(req.body?.slug || '');
      nextList = current.filter((f) => f.slug !== slug);
      summaryMsg = `${actorMeta.displayName} deleted FAQ "${slug}"`;
    } else if (action === 'reorder') {
      const order = Array.isArray(req.body?.order) ? req.body.order.map(String) : [];
      const bySlug = new Map(current.map((f) => [f.slug, f]));
      const reordered = [];
      for (const s of order) {
        if (bySlug.has(s)) {
          reordered.push(bySlug.get(s));
          bySlug.delete(s);
        }
      }
      for (const rest of bySlug.values()) reordered.push(rest);
      nextList = reordered;
      summaryMsg = `${actorMeta.displayName} reordered FAQs`;
    } else {
      const incoming = req.body?.faq || req.body || {};
      const title = String(incoming.title || '').trim();
      const bodyText = String(incoming.body || '').trim();
      if (!title || !bodyText) {
        return res.status(400).json({ error: 'FAQ title and body are required.' });
      }
      const slug = sanitizeFaqSlug(incoming.slug || '', title);
      const originalSlug = incoming.originalSlug ? sanitizeFaqSlug(incoming.originalSlug) : slug;
      const item = {
        slug,
        title: title.slice(0, 180),
        body: bodyText.slice(0, 4000),
        category: String(incoming.category || 'General').trim().slice(0, 60) || 'General',
        audience: ['All', 'Parents', 'Adults', 'Scouts'].includes(incoming.audience) ? incoming.audience : 'All',
        pinned: Boolean(incoming.pinned),
        membersOnly: Boolean(incoming.membersOnly),
        updatedAt: nowIso,
        updatedBy: actorMeta,
      };
      const idx = nextList.findIndex((f) => f.slug === originalSlug || f.slug === slug);
      if (idx >= 0) {
        nextList[idx] = item;
        summaryMsg = `${actorMeta.displayName} updated FAQ "${item.title}" (#${item.slug})`;
      } else {
        nextList.push(item);
        summaryMsg = `${actorMeta.displayName} added FAQ "${item.title}" (#${item.slug})`;
      }
    }

    const saved = await saveFaqs(nextList, actor);
    const categories = Array.from(new Set(saved.map((f) => f.category || 'General')));
    storage.appendAuditEntry('event-settings', {
      eventId: 'faqs',
      entryType: 'setting',
      action: `faq_${action}`,
      timestamp: nowIso,
      actor: actorMeta,
      summary: summaryMsg,
    }).catch(() => {});

    return res.json({ ok: true, faqs: saved, categories });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to update FAQs.' });
  }
});

app.post('/api/events/:id/pin', requireAdminAuth, async (req, res) => {
  const eventId = String(req.params.id || '').trim();
  if (!eventId || !/^\d+$/.test(eventId)) {
    return res.status(400).json({ error: 'Valid numeric event ID is required.' });
  }
  const pinned = Boolean(req.body?.pinned);
  const customTitle = String(req.body?.title || '').trim().slice(0, 140);

  try {
    const nowIso = new Date().toISOString();
    const actor = {
      userId: req.user?.userId || null,
      displayName: req.user?.displayName || req.user?.name || 'Site Admin',
      authMethod: req.user?.authMethod || 'session',
    };
    const cachedEv = (Array.isArray(cache.events) ? cache.events : []).find((e) => String(e.id) === eventId);
    let nextTitle = '';
    let updatedSettings = {};
    await storage.updateJson(
      EVENT_SETTINGS_PATH,
      (latest) => {
        const settings = (latest && typeof latest === 'object' && !Array.isArray(latest)) ? { ...latest } : {};
        const prev = settings[eventId] || {};
        nextTitle = customTitle || prev.pinnedTitle || cachedEv?.title || '';
        if (!pinned && typeof prev.carpoolEnabled !== 'boolean') {
          delete settings[eventId];
        } else {
          settings[eventId] = {
            ...prev,
            pinned,
            pinnedTitle: pinned ? nextTitle : '',
            pinnedAt: pinned ? nowIso : null,
            pinnedBy: pinned ? actor : null,
            updatedAt: nowIso,
            updatedBy: actor,
          };
        }
        updatedSettings = settings;
        return settings;
      },
      `events: ${pinned ? 'pin' : 'unpin'} event ${eventId} by ${actor.displayName}`,
    );
    const settings = updatedSettings;

    storage.appendAuditEntry('event-settings', {
      eventId,
      entryType: 'setting',
      action: 'event_pin_toggle',
      timestamp: nowIso,
      actor,
      pinned,
      summary: `${actor.displayName} ${pinned ? 'pinned' : 'unpinned'} event #${eventId}${nextTitle ? ` (${nextTitle})` : ''}`,
    }).catch(() => {});

    const upcomingById = new Map((Array.isArray(cache.events) ? cache.events : []).map((ev) => [String(ev.id), ev]));
    const pinnedEvents = Object.entries(settings)
      .filter(([, val]) => Boolean(val?.pinned))
      .map(([id, val]) => ({
        eventId: id,
        title: val.pinnedTitle || upcomingById.get(id)?.title || `Event #${id}`,
        start: upcomingById.get(id)?.start || '',
        pinnedAt: val.pinnedAt || val.updatedAt || null,
      }));

    return res.json({ ok: true, eventId, pinned, pinnedTitle: pinned ? nextTitle : '', pinnedEvents });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to update pinned event status.' });
  }
});

app.post('/api/events/:id/logistics', requireCoordinatorAuth, async (req, res) => {
  const eventId = String(req.params.id || '').trim();
  if (!eventId || !/^\d+$/.test(eventId)) {
    return res.status(400).json({ error: 'Valid numeric event ID is required.' });
  }
  try {
    const [appSettings, prevState] = await Promise.all([
      getAppSettings().catch(() => DEFAULT_APP_SETTINGS),
      storage.getEventState(eventId).catch(() => ({ eventId, drivers: {} })),
    ]);
    const nowIso = new Date().toISOString();
    const actor = {
      userId: req.user?.userId || null,
      displayName: req.user?.displayName || req.user?.name || 'Coordinator',
      authMethod: req.user?.authMethod || 'session',
    };

    const nextLogistics = normalizeEventLogistics(
      {
        ...(req.body || {}),
        updatedAt: nowIso,
        updatedBy: actor,
      },
      appSettings.defaultGasCostPerMile,
    );

    const nextState = {
      ...(prevState || { eventId, drivers: {} }),
      eventId,
      logistics: nextLogistics,
      updatedAt: nowIso,
    };
    await storage.saveEventState(eventId, nextState);
    invalidateEventCarpoolCache(eventId);

    const parts = [];
    if (nextLogistics.expectedMiles !== null) parts.push(`${nextLogistics.expectedMiles} mi`);
    if (nextLogistics.computedGasCost !== null) parts.push(`~$${nextLogistics.computedGasCost.toFixed(2)} gas`);
    if (nextLogistics.gearRequirements.length) parts.push(`Gear: ${nextLogistics.gearRequirements.join(', ')}`);
    if (nextLogistics.driverDeadline) parts.push(`Driver deadline: ${nextLogistics.driverDeadline}`);
    if (nextLogistics.minExtraSeats !== null) parts.push(`Min extra seats: ${nextLogistics.minExtraSeats}`);

    storage.appendAuditEntry(eventId, {
      eventId,
      entryType: 'logistics',
      action: 'event_logistics_update',
      timestamp: nowIso,
      actor,
      logistics: nextLogistics,
      summary: `${actor.displayName} updated event #${eventId} logistics (${parts.join(' • ') || 'cleared'})`,
    }).catch(() => {});

    // Best-effort logistics_change notification to event drivers & coordinators when meaningful fields change
    try {
      const prevLog = prevState?.logistics || {};
      const changedFields = [];
      if (String(prevLog.expectedMiles ?? '') !== String(nextLogistics.expectedMiles ?? '')) changedFields.push('mileage');
      if (JSON.stringify(prevLog.gearRequirements || []) !== JSON.stringify(nextLogistics.gearRequirements || [])) changedFields.push('gear');
      if (String(prevLog.driverDeadline || '') !== String(nextLogistics.driverDeadline || '')) changedFields.push('driver deadline');
      if (String(prevLog.minExtraSeats ?? '') !== String(nextLogistics.minExtraSeats ?? '')) changedFields.push('seat target');
      if (String(prevLog.notes || '').trim() !== String(nextLogistics.notes || '').trim()) changedFields.push('notes');
      if (changedFields.length > 0) {
        const evMetaLog = Array.isArray(cache.events) ? cache.events.find((e) => String(e.id) === String(eventId)) : null;
        const evTitleLog = evMetaLog?.title || `Event #${eventId}`;
        const recipients = new Map();
        for (const em of String(appSettings.coordinatorNotifyEmails || '').split(/[,;\s]+/).map((s) => s.trim()).filter((s) => s.includes('@'))) {
          recipients.set(em.toLowerCase(), { email: em, isCoordinatorOrAdmin: true, displayName: 'Coordinator' });
        }
        const summaryObj = cache.rosterSummary;
        for (const dSide of Object.values(nextState.drivers || {})) {
          if (!dSide || /not\s*driving/i.test(dSide.drivingToFrom || '')) continue;
          const rRec = resolveRosterMemberByIdentity(summaryObj, { memberId: dSide.driverId, twhMemberId: dSide.twhMemberId, userId: dSide.userId, name: dSide.driverName });
          const rEmail = String(rRec?.email || '').trim();
          const rKey = (rRec?.memberId || rEmail || dSide.driverId || '').toLowerCase();
          if (rKey && !recipients.has(rKey)) {
            recipients.set(rKey, {
              memberId: rRec?.memberId || dSide.driverId || '',
              twhMemberId: rRec?.twhMemberId || dSide.twhMemberId || '',
              userId: rRec?.userId || dSide.userId || '',
              name: rRec?.name || dSide.driverName || '',
              displayName: rRec?.displayName || toDisplayName(dSide.driverName || ''),
              email: rEmail,
            });
          }
        }
        for (const recip of recipients.values()) {
          dispatchNotification({
            type: 'logistics_change',
            eventId,
            eventStartDate: evMetaLog?.start || null,
            recipient: recip,
            title: `Logistics Updated: ${evTitleLog}`,
            body: `${actor.displayName} updated ${changedFields.join(', ')}${parts.length ? ` (${parts.join(' • ')})` : ''}.`,
            url: `/carpool?id=${encodeURIComponent(eventId)}`,
            tag: `logistics:${eventId}`,
            req,
          }).catch(() => {});
        }
      }
    } catch {}

    return res.json({ ok: true, eventId, logistics: nextLogistics });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to save event logistics.' });
  }
});

app.get('/api/events/:id/audit', requireCoordinatorAuth, async (req, res) => {
  const eventId = req.params.id;
  if (!eventId || !/^\d+$/.test(eventId)) {
    return res.status(400).json({ error: 'Valid numeric event ID is required.' });
  }
  try {
    const rawEntries = await storage.getAuditEntries(eventId);
    const fullTimeline = enrichEventAuditTimeline(rawEntries);
    const effectiveEntries = fullTimeline.filter((e) => !e.isUnchanged);
    const latestEffective = effectiveEntries.length > 0 ? effectiveEntries[effectiveEntries.length - 1] : null;
    const lastEdit = latestEffective
      ? {
          timestamp: latestEffective.timestamp || null,
          summary: latestEffective.summary || '',
          actorLabel: latestEffective.actorLabel || '',
          where: latestEffective.where || '',
          sourceBucket: latestEffective.sourceBucket || 'app',
          entryType: latestEffective.entryType || 'change',
          effectiveReason: latestEffective.effectiveReason || null,
        }
      : null;

    let filtered = fullTimeline;
    if (req.query.entryType) {
      const t = String(req.query.entryType).trim();
      filtered = filtered.filter((e) => e.entryType === t);
    }
    if (req.query.driverName) {
      const targetKey = normalizeAuditDriverKey(req.query.driverName);
      filtered = filtered.filter((e) => {
        if (e.driver?.name && normalizeAuditDriverKey(e.driver.name) === targetKey) return true;
        if (Array.isArray(e.diff?.details) && e.diff.details.some((d) => d.driverKey === targetKey)) return true;
        return false;
      });
    }
    if (req.query.actorUserId) {
      const uid = String(req.query.actorUserId).trim().toLowerCase();
      filtered = filtered.filter((e) => String(e.actor?.userId || '').trim().toLowerCase() === uid);
    }
    if (req.query.limit) {
      const lim = parseInt(req.query.limit, 10);
      if (Number.isFinite(lim) && lim > 0 && filtered.length > lim) {
        filtered = filtered.slice(-lim);
      }
    }

    return res.json({
      eventId,
      auditFile: storage.getAuditPath(eventId),
      count: filtered.length,
      totalCount: fullTimeline.length,
      effectiveChangeCount: effectiveEntries.length,
      unchangedCount: fullTimeline.length - effectiveEntries.length,
      lastEdit,
      entries: filtered,
    });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to read event audit log.' });
  }
});

app.post('/api/events/:id/warmup', requireCoordinatorAuth, async (req, res) => {
  const eventId = req.params.id;
  if (!eventId || !/^\d+$/.test(eventId)) {
    return res.status(400).json({ error: 'Valid numeric event ID is required.' });
  }

  try {
    getTroopWebHostConfig();
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }

  try {
    const force = Boolean(req.query.force === 'true' || req.body?.force);
    const { form, fromCache, ageMs } = await getWarmedEventForm(eventId, force);
    return res.json({
      success: true,
      eventId,
      fromCache,
      ageMs,
      cachedAt: form.fetchedAt,
    });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to warm up event form.' });
  }
});

app.get('/api/events/:id/twh-status', requireUserAuth, async (req, res) => {
  const eventId = req.params.id;
  if (!eventId || !/^\d+$/.test(eventId)) {
    return res.status(400).json({ error: 'Valid numeric event ID is required.' });
  }

  try {
    getTroopWebHostConfig();
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }

  try {
    // Refresh only the 3 fast live event CSVs (skip HTML/Docs/Location scrapes, and skip Training 46029 when cold).
    // When Training is already warm in RAM, keep hasTraining:true so a follow-up GET /carpool reuses the 3 CSVs with 0ms hit.
    const hasFreshTraining = cache.adultTrainingMap instanceof Map
      && cache.adultTrainingMap.size > 0
      && (Date.now() - cache.adultTrainingTimestamp < cache.adultTrainingTtlMs);
    const carpool = await fetchEventCarpoolDetails({
      eventId,
      forceRefresh: true,
      skipTraining: !hasFreshTraining,
      includeDetails: false,
    });
    const signature = (carpool.drivers || [])
      .map((d) => `${d.name}:${d.seats}:${d.drivingToFrom}:${d.comment}`)
      .join('|');

    return res.json({
      eventId,
      driverCount: carpool.drivers?.length || 0,
      scoutCount: carpool.scouts?.length || 0,
      totalSeatsOffered: carpool.stats?.totalSeatsOffered || 0,
      signature,
      timestamp: Date.now(),
    });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to fetch event status.' });
  }
});

// Friendly redirect routes
app.get('/carpool/:id', (req, res) => {
  const eventId = req.params.id;
  if (!eventId || !/^\d+$/.test(eventId)) {
    return res.status(400).send('Invalid event ID');
  }
  return res.redirect(`/carpool?id=${encodeURIComponent(eventId)}`);
});

app.get('/coordinator/:id', (req, res) => {
  const eventId = req.params.id;
  if (!eventId || !/^\d+$/.test(eventId)) {
    return res.status(400).send('Invalid event ID');
  }
  return res.redirect(`/coordinator?id=${encodeURIComponent(eventId)}`);
});

app.get('/coordinator-mobile/:id', (req, res) => {
  const eventId = req.params.id;
  if (!eventId || !/^\d+$/.test(eventId)) {
    return res.status(400).send('Invalid event ID');
  }
  return res.redirect(`/coordinator-mobile?id=${encodeURIComponent(eventId)}`);
});

// ============================================================
// PWA Web Push (VAPID), Unsubscribe/Resubscribe, Compliance Footer,
// Notification Audit Log & Unified Policy-Driven Dispatcher
// ============================================================
const {
  readDispatchLedger,
  writeDispatchLedger,
  createUnsubscribeToken,
  verifyUnsubscribeToken,
  buildUnsubscribeHeadersAndFooter,
  appendNotificationAudit,
  readPushSubscriptions,
  writePushSubscriptions,
  getOrCreateVapidKeys,
  sendWebPushToUser,
  queueDigestItem,
  applyDevEmailGuard,
  isRecipientInRolloutScope,
  notifyRiderAssignmentDiff,
  buildUnifiedDigestEmail,
  runNotificationSweep,
  buildNotificationPreviewData,
  dispatchNotification,
} = createNotificationEngine({
  storage,
  secretsVault,
  notifier,
  cache,
  isTestEnvironment,
  getAppSettings,
  getCachedAppSettings: () => cachedAppSettings,
  getActiveSessionSecret,
  readMemberProfiles,
  getMemberProfileEntry,
  getRosterData,
  fetchUpcomingEvents,
});

// Public 1-click Unsubscribe (GET link / RFC 8058 POST) & immediate Undo
app.get('/api/notifications/unsubscribe', async (req, res) => {
  const token = String(req.query.token || '').trim();
  const payload = verifyUnsubscribeToken(token);
  if (!payload) {
    return res.status(400).json({ error: 'Invalid or corrupted unsubscribe link.' });
  }
  const targetId = payload.memberId || payload.email;
  await updateMemberProfileEntry({
    memberId: targetId,
    memberName: payload.displayName || '',
    patch: {
      notificationPrefs: {
        emailOptOut: true,
        emailUnsubscribedAt: new Date().toISOString(),
        emailUnsubscribedReason: '1-click email link',
        email: payload.email || null,
      },
    },
    actor: { displayName: payload.displayName || payload.email || targetId },
  });
  await appendNotificationAudit({
    action: 'email_unsubscribe',
    source: 'email_link',
    target: { memberId: payload.memberId || null, email: payload.email || null, displayName: payload.displayName || null },
    summary: `${payload.displayName || payload.email || targetId} unsubscribed from non-security emails via email link`,
  });
  return res.json({ ok: true, emailOptOut: true, displayName: payload.displayName || '', email: payload.email || '' });
});

app.post('/api/notifications/unsubscribe', async (req, res) => {
  const token = String(req.body?.token || req.query.token || '').trim();
  const action = String(req.body?.action || 'unsubscribe').toLowerCase() === 'resubscribe' ? 'resubscribe' : 'unsubscribe';
  const payload = verifyUnsubscribeToken(token);
  if (!payload) {
    return res.status(400).json({ error: 'Invalid or corrupted unsubscribe token.' });
  }
  const targetId = payload.memberId || payload.email;
  const optOut = action !== 'resubscribe';
  await updateMemberProfileEntry({
    memberId: targetId,
    memberName: payload.displayName || '',
    patch: {
      notificationPrefs: {
        emailOptOut: optOut,
        emailUnsubscribedAt: optOut ? new Date().toISOString() : null,
        emailUnsubscribedReason: optOut ? '1-click unsubscribe (POST)' : null,
        email: payload.email || null,
      },
    },
    actor: { displayName: payload.displayName || payload.email || targetId },
  });
  await appendNotificationAudit({
    action: optOut ? 'email_unsubscribe' : 'email_resubscribe_undo',
    source: optOut ? 'rfc8058_one_click' : 'undo_button',
    target: { memberId: payload.memberId || null, email: payload.email || null, displayName: payload.displayName || null },
    summary: optOut
      ? `${payload.displayName || payload.email || targetId} unsubscribed (one-click)`
      : `${payload.displayName || payload.email || targetId} resubscribed via Undo`,
  });
  return res.json({ ok: true, emailOptOut: optOut });
});

// Self-service notification preferences
app.get('/api/notifications/preferences', requireUserAuth, async (req, res) => {
  try {
    const user = req.user || {};
    const [profilesDoc, subDoc, appSettings] = await Promise.all([
      readMemberProfiles().catch(() => ({ members: {} })),
      readPushSubscriptions(),
      getAppSettings().catch(() => DEFAULT_APP_SETTINGS),
    ]);
    const memberKey = user.twhMemberId || user.memberId || user.userId || user.name;
    const profile = getMemberProfileEntry(profilesDoc, {
      memberId: user.memberId || memberKey,
      twhMemberId: user.twhMemberId,
      userId: user.userId,
      name: user.name,
    });
    const np = profile?.notificationPrefs || {};
    const devices = subDoc.items
      .filter((s) => (user.userId && String(s.userId || '').toLowerCase() === String(user.userId).toLowerCase()) || (memberKey && String(s.memberId || '') === String(memberKey)))
      .map((s) => ({ id: s.id, deviceLabel: s.deviceLabel || 'Browser', createdAt: s.createdAt, lastSeenAt: s.lastSeenAt }));
    return res.json({
      emailOptOut: Boolean(np.emailOptOut),
      emailUnsubscribedAt: np.emailUnsubscribedAt || null,
      emailUnsubscribedReason: np.emailUnsubscribedReason || null,
      smsConsent: np.smsConsent || { optedIn: false, optedInAt: null, source: null },
      devices,
      policy: {
        promptCooldownDays: appSettings.notifPromptCooldownDays,
        nearTermDays: appSettings.notifNearTermDays,
        digestCadence: appSettings.notifDigestCadence,
        adoptionPreset: appSettings.notifAdoptionPreset,
      },
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Failed to load notification preferences.' });
  }
});

app.post('/api/notifications/preferences', requireUserAuth, async (req, res) => {
  try {
    const user = req.user || {};
    const memberKey = user.twhMemberId || user.memberId || user.userId || user.name;
    const emailOptOut = Boolean(req.body?.emailOptOut);
    await updateMemberProfileEntry({
      memberId: memberKey,
      twhMemberId: user.twhMemberId,
      userId: user.userId,
      memberName: user.name,
      patch: {
        notificationPrefs: {
          emailOptOut,
          emailUnsubscribedAt: emailOptOut ? new Date().toISOString() : null,
          emailUnsubscribedReason: emailOptOut ? 'self-service toggle' : null,
        },
      },
      actor: { userId: user.userId || null, displayName: user.displayName || user.name || 'Member' },
    });
    await appendNotificationAudit({
      action: emailOptOut ? 'email_unsubscribe' : 'email_resubscribe',
      source: 'self_service',
      actor: { userId: user.userId || null, displayName: user.displayName || user.name || 'Member' },
      target: { memberId: memberKey || null, displayName: user.displayName || user.name || null },
      summary: `${user.displayName || user.name || memberKey} ${emailOptOut ? 'opted out of' : 'opted back into'} non-security emails`,
    });
    return res.json({ ok: true, emailOptOut });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Failed to save notification preferences.' });
  }
});

// VAPID Web Push endpoints
app.get('/api/notifications/vapid-public-key', requireUserAuth, async (_req, res) => {
  try {
    const keys = await getOrCreateVapidKeys();
    return res.json({ publicKey: keys.publicKey });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Failed to load VAPID public key.' });
  }
});

app.post('/api/notifications/push-subscription', requireUserAuth, async (req, res) => {
  try {
    const user = req.user || {};
    const sub = req.body?.subscription || req.body;
    if (!sub || !sub.endpoint || !sub.keys?.p256dh || !sub.keys?.auth) {
      return res.status(400).json({ error: 'Valid push subscription object is required.' });
    }
    const id = hashPushEndpoint(sub.endpoint);
    const nowIso = new Date().toISOString();
    const deviceLabel = String(req.body?.deviceLabel || req.headers['user-agent'] || 'Browser').slice(0, 80);
    let deviceCount = 0;
    await storage.updateJson(
      PUSH_SUBSCRIPTIONS_PATH,
      (latest) => {
        const items = Array.isArray(latest?.items) ? latest.items : [];
        const filtered = items.filter((x) => x.id !== id);
        filtered.push({
          id,
          userId: user.userId || null,
          memberId: user.twhMemberId || user.memberId || user.userId || null,
          endpoint: sub.endpoint,
          keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth },
          deviceLabel,
          createdAt: nowIso,
          lastSeenAt: nowIso,
        });
        deviceCount = filtered.filter((x) => x.userId === (user.userId || null)).length;
        return { items: filtered, updatedAt: nowIso };
      },
      'users: save push subscription',
    );
    return res.json({ ok: true, id, deviceCount });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Failed to save push subscription.' });
  }
});

app.delete('/api/notifications/push-subscription', requireUserAuth, async (req, res) => {
  try {
    const user = req.user || {};
    const endpoint = String(req.body?.endpoint || '').trim();
    const id = String(req.body?.id || (endpoint ? hashPushEndpoint(endpoint) : '')).trim();
    if (!id) return res.status(400).json({ error: 'Subscription id or endpoint is required.' });
    const isAdmin = Boolean(user.capabilities?.canAdmin);
    const reqUserId = user.userId ? String(user.userId).toLowerCase() : '';
    const reqMemberIds = new Set(
      [user.twhMemberId, user.memberId, user.userId].filter(Boolean).map((v) => String(v).toLowerCase()),
    );
    let found = false;
    let forbidden = false;
    let removed = 0;
    await storage.updateJson(
      PUSH_SUBSCRIPTIONS_PATH,
      (latest) => {
        const items = Array.isArray(latest?.items) ? latest.items : [];
        const target = items.find((x) => x.id === id);
        if (!target) return undefined;
        found = true;
        const ownerUserId = target.userId ? String(target.userId).toLowerCase() : '';
        const ownerMemberId = target.memberId ? String(target.memberId).toLowerCase() : '';
        const isOwner = (reqUserId && ownerUserId && reqUserId === ownerUserId)
          || (ownerMemberId && reqMemberIds.has(ownerMemberId));
        if (!isAdmin && !isOwner) {
          forbidden = true;
          return undefined;
        }
        const next = items.filter((x) => x.id !== id);
        removed = items.length - next.length;
        return { items: next, updatedAt: new Date().toISOString() };
      },
      'users: remove push subscription',
    );
    if (forbidden) {
      return res.status(403).json({ error: 'Forbidden: you can only remove your own push subscriptions.' });
    }
    return res.json({ ok: true, removed, found });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Failed to remove push subscription.' });
  }
});

app.post('/api/notifications/test', requireUserAuth, async (req, res) => {
  try {
    const user = req.user || {};
    const result = await sendWebPushToUser({
      memberId: user.twhMemberId || user.memberId || user.userId || '',
      userId: user.userId || '',
      title: '🔔 Troop App Test Alert',
      body: 'Push notifications are working on this device!',
      url: '/notifications',
      tag: 'troop-test-alert',
      renotify: true,
    });
    return res.json({ ok: true, ...result });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Failed to send test alert.' });
  }
});

// Coordinator & Site Admin Unsubscribed Members Review + Audited Override
app.get('/api/admin/notifications/unsubscribed', requireCoordinatorAuth, async (_req, res) => {
  try {
    const profilesDoc = await readMemberProfiles().catch(() => ({ members: {} }));
    const unsubscribed = Object.entries(profilesDoc.members || {})
      .filter(([, entry]) => Boolean(entry?.notificationPrefs?.emailOptOut))
      .map(([key, entry]) => ({
        memberId: key,
        displayName: entry.displayName || entry.name || key,
        email: entry.email || null,
        emailUnsubscribedAt: entry.notificationPrefs?.emailUnsubscribedAt || null,
        emailUnsubscribedReason: entry.notificationPrefs?.emailUnsubscribedReason || 'unknown',
      }));
    let auditEntries = [];
    try {
      const raw = await storage.readText(`audit/audit-event-${NOTIF_AUDIT_KEY}.jsonl`);
      if (raw) {
        auditEntries = raw.split(/\r?\n/).filter(Boolean).slice(-50).reverse().map((line) => {
          try { return JSON.parse(line); } catch { return null; }
        }).filter(Boolean);
      }
    } catch {}
    return res.json({ ok: true, count: unsubscribed.length, unsubscribed, auditEntries });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Failed to load unsubscribed members.' });
  }
});

app.post('/api/admin/notifications/override-optout', requireCoordinatorAuth, async (req, res) => {
  try {
    const actor = req.user || {};
    const memberId = String(req.body?.memberId || '').trim();
    if (!memberId) return res.status(400).json({ error: 'memberId is required.' });
    const emailOptOut = Boolean(req.body?.emailOptOut);
    const note = String(req.body?.note || '').trim().slice(0, 200);
    await updateMemberProfileEntry({
      memberId,
      patch: {
        notificationPrefs: {
          emailOptOut,
          emailUnsubscribedAt: emailOptOut ? new Date().toISOString() : null,
          emailUnsubscribedReason: emailOptOut ? (note || 'coordinator override') : null,
        },
      },
      actor: { userId: actor.userId || null, displayName: actor.displayName || actor.name || 'Coordinator' },
    });
    await appendNotificationAudit({
      action: emailOptOut ? 'coord_override_optout' : 'coord_override_resubscribe',
      source: 'admin_panel',
      actor: { userId: actor.userId || null, displayName: actor.displayName || actor.name || 'Coordinator' },
      target: { memberId },
      note: note || null,
      summary: `${actor.displayName || actor.name || 'Coordinator'} ${emailOptOut ? 'opted out' : 're-enabled emails for'} ${memberId}${note ? ` (${note})` : ''}`,
    });
    return res.json({ ok: true, memberId, emailOptOut });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Failed to override email preference.' });
  }
});

// Dry-run Preview of currently due / queued notifications under current policy (never sends)
app.get('/api/admin/notifications/preview', requireCoordinatorAuth, async (_req, res) => {
  try {
    const appSettings = await getAppSettings().catch(() => DEFAULT_APP_SETTINGS);
    const preview = await buildNotificationPreviewData(appSettings);
    return res.json({ ok: true, ...preview });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Failed to build notifications preview.' });
  }
});

// Admin/Coordinator manual trigger: test notification to self (matches preview) OR early digest flush
app.post('/api/admin/notifications/trigger', requireCoordinatorAuth, async (req, res) => {
  try {
    const actor = req.user || {};
    const mode = String(req.body?.mode || 'test_self').trim().toLowerCase();
    const appSettings = await getAppSettings().catch(() => DEFAULT_APP_SETTINGS);

    if (mode === 'test_self') {
      const targetEmail = String(actor.verifiedEmail || actor.email || '').trim();
      const preview = await buildNotificationPreviewData(appSettings);
      const previewItems = (preview.items || []).slice(0, 8).map((it) => ({
        type: it.type,
        section: resolveDigestSectionForType(it.type),
        eventId: it.eventId,
        title: it.eventTitle,
        body: it.summary,
        url: it.type === 'carpool_shortfall' ? `/coordinator?id=${encodeURIComponent(it.eventId)}` : `/carpool?id=${encodeURIComponent(it.eventId)}`,
      }));
      const rMember = resolveRosterMemberByIdentity(cache.rosterSummary, {
        twhMemberId: actor.twhMemberId,
        memberId: actor.memberId,
        userId: actor.userId,
        name: actor.name,
      });
      const selfComp = rMember
        ? evaluateMemberCompliance(rMember, {
          adultTrainingInfo: rMember.isAdult ? resolveAdultTrainingInfo(cache.adultTrainingMap || new Map(), rMember.name) : null,
          targetDate: new Date(),
          annualMedFormDeadline: appSettings.annualMedFormDeadline,
        })
        : null;
      const recipientObj = {
        memberId: actor.twhMemberId || actor.memberId || actor.userId || '',
        twhMemberId: actor.twhMemberId || '',
        userId: actor.userId || '',
        name: actor.name || '',
        displayName: actor.displayName || actor.name || 'Admin',
        email: targetEmail,
        isAdmin: Boolean(actor.capabilities?.canAdmin || actor.isOwner),
        isCoordinatorOrAdmin: true,
        bypassRollout: true,
      };
      const digestPreview = buildUnifiedDigestEmail({
        recipient: recipientObj,
        items: previewItems,
        compliance: selfComp,
        appSettings,
        req,
      });
      const title = previewItems.length > 0
        ? `Preview: ${preview.dueCount} Due Troop Alert${preview.dueCount === 1 ? '' : 's'}`
        : 'Admin Test Notification';
      const body = previewItems.length > 0
        ? previewItems.map((it) => `• ${it.title}: ${it.body}`).join('\n')
        : `No upcoming cached alerts currently qualify. Push & email test from Tools & Settings (Digest time: ${appSettings.notifDigestTime || '05:00'} PT).`;
      const outcome = await dispatchNotification({
        type: 'ride_assignment',
        recipient: recipientObj,
        title,
        body,
        customHtml: digestPreview.html,
        customText: digestPreview.text,
        url: '/notifications',
        tag: `admin-test:${actor.userId || 'self'}`,
        skipCooldown: true,
        skipQuietHours: true,
        forceEmail: true,
        req,
      });
      await appendNotificationAudit({
        action: 'admin_test_notification',
        source: 'admin_panel',
        actor: { userId: actor.userId || null, displayName: actor.displayName || actor.name || 'Coordinator' },
        summary: `${actor.displayName || actor.name || 'Admin'} sent a test notification to self (${previewItems.length ? `${preview.dueCount} preview item(s)` : 'sample test'}; push: ${outcome.push?.sent || 0} sent${outcome.push?.failed ? `, ${outcome.push.failed} failed` : ''}, email: ${Boolean(outcome.email?.delivered)})`,
      });
      return res.json({ ok: true, mode: 'test_self', matchedPreviewCount: preview.dueCount, title, outcome });
    }

    if (mode === 'early_digest') {
      const result = await runNotificationSweep({
        source: 'admin_early_digest',
        dryRun: false,
        forceEarlyDigest: true,
        actor,
        req,
      });
      return res.json({
        ok: true,
        mode: 'early_digest',
        sentCount: result.sentCount,
        itemCount: result.itemCount,
        pushesSent: result.pushesSent,
        message: result.sentCount === 0 ? 'No eligible queued or due digest items matched your current rollout audience and cooldowns.' : undefined,
      });
    }

    return res.status(400).json({ error: 'Invalid mode. Use test_self or early_digest.' });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Failed to trigger notification.' });
  }
});

// ============================================================
// Diagnostics, Client Telemetry & Git History Squash Endpoints
// ============================================================

const telemetryRateByIp = new Map();

app.post('/api/telemetry/client-errors', async (req, res) => {
  try {
    const ipRate = checkSlidingRateLimit(telemetryRateByIp, getClientIp(req), 30, 15 * 60 * 1000);
    if (!ipRate.allowed) {
      return res.status(429).json({
        ok: false,
        error: `Too many diagnostic reports. Retry in ${ipRate.retryAfterSeconds}s.`,
        retryAfterSeconds: ipRate.retryAfterSeconds,
      });
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const rawEntries = Array.isArray(body.entries) ? body.entries.slice(0, 10) : (body.message ? [body] : []);
    if (rawEntries.length === 0) {
      return res.status(400).json({ ok: false, error: 'entries array is required.' });
    }

    const tok = extractSessionToken(req);
    const actorPayload = tok ? verifySignedToken(tok) : null;
    const actor = actorPayload ? {
      memberId: actorPayload.twhMemberId || actorPayload.memberId || '',
      displayName: actorPayload.displayName || actorPayload.name || '',
      role: getPrimaryRoleInfo(getEffectiveCapabilities(actorPayload)).label,
    } : null;
    const ua = String(req.headers?.['user-agent'] || '').slice(0, 180);

    let accepted = 0;
    let shouldFlushNow = false;
    for (const item of rawEntries) {
      if (!item || typeof item !== 'object') continue;
      // Clients cannot spoof 'critical' alerts
      const rawLevel = String(item.level || 'error').trim().toLowerCase();
      const level = rawLevel === 'warn' ? 'warn' : 'error';
      const rec = diagnosticsLogger.record({
        level,
        source: 'client',
        category: item.category || 'client_error',
        route: item.route || '',
        method: item.method || '',
        statusCode: item.statusCode ?? null,
        message: redactSensitiveText(item.message || 'Client error', 500),
        detail: item.detail || '',
        stack: item.stack || '',
        breadcrumbs: Array.isArray(item.breadcrumbs) ? item.breadcrumbs : [],
        actor,
        userAgent: ua,
        // Cloud Run throttles CPU right after response finishes — flush priority errors synchronously before replying
        skipPriorityTimer: level === 'error',
      });
      if (rec) {
        accepted += 1;
        if (level === 'error' && diagnosticsLogger.shouldFlushPriorityNow(rec.fingerprint)) {
          shouldFlushNow = true;
        }
      }
    }

    if (shouldFlushNow) {
      await diagnosticsLogger.flush({ reason: 'client_error_priority' }).catch(() => null);
    }

    return res.status(202).json({ ok: true, accepted, flushed: shouldFlushNow });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err?.message || 'Failed to record diagnostic telemetry.' });
  }
});

app.get('/api/admin/diagnostics', requireAdminAuth, async (req, res) => {
  try {
    const file = req.query.file ? String(req.query.file).trim() : '';
    const level = req.query.level ? String(req.query.level).trim() : '';
    const source = req.query.source ? String(req.query.source).trim() : '';
    const q = req.query.q ? String(req.query.q).trim() : '';
    const limit = Math.min(500, Math.max(1, parseInt(req.query.limit || '150', 10) || 150));

    if (req.query.download === '1' && file) {
      if (!/^logs\/diagnostics-\d{4}-\d{2}-\d{2}(?:-part[2-9])?\.jsonl$/.test(file)) {
        return res.status(400).json({ error: 'Invalid diagnostic log file path.' });
      }
      const raw = await storage.readText(file);
      res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${path.basename(file)}"`);
      return res.send(raw || '');
    }

    const [result, appSettings] = await Promise.all([
      diagnosticsLogger.queryDiagnostics({ file, level, source, q, limit }),
      getAppSettings().catch(() => DEFAULT_APP_SETTINGS),
    ]);

    if (!cache.rosterSummary) {
      await hydrateRosterFromStorage().catch(() => null);
    }

    return res.json({
      ...result,
      analyticsStatus: {
        enabled: Boolean(appSettings.analyticsEnabled && appSettings.gaMeasurementId),
        measurementId: appSettings.gaMeasurementId || '',
        sendUserId: Boolean(appSettings.analyticsSendUserId),
      },
      adultAnalyticsDirectory: buildAdultAnalyticsDirectory(cache.rosterSummary),
    });
  } catch (err) {
    const status = /Invalid diagnostic log file path/i.test(err?.message || '') ? 400 : 500;
    return res.status(status).json({ error: err?.message || 'Failed to load diagnostic logs.' });
  }
});

app.post('/api/admin/diagnostics/flush', requireAdminAuth, async (_req, res) => {
  try {
    const result = await diagnosticsLogger.flush({ reason: 'manual_admin' });
    return res.status(result.ok ? 200 : 500).json(result);
  } catch (err) {
    return res.status(500).json({ ok: false, error: err?.message || 'Failed to flush diagnostic logs.' });
  }
});

app.post('/api/admin/diagnostics/verbose', requireAdminAuth, async (req, res) => {
  try {
    const rawMins = req.body?.minutes;
    const minutes = rawMins === undefined || rawMins === null || rawMins === ''
      ? 15
      : clampIntSetting(rawMins, 15, 0, 120);
    const diagVerboseUntil = minutes > 0
      ? new Date(Date.now() + minutes * 60_000).toISOString()
      : null;

    const actor = req.user || {};
    const actorName = actor.displayName || actor.name || 'Site Admin';
    const updated = await saveAppSettings({ diagVerboseUntil }, actor);

    diagnosticsLogger.record({
      level: 'info',
      source: 'server',
      category: 'verbose_mode',
      noCoalesce: true,
      route: '/api/admin/diagnostics/verbose',
      message: minutes > 0
        ? `${actorName} enabled timed Verbose HTTP & header capture for ${minutes} min`
        : `${actorName} stopped timed Verbose HTTP & header capture`,
      actor: {
        memberId: actor.twhMemberId || actor.memberId || '',
        displayName: actorName,
        role: 'Site Admin',
      },
    });

    let flushed = null;
    if (minutes === 0) {
      flushed = await diagnosticsLogger.flush({ reason: 'verbose_stopped' }).catch(() => null);
    }

    return res.json({
      ok: true,
      active: minutes > 0,
      minutes: minutes > 0 ? minutes : 0,
      diagVerboseUntil: updated.diagVerboseUntil,
      ...(flushed ? { flushed } : {}),
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err?.message || 'Failed to toggle verbose logging.' });
  }
});

app.post('/api/admin/diagnostics/test', requireAdminAuth, (req, res) => {
  try {
    const rawLevel = String(req.body?.level || 'info').trim().toLowerCase();
    const level = ['info', 'warn', 'error'].includes(rawLevel) ? rawLevel : 'info';
    const actor = req.user || {};
    const actorName = actor.displayName || actor.name || 'Site Admin';
    const entry = diagnosticsLogger.record({
      level,
      source: 'server',
      category: 'admin_test',
      noCoalesce: true,
      skipPriorityTimer: true,
      route: '/admin?tab=diagnostics',
      message: `Test ${level.toUpperCase()} diagnostic event triggered by ${actorName}`,
      breadcrumbs: [
        { at: new Date(Date.now() - 2000).toISOString(), kind: 'nav', target: '/admin?tab=diagnostics' },
        { at: new Date().toISOString(), kind: 'api', method: 'POST', target: '/api/admin/diagnostics/test', status: 200 },
      ],
      actor: {
        memberId: actor.twhMemberId || actor.memberId || '',
        displayName: actorName,
        role: 'Site Admin',
      },
    });
    return res.json({
      ok: true,
      entry,
      summary: diagnosticsLogger.getSummary24h(),
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err?.message || 'Failed to record test diagnostic entry.' });
  }
});

app.post('/api/admin/diagnostics/prune', requireAdminAuth, async (req, res) => {
  try {
    const appSettings = await getAppSettings().catch(() => DEFAULT_APP_SETTINGS);
    const retentionDays = req.body?.retentionDays !== undefined
      ? clampIntSetting(req.body.retentionDays, appSettings.diagRetentionDays, 7, 365)
      : appSettings.diagRetentionDays;
    const result = await diagnosticsLogger.pruneExpiredLogs({ retentionDays });
    if (result.deletedCount > 0) {
      const actor = req.user || {};
      await storage.appendAuditEntry('settings', {
        eventId: 'app-settings',
        entryType: 'prune',
        action: 'diagnostics_prune',
        timestamp: new Date().toISOString(),
        actor: {
          userId: actor.userId || 'admin',
          displayName: actor.displayName || actor.name || 'Site Admin',
          authMethod: actor.authMethod || 'session',
        },
        retentionDays,
        deletedCount: result.deletedCount,
        deletedFiles: result.deletedFiles,
        summary: `Pruned ${result.deletedCount} expired diagnostic log file(s) older than ${retentionDays} days.`,
      }).catch(() => {});
    }
    return res.status(result.ok ? 200 : 500).json(result);
  } catch (err) {
    return res.status(500).json({ ok: false, error: err?.message || 'Failed to prune diagnostic logs.' });
  }
});

app.post('/api/storage/squash', requireAdminAuth, async (req, res) => {
  try {
    if (String(req.body?.confirm || '') !== 'SQUASH') {
      return res.status(400).json({ error: 'Confirmation required: pass { confirm: "SQUASH" }.' });
    }
    const status = storage.getStatus();
    if (!status.hasGithub) {
      return res.status(400).json({ error: 'GitHub data repository is not configured for this deployment.' });
    }

    await diagnosticsLogger.flush({ reason: 'pre_squash' }).catch(() => null);
    const actor = req.user || {};
    const actorName = actor.displayName || actor.name || 'Site Admin';
    await storage.appendAuditEntry('settings', {
      eventId: 'app-settings',
      entryType: 'setting',
      action: 'storage_git_squash',
      timestamp: new Date().toISOString(),
      actor: {
        userId: actor.userId || 'admin',
        displayName: actorName,
        authMethod: actor.authMethod || 'session',
      },
      summary: `${actorName} squashed Git commit history on ${status.githubRepo} (${status.githubBranch}).`,
    }).catch(() => {});

    const squashRes = await storage.squashGithubHistory({
      message: `chore(storage): squash data repository history by ${actorName} (${new Date().toISOString().slice(0, 10)})`,
    });
    if (!squashRes.ok) {
      return res.status(400).json(squashRes);
    }
    return res.json(squashRes);
  } catch (err) {
    diagnosticsLogger.record({
      level: 'error',
      source: 'storage',
      category: 'git_squash_failed',
      route: '/api/storage/squash',
      message: err?.message || 'Failed to squash GitHub repository history.',
      stack: err?.stack || '',
    });
    return res.status(500).json({ ok: false, error: err?.message || 'Failed to squash GitHub repository history.' });
  }
});

// Express uncaught error handler — capture into diagnostics buffer
app.use((err, req, res, _next) => {
  diagnosticsLogger.record({
    level: 'error',
    source: 'server',
    category: 'uncaught_express_error',
    method: req?.method || '',
    route: req?.originalUrl || req?.path || '',
    statusCode: 500,
    message: err?.message || 'Unhandled server error',
    stack: err?.stack || '',
  });
  if (res.headersSent) return;
  return res.status(500).json({ error: err?.message || 'Internal server error.' });
});

export {
  app,
  storage,
  notifier,
  secretsVault,
  diagnosticsLogger,
  computeAnalyticsUserId,
  evaluatePhase1EnvChecks,
  getSetupState,
  refreshRuntimeConfig,
  resetAuthRateLimits,
  formatDriverSelfServiceComment,
  detectDriverRiderConflicts,
  mergeCanonicalDriverStateIntoCarpool,
  upsertEventDriverPlan,
  authenticateTroopWebHost,
  invalidateTwhSession,
  downloadRosterExport,
  parseCsv,
  computeRosterSummary,
  computeSecurityMaps,
  resolveUserCapabilities,
  buildDriverAuditChangeEntry,
  maybeRecordEventStateSnapshot,
  enrichEventAuditTimeline,
  diffNormalizedDriverStates,
  normalizeAuditDrivingDirection,
  normalizeTwhTotalSeatsToPassengerSeats,
  parseDriverComments,
  getRosterData,
  getAdultTrainingData,
  fetchUpcomingEvents,
  fetchEventCarpoolDetails,
  updateEventDriverInTWH,
  firstMatches,
  NICKNAMES,
  buildTabularWorkbook,
  createSignedToken,
  verifySignedToken,
  requireRole,
  normalizeCommentForComparison,
  areCommentsFunctionallyEquivalent,
  buildNameDictionary,
  getWarmedEventForm,
  cachedEventForms,
  EVENT_FORM_TTL_MS,
  cleanAndDedupePhones,
  areExactSamePersonName,
  buildCanonicalMyCarSummary,
  parsePlannedParticipationCsv,
  fetchEventSectionCsvWithStatus,
  getAppSettings,
  saveAppSettings,
  resetAppSettingsCache,
  getAppBranding,
  isProductionRuntime,
  normalizeHostValue,
  parseSubdomainRedirectRules,
  resolveCanonicalRedirect,
  evaluateMemberCompliance,
  parseTwhSignupDate,
  evaluateEventSignupWindow,
  extractTwhDetailPairs,
  parseMemberPhotosFromHtml,
  hydrateMemberPhotosFromStorage,
  ensureMemberPhotosHydrated,
  ensureRosterSnapshotHydrated,
  hydrateMemberDirectoryFromStorage,
  hydrateAdultTrainingFromStorage,
  hydrateRosterFromStorage,
  mergeDirectorySnapshotSafely,
  resolveMemberPhotoUrls,
  hydrateTwhMemberIdMapFromStorage,
  attachMemberDirectoryToRosterSummary,
  maybeRefreshStaleRosterCaches,
  ROSTER_CACHE_HARD_MAX_AGE_MS,
  enrichAuditFilesWithTitles,
  DEFAULT_FAQS,
  normalizeEventLogistics,
  normalizeVenmoHandle,
  buildDueReminders,
  readFaqs,
  readMemberProfiles,
  getMemberProfileEntry,
  updateMemberProfileEntry,
  applyScoutTravelAndComputeStats,
  buildDefaultTravelPlanView,
  findScoutTravelEntry,
  getPendingSeatRequestsForScout,
  getPendingSeatRequestsForDriver,
  getTwhMemberIdMap,
  persistTwhMemberIdMapToStorage,
  buildCachePolicyReport,
  EVENT_DETAILS_HARD_MAX_AGE_MS,
  computeEventDetailsHash,
  hydrateEventDetailsCache,
  persistEventDetailsCache,
  resetEventDetailsCacheState,
  fetchEventTwhDetails,
  maybePrewarmNextCarpoolOuting,
  buildCanonicalMemberId,
  attachTwhMemberIdsToRosterSummary,
  resolveRosterMemberByIdentity,
  findDriverSidecar,
  findDriverSidecarKey,
  findFamilyAttendanceEntry,
  matchesMemberIdentity,
  resolveCanonicalStorageId,
  applyEasyFormOnLoadRules,
  buildEasyFormSubmitOptions,
  extractTwhFormValidationError,
  parseFormListMemberLinks,
  sanitizeCarpoolForViewer,
  resolveAuthorizedFamilyMembers,
  parseTwhEventFormParticipationMap,
  applyFamilyAttendanceToEasyFormHtml,
  buildEventMySummary,
  DEFAULT_APP_SETTINGS,
  normalizeAppSettings,
  createUnsubscribeToken,
  verifyUnsubscribeToken,
  buildComplianceFooterForMember,
  buildUnsubscribeHeadersAndFooter,
  evaluateNotificationEligibility,
  isWithinQuietHoursPT,
  canSendWithCooldown,
  buildUnifiedDigestEmail,
  runNotificationSweep,
  dispatchNotification,
  cache,
};

const isMainModule = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

if (isMainModule) {
  ensureRuntimeConfigReady()
    .then(() => {
      if (isTestEnvironment) return null;
      return Promise.all([
        hydrateRosterFromStorage().catch(() => null),
        hydrateEventDetailsCache().catch(() => null),
      ]);
    })
    .catch((err) => {
      console.warn('[Config] Initial runtime config load warning:', err?.message || err);
    });
  const HOST = process.env.HOST || '0.0.0.0';
  const httpServer = app.listen(PORT, HOST, () => {
    console.log(`Server listening on http://${HOST}:${PORT} (storage mode: ${storage.mode})`);
    if (canRecordAutoServerDiag()) {
      diagnosticsLogger.record({
        level: 'info',
        source: 'server',
        category: 'server_boot',
        noCoalesce: true,
        message: `Server listening on http://${HOST}:${PORT} (storage mode: ${storage.mode})`,
      });
    }
  });

  const handleShutdown = async (signal) => {
    console.log(`[Server] Received ${signal}, shutting down cleanly...`);
    try {
      await Promise.race([
        diagnosticsLogger.flush({ reason: signal }),
        new Promise((resolve) => {
          const t = setTimeout(resolve, 6000);
          if (typeof t.unref === 'function') t.unref();
        }),
      ]);
    } catch {
      // Proceed with clean exit
    }
    httpServer.close(() => {
      process.exit(0);
    });
    const timer = setTimeout(() => process.exit(0), 10_000);
    if (typeof timer.unref === 'function') timer.unref();
  };
  process.on('SIGTERM', () => handleShutdown('SIGTERM'));
  process.on('SIGINT', () => handleShutdown('SIGINT'));
}
