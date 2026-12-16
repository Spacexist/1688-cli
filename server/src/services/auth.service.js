const { authError, getQuotaDateString } = require("./auth/auth-support");
const { BillingService } = require("./auth/billing.service");
const { SettingsService } = require("./auth/settings.service");
const { AuditService } = require("./auth/audit.service");
const { PolicyService } = require("./auth/policy.service");
const { SessionService } = require("./auth/session.service");
const { AccountsService } = require("./auth/accounts.service");

/** Clean public facade composing independently owned Identity, Billing, Policy, Settings & Audit domains. */
class AuthService {
  constructor(options) {
    const settings = options || {};
    this.db = settings.db;
    this.jwtSecret = String(settings.jwtSecret || "dev-insecure-jwt-secret-change-me");
    this.encryptionMasterKey = String(settings.encryptionMasterKey || process.env.ENCRYPTION_MASTER_KEY || this.jwtSecret);
    this.permanentProductsStore = settings.permanentProductsStore || null;
    this.securityGuard = settings.securityGuard || null;
    this.sseTickets = new Map();
    this.revocationListeners = new Set();
    const services = {};
    this.billing = services.billing = new BillingService(this, services);
    this.settings = services.settings = new SettingsService(this, services, settings.apiPolicyDefaults);
    this.audit = services.audit = new AuditService(this, services);
    this.policy = services.policy = new PolicyService(this, services);
    this.session = services.session = new SessionService(this, services);
    this.accounts = services.accounts = new AccountsService(this, services);
  }

