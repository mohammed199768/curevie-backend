/**
 * Seals secrets that the admin enters (voice assistant provider keys) before they are stored.
 *
 * AES-256-GCM with associated data, so a sealed value only opens for the row it was written for (a key sealed for
 * one provider cannot be copied into another provider's row). Format: enc:v2:<kid>:<iv b64url>:<ciphertext+tag b64url>.
 *
 * Keys, tried by their id (kid):
 *   k1   ASSISTANT_CREDENTIAL_KEY, 64 hex characters. Used for new values whenever it is set.
 *   jwt  derived from JWT_SECRET. Used only while ASSISTANT_CREDENTIAL_KEY is not set, and still opens older values
 *        after it is set. Changing JWT_SECRET without setting the key means the admin has to enter the keys again.
 */
const crypto = require('crypto');

const PREFIX = 'enc:v2:';

function envKey() {
  const hex = process.env.ASSISTANT_CREDENTIAL_KEY;
  return hex && /^[0-9a-fA-F]{64}$/.test(hex) ? Buffer.from(hex, 'hex') : null;
}

function derivedKey() {
  if (!process.env.JWT_SECRET) return null;
  return crypto.createHash('sha256').update(`curevie-assistant:${process.env.JWT_SECRET}`).digest();
}

function keyFor(kid) {
  if (kid === 'k1') return envKey();
  if (kid === 'jwt') return derivedKey();
  return null;
}

function currentKid() {
  if (envKey()) return 'k1';
  if (derivedKey()) return 'jwt';
  throw new Error('No key to seal secrets: set ASSISTANT_CREDENTIAL_KEY (or at least JWT_SECRET)');
}

/** Seals a non-empty string, bound to `context` (e.g. "assistant-key:ANTHROPIC"). */
function seal(plain, context) {
  if (typeof plain !== 'string' || plain === '') throw new Error('Nothing to seal');
  if (!context) throw new Error('A context is required');
  const kid = currentKid();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyFor(kid), iv);
  cipher.setAAD(Buffer.from(context, 'utf8'));
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return `${PREFIX}${kid}:${iv.toString('base64url')}:${data.toString('base64url')}`;
}

/** Returns the plain value, or null when it is missing, was sealed for another context or its key is gone. */
function open(sealed, context) {
  if (typeof sealed !== 'string' || !sealed.startsWith(PREFIX) || !context) return null;
  const [kid, ivPart, dataPart, extra] = sealed.slice(PREFIX.length).split(':');
  const key = keyFor(kid);
  if (!key || !ivPart || !dataPart || extra !== undefined) return null;
  try {
    const iv = Buffer.from(ivPart, 'base64url');
    const data = Buffer.from(dataPart, 'base64url');
    if (iv.length !== 12 || data.length < 17) return null;
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(Buffer.from(context, 'utf8'));
    decipher.setAuthTag(data.subarray(data.length - 16));
    return Buffer.concat([decipher.update(data.subarray(0, data.length - 16)), decipher.final()]).toString('utf8');
  } catch (_) {
    return null;
  }
}

/** True when the value was sealed with an older key and should be sealed again with the current one. */
function needsReseal(sealed) {
  if (typeof sealed !== 'string' || !sealed.startsWith(PREFIX)) return false;
  return sealed.slice(PREFIX.length).split(':')[0] !== currentKid();
}

module.exports = { seal, open, needsReseal };
