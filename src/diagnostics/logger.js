import crypto from 'node:crypto';
import path from 'node:path';

const MAX_RECENT_ENTRIES = 300;
const MAX_SEGMENT_BYTES = 250 * 1024;
const MAX_DAILY_SEGMENTS = 9;
const DEFAULT_PRIORITY_DELAY_MS = 20_000;
const DEFAULT_PRIORITY_COOLDOWN_MS = 10 * 60_000;
const DEFAULT_PIGGYBACK_MIN_AGE_MS = 2 * 60_000;
const DEFAULT_PRUNE_INTERVAL_MS = 24 * 60 * 60_000;
const MAX_DIRTY_BUFFER_CAP = 250;
const LOG_FILE_RE = /^logs\/diagnostics-(\d{4}-\d{2}-\d{2})(?:-part([2-9]))?\.jsonl$/;
const ALLOWED_LEVELS = new Set(['verbose', 'info', 'warn', 'error', 'critical']);
const ALLOWED_SOURCES = new Set(['http', 'client', 'server', 'twh', 'email', 'push', 'storage']);
const LEVEL_RANK = { verbose: 0, info: 1, warn: 2, error: 3, critical: 4 };
const SENSITIVE_QUERY_KEYS = new Set([
  'token', 'key', 'code', 'otp', 'password', 'pass', 'secret', 'session', 'auth', 'api_key', 'apikey', 'sig', 'signature',
]);

