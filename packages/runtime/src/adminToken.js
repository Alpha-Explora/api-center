// Shared-secret checks for runtime administration and internal routes. Both values are hashed before the
// comparison, so the comparison takes the same time whatever the candidate's length or content.
const { createHash, timingSafeEqual } = require('node:crypto');

/** True when `candidate` equals `expected`. An unset expected token matches nothing. */
function tokenMatches(candidate, expected) {
  if (typeof candidate !== 'string' || typeof expected !== 'string' || !candidate || !expected) return false;
  const candidateHash = createHash('sha256').update(candidate).digest();
  const expectedHash = createHash('sha256').update(expected).digest();
  return timingSafeEqual(candidateHash, expectedHash);
}

function headerValue(req, name) {
  const raw = typeof req.header === 'function' ? req.header(name)
    : typeof req.get === 'function' ? req.get(name) : req.headers?.[name.toLowerCase()];
  return typeof raw === 'string' ? raw : undefined;
}

/**
 * Checks the admin token in `header`. On a mismatch it answers 401 with the administration error body
 * (`{ error: 'UNAUTHORIZED', message }`) and returns false.
 */
function requireAdminToken(req, res, { header, expectedToken, label = 'Admin' }) {
  if (tokenMatches(headerValue(req, header), expectedToken)) return true;
  res.status(401).json({ error: 'UNAUTHORIZED', message: `${label} admin token is invalid.` });
  return false;
}

/** Express middleware form of requireAdminToken. */
function createAdminTokenGate(options) {
  return (req, res, next) => {
    if (requireAdminToken(req, res, options)) next();
  };
}

module.exports = { tokenMatches, requireAdminToken, createAdminTokenGate };
