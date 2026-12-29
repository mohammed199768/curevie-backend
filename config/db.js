const { Pool } = require('pg');
const { logger } = require('../utils/logger');

const useConnectionString = Boolean(process.env.DATABASE_URL);
const sslEnabled = process.env.DB_SSL === 'true';

const poolConfig = useConnectionString
  ? {
      connectionString: process.env.DATABASE_URL,
      ssl: sslEnabled ? { rejectUnauthorized: false } : false,
    }
  : {
      host: process.env.DB_HOST || 'localhost',
      port: Number(process.env.DB_PORT || 5432),
      user: process.env.DB_USER || 'postgres',
      password: process.env.DB_PASSWORD || 'postgres',
      database: process.env.DB_NAME || 'curevie',
      ssl: sslEnabled ? { rejectUnauthorized: false } : false,
    };

const positiveInt = (value, fallback) => {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

// Nothing waits for a connection for ever: a request that cannot get one fails after this long instead of
// hanging, and a transaction left open and idle is ended by PostgreSQL so its connection comes back.
const limits = {
  connectionTimeoutMillis: positiveInt(process.env.DB_ACQUIRE_TIMEOUT_MS, 15000),
  idle_in_transaction_session_timeout: positiveInt(process.env.DB_IDLE_IN_TRANSACTION_TIMEOUT_MS, 300000),
};

// Two pools. `pool.connect()` (transactions) takes from the first; `pool.query()` (one statement, no
// transaction) runs on the second. Code inside a transaction often calls `pool.query()` for a side read
// (settings, a repository built on the pool). With a single pool, a burst of transactions held every
// connection while each waited for one more, and the whole API stopped. A single statement never waits for
// another connection, so the second pool always drains and that deadlock cannot form.
const pool = new Pool({ ...poolConfig, ...limits, max: positiveInt(process.env.DB_POOL_MAX, 10) });
const queryPool = new Pool({ ...poolConfig, ...limits, max: positiveInt(process.env.DB_QUERY_POOL_MAX, 10) });

[pool, queryPool].forEach((p) => p.on('error', (err) => {
  logger.error('Unexpected PostgreSQL pool error', { message: err.message, stack: err.stack });
}));

const { alertSlowQuery } = require('../utils/telegram');
const SLOW_MS = parseInt(process.env.SLOW_QUERY_THRESHOLD_MS || '2000', 10);
const _origQuery = queryPool.query.bind(queryPool);
pool.query = function(...args) {
  const start = Date.now();
  const sql = typeof args[0] === 'string' ? args[0] : (args[0]?.text || '');
  const result = _origQuery(...args);
  if (result && typeof result.then === 'function') {
    result.then(() => { const d = Date.now() - start; if (d >= SLOW_MS) alertSlowQuery(sql, d); }).catch(() => {});
  }
  return result;
};

const _origEnd = pool.end.bind(pool);
pool.end = () => Promise.all([_origEnd(), queryPool.end()]).then(() => undefined);

module.exports = pool;
