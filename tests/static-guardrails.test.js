import './helpers/isolate-env.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.join(__dirname, '..');
const publicDir = path.join(rootDir, 'public');
const uiCss = fs.readFileSync(path.join(publicDir, 'shared', 'ui.css'), 'utf8');
const styleGuideHtml = fs.readFileSync(path.join(publicDir, 'style-guide.html'), 'utf8');
const allHtmlFiles = fs.readdirSync(publicDir).filter((f) => f.endsWith('.html')).sort();
const authenticatedHtmlFiles = allHtmlFiles.filter(
  (f) => f !== 'login.html' && f !== 'setup.html' && f !== 'unsubscribe.html',
);
const sharedJsFiles = fs.readdirSync(path.join(publicDir, 'shared'))
  .filter((f) => f.endsWith('.js'))
  .sort()
  .map((f) => path.join('public', 'shared', f));

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasExactCssClass(cssText, cls) {
  return new RegExp(`\\.${escapeRegex(cls)}(?![a-zA-Z0-9_-])`).test(cssText);
}

function hasExactClassToken(htmlText, cls) {
  return new RegExp(`(?<![a-zA-Z0-9_-])${escapeRegex(cls)}(?![a-zA-Z0-9_-])`).test(htmlText);
}

/**
 * Ratchet allowlist for `/api/` route+method pairs not yet described in
 * `openapi/openapi.yaml`. Currently EMPTY — every `/api/` route is documented.
 */
const LEGACY_UNDOCUMENTED_API_ROUTES = new Set([]);

