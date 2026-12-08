/**
 * Shared person/name formatting and HTML escaping utilities for Troop Data frontend pages.
 */
(function (global) {
  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function normalizeName(name) {
    if (!name || typeof name !== 'string') return '';
    const trimmed = name.trim().toLowerCase();
    if (trimmed.includes(',')) {
      const [last, ...firstParts] = trimmed.split(',');
      return `${firstParts.join(' ').trim()} ${last.trim()}`.replace(/\s+/g, ' ');
    }
    return trimmed.replace(/\s+/g, ' ');
  }

  function toDisplayName(rawName) {
    if (!rawName || typeof rawName !== 'string') return '';
    const trimmed = rawName.trim();
    if (!trimmed.includes(',')) return trimmed;
    const [last, ...rest] = trimmed.split(',');
    const first = rest.join(' ').trim();
    return first ? `${first} ${last.trim()}` : last.trim();
  }

  function formatLastFirst(fullName) {
    if (!fullName || typeof fullName !== 'string') return '';
    const trimmed = fullName.trim();
    if (trimmed.includes(',')) return trimmed;
    const parts = trimmed.split(/\s+/);
    if (parts.length <= 1) return trimmed;
    if (parts.length >= 3 && /^(?:di|de|van|von|la|le|del|dos)$/i.test(parts[parts.length - 2])) {
      const last = parts.slice(parts.length - 2).join(' ');
      const first = parts.slice(0, parts.length - 2).join(' ');
      return `${last}, ${first}`;
    }
    const last = parts.pop();
    return `${last}, ${parts.join(' ')}`;
  }

  global.TroopUtils = {
    escapeHtml,
    normalizeName,
    toDisplayName,
    formatLastFirst,
  };
})(window);
