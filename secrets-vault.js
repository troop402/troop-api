import crypto from 'node:crypto';

export const SECRETS_VAULT_PATH = 'config/secrets.enc.json';
export const SECRET_KEYS = ['twhPassword', 'resendApiKey', 'smtpPass', 'vapidPrivateKey'];
export const ENV_ENC_PREFIX = 'enc:v1:';

const HKDF_SALT_VAULT = Buffer.from('troop402-secrets-vault-v1', 'utf8');
const HKDF_INFO_VAULT = Buffer.from('aes-256-gcm-key', 'utf8');
const HKDF_SALT_SESSION = Buffer.from('troop402-session-v1', 'utf8');
const HKDF_INFO_SESSION = Buffer.from('hmac-sha256-session', 'utf8');

export function getRawMasterKey(env = process.env) {
  return String(env?.APP_SECRETS_MASTER_KEY || '').trim();
}

export function generateMasterKey() {
  return crypto.randomBytes(32).toString('hex');
}

export function deriveAesKey(masterKey) {
  const mk = String(masterKey || '').trim();
  if (!mk) throw new Error('Master key is required to derive encryption key.');
  return Buffer.from(crypto.hkdfSync('sha256', Buffer.from(mk, 'utf8'), HKDF_SALT_VAULT, HKDF_INFO_VAULT, 32));
}

export function deriveSessionSecret(masterKey) {
  const mk = String(masterKey || '').trim();
  if (!mk) throw new Error('Master key is required to derive session secret.');
  return Buffer.from(
    crypto.hkdfSync('sha256', Buffer.from(mk, 'utf8'), HKDF_SALT_SESSION, HKDF_INFO_SESSION, 32),
  ).toString('hex');
}

