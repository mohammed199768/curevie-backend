const rateLimit = require('express-rate-limit');
const { RedisStore } = require('rate-limit-redis');
const { getClient } = require('../utils/cache');
const { logger } = require('../utils/logger');

const isDevelopment = process.env.NODE_ENV !== 'production';

function normalizeValue(value, fallback = 'unknown') {
  const normalized = String(value || '').trim().toLowerCase();
  return normalized || fallback;
}

function normalizeRole(value) {
  const normalized = String(value || '').trim().toUpperCase();
  return normalized || 'UNKNOWN';
}

// req.ip honours "trust proxy" (one hop: our nginx). Reading X-Forwarded-For directly would let
// clients pick their own rate-limit key by sending a forged header.
function getIpAddress(req) {
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

function buildLimiterKey(...parts) {
  return parts
    .map((part) => String(part || '').trim())
    .filter(Boolean)
    .join(':');
}

const onLimitReached = (req, res, options) => {
  logger.warn('Rate limit exceeded', {
    ip: getIpAddress(req),
    path: req.path,
    method: req.method,
    userId: req.user?.id || 'guest',
  });
};

function createLimiter(opts) {
  const { prefix, ...rateLimitOpts } = opts;
  let limiter = null;
  let initPromise = null;

  async function init() {
    const client = await getClient();
    if (client) {
      limiter = rateLimit({
        ...rateLimitOpts,
        // Redis down must not take the API down: the request goes through uncounted until Redis is back.
        passOnStoreError: true,
        store: new RedisStore({
          prefix: `rl:${prefix}:`,
          // Always the current connection: the cache module replaces its client after an outage, and a
          // store tied to the old one would fail every request until the process was restarted.
          sendCommand: async (...args) => {
            const live = await getClient();
            if (!live) throw new Error('Redis unavailable');
            return live.call(...args);
          },
        }),
      });
    } else {
      logger.warn('Rate limiter using in-memory store (single-instance only)', { prefix });
      limiter = rateLimit(rateLimitOpts);
    }
  }

  return async (req, res, next) => {
    if (!limiter) {
      if (!initPromise) initPromise = init();
      await initPromise;
    }
    limiter(req, res, next);
  };
}

const LOGIN_PREFIX = 'auth-login';
const LOGIN_ACCOUNT_PREFIX = 'auth-login-account';

const loginLimiter = createLimiter({
  prefix: LOGIN_PREFIX,
  windowMs: 15 * 60 * 1000,
  max: isDevelopment ? 200 : 5,
  keyGenerator: (req) =>
    buildLimiterKey(
      getIpAddress(req),
      normalizeRole(req.body?.role),
      normalizeValue(req.body?.email)
    ),
  message: { message: 'Too many attempts. Please try again after 15 minutes.' },
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res, next, options) => {
    onLimitReached(req, res, options);
    res.status(429).json(options.message);
  },
});

// Per-account cap independent of IP, against distributed password guessing.
const loginAccountLimiter = createLimiter({
  prefix: LOGIN_ACCOUNT_PREFIX,
  windowMs: 60 * 60 * 1000,
  max: isDevelopment ? 500 : 20,
  keyGenerator: (req) => buildLimiterKey(normalizeRole(req.body?.role), normalizeValue(req.body?.email)),
  message: { message: 'Too many attempts for this account. Please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res, next, options) => {
    onLimitReached(req, res, options);
    res.status(429).json(options.message);
  },
});

/**
 * Forgets the failed-login counters of one account, so a password an admin has just set works at once instead of
 * after the lockout runs out. Best effort: without Redis the counters live in memory and simply expire.
 * Returns how many counters were removed.
 */
async function clearLoginLockouts(role, email, redis = null) {
  try {
    const client = redis || await getClient();
    if (!client) return 0;
    const account = buildLimiterKey(normalizeRole(role), normalizeValue(email));
    const keys = [`rl:${LOGIN_ACCOUNT_PREFIX}:${account}`];
    // The per-address counters carry the caller's address in front of the account.
    const pattern = `rl:${LOGIN_PREFIX}:*:${account.replace(/[\\*?[\]]/g, '\\$&')}`;
    let cursor = '0';
    do {
      const [next, found] = await client.scan(cursor, 'MATCH', pattern, 'COUNT', 200);
      cursor = next;
      keys.push(...found);
    } while (cursor !== '0');
    return await client.del(...keys);
  } catch (err) {
    logger.warn('Could not clear the login lockouts', { message: err.message });
    return 0;
  }
}

