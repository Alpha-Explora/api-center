function formatSender(address, name) {
  // eslint-disable-next-line no-control-regex
  const cleaned = typeof name === 'string' ? name.replace(/[\u0000-\u001f\u007f"<>\\]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80).trim() : '';
  return cleaned ? `"${cleaned}" <${address}>` : address;
}

module.exports = { formatSender };