export function redactSensitiveText(input, maxLen = 500) {
  let s = String(input ?? '');
  if (!s) return '';
  s = s
    .replace(/enc:v1:[A-Za-z0-9+/=_-]+/g, '[REDACTED_ENC]')
    .replace(/github_pat_[A-Za-z0-9_]+/g, '[REDACTED_GH_PAT]')
    .replace(/gh[pousr]_[A-Za-z0-9]+/g, '[REDACTED_GH_TOKEN]')
    .replace(/\bre_[A-Za-z0-9_]{12,}/g, '[REDACTED_RESEND_KEY]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]')
    .replace(/(twh_session=)[^;\s&]+/gi, '$1[REDACTED]')
    .replace(/(twh_email_otp=)[^;\s&]+/gi, '$1[REDACTED]')
    .replace(/((?:password|passwd|secret|apiKey|api_key|smtpPass|twhPassword|resendApiKey|masterKey)["']?\s*[:=]\s*["']?)[^\s"',}&]+/gi, '$1[REDACTED]')
    .replace(/(Security Code:\s*)\d{6}/gi, '$1[REDACTED_CODE]')
    .replace(/(\b(?:code|otp)["']?\s*[:=]\s*["']?)\d{6}\b/gi, '$1[REDACTED_CODE]');
  if (maxLen > 0 && s.length > maxLen) {
    s = `${s.slice(0, maxLen - 1)}…`;
  }
  return s;
}

export function sanitizeRoute(rawRoute) {
  const raw = String(rawRoute || '').trim();
  if (!raw) return '';
  const qIdx = raw.indexOf('?');
  const pathname = (qIdx >= 0 ? raw.slice(0, qIdx) : raw).slice(0, 140);
  if (qIdx < 0) return redactSensitiveText(pathname, 160);
  try {
    const params = new URLSearchParams(raw.slice(qIdx + 1));
    const safe = new URLSearchParams();
    for (const [k, v] of params.entries()) {
      const kl = k.toLowerCase();
      if (SENSITIVE_QUERY_KEYS.has(kl)) {
        safe.set(k, '[REDACTED]');
      } else if (['id', 'tab', 'view', 'filter', 'mode', 'q', 'limit', 'includeDetails', 'forceRefresh'].includes(k)) {
        safe.set(k, redactSensitiveText(v, 40));
      }
    }
    const qs = safe.toString();
    return redactSensitiveText(qs ? `${pathname}?${qs}` : pathname, 160);
  } catch {
    return redactSensitiveText(pathname, 160);
  }
}

export function sanitizeStack(rawStack) {
  if (!rawStack) return '';
  const lines = String(rawStack)
    .split(/\r?\n/)
    .slice(0, 8)
    .map((l) => redactSensitiveText(l.trimEnd(), 220));
  return redactSensitiveText(lines.join('\n'), 1200);
}

export function sanitizeBreadcrumbs(list) {
  if (!Array.isArray(list)) return [];
  return list
    .slice(-8)
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const out = {
        at: typeof item.at === 'string' ? item.at.slice(0, 40) : '',
        kind: ['nav', 'api', 'action', 'error'].includes(String(item.kind || '')) ? String(item.kind) : 'action',
        target: sanitizeRoute(item.target || item.url || item.path || ''),
      };
      if (item.method) out.method = String(item.method).toUpperCase().slice(0, 10);
      if (item.status !== undefined && item.status !== null && item.status !== '') {
        const st = Number(item.status);
        if (Number.isFinite(st)) out.status = Math.round(st);
      }
      if (item.durationMs !== undefined && item.durationMs !== null && item.durationMs !== '') {
        const d = Number(item.durationMs);
        if (Number.isFinite(d) && d >= 0) out.durationMs = Math.round(d);
      }
      if (item.note) out.note = redactSensitiveText(item.note, 140);
      return out;
    })
    .filter(Boolean);
}

function normalizeMessageForFingerprint(msg) {
  return String(msg || '')
    .toLowerCase()
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, '#uuid')
    .replace(/\d{4}-\d{2}-\d{2}t\d{2}:\d{2}:\d{2}(?:\.\d+)?z/g, '#ts')
    .replace(/\b\d+\b/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

export function computeDiagnosticFingerprint({ level, source, category, route, statusCode, message }) {
  const normRoute = String(route || '').split('?')[0].replace(/\/\d+\b/g, '/:id');
  const normMsg = normalizeMessageForFingerprint(message);
  const raw = `${level || ''}|${source || ''}|${category || ''}|${normRoute}|${statusCode ?? ''}|${normMsg}`;
  return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 12);
}

function formatUtcYmd(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

function sanitizeActor(actor) {
  if (!actor || typeof actor !== 'object') return null;
  const displayName = redactSensitiveText(actor.displayName || actor.name || '', 80);
  const role = redactSensitiveText(actor.role || actor.primaryRole?.label || '', 40);
  const memberId = redactSensitiveText(actor.twhMemberId || actor.memberId || '', 60);
  if (!displayName && !role && !memberId) return null;
  return {
    ...(memberId ? { memberId } : {}),
    ...(displayName ? { displayName } : {}),
    ...(role ? { role } : {}),
  };
}

function sanitizeFlatHeaderMap(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const out = {};
  let count = 0;
  for (const [rawKey, rawVal] of Object.entries(obj)) {
    if (count >= 18) break;
    const key = String(rawKey || '').trim().slice(0, 60);
    if (!key) continue;
    const lower = key.toLowerCase();
    if (lower !== 'cookiepresent' && /cookie|authorization|token|secret|password|key/i.test(lower)) {
      out[key] = '[REDACTED]';
    } else if (typeof rawVal === 'boolean') {
      out[key] = rawVal;
    } else if (rawVal !== undefined && rawVal !== null && String(rawVal).trim() !== '') {
      out[key] = redactSensitiveText(Array.isArray(rawVal) ? rawVal.join(', ') : String(rawVal), 180);
    } else {
      continue;
    }
    count += 1;
  }
  return count > 0 ? out : null;
}

export function sanitizeHeaders(rawHeaders) {
  if (!rawHeaders || typeof rawHeaders !== 'object' || Array.isArray(rawHeaders)) return null;
  if (rawHeaders.request || rawHeaders.response) {
    const reqPart = sanitizeFlatHeaderMap(rawHeaders.request);
    const resPart = sanitizeFlatHeaderMap(rawHeaders.response);
    if (!reqPart && !resPart) return null;
    return {
      ...(reqPart ? { request: reqPart } : {}),
      ...(resPart ? { response: resPart } : {}),
    };
  }
  return sanitizeFlatHeaderMap(rawHeaders);
}

function normalizeEntry(raw = {}, fallbackNowIso = null) {
  const levelRaw = String(raw.level || 'error').trim().toLowerCase();
  const level = ALLOWED_LEVELS.has(levelRaw) ? levelRaw : 'error';
  const sourceRaw = String(raw.source || 'server').trim().toLowerCase();
  const source = ALLOWED_SOURCES.has(sourceRaw) ? sourceRaw : 'server';
  const category = redactSensitiveText(raw.category || '', 60).replace(/[^a-zA-Z0-9._:-]/g, '');
  const method = raw.method ? String(raw.method).toUpperCase().slice(0, 10) : '';
  const route = sanitizeRoute(raw.route || '');
  const statusCodeNum = Number(raw.statusCode);
  const statusCode = Number.isFinite(statusCodeNum) && statusCodeNum > 0 ? Math.round(statusCodeNum) : null;
  const durationNum = Number(raw.durationMs);
  const durationMs = Number.isFinite(durationNum) && durationNum >= 0 ? Math.round(durationNum) : null;
  const message = redactSensitiveText(raw.message || 'Unspecified diagnostic event', 500);
  const detail = raw.detail ? redactSensitiveText(raw.detail, 500) : '';
  const stack = raw.stack ? sanitizeStack(raw.stack) : '';
  const breadcrumbs = sanitizeBreadcrumbs(raw.breadcrumbs);
  const headers = raw.headers ? sanitizeHeaders(raw.headers) : null;
  const actor = sanitizeActor(raw.actor);
  const userAgent = raw.userAgent ? redactSensitiveText(raw.userAgent, 180) : '';
  const nowIso = fallbackNowIso || new Date().toISOString();
  const fingerprint = computeDiagnosticFingerprint({ level, source, category, route, statusCode, message });

  return {
    id: raw.id || `diag_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
    fingerprint,
    level,
    source,
    ...(category ? { category } : {}),
    ...(method ? { method } : {}),
    ...(route ? { route } : {}),
    ...(statusCode !== null ? { statusCode } : {}),
    ...(durationMs !== null ? { durationMs } : {}),
    message,
    ...(detail ? { detail } : {}),
    ...(stack ? { stack } : {}),
    ...(breadcrumbs.length ? { breadcrumbs } : {}),
    ...(headers ? { headers } : {}),
    ...(actor ? { actor } : {}),
    ...(userAgent ? { userAgent } : {}),
    count: Math.max(1, Number(raw.count) || 1),
    firstSeenAt: raw.firstSeenAt || nowIso,
    lastSeenAt: raw.lastSeenAt || nowIso,
    timestamp: raw.timestamp || nowIso,
  };
}

function parseJsonlEntries(rawText) {
  if (!rawText) return [];
  const out = [];
  for (const line of String(rawText).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === 'object') out.push(obj);
    } catch {
      // Skip malformed line
    }
  }
  return out;
}

export function createDiagnosticsLogger(options = {}) {
  const storage = options.storage;
  const getSettings = typeof options.getSettings === 'function' ? options.getSettings : () => ({});
  const onAdminAlert = typeof options.onAdminAlert === 'function' ? options.onAdminAlert : null;
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();
  const isProduction = Boolean(options.isProduction);
  const isTest = Boolean(options.isTest);
  const allowTimersInTest = Boolean(options.allowTimersInTest);
  const priorityDelayMs = options.priorityDelayMs !== undefined ? Math.max(0, Number(options.priorityDelayMs)) : DEFAULT_PRIORITY_DELAY_MS;
  const priorityCooldownMs = options.priorityCooldownMs !== undefined ? Math.max(0, Number(options.priorityCooldownMs)) : DEFAULT_PRIORITY_COOLDOWN_MS;
  const piggybackMinAgeMs = options.piggybackMinAgeMs !== undefined ? Math.max(0, Number(options.piggybackMinAgeMs)) : DEFAULT_PIGGYBACK_MIN_AGE_MS;
  const pruneIntervalMs = options.pruneIntervalMs !== undefined ? Math.max(0, Number(options.pruneIntervalMs)) : DEFAULT_PRUNE_INTERVAL_MS;
  const maxSegmentBytes = options.maxSegmentBytes !== undefined ? Math.max(1024, Number(options.maxSegmentBytes)) : MAX_SEGMENT_BYTES;
  const emitStructuredStderr = options.emitStructuredStderr !== undefined ? Boolean(options.emitStructuredStderr) : isProduction;

  const recentBuffer = [];
  const dirtyMap = new Map();
  const priorityCooldownByFingerprint = new Map();
  const lastAlertByFingerprint = new Map();

  let oldestDirtyAt = 0;
  let lastPruneCheckAt = 0;
  let priorityTimer = null;
  let activeFlushPromise = null;
  let pendingPriorityFlush = false;

  function resolveEffectiveSettings() {
    const s = getSettings() || {};
    const rawLevel = String(s.diagLogLevel || 'info').toLowerCase();
    const diagLogLevel = ['info', 'warn', 'errors', 'verbose'].includes(rawLevel) ? rawLevel : 'info';
    const rawUntil = s.diagVerboseUntil ? Date.parse(String(s.diagVerboseUntil)) : NaN;
    return {
      diagLoggingEnabled: s.diagLoggingEnabled !== false,
      diagLogLevel,
      diagVerboseUntil: Number.isFinite(rawUntil) ? new Date(rawUntil).toISOString() : null,
      diagRetentionDays: Math.min(365, Math.max(7, Number(s.diagRetentionDays) || 30)),
      diagFlushIntervalMinutes: Math.min(240, Math.max(1, Number(s.diagFlushIntervalMinutes) || 10)),
      diagAdminAlertLevel: ['off', 'critical', 'error'].includes(String(s.diagAdminAlertLevel || '').toLowerCase())
        ? String(s.diagAdminAlertLevel).toLowerCase()
        : 'critical',
      diagAlertCooldownHours: Math.min(72, Math.max(1, Number(s.diagAlertCooldownHours) || 6)),
    };
  }

  function isVerboseWindowActive(nowMs = nowFn(), cfg = resolveEffectiveSettings()) {
    if (!cfg.diagVerboseUntil) return false;
    return Date.parse(cfg.diagVerboseUntil) > nowMs;
  }

  function shouldAcceptEntry(normalized, cfg, nowMs) {
    if (!cfg.diagLoggingEnabled) return false;
    if (normalized.level === 'warn' || normalized.level === 'error' || normalized.level === 'critical') {
      return true;
    }
    const verboseActive = isVerboseWindowActive(nowMs, cfg) || cfg.diagLogLevel === 'verbose';
    if (normalized.level === 'verbose') {
      return verboseActive;
    }
    // normalized.level === 'info'
    if (verboseActive || cfg.diagLogLevel === 'info') return true;
    if (cfg.diagLogLevel === 'warn' && normalized.category === 'auth_login') return true;
    return false;
  }

  function shouldFlushPriorityNow(fingerprint, nowMs = nowFn()) {
    const lastPrio = priorityCooldownByFingerprint.get(fingerprint) || 0;
    if (!lastPrio || nowMs - lastPrio >= priorityCooldownMs) {
      priorityCooldownByFingerprint.set(fingerprint, nowMs);
      return true;
    }
    return false;
  }

  function clearPriorityTimer() {
    if (priorityTimer) {
      clearTimeout(priorityTimer);
      priorityTimer = null;
    }
  }

  function schedulePriorityFlush() {
    if (priorityTimer) return;
    if (isTest && !allowTimersInTest) return;
    priorityTimer = setTimeout(() => {
      priorityTimer = null;
      flush({ reason: 'priority_error' }).catch(() => {});
    }, priorityDelayMs);
    if (typeof priorityTimer.unref === 'function') {
      priorityTimer.unref();
    }
  }

  function maybeAlertAdmins(entry) {
    if (!onAdminAlert) return;
    const cfg = resolveEffectiveSettings();
    const shouldAlert = (cfg.diagAdminAlertLevel === 'critical' && entry.level === 'critical')
      || (cfg.diagAdminAlertLevel === 'error' && (entry.level === 'error' || entry.level === 'critical'));
    if (!shouldAlert) return;

    const nowMs = nowFn();
    const cooldownMs = cfg.diagAlertCooldownHours * 3600_000;
    const prevAlertAt = lastAlertByFingerprint.get(entry.fingerprint) || 0;
    if (prevAlertAt && nowMs - prevAlertAt < cooldownMs) return;

    lastAlertByFingerprint.set(entry.fingerprint, nowMs);
    Promise.resolve(onAdminAlert(entry, { cooldownMs })).catch(() => {});
  }

  function pushToRecentBuffer(entry) {
    const existingIdx = recentBuffer.findIndex((item) => item.id === entry.id);
    if (existingIdx >= 0) {
      recentBuffer[existingIdx] = { ...entry };
      return;
    }
    recentBuffer.push({ ...entry });
    while (recentBuffer.length > MAX_RECENT_ENTRIES) {
      recentBuffer.shift();
    }
  }

  function record(rawEntry) {
    const cfg = resolveEffectiveSettings();
    if (!cfg.diagLoggingEnabled) return null;

    const nowMs = nowFn();
    const nowIso = new Date(nowMs).toISOString();
    const normalized = normalizeEntry(rawEntry, nowIso);
    if (!shouldAcceptEntry(normalized, cfg, nowMs)) return null;

    if (emitStructuredStderr && (normalized.level === 'error' || normalized.level === 'critical')) {
      try {
        console.error(JSON.stringify({
          severity: normalized.level === 'critical' ? 'CRITICAL' : 'ERROR',
          component: normalized.source,
          ...(normalized.category ? { category: normalized.category } : {}),
          ...(normalized.route ? { route: normalized.route } : {}),
          ...(normalized.statusCode !== null ? { statusCode: normalized.statusCode } : {}),
          message: normalized.message,
          fingerprint: normalized.fingerprint,
          count: 1,
        }));
      } catch {
        // Ignore stderr serialization issues
      }
    }

    const mapKey = rawEntry?.noCoalesce === true ? normalized.id : normalized.fingerprint;
    let entry = dirtyMap.get(mapKey);
    if (entry) {
      entry.count += 1;
      entry.lastSeenAt = nowIso;
      entry.timestamp = nowIso;
      if (normalized.breadcrumbs?.length) entry.breadcrumbs = normalized.breadcrumbs;
      if (normalized.headers) entry.headers = normalized.headers;
      if (normalized.actor) entry.actor = normalized.actor;
      if (normalized.detail) entry.detail = normalized.detail;
      if (normalized.stack) entry.stack = normalized.stack;
      pushToRecentBuffer(entry);
    } else {
      entry = normalized;
      dirtyMap.set(mapKey, entry);
      if (!oldestDirtyAt) oldestDirtyAt = nowMs;
      pushToRecentBuffer(entry);
    }

    if (entry.level === 'critical') {
      clearPriorityTimer();
      pendingPriorityFlush = false;
      flush({ reason: 'critical' }).catch(() => {});
      maybeAlertAdmins(entry);
    } else if (entry.level === 'error') {
      pendingPriorityFlush = true;
      if (!rawEntry?.skipPriorityTimer && shouldFlushPriorityNow(entry.fingerprint, nowMs)) {
        schedulePriorityFlush();
      }
      maybeAlertAdmins(entry);
    } else if (dirtyMap.size >= MAX_DIRTY_BUFFER_CAP) {
      flush({ reason: 'buffer_cap' }).catch(() => {});
    }

    return { ...entry };
  }

  async function pickTargetSegmentPath(ymd) {
    for (let part = 1; part <= MAX_DAILY_SEGMENTS; part += 1) {
      const candidate = part === 1
        ? `logs/diagnostics-${ymd}.jsonl`
        : `logs/diagnostics-${ymd}-part${part}.jsonl`;
      const existing = await storage.readText(candidate);
      if (!existing) return { relPath: candidate, prevContent: '' };
      if (Buffer.byteLength(existing, 'utf8') < maxSegmentBytes) {
        return { relPath: candidate, prevContent: existing };
      }
    }
    const fallback = `logs/diagnostics-${ymd}-part${MAX_DAILY_SEGMENTS}.jsonl`;
    const prevContent = (await storage.readText(fallback)) || '';
    return { relPath: fallback, prevContent };
  }

  function restoreDirtyEntries(snapshot) {
    for (const [fp, entry] of snapshot.entries()) {
      const current = dirtyMap.get(fp);
      if (current) {
        current.count += entry.count;
        if (entry.firstSeenAt < current.firstSeenAt) current.firstSeenAt = entry.firstSeenAt;
      } else {
        dirtyMap.set(fp, entry);
      }
    }
    if (dirtyMap.size > 0 && !oldestDirtyAt) {
      oldestDirtyAt = nowFn();
    }
  }

  async function flush({ reason = 'manual' } = {}) {
    clearPriorityTimer();
    if (!storage) return { ok: true, flushed: 0, skipped: 'no_storage' };

    if (activeFlushPromise) {
      await activeFlushPromise;
      if (dirtyMap.size === 0) return { ok: true, flushed: 0, reason };
    }

    if (dirtyMap.size === 0) {
      return { ok: true, flushed: 0, reason };
    }

    const snapshot = new Map(dirtyMap);
    dirtyMap.clear();
    oldestDirtyAt = 0;
    pendingPriorityFlush = false;

    const entries = Array.from(snapshot.values());
    let highestLevel = 'verbose';
    for (const e of entries) {
      if ((LEVEL_RANK[e.level] || 0) > (LEVEL_RANK[highestLevel] || 0)) {
        highestLevel = e.level;
      }
    }

    const run = (async () => {
      try {
        const ymd = formatUtcYmd(new Date(nowFn()));
        const { relPath, prevContent } = await pickTargetSegmentPath(ymd);
        const lines = entries.map((e) => JSON.stringify(e)).join('\n');
        const commitMsg = `logs(diagnostics): flush ${entries.length} entry(s) [${highestLevel}] (${reason})`;
        if (typeof storage.appendLines === 'function') {
          await storage.appendLines(relPath, lines, commitMsg);
        } else {
          const nextContent = prevContent ? `${prevContent.trimEnd()}\n${lines}\n` : `${lines}\n`;
          await storage.writeText(relPath, nextContent, commitMsg);
        }
        return { ok: true, flushed: entries.length, path: relPath, highestLevel, reason };
      } catch (err) {
        restoreDirtyEntries(snapshot);
        return { ok: false, flushed: 0, error: err?.message || 'Failed to flush diagnostic logs', reason };
      }
    })();

    activeFlushPromise = run.catch(() => null);
    try {
      return await run;
    } finally {
      activeFlushPromise = null;
    }
  }

  async function maybeFlushOnStorageWrite() {
    if (dirtyMap.size === 0 || !oldestDirtyAt) return null;
    if (nowFn() - oldestDirtyAt < piggybackMinAgeMs) return null;
    return flush({ reason: 'piggyback' });
  }

  async function pruneExpiredLogs({ retentionDays } = {}) {
    if (!storage || typeof storage.listFiles !== 'function' || typeof storage.deleteFile !== 'function') {
      return { ok: false, deletedCount: 0, deletedFiles: [], error: 'Storage delete is unavailable.' };
    }
    const cfg = resolveEffectiveSettings();
    const keepDays = Math.min(365, Math.max(7, Number(retentionDays) || cfg.diagRetentionDays));
    const todayUtcMs = Date.parse(`${formatUtcYmd(new Date(nowFn()))}T00:00:00.000Z`);
    const cutoffMs = todayUtcMs - keepDays * 86_400_000;

    const files = await storage.listFiles('logs');
    const deletedFiles = [];
    const errors = [];

    for (const f of (files || [])) {
      const m = String(f?.path || '').match(LOG_FILE_RE);
      if (!m) continue;
      const fileDateMs = Date.parse(`${m[1]}T00:00:00.000Z`);
      if (!Number.isFinite(fileDateMs) || fileDateMs >= cutoffMs) continue;
      try {
        await storage.deleteFile(f.path, `logs(diagnostics): prune expired log ${f.path}`);
        deletedFiles.push(f.path);
      } catch (err) {
        errors.push({ path: f.path, error: err?.message || 'Delete failed' });
      }
    }

    lastPruneCheckAt = nowFn();
    return {
      ok: errors.length === 0,
      retentionDays: keepDays,
      deletedCount: deletedFiles.length,
      deletedFiles,
      ...(errors.length ? { errors } : {}),
    };
  }

  async function maybeRunMaintenance() {
    const cfg = resolveEffectiveSettings();
    const nowMs = nowFn();
    const results = { flushed: null, pruned: null };

    if (dirtyMap.size > 0 && (pendingPriorityFlush || (oldestDirtyAt && (nowMs - oldestDirtyAt >= cfg.diagFlushIntervalMinutes * 60_000)))) {
      results.flushed = await flush({ reason: pendingPriorityFlush ? 'pending_priority' : 'scheduled_interval' }).catch(() => null);
    }
    if (!lastPruneCheckAt || (nowMs - lastPruneCheckAt >= pruneIntervalMs)) {
      results.pruned = await pruneExpiredLogs({ retentionDays: cfg.diagRetentionDays }).catch(() => null);
    }
    return results;
  }

  function getSummary24h(extraEntries = []) {
    const cutoffMs = nowFn() - 86_400_000;
    const seen = new Set();
    let critical24h = 0;
    let error24h = 0;
    let warn24h = 0;
    let info24h = 0;
    let verbose24h = 0;

    for (const e of [...dirtyMap.values(), ...recentBuffer, ...extraEntries]) {
      if (!e || typeof e !== 'object') continue;
      const key = e.id || `${e.fingerprint}:${e.lastSeenAt || e.timestamp}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const ts = Date.parse(e.lastSeenAt || e.timestamp || '');
      if (!Number.isFinite(ts) || ts < cutoffMs) continue;
      const n = Math.max(1, Number(e.count) || 1);
      if (e.level === 'critical') critical24h += n;
      else if (e.level === 'error') error24h += n;
      else if (e.level === 'warn') warn24h += n;
      else if (e.level === 'info') info24h += n;
      else if (e.level === 'verbose') verbose24h += n;
    }

    return {
      critical24h,
      error24h,
      warn24h,
      info24h,
      verbose24h,
      unflushedCount: dirtyMap.size,
      totalUnflushedEvents: Array.from(dirtyMap.values()).reduce((sum, e) => sum + (Number(e.count) || 1), 0),
    };
  }

  async function listLogFiles() {
    if (!storage || typeof storage.listFiles !== 'function') return [];
    const files = await storage.listFiles('logs');
    return (files || [])
      .filter((f) => LOG_FILE_RE.test(String(f?.path || '')))
      .sort((a, b) => String(b.path || '').localeCompare(String(a.path || '')));
  }

  async function queryDiagnostics({ file = '', level = '', source = '', q = '', limit = 150 } = {}) {
    const files = await listLogFiles();
    const cleanFile = String(file || '').trim();
    const maxItems = Math.min(500, Math.max(1, parseInt(limit, 10) || 150));

    let persistedEntries = [];
    if (cleanFile) {
      if (!LOG_FILE_RE.test(cleanFile)) {
        throw new Error('Invalid diagnostic log file path.');
      }
      const raw = await storage.readText(cleanFile);
      persistedEntries = parseJsonlEntries(raw).map((e) => ({ ...e, persisted: true, file: cleanFile }));
    } else {
      const targetFiles = files.slice(0, 3);
      for (const f of targetFiles) {
        const raw = await storage.readText(f.path);
        const parsed = parseJsonlEntries(raw).map((e) => ({ ...e, persisted: true, file: f.path }));
        persistedEntries.push(...parsed);
      }
    }

    let combined = cleanFile
      ? persistedEntries
      : [
        ...Array.from(dirtyMap.values()).map((e) => ({ ...e, persisted: false })),
        ...persistedEntries,
      ];

    const summary = getSummary24h(persistedEntries);

    const levelFilter = String(level || '').trim().toLowerCase();
    if (levelFilter && ALLOWED_LEVELS.has(levelFilter)) {
      combined = combined.filter((e) => e.level === levelFilter);
    }
    const sourceFilter = String(source || '').trim().toLowerCase();
    if (sourceFilter && ALLOWED_SOURCES.has(sourceFilter)) {
      combined = combined.filter((e) => e.source === sourceFilter);
    }
    const queryLower = String(q || '').trim().toLowerCase();
    if (queryLower) {
      combined = combined.filter((e) => JSON.stringify(e).toLowerCase().includes(queryLower));
    }

    combined.sort((a, b) => {
      const tb = Date.parse(b.lastSeenAt || b.timestamp || '') || 0;
      const ta = Date.parse(a.lastSeenAt || a.timestamp || '') || 0;
      return tb - ta;
    });

    const settings = resolveEffectiveSettings();
    const verboseActive = isVerboseWindowActive(nowFn(), settings) || settings.diagLogLevel === 'verbose';
    return {
      files,
      selectedFile: cleanFile || null,
      summary,
      count: Math.min(maxItems, combined.length),
      entries: combined.slice(0, maxItems),
      settings,
      verboseActive,
      verboseUntil: settings.diagVerboseUntil,
    };
  }

  function resetForTests() {
    clearPriorityTimer();
    recentBuffer.length = 0;
    dirtyMap.clear();
    priorityCooldownByFingerprint.clear();
    lastAlertByFingerprint.clear();
    oldestDirtyAt = 0;
    lastPruneCheckAt = 0;
    pendingPriorityFlush = false;
  }

  async function getOverviewSummary24h(prelistedLogFiles = null) {
    let files = [];
    if (Array.isArray(prelistedLogFiles)) {
      files = prelistedLogFiles
        .filter((f) => LOG_FILE_RE.test(String(f?.path || '')))
        .sort((a, b) => String(b.path || '').localeCompare(String(a.path || '')));
    } else {
      files = await listLogFiles();
    }
    const targetFiles = files.slice(0, 2);
    const persistedEntries = [];
    for (const f of targetFiles) {
      try {
        const raw = await storage.readText(f.path);
        const parsed = parseJsonlEntries(raw);
        persistedEntries.push(...parsed);
      } catch {
        // Ignore individual segment read failure for badge summary
      }
    }
    return getSummary24h(persistedEntries);
  }

  return {
    record,
    flush,
    maybeFlushOnStorageWrite,
    pruneExpiredLogs,
    maybeRunMaintenance,
    listLogFiles,
    queryDiagnostics,
    getSummary24h,
    getOverviewSummary24h,
    shouldFlushPriorityNow,
    hasPendingPriorityFlush: () => pendingPriorityFlush,
    isVerboseWindowActive: () => isVerboseWindowActive(nowFn()),
    getUnflushedCount: () => dirtyMap.size,
    getRecentCount: () => recentBuffer.length,
    getBufferSnapshot: () => Array.from(dirtyMap.values()).map((e) => ({ ...e })),
    resetForTests,
  };
}
