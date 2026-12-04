/**
 * The company WhatsApp number linked by scanning a QR code (WhatsApp → Linked devices), via Baileys.
 * Ported from the owner's restaurant product (smart-resturant-backend services/whatsapp), reduced to one
 * number for the whole company.
 *
 * - Session files live on disk in WHATSAPP_SESSION_DIR (a Docker volume), so a restart resumes the link.
 * - The QR is kept in memory only (never in the database or logs); the admin page polls the status.
 * - Only one backend process may hold the session (a second one makes WhatsApp drop both).
 * - Messages are paced (MIN_GAP_MS between sends) and only transactional (code, order received), to keep the
 *   number safe from WhatsApp's anti-spam rules.
 */
const fs = require('fs/promises');
const path = require('path');
const QRCode = require('qrcode');
const pino = require('pino');
const pool = require('../../config/db');
const { logger } = require('../logger');

const SESSION_DIR = process.env.WHATSAPP_SESSION_DIR || path.join(__dirname, '..', '..', 'data', 'whatsapp-session');
const FIRST_QR_MS = 60000;
const NEXT_QR_MS = 20000;
const PAIRING_TIMEOUT_MS = 120000;
const SEND_TIMEOUT_MS = 8000;
const MIN_GAP_MS = 1500;

const state = {
  sock: null,
  status: 'DISCONNECTED', // DISCONNECTED | CONNECTING | QR | CONNECTED | ERROR
  wanted: false,
  qr: null, // { dataUrl, expiresAt }
  qrCount: 0,
  pairingStartedAt: 0,
  attempts: 0,
  phone: null,
  name: null,
  lastError: null,
  generation: 0,
};
let baileys = null;
let sendChain = Promise.resolve();
let lastSendAt = 0;
let receiptHandler = null;

// Baileys is ESM-only: load it with import(), never require().
async function loadBaileys() {
  if (!baileys) baileys = await import('@whiskeysockets/baileys');
  return baileys;
}

