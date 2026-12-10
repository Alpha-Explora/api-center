const { randomBytes } = require('node:crypto');

const CROCKFORD = '0123456789abcdefghjkmnpqrstvwxyz';
const MINTED_BODY = '[0-9a-hjkmnp-tv-z]{26}';

function mintId(prefix) {
  if (!/^[a-z]{2,8}$/.test(prefix)) throw new Error(`Invalid ID prefix: ${prefix}`);
  let body = '';
  for (const byte of randomBytes(26)) body += CROCKFORD[byte % 32];
  return `${prefix}_${body}`;
}

function mintedIdPattern(prefixes) {
  return new RegExp(`^(${prefixes.join('|')})_${MINTED_BODY}$`);
}

module.exports = { mintId, mintedIdPattern };
