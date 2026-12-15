/** Return the Asia/Shanghai calendar date used by quotas, billing and analytics. */
function getQuotaDateString(date) {
  const now = date ? new Date(date) : new Date();
  return new Date(now.getTime() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

module.exports = { getQuotaDateString };
