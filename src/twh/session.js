import { CookieJar } from 'tough-cookie';
import {
  DEFAULT_APP_SETTINGS,
  isProductionRuntime,
} from '../config/settings.js';

let _cheerioPromise = null;
export function loadCheerio() {
  if (!_cheerioPromise) {
    _cheerioPromise = import('cheerio').catch((err) => {
      _cheerioPromise = null;
      throw err;
    });
  }
  return _cheerioPromise;
}

let _gotScrapingPromise = null;
export function loadGotScraping() {
  if (!_gotScrapingPromise) {
    _gotScrapingPromise = import('got-scraping')
      .then((mod) => mod.gotScraping)
      .catch((err) => {
        _gotScrapingPromise = null;
        throw err;
      });
  }
  return _gotScrapingPromise;
}

export function parseCsv(text) {
  const lines = [];
  let row = [];
  let cell = '';
  let inQuotes = false;
  const cleanText = (text || '').replace(/^\uFEFF/, '');

  for (let i = 0; i < cleanText.length; i++) {
    const c = cleanText[i];
    const next = cleanText[i + 1];

    if (inQuotes) {
      if (c === '"' && next === '"') {
        cell += '"';
        i++;
      } else if (c === '"') {
        inQuotes = false;
      } else {
        cell += c;
      }
    } else {
      if (c === '"') {
        inQuotes = true;
      } else if (c === ',') {
        row.push(cell.trim());
        cell = '';
      } else if (c === '\r' && next === '\n') {
        row.push(cell.trim());
        lines.push(row);
        row = [];
        cell = '';
        i++;
      } else if (c === '\n' || c === '\r') {
        row.push(cell.trim());
        lines.push(row);
        row = [];
        cell = '';
      } else {
        cell += c;
      }
    }
  }
  if (cell || row.length > 0) {
    row.push(cell.trim());
    lines.push(row);
  }

  if (lines.length === 0) return [];

  const headers = lines[0].map((h) => h.replace(/^["']|["']$/g, '').trim());
  const records = [];

  for (let r = 1; r < lines.length; r++) {
    const rData = lines[r];
    if (rData.length === 1 && !rData[0]) continue;
    const obj = {};
    for (let c = 0; c < headers.length; c++) {
      obj[headers[c]] = rData[c] !== undefined ? rData[c] : '';
    }
    records.push(obj);
  }

  return records;
}

export async function makeClient() {
  const gotScraping = await loadGotScraping();
  const cookieJar = new CookieJar();

  return gotScraping.extend({
    cookieJar,
    timeout: {
      request: 20000,
    },
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
    },
  });
}

export function getFirstAndLast(rawName) {
  if (!rawName) return { first: '', last: '' };
  const trimmed = rawName.trim();
  if (trimmed.includes(',')) {
    const parts = trimmed.split(',').map((s) => s.trim().toLowerCase());
    return { last: parts[0] || '', first: parts.slice(1).join(' ') || '' };
  }
  const parts = trimmed.split(/\s+/).map((s) => s.toLowerCase());
  return { first: parts.slice(0, parts.length - 1).join(' ') || '', last: parts[parts.length - 1] || '' };
}

export function buildEasyFormBasePayload($, form, { includeDisabled = false } = {}) {
  const payload = {};
  form.find('input, select, textarea').each((_, el) => {
    const $el = $(el);
    const name = $el.attr('name');
    if (!name || (!includeDisabled && $el.is(':disabled'))) return;
    const type = ($el.attr('type') || el.tagName).toLowerCase();
    if (type === 'radio') {
      if ($el.attr('checked') !== undefined) {
        payload[name] = $el.val() ?? '';
      }
    } else if (type === 'checkbox') {
      if ($el.attr('checked') !== undefined) {
        payload[name] = $el.val() || 'Y';
      }
    } else if (type === 'submit' || type === 'button' || type === 'reset' || type === 'image' || type === 'file') {
      // Omit non-data action/file buttons (multipart builders re-attach empty file fields)
    } else if (el.tagName.toLowerCase() === 'select') {
      const selOpt = $el.find('option:selected').first();
      payload[name] = selOpt.length ? (selOpt.attr('value') ?? selOpt.val() ?? '') : ($el.val() ?? '');
    } else {
      payload[name] = $el.val() ?? '';
    }
  });
  return payload;
}

export function parseOnLoadRequiredRules($) {
  const rules = new Map();
  if (!$) return rules;
  const inlineScripts = $('script:not([src])')
    .map((_, el) => $(el).html() || '')
    .get()
    .join('\n');
  if (!inlineScripts) return rules;

  const blockRegex = /if\s*\(\s*onLoad\s*\)\s*\{([^}]*)\}|if\s*\(\s*onLoad\s*\)\s*(easySetRequired\([^)]*\))/gi;
  let blockMatch;
  while ((blockMatch = blockRegex.exec(inlineScripts)) !== null) {
    const body = blockMatch[1] || blockMatch[2] || '';
    const callRegex = /easySetRequired\s*\(\s*(['"])([A-Za-z0-9_]+)\1\s*,\s*(true|false)\s*\)/gi;
    let callMatch;
    while ((callMatch = callRegex.exec(body)) !== null) {
      rules.set(callMatch[2], callMatch[3].toLowerCase() === 'true');
    }
  }
  return rules;
}

export function applyEasyFormOnLoadRules($, payload) {
  const adjusted = [];
  if (!payload || typeof payload !== 'object') return adjusted;
  const rules = parseOnLoadRequiredRules($);
  for (const [fieldName, isRequired] of rules.entries()) {
    const rvalKey = `RVAL${fieldName}`;
    if (Object.prototype.hasOwnProperty.call(payload, rvalKey)) {
      const nextVal = isRequired ? 'Y' : 'N';
      if (payload[rvalKey] !== nextVal) {
        payload[rvalKey] = nextVal;
        adjusted.push(rvalKey);
      }
    }
  }
  return adjusted;
}

export function buildEasyFormSubmitOptions($, form, payload) {
  const enctype = String(form?.attr?.('enctype') || '').toLowerCase();
  if (!enctype.includes('multipart/form-data')) {
    return { isMultipart: false, postOptions: { form: payload } };
  }
  const fd = new FormData();
  for (const [k, v] of Object.entries(payload || {})) {
    fd.append(k, String(v ?? ''));
  }
  const seenFiles = new Set();
  form.find('input[type="file"]').each((_, el) => {
    const fileName = $(el).attr('name');
    if (!fileName || seenFiles.has(fileName)) return;
    seenFiles.add(fileName);
    fd.append(fileName, new Blob([]), '');
  });
  return { isMultipart: true, postOptions: { body: fd } };
}

export async function extractTwhFormValidationError(html) {
  if (!html || typeof html !== 'string') return '';
  const cheerio = await loadCheerio();
  const $ = cheerio.load(html);

  const inlineScripts = $('script:not([src])')
    .map((_, el) => $(el).html() || '')
    .get()
    .join('\n');
  const alertMatch = inlineScripts.match(/alert\(\s*(['"])([\s\S]*?)\1\s*\)/);
  if (alertMatch && alertMatch[2]) {
    const msg = alertMatch[2]
      .replace(/\\r\\n|\\n|\\r/g, ' ')
      .replace(/\\(['"])/g, '$1')
      .replace(/\s+/g, ' ')
      .trim();
    if (msg) return msg.slice(0, 220);
  }

  for (const sel of ['.alert-danger', '.alert-warning', '[id*="Error" i]', 'span[style*="color:red" i]', 'span[style*="color: red" i]', 'font[color="red" i]']) {
    const el = $(sel).filter((_, node) => {
      const txt = $(node).text().replace(/\s+/g, ' ').trim();
      return txt.length > 0 && txt.length < 400;
    }).first();
    if (el.length) {
      return el.text().replace(/\s+/g, ' ').trim().slice(0, 220);
    }
  }

  const knownRequiredLabels = {
    ENTRY195658: 'Registered Gender',
    ENTRY193725: 'First Name',
    ENTRY193728: 'Last Name',
  };
  const missingLabels = [];
  const form = $('form#easyform');
  const onLoadRules = parseOnLoadRequiredRules($);
  if (form.length) {
    form.find('input[name^="RVALENTRY"][value="Y"]').each((_, el) => {
      const rvalName = $(el).attr('name') || '';
      const entryName = rvalName.replace(/^RVAL/, '');
      if (onLoadRules.get(entryName) === false) return; // TWH's own browser onLoad makes this optional
      const controls = form.find(`[name="${entryName}"]`);
      if (!controls.length) return;
      const firstCtrl = controls.first();
      const ctrlType = (firstCtrl.attr('type') || firstCtrl[0]?.tagName || '').toLowerCase();
      let hasVal = false;
      if (ctrlType === 'radio' || ctrlType === 'checkbox') {
        hasVal = controls.toArray().some((c) => $(c).attr('checked') !== undefined);
      } else if (firstCtrl[0]?.tagName?.toLowerCase() === 'select') {
        const selOpt = firstCtrl.find('option:selected').first();
        hasVal = Boolean(selOpt.length && String(selOpt.attr('value') ?? selOpt.val() ?? '').trim());
      } else {
        hasVal = Boolean(String(firstCtrl.val() ?? '').trim());
      }
      if (!hasVal) {
        const ctrlId = firstCtrl.attr('id') || entryName;
        const forLbl = $(`label[for="${ctrlId}"]`).text().replace(/\s+/g, ' ').replace(/^\*\s*/, '').trim();
        const rowLbl = firstCtrl.closest('tr').find('td, th, label, span').first().text().replace(/\s+/g, ' ').replace(/^\*\s*/, '').trim();
        const cleanLbl = knownRequiredLabels[entryName]
          || (forLbl && forLbl.length <= 60 ? forLbl : '')
          || (rowLbl && rowLbl.length <= 60 ? rowLbl : '')
          || entryName;
        if (!missingLabels.includes(cleanLbl)) {
          missingLabels.push(cleanLbl);
        }
      }
    });
  }
  if (missingLabels.length > 0) {
    return `Missing required TroopWebHost field: ${missingLabels.join(', ')} (set it on TroopWebHost first)`.slice(0, 220);
  }
  return '';
}

export function createTwhSession({
  getCachedAppSettings,
  getRuntimeSecrets,
  getTwhSessionTtlMs,
  diagnosticsLogger = null,
  canRecordAutoServerDiag = () => false,
  isTestEnvironment = false,
  isPlaintextTestEnvAllowed = () => false,
}) {
  function getTroopWebHostConfig() {
    const allowTestPlain = isPlaintextTestEnvAllowed();
    const troopUrl = String((getCachedAppSettings?.() || null)?.twhTroopUrl || (allowTestPlain ? process.env.TWH_TROOP_URL : '') || '').trim();
    const username = String((getCachedAppSettings?.() || null)?.twhUsername || (allowTestPlain ? process.env.TWH_USERNAME : '') || '').trim();
    const password = String((getRuntimeSecrets?.() || {})?.twhPassword || (allowTestPlain ? process.env.TWH_PASSWORD : '') || '').trim();

    if (!troopUrl || !username || !password) {
      throw new Error('TroopWebHost environment variables are not configured.');
    }

    return { troopUrl, username, password };
  }

  function getTroopWebHostRootUrl(troopUrl) {
    const url = new URL(troopUrl);
    const pathname = url.pathname
      .replace(/\/Index\.htm(?:l)?$/i, '')
      .replace(/\/+$/, '');

    return `${url.origin}${pathname}`;
  }

  let cachedTwhSession = null;
  let cachedTwhSessionExpiresAt = 0;
  let cachedTwhSessionKey = '';
  let activeTwhAuthPromise = null;
  let activeTwhAuthKey = '';

  let twhKeepAliveInterval = null;

  function ensureTwhKeepAlive() {
    if (twhKeepAliveInterval) return;
    // Proactive background keep-alive every 5 minutes:
    // If session exists and has less than 8 minutes of TTL remaining, refresh it in the background
    twhKeepAliveInterval = setInterval(async () => {
      try {
        if (cachedTwhSession && Date.now() > (cachedTwhSessionExpiresAt - 8 * 60 * 1000)) {
          const config = getTroopWebHostConfig();
          await authenticateTroopWebHost(config, true);
          console.log('[TWH Session] Proactively refreshed background session.');
        }
      } catch {
        // Background refresh is best-effort
      }
    }, 5 * 60 * 1000);
    if (twhKeepAliveInterval.unref) {
      twhKeepAliveInterval.unref();
    }
  }

  function invalidateTwhSession() {
    cachedTwhSession = null;
    cachedTwhSessionExpiresAt = 0;
    cachedTwhSessionKey = '';
  }

  async function authenticateTroopWebHost({ troopUrl, username, password }, forceFresh = false, cacheSession = true) {
    if (!troopUrl || !username || !password) {
      throw new Error('Missing troopUrl, username, or password.');
    }

    const sessionKey = `${troopUrl}|${username}`;
    if (cacheSession && !forceFresh && cachedTwhSession && cachedTwhSessionKey === sessionKey && Date.now() < cachedTwhSessionExpiresAt) {
      return cachedTwhSession;
    }

    if (cacheSession && activeTwhAuthPromise && activeTwhAuthKey === sessionKey) {
      return activeTwhAuthPromise;
    }

    const runAuth = async () => {
      const client = await makeClient();
      const cheerio = await loadCheerio();
      const rootUrl = getTroopWebHostRootUrl(troopUrl);

      let $;
      let loginResponse;
      let html = '';

      for (let attempt = 1; attempt <= 2; attempt += 1) {
        const homeResponse = await client.get(`${rootUrl}/Index.htm`);
        html = typeof homeResponse.body === 'string' ? homeResponse.body : String(homeResponse.body ?? '');

        if (!html) {
          if (attempt < 2) {
            await new Promise((r) => setTimeout(r, 500));
            continue;
          }
          throw new Error('Unable to load TroopWebHost landing page.');
        }

        $ = cheerio.load(html);
        loginResponse = homeResponse;

        if ($('form').length === 0) {
          const redirectResponse = await client.get(`${rootUrl}/Redirect.htm`);
          const redirectBody = String(redirectResponse.body ?? '');
          const $redirect = cheerio.load(redirectBody);
          const redirectAction = $redirect('form').attr('action');
          let loginUrl = redirectAction ? new URL(redirectAction, redirectResponse.url).toString() : '';

          if (!loginUrl) {
            console.warn('[TWH Auth] Redirect.htm missing form:', {
              attempt,
              status: redirectResponse.statusCode,
              url: redirectResponse.url,
              snippet: redirectBody.replace(/\s+/g, ' ').slice(0, 200),
            });
            if (attempt < 2) {
              await new Promise((r) => setTimeout(r, 600));
              continue;
            }
            // Fallback to standard TroopWebHost Application_ID landing URL if Redirect.htm was rate-limited/empty
            const fallbackOrigin = new URL(rootUrl).origin;
            if (/troopwebhost\.org$/i.test(new URL(rootUrl).hostname)) {
              loginUrl = `${fallbackOrigin}/Index.aspx?Application_ID=2858`;
            } else {
              throw new Error('TroopWebHost landing page did not provide a login redirect.');
            }
          }

          loginResponse = await client.get(loginUrl);
          html = typeof loginResponse.body === 'string'
            ? loginResponse.body
            : String(loginResponse.body ?? '');
          $ = cheerio.load(html);
        }

        if ($('form').length > 0) break;
        if (attempt < 2) {
          await new Promise((r) => setTimeout(r, 600));
        }
      }

      const loginForm = $('form').first();
      if (loginForm.length === 0) {
        throw new Error('TroopWebHost login form was not found.');
      }

      const loginPayload = {};

      loginForm.find('input').each((_, element) => {
        const name = $(element).attr('name');
        if (!name) {
          return;
        }

        loginPayload[name] = $(element).attr('value') || '';
      });

      const userInputName = loginForm.find('input[type="text"][name*="User" i]').attr('name') || 'txtUser';
      const passInputName = loginForm.find('input[type="password"]').attr('name') || 'txtPassword';

      loginPayload[userInputName] = username;
      loginPayload[passInputName] = password;
      loginPayload.Selected_Action = 'login';
      loginPayload.Selected_Button_ID = loginForm.find('input[name="login"]').attr('id') || 'login';

      const formAction = loginForm.attr('action') || loginResponse.url;
      const postUrl = new URL(formAction, loginResponse.url).toString();

      const loginPostResponse = await client.post(postUrl, {
        form: loginPayload,
        followRedirect: false,
        headers: {
          Referer: `${rootUrl}/Index.htm`,
        },
      });

      let sessionResult;
      if (loginPostResponse.statusCode >= 300 && loginPostResponse.statusCode < 400) {
        const redirectUrl = loginPostResponse.headers.location;
        if (!redirectUrl) {
          throw new Error('TroopWebHost login did not provide a redirect.');
        }

        const authenticatedResponse = await client.get(new URL(redirectUrl, postUrl).toString(), {
          followRedirect: false,
        });
        const bodyStr = String(authenticatedResponse.body || '');
        const isLoggedIn = !/Invalid User ID|invalid password|Log On\s*</i.test(bodyStr)
          && (/Log Off|Menu_Item_ID=|formCustom\.aspx/i.test(bodyStr) || authenticatedResponse.statusCode === 200);

        sessionResult = { client, rootUrl, loginUrl: authenticatedResponse.url, authenticatedResponse, isLoggedIn };
      } else {
        const bodyStr = String(loginPostResponse.body || '');
        const isLoggedIn = /Log Off/i.test(bodyStr) && !/Invalid User ID|invalid password/i.test(bodyStr);
        sessionResult = { client, rootUrl, loginUrl: loginResponse.url, authenticatedResponse: loginPostResponse, isLoggedIn };
      }

      if (cacheSession) {
        cachedTwhSession = sessionResult;
        cachedTwhSessionKey = sessionKey;
        cachedTwhSessionExpiresAt = Date.now() + getTwhSessionTtlMs();
        ensureTwhKeepAlive();
        if (!sessionResult.isLoggedIn) {
          diagnosticsLogger.record({
            level: 'critical',
            source: 'twh',
            category: 'twh_service_auth_failed',
            message: 'TroopWebHost rejected the configured server service account login.',
          });
        } else if (canRecordAutoServerDiag()) {
          diagnosticsLogger.record({
            level: 'info',
            source: 'twh',
            category: 'twh_session_ready',
            message: 'Authenticated TroopWebHost service session.',
          });
        }
      }

      return sessionResult;
    };

    if (!cacheSession) {
      return runAuth();
    }

    activeTwhAuthKey = sessionKey;
    activeTwhAuthPromise = runAuth().catch((err) => {
      diagnosticsLogger?.record?.({
        level: 'critical',
        source: 'twh',
        category: 'twh_service_auth_error',
        message: err?.message || 'TroopWebHost service account authentication failed.',
        stack: err?.stack || '',
      });
      throw err;
    }).finally(() => {
      if (activeTwhAuthKey === sessionKey) {
        activeTwhAuthPromise = null;
        activeTwhAuthKey = '';
      }
    });
    return activeTwhAuthPromise;
  }

  async function downloadReportExport({ client, rootUrl, loginUrl }, menuItemId) {
    let lastError;

    for (const format of ['CSV', 'XLS']) {
      try {
        const reportUrl = new URL(
          `/FormReport.aspx?Menu_Item_ID=${menuItemId}&Stack=1&ReportFormat=${format}`,
          loginUrl,
        ).toString();
        const reportResponse = await client.get(reportUrl, {
          responseType: 'buffer',
          headers: {
            Referer: `${rootUrl}/Index.htm`,
          },
          timeout: { request: 25000 },
        });

        const reportBody = reportResponse.body ?? reportResponse.rawBody;
        const reportBuffer = Buffer.isBuffer(reportBody)
          ? reportBody
          : Buffer.from(reportBody ?? '');
        const contentType = String(reportResponse.headers['content-type'] || '');

        if (
          reportResponse.statusCode >= 200
          && reportResponse.statusCode < 300
          && reportBuffer.length > 0
          && !contentType.includes('text/html')
        ) {
          return reportBuffer;
        }

        lastError = new Error(`TroopWebHost returned an unusable ${format} export response for menu item ${menuItemId}.`);
      } catch (error) {
        lastError = error;
      }
    }

    return null;
  }

  async function downloadRosterExport(session) {
    const buf = await downloadReportExport(session, 45897);
    if (!buf) {
      throw new Error('TroopWebHost roster export (Menu_Item_ID=45897) could not be retrieved.');
    }
    return buf;
  }

  function getTwhSessionStatus() {
    const ttlMs = getTwhSessionTtlMs();
    return {
      cachedAt: cachedTwhSessionExpiresAt ? new Date(cachedTwhSessionExpiresAt - ttlMs).toISOString() : null,
      count: cachedTwhSession ? 1 : 0,
    };
  }

  return {
    getTroopWebHostConfig,
    getTroopWebHostRootUrl,
    ensureTwhKeepAlive,
    invalidateTwhSession,
    authenticateTroopWebHost,
    downloadReportExport,
    downloadRosterExport,
    getTwhSessionStatus,
  };
}