  getBillingRates(...args) { return this.billing.getBillingRates(...args); }
  updateBillingRates(...args) { return this.billing.updateBillingRates(...args); }
  getRegistrationSettings(...args) { return this.settings.getRegistrationSettings(...args); }
  updateRegistrationSettings(...args) { return this.settings.updateRegistrationSettings(...args); }
  getAnnouncementSettings(...args) { return this.settings.getAnnouncementSettings(...args); }
  updateAnnouncementSettings(...args) { return this.settings.updateAnnouncementSettings(...args); }
  getPublicConfig(...args) { return this.settings.getPublicConfig(...args); }
  getSecurityPolicy(...args) { return this.settings.getSecurityPolicy(...args); }
  getApiPolicy(...args) { return this.settings.getApiPolicy(...args); }
  updateApiPolicy(...args) { return this.settings.updateApiPolicy(...args); }
  updateSecurityPolicy(...args) { return this.settings.updateSecurityPolicy(...args); }
  getDraftConcurrency() { return this.settings.getDraftConcurrency(); }
  updateDraftConcurrency(...args) { return this.settings.updateDraftConcurrency(...args); }
  getImageQueueSettings(...args) { return this.settings.getImageQueueSettings(...args); }
  updateImageQueueSettings(...args) { return this.settings.updateImageQueueSettings(...args); }
  getEndpointOverrides(...args) { return this.settings.getEndpointOverrides(...args); }
  mergeEndpointOverridesIntoConfig(...args) { return this.settings.mergeEndpointOverridesIntoConfig(...args); }
  getAdminEndpointsView(...args) { return this.settings.getAdminEndpointsView(...args); }
  updateEndpointOverrides(...args) { return this.settings.updateEndpointOverrides(...args); }
  serializeBoundedAuditPayload(...args) { return this.audit.serializeBoundedAuditPayload(...args); }
  writeAuditLog(...args) { return this.audit.writeAuditLog(...args); }
  resolveTenantPolicy(...args) { return this.policy.resolveTenantPolicy(...args); }
  getDailyUsage(...args) { return this.billing.getDailyUsage(...args); }
  _checkApiTokenBudget(...args) { return this.billing._checkApiTokenBudget(...args); }
  chargeCredits(...args) { return this.billing.chargeCredits(...args); }
  refundCredits(...args) { return this.billing.refundCredits(...args); }
  settleTokenCharge(...args) { return this.billing.settleTokenCharge(...args); }
  adjustTenantCredits(...args) { return this.billing.adjustTenantCredits(...args); }
  listCreditLedger(...args) { return this.billing.listCreditLedger(...args); }
  queryCreditLedger(...args) { return this.billing.queryCreditLedger(...args); }
  getQuotaAndBillingSummary(...args) { return this.billing.getQuotaAndBillingSummary(...args); }
  estimateCredits(...args) { return this.billing.estimateCredits(...args); }
  consumeDailyQuota(...args) { return this.billing.consumeDailyQuota(...args); }
  releaseDailyQuota(...args) { return this.billing.releaseDailyQuota(...args); }
  ensureDeviceSlot(...args) { return this.session.ensureDeviceSlot(...args); }
  issueSessionTokens(...args) { return this.session.issueSessionTokens(...args); }
  login(...args) { return this.session.login(...args); }
  loginAsync(...args) { return this.session.loginAsync(...args); }
  refresh(...args) { return this.session.refresh(...args); }
  logout(...args) { return this.session.logout(...args); }
  competitorWatchContext(...args) { return this.session.competitorWatchContext(...args); }
  background1688Context(...args) { return this.session.background1688Context(...args); }
  verifyBearerRequest(...args) { return this.session.verifyBearerRequest(...args); }
  getMe(...args) { return this.session.getMe(...args); }
  changePassword(...args) { return this.session.changePassword(...args); }
  changePasswordAsync(...args) { return this.session.changePasswordAsync(...args); }
  listDevices(...args) { return this.session.listDevices(...args); }
  revokeDevice(...args) { return this.session.revokeDevice(...args); }
  issueSseTicket(...args) { return this.session.issueSseTicket(...args); }
  consumeSseTicket(...args) { return this.session.consumeSseTicket(...args); }
  pruneExpiredSseTickets(...args) { return this.session.pruneExpiredSseTickets(...args); }
  createUserWithTenant(...args) { return this.accounts.createUserWithTenant(...args); }
  createUserWithTenantAsync(...args) { return this.accounts.createUserWithTenantAsync(...args); }
  listAllUsers(...args) { return this.accounts.listAllUsers(...args); }
  _revokeUserSessions(...args) { return this.accounts._revokeUserSessions(...args); }
  _setAccountStatus(...args) { return this.accounts._setAccountStatus(...args); }
  adminUpdateUser(...args) { return this.accounts.adminUpdateUser(...args); }
  adminUpdateUserAsync(...args) { return this.accounts.adminUpdateUserAsync(...args); }
  adminDeleteUser(...args) { return this.accounts.adminDeleteUser(...args); }
  adminUpdateSubscription(...args) { return this.accounts.adminUpdateSubscription(...args); }
  listPlans(...args) { return this.accounts.listPlans(...args); }
  registerClient(...args) { return this.accounts.registerClient(...args); }
  registerClientAsync(...args) { return this.accounts.registerClientAsync(...args); }
  createApiToken(...args) { return this.session.createApiToken(...args); }
  listApiTokens(...args) { return this.session.listApiTokens(...args); }
  revokeApiToken(...args) { return this.session.revokeApiToken(...args); }
  updateApiToken(...args) { return this.session.updateApiToken(...args); }
  ensureOwnerGroup(...args) { return this.accounts.ensureOwnerGroup(...args); }
  getUserGroupOverview(...args) { return this.accounts.getUserGroupOverview(...args); }
  renameUserGroup(...args) { return this.accounts.renameUserGroup(...args); }
  createSubAccount(...args) { return this.accounts.createSubAccount(...args); }
  createSubAccountAsync(...args) { return this.accounts.createSubAccountAsync(...args); }
  _requireOwnedSubAccount(...args) { return this.accounts._requireOwnedSubAccount(...args); }
  updateSubAccount(...args) { return this.accounts.updateSubAccount(...args); }
  updateSubAccountAsync(...args) { return this.accounts.updateSubAccountAsync(...args); }
  transferSubAccountCredits(...args) { return this.accounts.transferSubAccountCredits(...args); }
  getSubAccountBilling(...args) { return this.accounts.getSubAccountBilling(...args); }
  deleteSubAccount(...args) { return this.accounts.deleteSubAccount(...args); }
  getTenantUsageAnalytics(...args) { return this.billing.getTenantUsageAnalytics(...args); }
  adminSetCreditPoolMode(...args) { return this.billing.adminSetCreditPoolMode(...args); }
  getAdminCustomerBillingSummary(...args) { return this.billing.getAdminCustomerBillingSummary(...args); }
  queryAdminGlobalLedger(...args) { return this.billing.queryAdminGlobalLedger(...args); }
  buildAdminBillingCsv(...args) { return this.billing.buildAdminBillingCsv(...args); }

  onSessionRevoked(listener) {
    if (typeof listener !== "function") return () => {};
    this.revocationListeners.add(listener);
    return () => this.revocationListeners.delete(listener);
  }

  notifySessionRevoked(filter) {
    if (!filter || typeof filter !== "object") return;
    for (const listener of this.revocationListeners) {
      try { listener(filter); } catch (_) {}
    }
  }
}

module.exports = { AuthService, authError, getQuotaDateString };