const silentLogger = pino({ level: 'silent' });
const withTimeout = (promise, ms, label) => Promise.race([
  promise,
  new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} timed out`)), ms)),
]);

async function persist(fields) {
  const sets = Object.keys(fields).map((key, index) => `${key} = $${index + 2}`);
  await pool.query(
    `UPDATE whatsapp_channels SET ${sets.join(', ')}, updated_at = NOW() WHERE provider = $1`,
    ['QR', ...Object.values(fields)]
  ).catch((err) => logger.warn('WHATSAPP_QR_PERSIST_FAILED', { message: err.message }));
}

async function hasSavedLogin() {
  try {
    const creds = JSON.parse(await fs.readFile(path.join(SESSION_DIR, 'creds.json'), 'utf8'));
    return Boolean(creds?.me?.id);
  } catch (_) {
    return false;
  }
}

async function wipeSession({ archive = false } = {}) {
  try {
    if (archive) await fs.rename(SESSION_DIR, `${SESSION_DIR}.logged-out-${Date.now()}`);
    else await fs.rm(SESSION_DIR, { recursive: true, force: true });
  } catch (_) { /* nothing to remove */ }
}

function closeSocket() {
  const { sock } = state;
  state.sock = null;
  if (sock) {
    try { sock.ev.removeAllListeners(); } catch (_) { /* already gone */ }
    try { sock.end(undefined); } catch (_) { /* already closed */ }
  }
}

function stop(status, lastError) {
  state.wanted = false;
  state.qr = null;
  closeSocket();
  state.status = status;
  state.lastError = lastError || null;
  return persist({ status: status === 'QR' ? 'CONNECTING' : status, last_error: state.lastError });
}

async function openSocket(generation) {
  const b = await loadBaileys();
  const makeWASocket = b.default;
  const { useMultiFileAuthState, makeCacheableSignalKeyStore, fetchLatestBaileysVersion, DisconnectReason } = b;

  await fs.mkdir(SESSION_DIR, { recursive: true, mode: 0o700 });
  const { state: auth, saveCreds } = await useMultiFileAuthState(SESSION_DIR);
  let version;
  try {
    ({ version } = await withTimeout(fetchLatestBaileysVersion(), 4000, 'version lookup'));
  } catch (_) {
    version = undefined; // Baileys falls back to its built-in version
  }
  if (generation !== state.generation) return; // a newer start or a disconnect happened meanwhile

  const sock = makeWASocket({
    ...(version ? { version } : {}),
    auth: { creds: auth.creds, keys: makeCacheableSignalKeyStore(auth.keys, silentLogger) },
    logger: silentLogger,
    printQRInTerminal: false,
    browser: ['Curevie', 'Chrome', '1.0'],
    syncFullHistory: false,
    markOnlineOnConnect: false,
    shouldIgnoreJid: (jid) => /@(g\.us|broadcast|newsletter)$/.test(jid || ''),
    getMessage: async () => undefined,
  });
  state.sock = sock;

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    if (generation !== state.generation) return;
    if (update.qr) {
      if (state.pairingStartedAt && Date.now() - state.pairingStartedAt > PAIRING_TIMEOUT_MS) {
        await stop('DISCONNECTED', 'QR_EXPIRED');
        return;
      }
      if (!state.pairingStartedAt) state.pairingStartedAt = Date.now();
      state.qr = {
        dataUrl: await QRCode.toDataURL(update.qr, { margin: 2, scale: 7 }),
        expiresAt: Date.now() + (state.qrCount === 0 ? FIRST_QR_MS : NEXT_QR_MS),
      };
      state.qrCount += 1;
      state.status = 'QR';
    }
    if (update.connection === 'open') {
      const id = String(sock.user?.id || '');
      state.status = 'CONNECTED';
      state.qr = null;
      state.attempts = 0;
      state.pairingStartedAt = 0;
      state.lastError = null;
      state.phone = id.split('@')[0].split(':')[0] || null;
      state.name = sock.user?.name || sock.user?.verifiedName || null;
      logger.info('WHATSAPP_QR_CONNECTED', { phone: state.phone });
      await persist({
        status: 'CONNECTED', phone_number: state.phone, account_name: state.name, last_error: null, last_connected_at: new Date(),
      });
    }
    if (update.connection === 'close') {
      const code = update.lastDisconnect?.error?.output?.statusCode;
      closeSocket();
      if (code === DisconnectReason.loggedOut) {
        // Unlinked from the phone: keep the old files aside, never reuse them.
        await wipeSession({ archive: true });
        state.phone = null;
        await stop('DISCONNECTED', 'LOGGED_OUT');
        return;
      }
      if (code === DisconnectReason.connectionReplaced) {
        await stop('ERROR', 'CONNECTION_REPLACED');
        return;
      }
      if (code === DisconnectReason.forbidden) {
        await stop('ERROR', 'SESSION_REJECTED');
        return;
      }
      if (!state.wanted) return;
      // 515 restartRequired right after a scan: reconnect at once with the saved login.
      const restart = code === DisconnectReason.restartRequired;
      state.attempts = restart ? state.attempts : state.attempts + 1;
      const delay = restart ? 0 : Math.min(60000, 2000 * 2 ** Math.max(0, state.attempts - 1));
      state.status = state.status === 'QR' ? 'QR' : 'CONNECTING';
      if (state.attempts >= 6) state.lastError = 'CONNECTION_UNSTABLE';
      setTimeout(() => {
        if (state.wanted && generation === state.generation) {
          openSocket(generation).catch((err) => logger.warn('WHATSAPP_QR_RECONNECT_FAILED', { message: err.message }));
        }
      }, delay);
    }
  });

  // Delivery receipts: 3 = delivered to the phone, 4 = read.
  sock.ev.on('messages.update', (updates) => {
    if (!receiptHandler) return;
    for (const { key, update } of updates || []) {
      if (!key?.fromMe || !key.id || typeof update?.status !== 'number') continue;
      if (update.status === 3) receiptHandler(key.id, 'DELIVERED');
      if (update.status >= 4) receiptHandler(key.id, 'READ');
    }
  });
}

/**
 * Starts linking (shows a QR) or resumes a saved link.
 * @param {{ fresh?: boolean }} options fresh: forget the saved login and show a new QR
 */
async function start({ fresh = false } = {}) {
  if (state.status === 'CONNECTED' && !fresh) return status();
  state.generation += 1;
  closeSocket();
  if (fresh) await wipeSession();
  Object.assign(state, {
    wanted: true, status: 'CONNECTING', qr: null, qrCount: 0, pairingStartedAt: 0, attempts: 0, lastError: null,
  });
  await persist({ status: 'CONNECTING', last_error: null });
  await openSocket(state.generation);
  return status();
}

/** Unlinks the number (logs out on WhatsApp too) and deletes the session files. */
async function disconnect() {
  state.generation += 1;
  const { sock } = state;
  if (sock && state.status === 'CONNECTED') {
    try { await withTimeout(sock.logout(), 5000, 'logout'); } catch (_) { /* unlink anyway */ }
  }
  await stop('DISCONNECTED', null);
  await wipeSession();
  state.phone = null;
  state.name = null;
  await persist({ phone_number: null, account_name: null });
  return status();
}

/** Called once on boot: resumes a saved link so messages keep flowing after a restart. */
async function resumeOnBoot() {
  if (!(await hasSavedLogin())) {
    await persist({ status: 'DISCONNECTED' });
    return;
  }
  start().catch((err) => logger.warn('WHATSAPP_QR_RESUME_FAILED', { message: err.message }));
}

function status() {
  const qrValid = state.status === 'QR' && state.qr && state.qr.expiresAt > Date.now();
  return {
    status: state.status === 'QR' && !qrValid ? 'CONNECTING' : state.status,
    qr_data_url: qrValid ? state.qr.dataUrl : null,
    qr_expires_in: qrValid ? Math.ceil((state.qr.expiresAt - Date.now()) / 1000) : null,
    phone_number: state.phone,
    account_name: state.name,
    last_error: state.lastError,
  };
}

const isConnected = () => state.status === 'CONNECTED' && Boolean(state.sock);

/**
 * Sends a text message to a phone in international digits (e.g. 962791234567). Messages go one at a time
 * with a short gap. Returns the WhatsApp message id. Throws NOT_ON_WHATSAPP when the number has no WhatsApp.
 */
function sendText(digits, text) {
  const run = async () => {
    if (!isConnected()) throw new Error('NOT_CONNECTED');
    const wait = lastSendAt + MIN_GAP_MS - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    const jid = `${digits}@s.whatsapp.net`;
    const [found] = await withTimeout(state.sock.onWhatsApp(jid), SEND_TIMEOUT_MS, 'number check');
    if (!found?.exists) throw new Error('NOT_ON_WHATSAPP');
    const sent = await withTimeout(state.sock.sendMessage(found.jid || jid, { text }), SEND_TIMEOUT_MS, 'send');
    lastSendAt = Date.now();
    return sent?.key?.id || null;
  };
  const result = sendChain.then(run, run);
  sendChain = result.catch(() => {});
  return result;
}

function onReceipt(handler) {
  receiptHandler = handler;
}

module.exports = { start, disconnect, resumeOnBoot, status, isConnected, sendText, onReceipt, SESSION_DIR };
