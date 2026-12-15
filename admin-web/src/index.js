import { adminState } from "./state.js";
import { registerCommonFeatures } from "./features/common.js";
import { registerOverviewFeatures } from "./features/overview.js";
import { registerAccountFeatures } from "./features/accounts.js";
import { registerBillingFeatures } from "./features/billing.js";
import { registerCommerceFeatures } from "./features/commerce.js";
import { registerAssetsFeatures } from "./features/assets.js";
import { registerMcpFeatures } from "./features/mcp.js";
import { registerChannelsFeatures } from "./features/channels.js";
import { registerSecurityFeatures } from "./features/security.js";
import { registerDatabaseFeatures } from "./features/databases.js";
import { registerNavigationFeatures } from "./features/navigation.js";

export function createAdminPortal() {
  const adminContext = { state: adminState, actions: {} };
  const providers = [
    registerCommonFeatures,
    registerOverviewFeatures,
    registerAccountFeatures,
    registerBillingFeatures,
    registerCommerceFeatures,
    registerAssetsFeatures,
    registerMcpFeatures,
    registerChannelsFeatures,
    registerSecurityFeatures,
    registerDatabaseFeatures,
    registerNavigationFeatures
  ];
  for (const register of providers) {
    const exported = register(adminContext) || {};
    for (const key of Object.keys(exported)) {
      if (Object.prototype.hasOwnProperty.call(adminContext.actions, key)) {
        throw new Error("Duplicate admin action: " + key);
      }
      adminContext.actions[key] = exported[key];
    }
  }
  return adminContext;
}

export function bootstrapAdminPortal() {
  const adminContext = createAdminPortal();
  globalThis.FashionClipAdmin = adminContext;
  adminContext.actions.initAdminApp();
  return adminContext;
}