const registerLimiter = createLimiter({
  prefix: 'auth-register',
  windowMs: 15 * 60 * 1000,
  max: isDevelopment ? 200 : 5,
  keyGenerator: (req) =>
    buildLimiterKey(getIpAddress(req), normalizeValue(req.body?.email)),
  message: { message: 'Too many attempts. Please try again after 15 minutes.' },
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res, next, options) => {
    onLimitReached(req, res, options);
    res.status(429).json(options.message);
  },
});

const refreshLimiter = createLimiter({
  prefix: 'auth-refresh',
  windowMs: 15 * 60 * 1000,
  max: isDevelopment ? 500 : 30,
  keyGenerator: (req) =>
    buildLimiterKey(
      getIpAddress(req),
      normalizeRole(req.headers?.['x-auth-role'])
    ),
  message: { message: 'Too many attempts. Please try again after 15 minutes.' },
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res, next, options) => {
    onLimitReached(req, res, options);
    res.status(429).json(options.message);
  },
});

const logoutLimiter = createLimiter({
  prefix: 'auth-logout',
  windowMs: 15 * 60 * 1000,
  max: isDevelopment ? 500 : 30,
  keyGenerator: (req) =>
    buildLimiterKey(
      getIpAddress(req),
      normalizeRole(req.user?.role),
      normalizeValue(req.user?.id)
    ),
  message: { message: 'Too many attempts. Please try again after 15 minutes.' },
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res, next, options) => {
    onLimitReached(req, res, options);
    res.status(429).json(options.message);
  },
});

const accountActionLimiter = createLimiter({
  prefix: 'auth-account-action',
  windowMs: 15 * 60 * 1000,
  max: isDevelopment ? 200 : 10,
  keyGenerator: (req) =>
    buildLimiterKey(
      getIpAddress(req),
      normalizeRole(req.user?.role || req.body?.role),
      normalizeValue(req.user?.id || req.body?.email)
    ),
  message: { message: 'Too many attempts. Please try again after 15 minutes.' },
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res, next, options) => {
    onLimitReached(req, res, options);
    res.status(429).json(options.message);
  },
});

const apiLimiter = createLimiter({
  prefix: 'api',
  windowMs: 10 * 60 * 1000,
  max: isDevelopment ? 5000 : 100,
  message: { message: 'Too many requests. Please slow down.' },
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res, next, options) => {
    onLimitReached(req, res, options);
    res.status(429).json(options.message);
  },
});

const readLimiter = createLimiter({
  prefix: 'read',
  windowMs: 10 * 60 * 1000,
  max: isDevelopment ? 15000 : 300,
  message: { message: 'Too many requests.' },
  standardHeaders: true,
  legacyHeaders: false,
});

const trackLimiter = createLimiter({
  prefix: 'track',
  windowMs: 10 * 60 * 1000,
  max: isDevelopment ? 1000 : 60,
  keyGenerator: (req) => getIpAddress(req),
  message: { message: 'Too many requests. Please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res, next, options) => {
    onLimitReached(req, res, options);
    res.status(429).json(options.message);
  },
});

// ID photos are large files: a signed-in patient gets a budget of their own, guests share one per address.
const idUploadLimiter = createLimiter({
  prefix: 'id-upload',
  windowMs: 60 * 60 * 1000,
  max: isDevelopment ? 300 : 20,
  keyGenerator: (req) => (req.user?.id ? `user:${req.user.id}` : getIpAddress(req)),
  message: { message: 'Too many uploads. Please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res, next, options) => {
    onLimitReached(req, res, options);
    res.status(429).json(options.message);
  },
});

const guestRequestLimiter = createLimiter({
  prefix: 'guest',
  windowMs: 60 * 60 * 1000,
  max: isDevelopment ? 300 : 10,
  message: { message: 'Too many requests from this IP. Try again in an hour.' },
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res, next, options) => {
    onLimitReached(req, res, options);
    res.status(429).json(options.message);
  },
});

module.exports = {
  authLimiter: loginLimiter,
  loginLimiter,
  loginAccountLimiter,
  clearLoginLockouts,
  registerLimiter,
  refreshLimiter,
  logoutLimiter,
  accountActionLimiter,
  apiLimiter,
  idUploadLimiter,
  readLimiter,
  guestRequestLimiter,
  trackLimiter,
};
