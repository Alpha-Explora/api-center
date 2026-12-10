const { createHash, timingSafeEqual } = require('node:crypto');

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

function requireAdminToken(req, res, { header, expectedToken, label = 'Admin' }) {
  if (tokenMatches(headerValue(req, header), expectedToken)) return true;
  res.status(401).json({ error: 'UNAUTHORIZED', message: `${label} admin token is invalid.` });
  return false;
}

function createAdminTokenGate(options) {
  return (req, res, next) => {
    if (requireAdminToken(req, res, options)) next();
  };
}

module.exports = { tokenMatches, requireAdminToken, createAdminTokenGate };
