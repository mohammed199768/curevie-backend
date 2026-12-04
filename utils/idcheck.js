/**
 * Reads the machine-readable zone (MRZ) of an ID photo.
 *
 * The image goes to the internal "idcheck" container (idcheck/server.py, FastMRZ), which finds and reads the MRZ.
 * The text that comes back is parsed and every check digit validated again here with the `mrz` package, so a
 * document is only trusted when both agree.
 *   IDCHECK_URL  e.g. http://idcheck:8000 (docker-compose). Unset = no reading; uploads are marked UNCHECKED.
 */
const { logger } = require('./logger');

const TIMEOUT_MS = 20000;
const MAX_IN_FLIGHT = 2; // the reader is CPU-bound; more parallel calls would only queue there

let mrzModule = null;
const loadMrz = () => {
  mrzModule = mrzModule || import('mrz'); // ESM-only package
  return mrzModule;
};

// A small FIFO limiter: at most MAX_IN_FLIGHT calls run, the rest wait their turn (O(1) per call).
let running = 0;
const waiting = [];
let head = 0;
async function limited(fn) {
  if (running >= MAX_IN_FLIGHT) {
    await new Promise((resolve) => waiting.push(resolve));
  }
  running += 1;
  try {
    return await fn();
  } finally {
    running -= 1;
    if (head < waiting.length) {
      const next = waiting[head];
      waiting[head] = undefined;
      head += 1;
      if (head === waiting.length) {
        waiting.length = 0;
        head = 0;
      }
      next();
    }
  }
}

const configured = () => Boolean(process.env.IDCHECK_URL);

const NOT_READ = { available: true, found: false, lines: [] };

/**
 * @returns {Promise<{ available: false } | { available: true, found: boolean, lines: string[] }>}
 *   available false only when the service is not configured or cannot be reached (the upload is then accepted
 *   as UNCHECKED). A photo the service answered about but could not read — too large, broken, or taking too
 *   long — counts as not read, so a difficult file can never skip the check.
 */
async function readMrz(buffer) {
  if (!configured()) return { available: false };
  return limited(async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(`${process.env.IDCHECK_URL.replace(/\/$/, '')}/read`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: buffer,
        signal: controller.signal,
      });
      const data = await res.json().catch(() => ({}));
      if ([502, 503, 504].includes(res.status)) throw new Error(`HTTP ${res.status}`); // the service itself is down
      if (!res.ok) {
        logger.warn('IDCHECK_NOT_READ', { status: res.status, error: data.error });
        return NOT_READ;
      }
      const lines = String(data.mrz_text || '').split('\n').map((line) => line.trim()).filter(Boolean);
      return { available: true, found: Boolean(data.found) && lines.length > 0, lines };
    } catch (err) {
      if (err.name === 'AbortError') {
        logger.warn('IDCHECK_TIMEOUT', { ms: TIMEOUT_MS });
        return NOT_READ;
      }
      logger.warn('IDCHECK_UNAVAILABLE', { message: err.message });
      return { available: false };
    } finally {
      clearTimeout(timer);
    }
  });
}

/** Parses MRZ lines with check-digit validation; null when the text is not an MRZ at all. */
async function parseMrz(lines) {
  const { parse } = await loadMrz();
  try {
    return parse(lines, { autocorrect: false });
  } catch (_) {
    return null;
  }
}

module.exports = { configured, readMrz, parseMrz };
