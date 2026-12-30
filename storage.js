import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import { CACHE_POLICY } from './src/config/policies.js';

const SYNC_META_FILE = '.sync-meta.json';

function normalizeRelPath(relPath) {
  let clean = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = [];
  for (const seg of clean.split('/')) {
    if (!seg || seg === '.' || seg === '..') continue;
    parts.push(seg);
  }
  return parts.join('/');
}

function isConfigPath(relPath) {
  const clean = normalizeRelPath(relPath);
  return clean === 'config' || clean.startsWith('config/');
}

function isLogsPath(relPath) {
  const clean = normalizeRelPath(relPath);
  return clean === 'logs' || clean.startsWith('logs/');
}

function encodeGitHubPath(relPath) {
  return normalizeRelPath(relPath)
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

/**
 * Pluggable persistence adapter supporting 4 automatic modes:
 *  1. 'fs'     - DATA_DIR set only (local Unraid dev or future paid Render Persistent Disk)
 *  2. 'github' - GITHUB_DATA_REPO + GITHUB_DATA_TOKEN set only (Render free tier mainline)
 *  3. 'hybrid' - Both DATA_DIR and GITHUB_DATA_REPO set (fast local disk + GitHub bootstrap + in-app Pull/Push with SHA conflict detection)
 *  4. 'memory' - Neither set (graceful stateless fallback)
 */
export function createStorage(options = {}) {
  const dataDir = options.dataDir !== undefined
    ? options.dataDir
    : (process.env.DATA_DIR || '').trim();
  const githubRepo = options.githubRepo !== undefined
    ? options.githubRepo
    : (process.env.GITHUB_DATA_REPO || '').trim();
  const githubToken = options.githubToken !== undefined
    ? options.githubToken
    : (process.env.GITHUB_DATA_TOKEN || '').trim();
  const githubBranch = options.githubBranch !== undefined
    ? options.githubBranch
    : ((process.env.GITHUB_DATA_BRANCH || 'main').trim() || 'main');
  const githubTokenStatus = options.githubTokenStatus || (githubToken ? 'ok' : 'missing');
  const fetchImpl = options.fetchImpl || globalThis.fetch;

  const hasFs = Boolean(dataDir);
  const hasGithub = Boolean(githubRepo && githubToken);
  const mode = hasFs && hasGithub
    ? 'hybrid'
    : (hasFs ? 'fs' : (hasGithub ? 'github' : 'memory'));
  const isProduction = options.isProduction !== undefined
    ? Boolean(options.isProduction)
    : (String(process.env.NODE_ENV || '').trim().toLowerCase() === 'production' || Boolean(process.env.K_SERVICE || process.env.RENDER));
  const configLocalOnly = options.configLocalOnly !== undefined
    ? Boolean(options.configLocalOnly)
    : (mode === 'hybrid' && !isProduction);
  const validateVaultContent = typeof options.validateVaultContent === 'function'
    ? options.validateVaultContent
    : null;

  // In-memory store (used for 'memory' mode AND as fast read-through cache for 'github' mode)
  const memFiles = new Map();
  const memFileTimestamps = new Map();
  // mtime+size keyed cache for local disk reads in 'fs'/'hybrid' mode (avoids re-reading large JSON files like roster-bundle.json)
  const fsReadCache = new Map();
  const githubCacheTtlMs = options.githubCacheTtlMs !== undefined
    ? Math.max(0, Number(options.githubCacheTtlMs) || 0)
    : CACHE_POLICY.server.githubShortTtlMs;
  const githubSlowCacheTtlMs = options.githubSlowCacheTtlMs !== undefined
    ? Math.max(0, Number(options.githubSlowCacheTtlMs) || 0)
    : (options.githubCacheTtlMs !== undefined ? githubCacheTtlMs : CACHE_POLICY.server.githubSlowTtlMs);
  const githubDirCacheTtlMs = options.githubDirCacheTtlMs !== undefined
    ? Math.max(0, Number(options.githubDirCacheTtlMs) || 0)
    : CACHE_POLICY.server.githubDirListTtlMs;
  const githubRetryDelayMs = options.githubRetryDelayMs !== undefined ? Math.max(0, Number(options.githubRetryDelayMs) || 0) : 150;
  const githubShaCache = new Map();
  const githubEtagCache = new Map();
  const githubMissingCache = new Map();
  const githubDirCache = new Map();
  const GITHUB_MISSING_TTL_MS = 60 * 1000;
  const pathLocks = new Map();
  const afterWriteListeners = [];

  function onAfterWrite(fn) {
    if (typeof fn === 'function') afterWriteListeners.push(fn);
    return () => {
      const idx = afterWriteListeners.indexOf(fn);
      if (idx >= 0) afterWriteListeners.splice(idx, 1);
    };
  }

  function emitAfterWrite(relPath) {
    const clean = normalizeRelPath(relPath);
    if (!clean || clean === 'logs' || clean.startsWith('logs/')) return;
    for (const fn of afterWriteListeners) {
      try {
        Promise.resolve(fn(clean)).catch(() => {});
      } catch {
        // Never break storage writes from passive listeners
      }
    }
  }

  function withPathLock(cleanPath, fn) {
    const prev = pathLocks.get(cleanPath) || Promise.resolve();
    const run = prev.catch(() => {}).then(fn);
    const tail = run.catch(() => {});
    pathLocks.set(cleanPath, tail);
    tail.finally(() => {
      if (pathLocks.get(cleanPath) === tail) {
        pathLocks.delete(cleanPath);
      }
    });
    return run;
  }

  function getGithubPathTtlMs(cleanPath) {
    if (
      cleanPath.startsWith('events/')
      || cleanPath.startsWith('audit/')
      || cleanPath.startsWith('notifications/')
      || cleanPath.startsWith('logs/')
    ) {
      return githubCacheTtlMs;
    }
    if (cleanPath.startsWith('config/') || cleanPath.startsWith('users/')) {
      return githubSlowCacheTtlMs;
    }
    return Infinity;
  }

  function invalidateGithubDirCache(relPath) {
    let dir = normalizeRelPath(relPath);
    while (dir.includes('/')) {
      dir = dir.slice(0, dir.lastIndexOf('/'));
      githubDirCache.delete(dir);
    }
    githubDirCache.delete('');
  }

  function resolveLocalPath(relPath) {
    const clean = normalizeRelPath(relPath);
    const root = path.resolve(dataDir);
    const resolved = path.resolve(root, clean);
    if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
      throw new Error(`Invalid storage path outside DATA_DIR: ${relPath}`);
    }
    return resolved;
  }

  async function ensureLocalDirAsync(filePath) {
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
  }

  async function readLocalTextCached(cleanPath) {
    const full = resolveLocalPath(cleanPath);
    let stat;
    try {
      stat = await fsp.stat(full);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        fsReadCache.delete(cleanPath);
        return null;
      }
      throw err;
    }
    if (!stat.isFile()) return null;
    const cached = fsReadCache.get(cleanPath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.content;
    }
    const content = await fsp.readFile(full, 'utf8');
    fsReadCache.set(cleanPath, { mtimeMs: stat.mtimeMs, size: stat.size, content });
    return content;
  }

  async function writeLocalTextAtomic(cleanPath, contentStr) {
    const full = resolveLocalPath(cleanPath);
    await ensureLocalDirAsync(full);
    const tmp = `${full}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
    try {
      await fsp.writeFile(tmp, contentStr, 'utf8');
      await fsp.rename(tmp, full);
    } catch (err) {
      await fsp.unlink(tmp).catch(() => {});
      throw err;
    }
    try {
      const stat = await fsp.stat(full);
      fsReadCache.set(cleanPath, { mtimeMs: stat.mtimeMs, size: stat.size, content: contentStr });
    } catch {
      fsReadCache.delete(cleanPath);
    }
    return full;
  }

  function ensureLocalDir(filePath) {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  function readSyncMeta() {
    if (!hasFs) return { files: {}, lastPulledAt: null, lastPushedAt: null };
    const metaPath = resolveLocalPath(SYNC_META_FILE);
    try {
      if (fs.existsSync(metaPath)) {
        const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        return {
          files: parsed.files || {},
          lastPulledAt: parsed.lastPulledAt || null,
          lastPushedAt: parsed.lastPushedAt || null,
        };
      }
    } catch {
      // Ignore corrupt meta
    }
    return { files: {}, lastPulledAt: null, lastPushedAt: null };
  }

  function writeSyncMeta(meta) {
    if (!hasFs) return;
    const metaPath = resolveLocalPath(SYNC_META_FILE);
    ensureLocalDir(metaPath);
    fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), 'utf8');
  }

  // --- GitHub v3 Contents REST API Helpers ---
  async function githubGetFile(relPath, { ifNoneMatch = null } = {}) {
    if (!hasGithub) return null;
    const clean = normalizeRelPath(relPath);
    const url = `https://api.github.com/repos/${githubRepo}/contents/${encodeGitHubPath(clean)}?ref=${encodeURIComponent(githubBranch)}`;
    const headers = {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${githubToken}`,
      'User-Agent': 'troop-api-storage',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (ifNoneMatch) {
      headers['If-None-Match'] = ifNoneMatch;
    }

    let res = null;
    let lastErr = null;
    const maxAttempts = 3;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const fetchOpts = { method: 'GET', headers };
        if (typeof AbortSignal?.timeout === 'function') {
          fetchOpts.signal = AbortSignal.timeout(15000);
        }
        res = await fetchImpl(url, fetchOpts);
        if (res.status === 304) {
          return { notModified: true, sha: githubShaCache.get(clean) || null, etag: ifNoneMatch };
        }
        if (res.status === 404) {
          githubEtagCache.delete(clean);
          return null;
        }
        if (res.ok) {
          lastErr = null;
          break;
        }
        const errText = await res.text().catch(() => '');
        const httpErr = new Error(`GitHub GET ${clean} failed (${res.status}): ${errText.slice(0, 200)}`);
        if ((res.status === 429 || res.status >= 500) && attempt < maxAttempts) {
          lastErr = httpErr;
          if (githubRetryDelayMs > 0) {
            await new Promise((r) => setTimeout(r, githubRetryDelayMs * attempt));
          }
          continue;
        }
        throw httpErr;
      } catch (err) {
        const isHttpFailure = err && /^GitHub GET /.test(String(err.message || ''));
        if (isHttpFailure) throw err;
        lastErr = err;
        if (attempt < maxAttempts) {
          if (githubRetryDelayMs > 0) {
            await new Promise((r) => setTimeout(r, githubRetryDelayMs * attempt));
          }
          continue;
        }
        throw err;
      }
    }
    if (!res || !res.ok) {
      throw lastErr || new Error(`GitHub GET ${clean} failed.`);
    }

    const json = await res.json();
    const content = json.content
      ? Buffer.from(String(json.content).replace(/\n/g, ''), 'base64').toString('utf8')
      : '';
    const etag = res.headers?.get ? (res.headers.get('etag') || null) : null;
    if (json.sha) {
      githubShaCache.set(clean, json.sha);
    }
    if (etag) {
      githubEtagCache.set(clean, etag);
    }
    return { content, sha: json.sha || null, etag };
  }

  async function githubListDir(dirRelPath) {
    if (!hasGithub) return [];
    const clean = normalizeRelPath(dirRelPath);
    if (githubDirCacheTtlMs > 0) {
      const cached = githubDirCache.get(clean);
      if (cached && Date.now() - cached.fetchedAt < githubDirCacheTtlMs) {
        return cached.items;
      }
    }
    const url = `https://api.github.com/repos/${githubRepo}/contents/${encodeGitHubPath(clean)}?ref=${encodeURIComponent(githubBranch)}`;
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${githubToken}`,
        'User-Agent': 'troop-api-storage',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    });

    if (res.status === 404) {
      if (githubDirCacheTtlMs > 0) githubDirCache.set(clean, { items: [], fetchedAt: Date.now() });
      return [];
    }
    if (!res.ok) return [];

    const items = await res.json();
    if (!Array.isArray(items)) return [];
    const mapped = items
      .filter((item) => item.type === 'file' && item.name !== '.gitkeep')
      .map((item) => ({ path: item.path, name: item.name, sha: item.sha, size: Number(item.size) || 0 }));
    if (githubDirCacheTtlMs > 0) {
      githubDirCache.set(clean, { items: mapped, fetchedAt: Date.now() });
    }
    return mapped;
  }

  async function githubPutFile(relPath, contentStr, message, expectedSha = undefined) {
    if (!hasGithub) return { ok: false, reason: 'github_not_configured' };
    const clean = normalizeRelPath(relPath);
    const url = `https://api.github.com/repos/${githubRepo}/contents/${encodeGitHubPath(clean)}`;

    let sha = expectedSha !== undefined ? expectedSha : githubShaCache.get(clean);
    if (sha === undefined) {
      const existing = await githubGetFile(clean);
      sha = existing ? existing.sha : null;
    }

    const body = {
      message: message || `Update ${clean}`,
      content: Buffer.from(String(contentStr), 'utf8').toString('base64'),
      branch: githubBranch,
    };
    if (sha) {
      body.sha = sha;
    }

    const res = await fetchImpl(url, {
      method: 'PUT',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${githubToken}`,
        'Content-Type': 'application/json',
        'User-Agent': 'troop-api-storage',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      body: JSON.stringify(body),
    });

    if (res.status === 409 || res.status === 422) {
      const errText = await res.text().catch(() => '');
      const conflictErr = new Error(`GitHub SHA conflict on ${clean} (${res.status}): ${errText.slice(0, 200)}`);
      conflictErr.isConflict = true;
      throw conflictErr;
    }
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`GitHub PUT ${clean} failed (${res.status}): ${errText.slice(0, 200)}`);
    }

    const json = await res.json();
    const newSha = json?.content?.sha || null;
    if (newSha) {
      githubShaCache.set(clean, newSha);
    }
    return { ok: true, sha: newSha };
  }

  // --- Core Text Read / Write ---
  async function readText(relPath) {
    const clean = normalizeRelPath(relPath);

    if (mode === 'memory') {
      return memFiles.has(clean) ? memFiles.get(clean) : null;
    }

    if (mode === 'fs') {
      return readLocalTextCached(clean);
    }

    if (mode === 'hybrid') {
      const localContent = await readLocalTextCached(clean);
      if (localContent !== null) {
        return localContent;
      }
      if (configLocalOnly && isConfigPath(clean)) {
        return null;
      }
      // Automatic bootstrap from GitHub when local folder is mounted but file is absent
      const missingAt = githubMissingCache.get(clean);
      if (missingAt && Date.now() - missingAt < GITHUB_MISSING_TTL_MS) {
        return null;
      }
      try {
        const remote = await githubGetFile(clean);
        if (!remote) {
          githubMissingCache.set(clean, Date.now());
        } else {
          githubMissingCache.delete(clean);
          if (clean === 'config/secrets.enc.json' && validateVaultContent && !validateVaultContent(remote.content)) {
            return null;
          }
          await writeLocalTextAtomic(clean, remote.content);
          const meta = readSyncMeta();
          meta.files[clean] = { sha: remote.sha, syncedAt: new Date().toISOString() };
          writeSyncMeta(meta);
          return remote.content;
        }
      } catch {
        // Best-effort bootstrap
      }
      return null;
    }

    // mode === 'github'
    if (memFiles.has(clean)) {
      const pathTtl = getGithubPathTtlMs(clean);
      const fetchedAt = memFileTimestamps.get(clean) || 0;
      if (pathTtl === Infinity || (pathTtl > 0 && Date.now() - fetchedAt < pathTtl)) {
        return memFiles.get(clean);
      }
    }
    const missingAt = githubMissingCache.get(clean);
    if (missingAt && Date.now() - missingAt < GITHUB_MISSING_TTL_MS) {
      return null;
    }
    const prevEtag = memFiles.has(clean) ? (githubEtagCache.get(clean) || null) : null;
    const remote = await githubGetFile(clean, { ifNoneMatch: prevEtag });
    if (remote && remote.notModified) {
      memFileTimestamps.set(clean, Date.now());
      return memFiles.get(clean);
    }
    if (!remote) {
      githubMissingCache.set(clean, Date.now());
      return null;
    }
    githubMissingCache.delete(clean);
    memFiles.set(clean, remote.content);
    memFileTimestamps.set(clean, Date.now());
    return remote.content;
  }

  async function writeText(relPath, contentStr, commitMessage) {
    const clean = normalizeRelPath(relPath);
    const text = String(contentStr ?? '');
    memFiles.set(clean, text);
    memFileTimestamps.set(clean, Date.now());
    githubMissingCache.delete(clean);

    if (mode === 'memory') {
      emitAfterWrite(clean);
      return { ok: true, mode };
    }

    if (mode === 'fs' || mode === 'hybrid') {
      await writeLocalTextAtomic(clean, text);
      emitAfterWrite(clean);
      return { ok: true, mode };
    }

    // mode === 'github' with optimistic SHA conflict retry (only for blind full-file writes)
    const maxAttempts = 3;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const result = await githubPutFile(clean, text, commitMessage || `Update ${clean}`);
        githubEtagCache.delete(clean);
        invalidateGithubDirCache(clean);
        emitAfterWrite(clean);
        return { ok: true, mode, sha: result.sha };
      } catch (err) {
        if (err.isConflict && attempt < maxAttempts) {
          const latest = await githubGetFile(clean);
          githubShaCache.set(clean, latest ? latest.sha : null);
          githubEtagCache.delete(clean);
          continue;
        }
        throw err;
      }
    }
    return { ok: false, mode };
  }

  // --- High-Level JSON & Audit JSONL Helpers ---
  async function readJson(relPath) {
    const raw = await readText(relPath);
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  async function writeJson(relPath, data, commitMessage) {
    const serialized = `${JSON.stringify(data, null, 2)}\n`;
    return writeText(relPath, serialized, commitMessage);
  }

  /**
   * Merge-safe atomic JSON read-modify-write.
   * - Local/memory/hybrid: serialized per-path via in-process lock + atomic rename.
   * - GitHub mode: retries up to 5 attempts on HTTP 409/422 SHA conflict by sleeping
   *   with small jitter, re-fetching fresh remote JSON + SHA, and re-running mutatorFn(latest)
   *   so concurrent writers never silently clobber each other's changes.
   */
  async function updateJson(relPath, mutatorFn, commitMessage) {
    const clean = normalizeRelPath(relPath);
    if (typeof mutatorFn !== 'function') {
      throw new Error('updateJson requires a mutator function.');
    }

    return withPathLock(clean, async () => {
      if (mode !== 'github') {
        const current = await api.readJson(clean);
        const next = await mutatorFn(current ? structuredClone(current) : null);
        if (next === undefined) {
          return { ok: true, skipped: true, value: current };
        }
        const res = await api.writeJson(clean, next, commitMessage);
        return { ...res, value: next };
      }

      const maxAttempts = 5;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        let current = null;
        let expectedSha = null;
        if (attempt === 1 && memFiles.has(clean) && !githubMissingCache.has(clean)) {
          try {
            current = JSON.parse(memFiles.get(clean));
          } catch {
            current = null;
          }
          expectedSha = githubShaCache.get(clean) ?? undefined;
        }
        if (expectedSha === undefined || attempt > 1 || !memFiles.has(clean)) {
          const remote = await githubGetFile(clean);
          if (remote) {
            try {
              current = JSON.parse(remote.content);
            } catch {
              current = null;
            }
            expectedSha = remote.sha || null;
          } else {
            current = null;
            expectedSha = null;
          }
        }

        const next = await mutatorFn(current ? structuredClone(current) : null);
        if (next === undefined) {
          return { ok: true, skipped: true, value: current };
        }
        const serialized = `${JSON.stringify(next, null, 2)}\n`;
        try {
          const putRes = await githubPutFile(clean, serialized, commitMessage || `Update ${clean}`, expectedSha);
          memFiles.set(clean, serialized);
          memFileTimestamps.set(clean, Date.now());
          githubMissingCache.delete(clean);
          githubEtagCache.delete(clean);
          invalidateGithubDirCache(clean);
          emitAfterWrite(clean);
          return { ok: true, mode, sha: putRes.sha, value: next };
        } catch (err) {
          if (err.isConflict && attempt < maxAttempts) {
            const jitterMs = 100 + Math.floor(Math.random() * 200);
            await new Promise((r) => setTimeout(r, jitterMs));
            continue;
          }
          throw err;
        }
      }
      return { ok: false, mode };
    });
  }

  async function getCache(key) {
    const safeKey = String(key || '').replace(/[^a-zA-Z0-9_-]/g, '');
    return readJson(`cache/${safeKey}.json`);
  }

  async function setCache(key, data) {
    const safeKey = String(key || '').replace(/[^a-zA-Z0-9_-]/g, '');
    return writeJson(`cache/${safeKey}.json`, data, `chore(cache): update ${safeKey}`);
  }

  async function getRosterCache(key) {
    const safeKey = String(key || '').replace(/[^a-zA-Z0-9_-]/g, '');
    return readJson(`cache/roster/${safeKey}.json`);
  }

  async function setRosterCache(key, data) {
    const safeKey = String(key || '').replace(/[^a-zA-Z0-9_-]/g, '');
    return writeJson(`cache/roster/${safeKey}.json`, data, `chore(roster-cache): update ${safeKey}`);
  }

  function getEventStatePath(eventId) {
    return `events/event-${String(eventId).replace(/[^0-9a-zA-Z_-]/g, '')}-state.json`;
  }

  function getAuditPath(eventId) {
    return `audit/audit-event-${String(eventId).replace(/[^0-9a-zA-Z_-]/g, '')}.jsonl`;
  }

  async function getEventState(eventId) {
    return (await readJson(getEventStatePath(eventId))) || { eventId: String(eventId), drivers: {}, updatedAt: null };
  }

  async function saveEventState(eventId, stateObj) {
    const payload = {
      ...stateObj,
      eventId: String(eventId),
      updatedAt: new Date().toISOString(),
    };
    return writeJson(getEventStatePath(eventId), payload, `chore(event): update event ${eventId} sidecar state`);
  }

  async function updateEventState(eventId, mutatorFn, commitMessage) {
    return api.updateJson(
      getEventStatePath(eventId),
      async (latest) => {
        const base = (latest && typeof latest === 'object')
          ? latest
          : { eventId: String(eventId), drivers: {}, updatedAt: null };
        const next = await mutatorFn(base);
        if (next === undefined) return undefined;
        return {
          ...next,
          eventId: String(eventId),
          updatedAt: new Date().toISOString(),
        };
      },
      commitMessage || `chore(event): update event ${eventId} sidecar state`,
    );
  }

  /**
   * Append a single timestamped JSON entry to audit/audit-event-<eventId>.jsonl.
   * On GitHub mode, retries on SHA conflict by re-fetching the latest remote lines
   * and appending our new line so concurrent edits never drop an audit record.
   */
  async function appendAuditEntry(eventId, entry) {
    const relPath = getAuditPath(eventId);
    githubMissingCache.delete(relPath);
    const enriched = {
      id: entry.id || `aud_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      timestamp: entry.timestamp || new Date().toISOString(),
      eventId: String(eventId),
      ...entry,
    };
    const line = JSON.stringify(enriched);

    if (mode === 'memory') {
      const prev = memFiles.get(relPath) || '';
      const next = prev ? `${prev.trimEnd()}\n${line}\n` : `${line}\n`;
      memFiles.set(relPath, next);
      emitAfterWrite(relPath);
      return { ok: true, entry: enriched };
    }

    if (mode === 'fs' || mode === 'hybrid') {
      const full = resolveLocalPath(relPath);
      await ensureLocalDirAsync(full);
      // If hybrid and file doesn't exist locally yet, bootstrap from GitHub first so we don't lose history
      if (mode === 'hybrid') {
        try {
          await fsp.access(full);
        } catch {
          await readText(relPath);
        }
      }
      await fsp.appendFile(full, `${line}\n`, 'utf8');
      fsReadCache.delete(relPath);
      emitAfterWrite(relPath);
      return { ok: true, entry: enriched };
    }

    // mode === 'github' with conflict-safe append retry
    const maxAttempts = 4;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const remote = await githubGetFile(relPath);
      const prevContent = remote ? remote.content : '';
      const nextContent = prevContent ? `${prevContent.trimEnd()}\n${line}\n` : `${line}\n`;
      try {
        const res = await githubPutFile(
          relPath,
          nextContent,
          `audit(event-${eventId}): ${enriched.entryType || 'change'} ${enriched.driver?.displayName || ''}`.trim(),
          remote ? remote.sha : null,
        );
        memFiles.set(relPath, nextContent);
        memFileTimestamps.set(relPath, Date.now());
        invalidateGithubDirCache(relPath);
        emitAfterWrite(relPath);
        return { ok: true, entry: enriched, sha: res.sha };
      } catch (err) {
        if (err.isConflict && attempt < maxAttempts) {
          continue;
        }
        throw err;
      }
    }
    return { ok: false, entry: enriched };
  }

  /**
   * Conflict-safe multi-line append (ideal for daily JSONL diagnostic logs).
   * - memory/fs/hybrid: serialized per-path via withPathLock and appended cleanly.
   * - github: retries up to 4 times on 409/422 SHA conflicts by re-fetching remote
   *   content and appending linesBlock so concurrent Cloud Run writers never clobber.
   */
  async function appendLines(relPath, linesText, commitMessage) {
    const clean = normalizeRelPath(relPath);
    const linesBlock = String(linesText ?? '').trim();
    if (!clean || !linesBlock) {
      return { ok: true, mode, appended: 0 };
    }
    githubMissingCache.delete(clean);

    return withPathLock(clean, async () => {
      if (mode === 'memory') {
        const prev = memFiles.get(clean) || '';
        const next = prev ? `${prev.trimEnd()}\n${linesBlock}\n` : `${linesBlock}\n`;
        memFiles.set(clean, next);
        memFileTimestamps.set(clean, Date.now());
        emitAfterWrite(clean);
        return { ok: true, mode, appended: linesBlock.split('\n').length };
      }

      if (mode === 'fs' || mode === 'hybrid') {
        const full = resolveLocalPath(clean);
        await ensureLocalDirAsync(full);
        if (mode === 'hybrid' && !(configLocalOnly && (isConfigPath(clean) || isLogsPath(clean)))) {
          try {
            await fsp.access(full);
          } catch {
            await readText(clean);
          }
        }
        await fsp.appendFile(full, `${linesBlock}\n`, 'utf8');
        fsReadCache.delete(clean);
        emitAfterWrite(clean);
        return { ok: true, mode, appended: linesBlock.split('\n').length };
      }

      // mode === 'github' with conflict-safe append retry
      const maxAttempts = 4;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const remote = await githubGetFile(clean);
        const prevContent = remote ? remote.content : '';
        const nextContent = prevContent ? `${prevContent.trimEnd()}\n${linesBlock}\n` : `${linesBlock}\n`;
        try {
          const res = await githubPutFile(
            clean,
            nextContent,
            commitMessage || `Append ${clean}`,
            remote ? remote.sha : null,
          );
          memFiles.set(clean, nextContent);
          memFileTimestamps.set(clean, Date.now());
          githubEtagCache.delete(clean);
          invalidateGithubDirCache(clean);
          emitAfterWrite(clean);
          return { ok: true, mode, sha: res.sha, appended: linesBlock.split('\n').length };
        } catch (err) {
          if (err.isConflict && attempt < maxAttempts) {
            const jitterMs = 80 + Math.floor(Math.random() * 150);
            await new Promise((r) => setTimeout(r, jitterMs));
            continue;
          }
          throw err;
        }
      }
      return { ok: false, mode, appended: 0 };
    });
  }

  async function getAuditEntries(eventId, filters = {}) {
    const relPath = getAuditPath(eventId);
    const raw = await readText(relPath);
    if (!raw) return [];

    let entries = raw
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter(Boolean);

    if (filters.entryType) {
      entries = entries.filter((e) => e.entryType === filters.entryType);
    }
    if (filters.driverName) {
      const target = String(filters.driverName).toLowerCase();
      entries = entries.filter((e) =>
        (e.driver?.name || '').toLowerCase().includes(target)
        || (e.driver?.displayName || '').toLowerCase().includes(target));
    }
    if (filters.actorUserId) {
      const target = String(filters.actorUserId).toLowerCase();
      entries = entries.filter((e) => (e.actor?.userId || '').toLowerCase() === target);
    }
    if (filters.limit && Number(filters.limit) > 0) {
      entries = entries.slice(-Number(filters.limit));
    }
    return entries;
  }

  // --- In-App Pull / Push Sync (for Hybrid / Local Dev with GitHub Repo) ---
  async function pullFromGithub(relPaths = null) {
    if (!hasFs || !hasGithub) {
      return { ok: false, error: 'Pull requires both DATA_DIR and GITHUB_DATA_REPO/GITHUB_DATA_TOKEN to be configured.' };
    }

    const skipped = [];
    let skippedConfig = false;
    let targets = Array.isArray(relPaths) && relPaths.length > 0 ? relPaths.map(normalizeRelPath) : null;
    if (targets && configLocalOnly) {
      const allowed = [];
      for (const relPath of targets) {
        if (isConfigPath(relPath)) {
          skipped.push({ path: relPath, reason: 'config_local_only' });
          skippedConfig = true;
        } else {
          allowed.push(relPath);
        }
      }
      targets = allowed;
      if (targets.length === 0) {
        return {
          ok: false,
          configLocalOnly: true,
          skipped,
          error: 'Config files (config/*) are local-only in development mode and cannot be pulled from production GitHub storage.',
        };
      }
    }
    if (!targets) {
      githubMissingCache.clear();
      const dirCalls = [
        githubListDir('cache'),
        githubListDir('cache/roster'),
        githubListDir('events'),
        githubListDir('audit'),
        githubListDir('users'),
        githubListDir('notifications'),
      ];
      if (!configLocalOnly) {
        dirCalls.push(githubListDir('config'));
        dirCalls.push(githubListDir('logs'));
      } else {
        skippedConfig = true;
      }
      const listed = await Promise.all(dirCalls);
      targets = listed.flat().map((f) => f.path);
    }

    const meta = readSyncMeta();
    const pulled = [];
    const missing = [];

    for (const relPath of targets) {
      const remote = await githubGetFile(relPath);
      if (!remote) {
        missing.push(relPath);
        continue;
      }
      if (relPath === 'config/secrets.enc.json' && validateVaultContent && !validateVaultContent(remote.content)) {
        skipped.push({ path: relPath, reason: 'master_key_mismatch' });
        continue;
      }
      await writeLocalTextAtomic(relPath, remote.content);
      githubMissingCache.delete(relPath);
      meta.files[relPath] = { sha: remote.sha, syncedAt: new Date().toISOString() };
      pulled.push({ path: relPath, sha: remote.sha, bytes: remote.content.length });
    }

    meta.lastPulledAt = new Date().toISOString();
    writeSyncMeta(meta);
    return { ok: true, pulled, missing, skipped, skippedConfig, lastPulledAt: meta.lastPulledAt };
  }

  async function pushToGithub(relPath, { force = false, message = '' } = {}) {
    if (!hasFs || !hasGithub) {
      return { ok: false, error: 'Push requires both DATA_DIR and GITHUB_DATA_REPO/GITHUB_DATA_TOKEN to be configured.' };
    }
    const clean = normalizeRelPath(relPath);
    githubMissingCache.delete(clean);
    if (configLocalOnly && isConfigPath(clean)) {
      return {
        ok: false,
        configLocalOnly: true,
        path: clean,
        error: 'Config files (config/*) are local-only in development mode and cannot be pushed to production GitHub storage.',
      };
    }
    if (configLocalOnly && isLogsPath(clean)) {
      return {
        ok: false,
        configLocalOnly: true,
        path: clean,
        error: 'Diagnostic log files (logs/*) are local-only in development mode so dev logs never overwrite production logs.',
      };
    }
    const localContent = await readLocalTextCached(clean);
    if (localContent === null) {
      return { ok: false, error: `Local file not found: ${clean}` };
    }
    const meta = readSyncMeta();
    const expectedSha = meta.files[clean]?.sha || null;

    // Inspect live remote SHA to detect concurrent production edits before overwriting
    const remote = await githubGetFile(clean);
    const remoteSha = remote ? remote.sha : null;

    if (!force && remoteSha && remoteSha !== expectedSha) {
      return {
        ok: false,
        conflict: true,
        path: clean,
        expectedSha,
        remoteSha,
        message: `Remote file ${clean} has been modified on ${githubRepo} (${githubBranch}) since your last pull.`,
      };
    }

    const putRes = await githubPutFile(
      clean,
      localContent,
      message || `sync(dev->live): push ${clean}`,
      remoteSha,
    );

    meta.files[clean] = { sha: putRes.sha, syncedAt: new Date().toISOString() };
    meta.lastPushedAt = new Date().toISOString();
    writeSyncMeta(meta);
    return { ok: true, path: clean, sha: putRes.sha, lastPushedAt: meta.lastPushedAt };
  }

  async function listFiles(dirPrefix = '') {
    const cleanDir = normalizeRelPath(dirPrefix);
    const results = new Map();

    if (mode === 'memory') {
      for (const [k, v] of memFiles.entries()) {
        if (!cleanDir || k.startsWith(`${cleanDir}/`) || k === cleanDir) {
          results.set(k, { path: k, bytes: typeof v === 'string' ? v.length : 0, source: 'memory' });
        }
      }
      return Array.from(results.values()).sort((a, b) => a.path.localeCompare(b.path));
    }

    if (hasFs) {
      const targetDir = cleanDir ? resolveLocalPath(cleanDir) : path.resolve(dataDir);
      let isDir = false;
      try {
        isDir = (await fsp.stat(targetDir)).isDirectory();
      } catch {
        isDir = false;
      }
      if (isDir) {
        const entries = await fsp.readdir(targetDir, { withFileTypes: true });
        await Promise.all(entries.map(async (ent) => {
          if (!ent.isFile() || ent.name.startsWith('.')) return;
          const rel = cleanDir ? `${cleanDir}/${ent.name}` : ent.name;
          try {
            const stat = await fsp.stat(path.join(targetDir, ent.name));
            results.set(rel, {
              path: rel,
              bytes: stat.size,
              updatedAt: stat.mtime.toISOString(),
              source: 'local',
            });
          } catch {
            // Skip file removed mid-scan
          }
        }));
      }
    }

    if (mode === 'github' || (mode === 'hybrid' && results.size === 0 && !(configLocalOnly && isConfigPath(cleanDir)))) {
      try {
        const remoteFiles = await githubListDir(cleanDir);
        for (const rf of remoteFiles) {
          if (!results.has(rf.path)) {
            results.set(rf.path, { path: rf.path, sha: rf.sha, bytes: rf.size || 0, source: 'github' });
          }
        }
      } catch (err) {
        console.warn(`[Storage] listFiles(${cleanDir}) GitHub warning:`, err.message);
      }
    }

    return Array.from(results.values()).sort((a, b) => a.path.localeCompare(b.path));
  }

  async function listEventStateIds() {
    const files = await listFiles('events');
    const ids = new Set();
    for (const f of files) {
      const m = String(f.path || '').match(/^events\/event-(\d+)-state\.json$/);
      if (m) ids.add(m[1]);
    }
    return ids;
  }

  function getStatus() {
    const meta = readSyncMeta();
    const filesObj = meta.files || {};
    return {
      mode,
      hasFs,
      hasGithub,
      isProduction,
      configLocalOnly,
      dataDir: hasFs ? dataDir : null,
      configuredGithubRepo: githubRepo || null,
      githubRepo: hasGithub ? githubRepo : null,
      githubBranch: hasGithub ? githubBranch : null,
      githubTokenStatus,
      trackedSyncFiles: Object.keys(filesObj).length,
      trackedFiles: Object.entries(filesObj).map(([filePath, info]) => ({
        path: filePath,
        sha: info?.sha || null,
        syncedAt: info?.syncedAt || null,
      })),
      lastPulledAt: meta.lastPulledAt,
      lastPushedAt: meta.lastPushedAt,
    };
  }

  async function deleteFile(relPath, commitMessage) {
    const clean = normalizeRelPath(relPath);
    if (!clean) return { ok: false, deleted: false, reason: 'invalid_path' };

    memFiles.delete(clean);
    memFileTimestamps.delete(clean);
    fsReadCache.delete(clean);
    githubEtagCache.delete(clean);
    invalidateGithubDirCache(clean);

    let deletedLocal = false;
    if (hasFs) {
      try {
        await fsp.unlink(resolveLocalPath(clean));
        deletedLocal = true;
      } catch (err) {
        if (!err || err.code !== 'ENOENT') throw err;
      }
      const meta = readSyncMeta();
      if (meta.files && Object.prototype.hasOwnProperty.call(meta.files, clean)) {
        delete meta.files[clean];
        writeSyncMeta(meta);
      }
    }

    if (mode === 'memory' || mode === 'fs') {
      return { ok: true, mode, deleted: mode === 'memory' ? true : deletedLocal };
    }

    if (!hasGithub) {
      return { ok: true, mode, deleted: deletedLocal };
    }

    if (mode === 'hybrid' && configLocalOnly && isConfigPath(clean)) {
      return { ok: true, mode, deleted: deletedLocal, skippedRemote: 'config_local_only' };
    }

    const githubDeleteAttempt = async (shaToDelete) => {
      const url = `https://api.github.com/repos/${githubRepo}/contents/${encodeGitHubPath(clean)}`;
      const res = await fetchImpl(url, {
        method: 'DELETE',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${githubToken}`,
          'Content-Type': 'application/json',
          'User-Agent': 'troop-api-storage',
          'X-GitHub-Api-Version': '2022-11-28',
        },
        body: JSON.stringify({
          message: commitMessage || `Delete ${clean}`,
          sha: shaToDelete,
          branch: githubBranch,
        }),
      });
      if (res.status === 404) return { notFound: true };
      if (res.status === 409 || res.status === 422) return { conflict: true };
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`GitHub DELETE ${clean} failed (${res.status}): ${errText.slice(0, 200)}`);
      }
      return { deleted: true };
    };

    let sha = githubShaCache.get(clean) || null;
    if (!sha) {
      const remote = await githubGetFile(clean);
      sha = remote ? remote.sha : null;
    }
    if (!sha) {
      githubShaCache.delete(clean);
      githubMissingCache.set(clean, Date.now());
      return { ok: true, mode, deleted: deletedLocal, reason: 'not_found' };
    }

    let delRes = await githubDeleteAttempt(sha);
    if (delRes.conflict) {
      const latest = await githubGetFile(clean);
      if (!latest?.sha) {
        githubShaCache.delete(clean);
        githubMissingCache.set(clean, Date.now());
        return { ok: true, mode, deleted: deletedLocal, reason: 'not_found' };
      }
      delRes = await githubDeleteAttempt(latest.sha);
      if (delRes.conflict) {
        throw new Error(`GitHub DELETE ${clean} failed due to repeated SHA conflict.`);
      }
    }

    githubShaCache.delete(clean);
    githubEtagCache.delete(clean);
    githubMissingCache.set(clean, Date.now());
    invalidateGithubDirCache(clean);
    return {
      ok: true,
      mode,
      deleted: Boolean(delRes.deleted || deletedLocal),
      ...(delRes.notFound && !deletedLocal ? { reason: 'not_found' } : {}),
    };
  }

  async function squashGithubHistory({ message } = {}) {
    if (!hasGithub) {
      return { ok: false, error: 'GitHub data repository is not configured.' };
    }
    const headers = {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${githubToken}`,
      'Content-Type': 'application/json',
      'User-Agent': 'troop-api-storage',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    const apiBase = `https://api.github.com/repos/${githubRepo}`;
    const branchEnc = encodeURIComponent(githubBranch);

    const refRes = await fetchImpl(`${apiBase}/git/ref/heads/${branchEnc}`, { method: 'GET', headers });
    if (!refRes.ok) {
      const errText = await refRes.text().catch(() => '');
      throw new Error(`GitHub GET ref heads/${githubBranch} failed (${refRes.status}): ${errText.slice(0, 200)}`);
    }
    const refJson = await refRes.json();
    const headSha = refJson?.object?.sha;
    if (!headSha) {
      throw new Error(`Could not resolve HEAD commit SHA for branch ${githubBranch}.`);
    }

    const commitRes = await fetchImpl(`${apiBase}/git/commits/${headSha}`, { method: 'GET', headers });
    if (!commitRes.ok) {
      const errText = await commitRes.text().catch(() => '');
      throw new Error(`GitHub GET commit ${headSha} failed (${commitRes.status}): ${errText.slice(0, 200)}`);
    }
    const commitJson = await commitRes.json();
    const treeSha = commitJson?.tree?.sha;
    const parents = Array.isArray(commitJson?.parents) ? commitJson.parents : [];
    if (!treeSha) {
      throw new Error(`Could not resolve root tree SHA for commit ${headSha}.`);
    }

    if (parents.length === 0) {
      return {
        ok: true,
        alreadySquashed: true,
        previousHeadSha: headSha,
        newHeadSha: headSha,
        treeSha,
      };
    }

    const createRes = await fetchImpl(`${apiBase}/git/commits`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        message: message || 'chore(storage): squash data repository history',
        tree: treeSha,
        parents: [],
      }),
    });
    if (!createRes.ok) {
      const errText = await createRes.text().catch(() => '');
      throw new Error(`GitHub POST orphan commit failed (${createRes.status}): ${errText.slice(0, 200)}`);
    }
    const createdJson = await createRes.json();
    const newCommitSha = createdJson?.sha;
    if (!newCommitSha) {
      throw new Error('GitHub POST orphan commit returned no SHA.');
    }

    const patchRes = await fetchImpl(`${apiBase}/git/refs/heads/${branchEnc}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ sha: newCommitSha, force: true }),
    });
    if (!patchRes.ok) {
      const errText = await patchRes.text().catch(() => '');
      throw new Error(`GitHub PATCH ref heads/${githubBranch} failed (${patchRes.status}): ${errText.slice(0, 200)}`);
    }

    githubEtagCache.clear();
    githubDirCache.clear();
    return {
      ok: true,
      alreadySquashed: false,
      previousHeadSha: headSha,
      newHeadSha: newCommitSha,
      treeSha,
    };
  }

  const api = {
    mode,
    getStatus,
    listFiles,
    listEventStateIds,
    readText,
    writeText,
    appendLines,
    deleteFile,
    onAfterWrite,
    readJson,
    writeJson,
    updateJson,
    getCache,
    setCache,
    getRosterCache,
    setRosterCache,
    getEventState,
    saveEventState,
    updateEventState,
    getEventStatePath,
    getAuditPath,
    appendAuditEntry,
    getAuditEntries,
    pullFromGithub,
    pushToGithub,
    squashGithubHistory,
  };
  return api;
}

export const storage = createStorage();