export function verifyMasterKeyInput(input, env = process.env) {
  const candidate = String(input || '').trim();
  const actual = getRawMasterKey(env);
  if (!candidate || !actual) return false;
  const hashA = crypto.createHash('sha256').update(candidate, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(actual, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

export function buildSecretHint(plaintext) {
  const s = String(plaintext || '');
  if (!s) return '';
  return s.length >= 8 ? `••••${s.slice(-4)}` : '••••';
}

export function maskEmail(email) {
  const raw = String(email || '').trim();
  const atIdx = raw.indexOf('@');
  if (atIdx <= 0 || atIdx >= raw.length - 1) return '';
  const local = raw.slice(0, atIdx);
  const domain = raw.slice(atIdx + 1);
  if (!domain || !domain.includes('.')) return '';
  if (local.length <= 2) {
    return `${local[0]}***@${domain}`;
  }
  return `${local[0]}***${local[local.length - 1]}@${domain}`;
}

/**
 * Encrypt a single secret string for env var storage using `enc:v1:<base64(iv|ciphertext|tag)>`.
 * Packing [iv(12) | ciphertext | tag(16)] matches Web Crypto API's AES-GCM output layout byte-for-byte.
 */
export function encryptEnvValue(plaintext, masterKey) {
  const text = String(plaintext ?? '').trim();
  if (!text) throw new Error('Cannot encrypt an empty value.');
  const key = deriveAesKey(masterKey);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  const packed = Buffer.concat([iv, ciphertext, tag]);
  return `${ENV_ENC_PREFIX}${packed.toString('base64')}`;
}

export function decryptEnvValue(rawValue, masterKey) {
  const raw = String(rawValue ?? '').trim();
  if (!raw.startsWith(ENV_ENC_PREFIX)) {
    throw new Error(`Encrypted env value must start with ${ENV_ENC_PREFIX}`);
  }
  const b64 = raw.slice(ENV_ENC_PREFIX.length).trim();
  if (!b64) {
    throw new Error('Encrypted env payload is empty.');
  }
  const buf = Buffer.from(b64, 'base64');
  if (buf.length <= 28) {
    throw new Error('Encrypted env payload is too short.');
  }
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(buf.length - 16);
  const ciphertext = buf.subarray(12, buf.length - 16);
  const key = deriveAesKey(masterKey);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return plaintext.toString('utf8');
}

export function inspectEncryptedEnvVar(rawValue, masterKey, { strict = true } = {}) {
  const raw = String(rawValue ?? '').trim();
  if (!raw) {
    return { status: 'missing', value: '' };
  }
  if (!raw.startsWith(ENV_ENC_PREFIX)) {
    if (strict) {
      return { status: 'plaintext_rejected', value: '' };
    }
    return { status: 'ok', value: raw };
  }
  if (!String(masterKey || '').trim()) {
    return { status: 'decrypt_failed', value: '' };
  }
  try {
    const value = decryptEnvValue(raw, masterKey);
    return { status: 'ok', value };
  } catch {
    return { status: 'decrypt_failed', value: '' };
  }
}

export function encryptSecret(plaintext, masterKey) {
  const text = String(plaintext ?? '');
  if (!text) throw new Error('Cannot encrypt an empty secret.');
  const key = deriveAesKey(masterKey);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    alg: 'aes-256-gcm',
    v: 1,
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
    hint: buildSecretHint(text),
    updatedAt: new Date().toISOString(),
  };
}

export function decryptSecret(envelope, masterKey) {
  if (!envelope || typeof envelope !== 'object') {
    throw new Error('Invalid encrypted secret envelope.');
  }
  if (envelope.alg !== 'aes-256-gcm') {
    throw new Error(`Unsupported cipher algorithm: ${envelope.alg}`);
  }
  if (!envelope.iv || !envelope.tag || !envelope.ciphertext) {
    throw new Error('Encrypted secret envelope is missing required fields.');
  }
  const key = deriveAesKey(masterKey);
  const iv = Buffer.from(String(envelope.iv), 'base64');
  const tag = Buffer.from(String(envelope.tag), 'base64');
  const ciphertext = Buffer.from(String(envelope.ciphertext), 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return plaintext.toString('utf8');
}

function normalizeVaultDoc(raw) {
  const src = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  const secrets = {};
  if (src.secrets && typeof src.secrets === 'object' && !Array.isArray(src.secrets)) {
    for (const key of SECRET_KEYS) {
      if (src.secrets[key] && typeof src.secrets[key] === 'object') {
        secrets[key] = { ...src.secrets[key] };
      }
    }
  }
  return {
    version: 1,
    secrets,
    updatedAt: src.updatedAt || null,
    updatedBy: src.updatedBy || null,
  };
}

function getEnvFallbackFlags(env) {
  const mk = getRawMasterKey(env);
  const resendOk = inspectEncryptedEnvVar(env?.RESEND_API_KEY, mk, { strict: true }).status === 'ok';
  const smtpOk = inspectEncryptedEnvVar(env?.SMTP_PASS, mk, { strict: true }).status === 'ok'
    || inspectEncryptedEnvVar(env?.GMAIL_APP_PASSWORD, mk, { strict: true }).status === 'ok';
  const vapidOk = Boolean(String(env?.VAPID_PRIVATE_KEY || '').trim());
  return {
    twhPassword: false,
    resendApiKey: resendOk,
    smtpPass: smtpOk,
    vapidPrivateKey: vapidOk,
  };
}

export function createSecretsVault(storage, env = process.env) {
  let cachedVault = null;
  let activeReadPromise = null;

  function resetCache() {
    cachedVault = null;
    activeReadPromise = null;
  }

  function hasMasterKey() {
    return getRawMasterKey(env).length >= 16;
  }

  async function readVault({ forceRefresh = false } = {}) {
    if (!forceRefresh && cachedVault) {
      return cachedVault;
    }
    if (!forceRefresh && activeReadPromise) {
      return activeReadPromise;
    }
    const readOp = (async () => {
      try {
        const raw = await storage.readJson(SECRETS_VAULT_PATH);
        if (raw && typeof raw === 'object') {
          cachedVault = normalizeVaultDoc(raw);
          return cachedVault;
        }
        return normalizeVaultDoc(null);
      } catch (err) {
        console.warn('[SecretsVault] Failed to read vault:', err?.message || err);
        return cachedVault || normalizeVaultDoc(null);
      }
    })();
    if (!forceRefresh) {
      activeReadPromise = readOp;
      readOp.finally(() => {
        if (activeReadPromise === readOp) {
          activeReadPromise = null;
        }
      });
    }
    return readOp;
  }

  async function getAllDecryptedSecrets({ forceRefresh = false } = {}) {
    const vault = await readVault({ forceRefresh });
    const masterKey = getRawMasterKey(env);
    const out = {};
    const decryptErrors = [];

    if (!masterKey) {
      return { secrets: out, decryptErrors };
    }

    for (const key of SECRET_KEYS) {
      const envObj = vault.secrets[key];
      if (!envObj) continue;
      try {
        out[key] = decryptSecret(envObj, masterKey);
      } catch {
        decryptErrors.push(key);
      }
    }
    return { secrets: out, decryptErrors };
  }

  async function getPublicStatus({ forceRefresh = false } = {}) {
    const vault = await readVault({ forceRefresh });
    const envFallbacks = getEnvFallbackFlags(env);
    let decryptErrors = [];
    if (hasMasterKey()) {
      const dec = await getAllDecryptedSecrets({ forceRefresh: false });
      decryptErrors = dec.decryptErrors;
    }

    const secrets = {};
    for (const key of SECRET_KEYS) {
      const entry = vault.secrets[key];
      secrets[key] = {
        stored: Boolean(entry && entry.ciphertext),
        hint: entry?.hint ? String(entry.hint) : '',
        envFallback: Boolean(envFallbacks[key]),
        updatedAt: entry?.updatedAt || null,
      };
    }

    return {
      masterKeyConfigured: hasMasterKey(),
      decryptErrors,
      secrets,
    };
  }

  async function saveSecrets(patch = {}, { clearKeys = [], actor = {} } = {}) {
    if (!hasMasterKey()) {
      throw new Error('APP_SECRETS_MASTER_KEY must be set before saving encrypted secrets.');
    }
    const masterKey = getRawMasterKey(env);
    const current = await readVault({ forceRefresh: true });
    const nextSecrets = { ...current.secrets };
    const updatedKeys = [];
    const clearedKeys = [];

    const clearSet = new Set(
      (Array.isArray(clearKeys) ? clearKeys : []).filter((k) => SECRET_KEYS.includes(k)),
    );

    for (const key of SECRET_KEYS) {
      const hasPatchVal = Object.prototype.hasOwnProperty.call(patch || {}, key);
      const rawVal = hasPatchVal ? patch[key] : undefined;

      if (clearSet.has(key) || rawVal === null) {
        if (nextSecrets[key]) {
          delete nextSecrets[key];
          clearedKeys.push(key);
        }
        continue;
      }

      if (typeof rawVal === 'string' && rawVal.trim().length > 0) {
        nextSecrets[key] = encryptSecret(rawVal.trim(), masterKey);
        updatedKeys.push(key);
      }
    }

    if (updatedKeys.length === 0 && clearedKeys.length === 0) {
      return { updatedKeys, clearedKeys };
    }

    const nowIso = new Date().toISOString();
    const actorMeta = {
      userId: actor?.userId || null,
      displayName: actor?.displayName || actor?.name || 'Site Admin',
    };

    const nextVault = {
      version: 1,
      secrets: nextSecrets,
      updatedAt: nowIso,
      updatedBy: actorMeta,
    };

    await storage.writeJson(
      SECRETS_VAULT_PATH,
      nextVault,
      `config: update encrypted secrets (${[...updatedKeys, ...clearedKeys].join(', ')})`,
    );
    cachedVault = nextVault;
    return { updatedKeys, clearedKeys };
  }

  return {
    resetCache,
    hasMasterKey,
    readVault,
    getAllDecryptedSecrets,
    getPublicStatus,
    saveSecrets,
  };
}