describe('Design, Contract & Security Guardrails', () => {
  it('auto-discovers and syntax-checks every HTML inline script, shared JS file, and service worker', () => {
    for (const file of allHtmlFiles) {
      const content = fs.readFileSync(path.join(publicDir, file), 'utf8');
      const scripts = content.match(/<script(?![^>]*src=)[^>]*>([\s\S]*?)<\/script>/gi) || [];
      scripts.forEach((tag, idx) => {
        const code = tag.replace(/<script[^>]*>/i, '').replace(/<\/script>/i, '');
        assert.doesNotThrow(
          () => new Function(code),
          `Syntax error in public/${file} inline script #${idx}`,
        );
      });
    }

    for (const relPath of [...sharedJsFiles, 'public/sw.js']) {
      const fullPath = path.join(rootDir, relPath);
      if (!fs.existsSync(fullPath)) continue;
      const code = fs.readFileSync(fullPath, 'utf8');
      assert.doesNotThrow(
        () => new Function(code),
        `Syntax error in ${relPath}`,
      );
    }
  });

  it('requires every authenticated HTML page to load the shared shell and contain zero hardcoded app keys (Contract §12.3.1)', () => {
    for (const file of authenticatedHtmlFiles) {
      const content = fs.readFileSync(path.join(publicDir, file), 'utf8');
      assert.ok(content.includes('/shared/ui.css'), `${file} must include /shared/ui.css`);
      assert.ok(content.includes('/shared/person-utils.js'), `${file} must include /shared/person-utils.js`);
      assert.ok(content.includes('/shared/auth.js'), `${file} must include /shared/auth.js`);
      assert.ok(!content.includes('DEFAULT_TROOP_APP_KEY'), `${file} must not hardcode DEFAULT_TROOP_APP_KEY`);
      assert.ok(!/\bgetAuthHeaders\b/.test(content), `${file} must not reference retired getAuthHeaders()`);
      assert.ok(!/\b(?:checkCoordinatorSession|lockCoordinatorSession)\b/.test(content), `${file} must not reference retired coordinator session helpers`);
    }
    for (const relPath of sharedJsFiles) {
      const content = fs.readFileSync(path.join(rootDir, relPath), 'utf8');
      assert.ok(!/\bgetAuthHeaders\b/.test(content), `${relPath} must not reference retired getAuthHeaders()`);
    }
  });

  it('prevents unscoped bare header { CSS rules that bleed into #troopGlobalAuthBar (Contract §12.3.3)', () => {
    for (const file of allHtmlFiles) {
      const content = fs.readFileSync(path.join(publicDir, file), 'utf8');
      const styleBlocks = [...content.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]).join('\n');
      for (const line of styleBlocks.split('\n')) {
        assert.ok(
          !/^header\s*\{/.test(line.trim()),
          `${file} contains bare "header {" rule — use "header:not(.troop-auth-bar) {" or a class`,
        );
      }
    }
  });

  it('enforces exact-token Style-Guide-First parity for .troop-btn-* and .troop-card-* classes (Contract §12.1.4)', () => {
    for (const file of authenticatedHtmlFiles) {
      if (file === 'style-guide.html') continue;
      const content = fs.readFileSync(path.join(publicDir, file), 'utf8');
      const classes = new Set(content.match(/\btroop-(?:btn|card)-[a-z0-9-]+\b/g) || []);
      for (const cls of classes) {
        assert.ok(
          hasExactCssClass(uiCss, cls),
          `${file} uses .${cls} which is not defined in public/shared/ui.css`,
        );
        assert.ok(
          hasExactClassToken(styleGuideHtml, cls),
          `${file} uses .${cls} which is not showcased as an exact class in public/style-guide.html`,
        );
      }
    }

    // Core shared layout primitives showcased in the Style Guide
    for (const cls of [
      'troop-nav-drawer-sheet',
      'troop-page-hero',
      'troop-person-pop-head',
      'troop-loading-title',
      'troop-btn-sm',
      'troop-btn-xs',
      'troop-mine-badge-muted',
    ]) {
      assert.ok(hasExactCssClass(uiCss, cls), `public/shared/ui.css must define .${cls}`);
      assert.ok(hasExactClassToken(styleGuideHtml, cls), `public/style-guide.html must showcase ${cls}`);
    }
  });

  it('forbids hover-blocking inline color/background styles on buttons and keeps retired pages removed (Contract §12.1.4)', () => {
    assert.ok(!fs.existsSync(path.join(publicDir, 'manager.html')), 'public/manager.html must stay removed');
    assert.ok(!fs.existsSync(path.join(publicDir, 'wireframe.html')), 'public/wireframe.html must stay removed');

    for (const file of allHtmlFiles) {
      const content = fs.readFileSync(path.join(publicDir, file), 'utf8');
      assert.ok(!content.includes('Member Home'), `${file} must say "Home" instead of "Member Home"`);

      const tags = content.match(/<(?:button|a)\b[^>]*\bclass\s*=\s*"[^"]*\b(?:troop-btn|btn)\b[^"]*"[^>]*>/gi) || [];
      for (const tag of tags) {
        const styleMatch = tag.match(/\bstyle\s*=\s*"([^"]*)"/i);
        if (styleMatch) {
          assert.ok(
            !/(?:^|;)\s*(?:background|background-color|color|border-color)\s*:/i.test(styleMatch[1]),
            `${file} has inline color/background style on a button (blocks :hover): ${tag}`,
          );
        }
      }
    }
  });

  it('blocks retired coordinator-password auth references and real member PII across runtime files', () => {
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
      ...sharedJsFiles,
    ];
    const retiredRe = new RegExp('COORDINATOR_' + 'PASSWORD|coordinatorLock' + 'Overlay|coordinator-' + 'login|/api/auth/' + 'refresh');
    const yahooDomain = ['@yahoo', '.com'].join('');
    const gmailDomain = ['@gmail', '.com'].join('');
    const forbiddenBsaIds = [['14171', '3280'].join(''), ['14155', '3648'].join('')];
    const allowedGmailAddresses = new Set([`troopdata${gmailDomain}`, `troopapp${gmailDomain}`, `smtp${gmailDomain.slice(1)}`]);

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
          `${rel} contains unexpected Gmail address ${addr}; use @example.com, troopdata, or troopapp`,
        );
      }
    }
  });

  it('enforces canonical server-computed isCarpoolCandidate filtering on event list pages (Contract §12.2.1)', () => {
    for (const file of ['events.html', 'admin.html']) {
      const content = fs.readFileSync(path.join(publicDir, file), 'utf8');
      assert.ok(
        content.includes('isCarpoolCandidate'),
        `${file} must filter carpool events using server-computed isCarpoolCandidate`,
      );
    }
  });

  it('preserves required setup/configuration docs and Starlight anchors (Contract §6.5)', () => {
    const requiredDocs = [
      'docs-site/src/content/docs/setup/first-run.md',
      'docs-site/src/content/docs/setup/email.md',
      'docs-site/src/content/docs/setup/storage.md',
      'docs-site/src/content/docs/configuration/env-vs-settings.md',
      'docs/EMAIL_SETUP.md',
      'docs/STORAGE_SETUP.md',
      'docs/ENV_AND_SETTINGS.md',
    ];
    for (const rel of requiredDocs) {
      assert.ok(fs.existsSync(path.join(rootDir, rel)), `Required doc file missing: ${rel}`);
    }

    const envDoc = fs.readFileSync(
      path.join(rootDir, 'docs-site/src/content/docs/configuration/env-vs-settings.md'),
      'utf8',
    );
    assert.match(envDoc, /^###\s+APP_SECRETS_MASTER_KEY\s*$/m, 'Anchor #app_secrets_master_key heading must stay intact');
    assert.match(envDoc, /^###\s+Owner Email\s*$/m, 'Anchor #owner-email heading must stay intact');
  });

  it('enforces PWA assets on HTML pages and rejects legacy targetMemberName in client forms', () => {
    for (const file of allHtmlFiles) {
      if (file === 'unsubscribe.html') continue;
      const html = fs.readFileSync(path.join(publicDir, file), 'utf8');
      assert.ok(html.includes('/favicon.svg'), `${file} must include /favicon.svg`);
      assert.ok(html.includes('/icons/apple-touch-icon.png'), `${file} must include /icons/apple-touch-icon.png`);
      assert.ok(html.includes('/manifest.webmanifest'), `${file} must include /manifest.webmanifest`);
    }
    for (const page of ['seatbelt-law.html', 'index.html', 'carpool.html', 'driver.html']) {
      const html = fs.readFileSync(path.join(publicDir, page), 'utf8');
      assert.ok(!html.includes('targetMemberName'), `${page} must not use legacy targetMemberName payloads`);
    }
    const dockerfile = fs.readFileSync(path.join(rootDir, 'Dockerfile'), 'utf8');
    assert.ok(dockerfile.includes('ENV NODE_ENV=production') && dockerfile.includes('EXPOSE 8080'));
    assert.ok(fs.existsSync(path.join(rootDir, '.dockerignore')));
  });

  it('keeps faq.html Markdown renderer producing continuous ordered lists', () => {
    const faqHtml = fs.readFileSync(path.join(publicDir, 'faq.html'), 'utf8');
    const mdMatch = faqHtml.match(/function formatInlineMarkdown[\s\S]*?function renderFaqMarkdown[\s\S]*?\n\s{6}\}/);
    assert.ok(mdMatch, 'renderFaqMarkdown helper must be extractable from public/faq.html');
    const buildMdRenderer = new Function('esc', `${mdMatch[0]}; return renderFaqMarkdown;`);
    const renderMd = buildMdRenderer((s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'));
    assert.equal(renderMd('1. First\n\n2. Second\n\n3. Third'), '<ol><li>First</li><li>Second</li><li>Third</li></ol>');
    assert.equal(renderMd('3. Third\n\n4. Fourth'), '<ol start="3"><li>Third</li><li>Fourth</li></ol>');
  });

  it('rejects open-redirect returnTo tricks in login.html (protocol-relative, backslash, CRLF)', () => {
    const loginHtml = fs.readFileSync(path.join(publicDir, 'login.html'), 'utf8');
    const match = loginHtml.match(/const returnTo = \(([\s\S]*?)\) \? rawReturnTo : '\/';/);
    assert.ok(match, 'login.html must validate returnTo before redirecting');
    const evalReturnTo = new Function('rawReturnTo', `return (${match[1]}) ? rawReturnTo : '/';`);
    assert.equal(evalReturnTo('/events?view=all'), '/events?view=all');
    assert.equal(evalReturnTo('//evil.com'), '/');
    assert.equal(evalReturnTo('/\\evil.com'), '/');
    assert.equal(evalReturnTo('/ok\r\nSet-Cookie: x=1'), '/');
    assert.equal(evalReturnTo('https://evil.com'), '/');
  });

  it('prevents new undocumented /api/ routes from drifting past openapi/openapi.yaml (Contract §6.2 & §6.4)', () => {
    const serverSrc = fs.readFileSync(path.join(rootDir, 'server.js'), 'utf8');
    const openapiSrc = fs.readFileSync(path.join(rootDir, 'openapi/openapi.yaml'), 'utf8');

    const openapiPaths = new Set(
      [...openapiSrc.matchAll(/^  (\/[^\s:]+):/gm)].map((m) => m[1].replace(/\{([^}]+)\}/g, ':$1')),
    );

    const serverApiRoutes = new Set();
    for (const m of serverSrc.matchAll(/^\s*app\.(get|post|put|patch|delete)\(\s*(['"`][^'"`]+['"`]|\[[^\]]+\])/gm)) {
      const method = m[1].toUpperCase();
      const raw = m[2].replace(/['"`[\]]/g, '');
      for (const p of raw.split(',').map((s) => s.trim())) {
        if (p.startsWith('/api/')) serverApiRoutes.add(`${method} ${p}`);
      }
    }

    const newlyUndocumented = [];
    for (const route of serverApiRoutes) {
      const routePath = route.split(' ')[1];
      if (!openapiPaths.has(routePath) && !LEGACY_UNDOCUMENTED_API_ROUTES.has(route)) {
        newlyUndocumented.push(route);
      }
    }
    assert.deepEqual(
      newlyUndocumented,
      [],
      `New /api/ routes must be added to openapi/openapi.yaml: ${newlyUndocumented.join(', ')}`,
    );

    // Ensure the allowlist itself doesn't accumulate stale entries once routes are documented or deleted
    const staleAllowlist = [...LEGACY_UNDOCUMENTED_API_ROUTES].filter((route) => {
      const routePath = route.split(' ')[1];
      return !serverApiRoutes.has(route) || openapiPaths.has(routePath);
    });
    assert.deepEqual(
      staleAllowlist,
      [],
      `Remove documented/deleted routes from LEGACY_UNDOCUMENTED_API_ROUTES: ${staleAllowlist.join(', ')}`,
    );
  });

  it('verifies client global API calls (TroopAuth/TroopAllCarsDrawer), forbids .ready.then, and enforces user-scoped cache wrappers', () => {
    function inspectSharedExports(relPath, globalName) {
      const code = fs.readFileSync(path.join(rootDir, relPath), 'utf8');
      const sandbox = {
        window: { location: { pathname: '/', search: '', hash: '', href: 'http://localhost/' }, addEventListener() {}, matchMedia: () => ({ matches: false }) },
        document: {
          addEventListener() {},
          getElementById: () => null,
          querySelector: () => null,
          querySelectorAll: () => [],
          createElement: () => ({ style: {}, classList: { add() {}, remove() {}, toggle() {} }, setAttribute() {}, appendChild() {} }),
          head: { appendChild() {} },
          body: { prepend() {}, appendChild() {}, classList: { add() {}, remove() {}, toggle() {} } },
          documentElement: { setAttribute() {} },
          readyState: 'loading',
        },
        navigator: { userAgent: '' },
        localStorage: { getItem: () => null, setItem() {}, removeItem() {}, length: 0 },
        sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        fetch: () => Promise.resolve({ ok: false, status: 401, json: () => Promise.resolve({}) }),
        URLSearchParams,
        console,
        setTimeout,
        clearTimeout,
      };
      sandbox.self = sandbox.window;
      vm.runInNewContext(code, sandbox, { filename: relPath });
      return sandbox.window[globalName] || {};
    }

    const exported = {
      TroopAuth: inspectSharedExports('public/shared/auth.js', 'TroopAuth'),
      TroopToast: inspectSharedExports('public/shared/toast.js', 'TroopToast'),
      TroopTabularExport: inspectSharedExports('public/shared/tabular-export.js', 'TroopTabularExport'),
      TroopAllCarsDrawer: inspectSharedExports('public/shared/all-cars-drawer.js', 'TroopAllCarsDrawer'),
    };
    assert.equal(typeof exported.TroopAuth.ready, 'function', 'TroopAuth.ready must be a function');
    assert.equal(typeof exported.TroopToast.showRefreshToast, 'function', 'TroopToast.showRefreshToast must exist');
    assert.equal(typeof exported.TroopTabularExport.openModal, 'function', 'TroopTabularExport.openModal must exist');
    assert.equal(typeof exported.TroopAllCarsDrawer.openPersonPop, 'function', 'TroopAllCarsDrawer.openPersonPop must exist');

    const badRefs = [];
    for (const relPath of [...allHtmlFiles.map((f) => path.join('public', f)), ...sharedJsFiles]) {
      const text = fs.readFileSync(path.join(rootDir, relPath), 'utf8');
      if (relPath === 'public/carpool.html' || relPath === 'public/coordinator.html') {
        assert.ok(!text.includes('id="personDetailPopover"'), `${relPath} must use TroopAllCarsDrawer.openPersonPop instead of legacy #personDetailPopover`);
        for (const retiredPopFn of ['showPersonPopover', 'hidePersonPopover', 'setupPersonPopover', 'handleTriggerClick', 'handleTriggerHover', 'handleTriggerLeave']) {
          assert.ok(!new RegExp(`\\b${retiredPopFn}\\b`).test(text), `${relPath} must not reference retired ${retiredPopFn}`);
        }
      }
      const lines = text.split(/\r?\n/);
      lines.forEach((line, idx) => {
        for (const [gName, obj] of Object.entries(exported)) {
          for (const m of line.matchAll(new RegExp(`\\b${gName}\\??\\.([A-Za-z_$][A-Za-z0-9_$]*)`, 'g'))) {
            if (!(m[1] in obj)) {
              badRefs.push(`${relPath}:${idx + 1}: unknown ${gName}.${m[1]}`);
            }
          }
          if (new RegExp(`\\b${gName}\\??\\.ready\\.then\\b`).test(line)) {
            badRefs.push(`${relPath}:${idx + 1}: ${gName}.ready.then must invoke ready().then(...)`);
          }
        }
      });
    }
    assert.deepEqual(badRefs, [], `Invalid client global API references:\n${badRefs.join('\n')}`);

    // Enforce user-scoped cache wrappers on every write site
    const eventsHtml = fs.readFileSync(path.join(publicDir, 'events.html'), 'utf8');
    const eventWrites = [...eventsHtml.matchAll(/localStorage\.setItem\('twh_my_event_summaries',\s*([^)]+)\)/g)];
    assert.ok(eventWrites.length >= 1, 'events.html must persist twh_my_event_summaries');
    for (const m of eventWrites) {
      assert.ok(m[1].includes('userKey'), `events.html twh_my_event_summaries write must include userKey wrapper: ${m[0]}`);
    }

    const indexHtml = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
    const homeWrites = [...indexHtml.matchAll(/localStorage\.setItem\(CACHE_KEY,\s*([^)]+)\)/g)];
    assert.ok(homeWrites.length >= 1, 'index.html must persist troop_home_cache');
    for (const m of homeWrites) {
      assert.ok(m[1].includes('userKey'), `index.html CACHE_KEY write must include userKey wrapper: ${m[0]}`);
    }
  });

  it('smoke-executes shared scripts and inline boot scripts of key HTML pages in vm to catch synchronous ReferenceErrors', () => {
    const pagesToBoot = ['carpool.html', 'coordinator.html', 'coordinator-mobile.html', 'index.html', 'events.html', 'driver.html', 'roster.html', 'admin.html'];
    const bootErrors = [];

    function makeDummyEl() {
      const el = {
        style: {},
        dataset: {},
        value: '',
        checked: false,
        disabled: false,
        textContent: '',
        innerHTML: '',
        href: '',
        className: '',
        open: false,
        classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
        setAttribute() {},
        getAttribute: () => '',
        removeAttribute() {},
        appendChild() {},
        prepend() {},
        remove() {},
        addEventListener() {},
        removeEventListener() {},
        querySelector: () => makeDummyEl(),
        querySelectorAll: () => [],
        closest: () => null,
        focus() {},
        blur() {},
        click() {},
        getBoundingClientRect: () => ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }),
        scrollIntoView() {},
      };
      return el;
    }

    for (const file of pagesToBoot) {
      const html = fs.readFileSync(path.join(publicDir, file), 'utf8');
      const sandbox = {
        location: { pathname: `/${file}`, search: '?id=1980', hash: '', href: `http://localhost/${file}?id=1980`, origin: 'http://localhost' },
        innerWidth: 1024,
        innerHeight: 768,
        addEventListener() {},
        removeEventListener() {},
        matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
        requestAnimationFrame: () => 0,
        cancelAnimationFrame() {},
        performance: { getEntriesByType: () => [], now: () => 0 },
        history: { replaceState() {}, pushState() {} },
        scrollTo() {},
        alert() {},
        confirm: () => false,
        prompt: () => null,
        open() {},
        print() {},
        URL,
        URLSearchParams,
        Date,
        Math,
        JSON,
        Number,
        String,
        Boolean,
        Array,
        Object,
        Set,
        Map,
        RegExp,
        Error,
        Promise,
        parseInt,
        parseFloat,
        isNaN,
        isFinite,
        encodeURIComponent,
        decodeURIComponent,
        console: { log() {}, warn() {}, error() {}, info() {} },
        setTimeout: () => 0,
        clearTimeout() {},
        setInterval: () => 0,
        clearInterval() {},
        fetch: () => new Promise(() => {}),
        localStorage: { getItem: () => null, setItem() {}, removeItem() {}, key: () => null, length: 0 },
        sessionStorage: { getItem: () => null, setItem() {}, removeItem() {}, key: () => null, length: 0 },
        navigator: { userAgent: 'Mozilla/5.0', clipboard: { writeText: async () => {} } },
        document: {
          readyState: 'loading',
          title: '',
          body: makeDummyEl(),
          head: makeDummyEl(),
          documentElement: makeDummyEl(),
          getElementById: () => makeDummyEl(),
          querySelector: () => makeDummyEl(),
          querySelectorAll: () => [],
          createElement: () => makeDummyEl(),
          createDocumentFragment: () => makeDummyEl(),
          addEventListener() {},
          removeEventListener() {},
        },
        Event: class Event { constructor(t) { this.type = t; } },
        CustomEvent: class CustomEvent { constructor(t, o) { this.type = t; this.detail = o?.detail; } },
        AbortController: class AbortController { constructor() { this.signal = {}; } abort() {} },
        IntersectionObserver: class IntersectionObserver { observe() {} disconnect() {} },
        ResizeObserver: class ResizeObserver { observe() {} disconnect() {} },
        HTMLDialogElement: class HTMLDialogElement {},
      };
      sandbox.window = sandbox;
      sandbox.self = sandbox;
      sandbox.globalThis = sandbox;
      const ctx = vm.createContext(sandbox);

      const scriptTags = [...html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/gi)];
      scriptTags.forEach((m, idx) => {
        const attrs = m[1] || '';
        const srcMatch = attrs.match(/\bsrc\s*=\s*["']([^"']+)["']/i);
        try {
          if (srcMatch) {
            const rel = srcMatch[1].replace(/^\//, '');
            const jsPath = path.join(publicDir, rel);
            if (!fs.existsSync(jsPath)) return;
            vm.runInContext(fs.readFileSync(jsPath, 'utf8'), ctx, { filename: `public/${rel}` });
          } else {
            vm.runInContext(m[2], ctx, { filename: `public/${file}#script${idx}` });
          }
        } catch (err) {
          bootErrors.push(`${file} (${srcMatch ? srcMatch[1] : `inline #${idx}`}): ${err.name}: ${err.message}`);
        }
      });
    }

    assert.deepEqual(bootErrors, [], `Synchronous page boot errors:\n${bootErrors.join('\n')}`);
  });

  it('forbids retired /page.html URL references across runtime source files', () => {
    const runtimeFiles = [
      'server.js',
      'notifications.js',
      ...allHtmlFiles.map((f) => path.join('public', f)),
      ...sharedJsFiles,
    ];
    const htmlRouteRe = /\/[a-z0-9-]+\.html\b/gi;
    const violations = [];
    for (const rel of runtimeFiles) {
      const lines = fs.readFileSync(path.join(rootDir, rel), 'utf8').split(/\r?\n/);
      lines.forEach((line, idx) => {
        const matches = line.match(htmlRouteRe);
        if (matches) violations.push(`${rel}:${idx + 1}: ${matches.join(', ')}`);
      });
    }
    assert.deepEqual(violations, [], `Retired *.html URL references found:\n${violations.join('\n')}`);
  });

  it('initializes renderCombinedAdultsDriversTable before calling loadCarpool() in public/carpool.html', () => {
    const html = fs.readFileSync(path.join(publicDir, 'carpool.html'), 'utf8');
    const fnIdx = html.indexOf('function renderCombinedAdultsDriversTable');
    const bootIdx = html.indexOf('loadCarpool();');
    assert.ok(fnIdx !== -1, 'renderCombinedAdultsDriversTable must exist in public/carpool.html');
    assert.ok(bootIdx !== -1, 'top-level loadCarpool(); boot call must exist in public/carpool.html');
    assert.ok(
      fnIdx < bootIdx,
      `renderCombinedAdultsDriversTable (index ${fnIdx}) must be defined before loadCarpool(); (index ${bootIdx})`,
    );
  });

  it('forbids retired duplicate event cache keys in HTML pages (use shared TroopEventCache)', () => {
    const retiredCacheRe = /twh_coord_carpool_|twh_coord_mobile_cache_/;
    const violations = [];
    for (const file of allHtmlFiles) {
      const content = fs.readFileSync(path.join(publicDir, file), 'utf8');
      if (retiredCacheRe.test(content)) {
        violations.push(`public/${file}`);
      }
    }
    assert.deepEqual(
      violations,
      [],
      `Retired duplicate event cache keys found in HTML (use /shared/event-cache.js): ${violations.join(', ')}`,
    );
  });

  it('keeps Service Worker excluding /api/* and exposes Phase 1 offline pinning helpers on TroopEventCache', () => {
    const swSrc = fs.readFileSync(path.join(publicDir, 'sw.js'), 'utf8');
    assert.match(swSrc, /url\.pathname\.startsWith\('\/api\/'\)/, 'sw.js must explicitly skip /api/* in fetch handler');
    assert.match(swSrc, /PRECACHE_SHELLS/, 'sw.js must support PRECACHE_SHELLS');
    assert.match(swSrc, /CLEAR_OFFLINE_CACHES/, 'sw.js must support CLEAR_OFFLINE_CACHES');
    assert.match(swSrc, /cache\.match\(req\.url,\s*\{\s*ignoreVary:\s*true\s*\}\)/, 'sw.js must match cached photos by req.url with ignoreVary');
    assert.match(swSrc, /\/Thumbnails\/\$1/, 'sw.js must fall back full-res photos to cached /Thumbnails/ sibling offline');

    const eventCacheSrc = fs.readFileSync(path.join(publicDir, 'shared', 'event-cache.js'), 'utf8');
    for (const sym of ['saveEventForOffline', 'isSavedOffline', 'listSavedOfflineEvents', 'markSavedOffline', 'unmarkSavedOffline', 'collectEventPhotoUrls']) {
      assert.match(eventCacheSrc, new RegExp(`\\b${sym}\\b`), `event-cache.js must expose ${sym}`);
    }
  });

  it('keeps repo-root AGENTS.md within the 24,000-byte inline rule cap', () => {
    const agentsPath = path.join(rootDir, 'AGENTS.md');
    assert.ok(fs.existsSync(agentsPath), 'repo-root AGENTS.md must exist');
    const byteSize = Buffer.byteLength(fs.readFileSync(agentsPath, 'utf8'), 'utf8');
    assert.ok(
      byteSize <= 24000,
      `AGENTS.md is ${byteSize} bytes, exceeding the 24,000-byte inline rule cap by ${byteSize - 24000} bytes`,
    );
  });
});
