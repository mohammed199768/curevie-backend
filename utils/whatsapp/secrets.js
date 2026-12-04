/**
 * Seals the official WhatsApp access token before it is stored (AES-256-GCM, format enc:v1:iv:ct:tag).
 * Key: WHATSAPP_CREDENTIAL_KEY (64 hex chars). Without it, a key is derived from JWT_SECRET, so changing
 * JWT_SECRET means the admin has to enter the token again.
 */
const crypto = require('crypto');

const PREFIX = 'enc:v1:';

function key() {
  const hex = process.env.WHATSAPP_CREDENTIAL_KEY;
  if (hex && /^[0-9a-fA-F]{64}$/.test(hex)) return Buffer.from(hex, 'hex');
  return crypto.createHash('sha256').update(`curevie-whatsapp:${process.env.JWT_SECRET}`).digest();
}

function seal(plain) {
  if (plain == null || plain === '') return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const encrypted = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  return `${PREFIX}${iv.toString('base64')}:${encrypted.toString('base64')}:${cipher.getAuthTag().toString('base64')}`;
}

/** Returns the plain value, or null when it is missing or cannot be opened with the current key. */
function open(sealed) {
  if (!sealed || !String(sealed).startsWith(PREFIX)) return null;
  try {
    const [iv, data, tag] = String(sealed).slice(PREFIX.length).split(':').map((part) => Buffer.from(part, 'base64'));
    const decipher = crypto.createDecipheriv('aes-256-gcm', key(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch (_) {
    return null;
  }
}

module.exports = { seal, open };
