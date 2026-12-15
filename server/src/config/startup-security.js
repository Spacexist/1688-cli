const SECRET_FIELDS = {
  jwtSecret: "JWT_ACCESS_SECRET",
  imageUrlSignSecret: "IMAGE_URL_SIGN_SECRET",
  encryptionMasterKey: "ENCRYPTION_MASTER_KEY"
};

/** Reject empty secrets in every mode and development/example values before cloud startup. */
function validateStartupSecurity(config) {
  const security = config && config.security || {};
  const cloud = !config || config.runtimeMode !== "desktop";
  const fields = Object.assign({}, SECRET_FIELDS);
  if (config && config.scoring && String(config.scoring.internalUrl || "").trim()) {
    fields.internalScoringSecret = "INTERNAL_SCORING_SECRET";
  }
  const invalid = [];
  for (const [field, name] of Object.entries(fields)) {
    const value = String(security[field] || "").trim();
    if (!value || (cloud && (value.length < 32 || /^(?:dev-|change-me|replace-me|your-)|example|0123456789abcdef0123456789abcdef/i.test(value)))) {
      invalid.push(name);
    }
  }
  if (invalid.length) {
    const error = new Error("Unsafe startup secrets: " + invalid.join(", ") + ". Configure non-empty independent random values (at least 32 characters in cloud mode).");
    error.code = "UNSAFE_STARTUP_SECRETS";
    throw error;
  }
}

module.exports = { validateStartupSecurity };
