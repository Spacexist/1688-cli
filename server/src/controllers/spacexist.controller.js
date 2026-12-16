const { AuthController } = require("./admin/auth.controller");
const { OverviewController } = require("./admin/overview.controller");
const { AccountsController } = require("./admin/accounts.controller");
const { BillingController } = require("./admin/billing.controller");
const { AuditController } = require("./admin/audit.controller");
const { SettingsController } = require("./admin/settings.controller");
const { TrafficController } = require("./admin/traffic.controller");
const { ChannelsController } = require("./admin/channels.controller");
const { SecurityController } = require("./admin/security.controller");
const { SavedController } = require("./admin/saved.controller");
const { DatabaseController } = require("./admin/database.controller");

/** Clean admin portal facade; each admin capability owns a focused controller. */
class SpacexistController {
  constructor(options) {
    const settings = options || {};
    this.auth = settings.authService;
    this.analytics = settings.analyticsService;
    this.modelTelemetry = settings.modelTelemetry || null;
    this.diagnostics = settings.diagnosticsController;
    this.config = settings.configController;
    this.trafficLogs = settings.trafficLogs || null;
    this.securityGuard = settings.securityGuard || null;
    this.channelService = settings.channelService || null;
    this.toolbox = settings.toolbox || null;
    this.imageTaskQueue = settings.imageTaskQueue || null;
    this.readConfig = settings.readConfig || null;
    this.databaseBrowser = settings.databaseBrowser || null;

    this.controllers = {
      auth: new AuthController(this),
      overview: new OverviewController(this),
      accounts: new AccountsController(this),
      billing: new BillingController(this),
      audit: new AuditController(this),
      settings: new SettingsController(this),
      traffic: new TrafficController(this),
      channels: new ChannelsController(this),
      security: new SecurityController(this),
      saved: new SavedController(this),
      databases: new DatabaseController(this)
    };
  }

