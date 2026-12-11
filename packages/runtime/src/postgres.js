// Postgres pools for the shared-service runtimes. Every pool verifies the server's TLS certificate in
// production and logs idle-client errors instead of crashing the process or dropping them silently.
//
// TLS in production:
// - DATABASE_SSL_CA: the PEM certificate authority to trust (for example the Supabase or Cloud SQL server CA).
//   Escaped newlines (\n) are accepted, so the value fits in one environment variable.
// - DATABASE_SSL_REJECT_UNAUTHORIZED=false: the explicit opt-out. The connection stays encrypted but the
//   server certificate is not verified. A warning is logged once per process.
// An `sslmode` in the connection string takes precedence over both, as node-postgres applies it last.
const { Pool } = require('pg');

let warnedUnverifiedTls = false;

/** The `ssl` option for a pool: undefined outside production, certificate-verifying TLS in production. */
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

/** Logs an idle-client error. The connection string and query text never reach the log. */
function logPoolError(name, error) {
  console.error(JSON.stringify({
    type: 'apicenter_postgres_pool_error',
    pool: name,
    code: error && typeof error === 'object' && 'code' in error ? error.code : undefined,
    message: error instanceof Error ? error.message : String(error),
  }));
}

/**
 * A pool with production TLS and an `error` listener. Without a listener, an idle client that loses its
 * connection (a database restart, a network blip) emits an unhandled `error` and ends the process.
 */
/** @param {Parameters<typeof import('./index').createPostgresPool>[0]} [options] */
function createPostgresPool({ name = 'runtime', env = process.env, ...config } = {}) {
  const pool = new Pool({ ...config, ssl: postgresSsl(env) });
  pool.on('error', (error) => logPoolError(name, error));
  return pool;
}

module.exports = { createPostgresPool, postgresSsl, logPoolError };
