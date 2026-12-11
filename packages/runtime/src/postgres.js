const { Pool } = require('pg');

let warnedUnverifiedTls = false;

function postgresSsl(env = process.env) {
  if ((env.NODE_ENV || 'development') !== 'production') return undefined;
  if (env.DATABASE_SSL_REJECT_UNAUTHORIZED === 'false') {
    if (!warnedUnverifiedTls) {
      warnedUnverifiedTls = true;
      console.warn(JSON.stringify({ type: 'apicenter_postgres_tls_unverified',
        message: 'DATABASE_SSL_REJECT_UNAUTHORIZED=false: the database certificate is not verified' }));
    }
    return { rejectUnauthorized: false };
  }
  const ca = env.DATABASE_SSL_CA ? env.DATABASE_SSL_CA.replace(/\\n/g, '\n') : undefined;
  return { rejectUnauthorized: true, ...(ca ? { ca } : {}) };
}

function logPoolError(name, error) {
  console.error(JSON.stringify({
    type: 'apicenter_postgres_pool_error',
    pool: name,
    code: error && typeof error === 'object' && 'code' in error ? error.code : undefined,
    message: error instanceof Error ? error.message : String(error),
  }));
}

/** @param {Parameters<typeof import('./index').createPostgresPool>[0]} [options] */
function createPostgresPool({ name = 'runtime', env = process.env, ...config } = {}) {
  const pool = new Pool({ ...config, ssl: postgresSsl(env) });
  pool.on('error', (error) => logPoolError(name, error));
  return pool;
}

module.exports = { createPostgresPool, postgresSsl, logPoolError };