  _requireSecurityGuard(...args) { return this.controllers.security._requireSecurityGuard(...args); }
  _requireChannelService(...args) { return this.controllers.channels._requireChannelService(...args); }
  adminLogin(...args) { return this.controllers.auth.adminLogin(...args); }
  adminRefresh(...args) { return this.controllers.auth.adminRefresh(...args); }
  adminLogout(...args) { return this.controllers.auth.adminLogout(...args); }
  adminMe(...args) { return this.controllers.auth.adminMe(...args); }
  createAdminSseTicket(...args) { return this.controllers.auth.createAdminSseTicket(...args); }
  getOverview(...args) { return this.controllers.overview.getOverview(...args); }
  getAli1688Overview(...args) { return this.controllers.overview.getAli1688Overview(...args); }
  getCliOverview(...args) { return this.controllers.overview.getCliOverview(...args); }
  revokeApiToken(...args) { return this.controllers.overview.revokeApiToken(...args); }
  listUsers(...args) { return this.controllers.accounts.listUsers(...args); }
  createUser(...args) { return this.controllers.accounts.createUser(...args); }
  updateUser(...args) { return this.controllers.accounts.updateUser(...args); }
  deleteUser(...args) { return this.controllers.accounts.deleteUser(...args); }
  listUserDevices(...args) { return this.controllers.accounts.listUserDevices(...args); }
  revokeDevice(...args) { return this.controllers.accounts.revokeDevice(...args); }
  updateSubscription(...args) { return this.controllers.accounts.updateSubscription(...args); }
  updateCreditPool(...args) { return this.controllers.accounts.updateCreditPool(...args); }
  adjustCredits(...args) { return this.controllers.billing.adjustCredits(...args); }
  getTenantLedger(...args) { return this.controllers.billing.getTenantLedger(...args); }
  getBillingCustomers(...args) { return this.controllers.billing.getBillingCustomers(...args); }
  getBillingLedger(...args) { return this.controllers.billing.getBillingLedger(...args); }
  exportBillingLedger(...args) { return this.controllers.billing.exportBillingLedger(...args); }
  listPlans(...args) { return this.controllers.billing.listPlans(...args); }
  updatePlan(...args) { return this.controllers.billing.updatePlan(...args); }
  listAuditLogs(...args) { return this.controllers.audit.listAuditLogs(...args); }
  exportAuditLogs(...args) { return this.controllers.audit.exportAuditLogs(...args); }
  getBillingRates(...args) { return this.controllers.billing.getBillingRates(...args); }
  updateBillingRates(...args) { return this.controllers.billing.updateBillingRates(...args); }
  getEndpoints(...args) { return this.controllers.settings.getEndpoints(...args); }
  updateEndpoints(...args) { return this.controllers.settings.updateEndpoints(...args); }
  getTrafficLogs(...args) { return this.controllers.traffic.getTrafficLogs(...args); }
  getTrafficEventDetail(...args) { return this.controllers.traffic.getTrafficEventDetail(...args); }
  getTrafficAiReport(...args) { return this.controllers.traffic.getTrafficAiReport(...args); }
  diagnoseTrafficWithAi(...args) { return this.controllers.traffic.diagnoseTrafficWithAi(...args); }
  listChannels(...args) { return this.controllers.channels.listChannels(...args); }
  createChannel(...args) { return this.controllers.channels.createChannel(...args); }
  updateChannel(...args) { return this.controllers.channels.updateChannel(...args); }
  deleteChannel(...args) { return this.controllers.channels.deleteChannel(...args); }
  testChannel(...args) { return this.controllers.channels.testChannel(...args); }
  testEndpointConfig(...args) { return this.controllers.channels.testEndpointConfig(...args); }
  queryChannelBalance(...args) { return this.controllers.channels.queryChannelBalance(...args); }
  refreshChannelBalances(...args) { return this.controllers.channels.refreshChannelBalances(...args); }
  queryEndpointBalance(...args) { return this.controllers.channels.queryEndpointBalance(...args); }
  updateChannelHealth(...args) { return this.controllers.channels.updateChannelHealth(...args); }
  listModelInvocations(...args) { return this.controllers.channels.listModelInvocations(...args); }
  getModelInvocationDetail(...args) { return this.controllers.channels.getModelInvocationDetail(...args); }
  listBlockedIps(...args) { return this.controllers.security.listBlockedIps(...args); }
  blockIp(...args) { return this.controllers.security.blockIp(...args); }
  unblockIp(...args) { return this.controllers.security.unblockIp(...args); }
  getSecurityPolicy(...args) { return this.controllers.security.getSecurityPolicy(...args); }
  updateSecurityPolicy(...args) { return this.controllers.security.updateSecurityPolicy(...args); }
  unlockAccount(...args) { return this.controllers.security.unlockAccount(...args); }
  listSavedData(...args) { return this.controllers.saved.listSavedData(...args); }
  exportSavedData(...args) { return this.controllers.saved.exportSavedData(...args); }
  getSavedDataDetail(...args) { return this.controllers.saved.getSavedDataDetail(...args); }
  getStorageOverview(...args) { return this.controllers.saved.getStorageOverview(...args); }
  updateTenantStorageQuota(...args) { return this.controllers.saved.updateTenantStorageQuota(...args); }
  cleanupStorageCache(...args) { return this.controllers.saved.cleanupStorageCache(...args); }
  getGovernance(...args) { return this.controllers.settings.getGovernance(...args); }
  updateGovernance(...args) { return this.controllers.settings.updateGovernance(...args); }
  draftConcurrency(...args) { return this.controllers.settings.draftConcurrency(...args); }
  getImageConcurrency(...args) { return this.controllers.settings.getImageConcurrency(...args); }
  updateImageConcurrency(...args) { return this.controllers.settings.updateImageConcurrency(...args); }
  getApiPolicy(...args) { return this.controllers.settings.getApiPolicy(...args); }
  updateApiPolicy(...args) { return this.controllers.settings.updateApiPolicy(...args); }
  listDatabases(...args) { return this.controllers.databases.listDatabases(...args); }
  getDatabaseTable(...args) { return this.controllers.databases.getDatabaseTable(...args); }
}

module.exports = { SpacexistController };
