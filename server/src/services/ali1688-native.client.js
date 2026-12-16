"use strict";

const { withPage, account, loginRequired } = require("./ali1688-page");
const { inspectDraft, publish } = require("./ali1688-native-offer");
const { collectCompany } = require("./ali1688-native-company");

// The service chooses a single client before each operation. A CDP failure never
// restarts the operation over the legacy HTTP adapter.
class NativeShopClient {
  constructor(router) {
    this.router = router;
    this.active = 0;
  }

  openCdp(shop, expected) {
    return this.router.lease(shop, expected);
  }

  async page(shop, action) {
    this.active++;
    try {
      return await withPage(await this.openCdp(shop), action);
    } finally {
      this.active--;
    }
  }

  async verify(shop, expected) {
    if (!shop.cdp || !expected || expected !== shop.login_username) throw loginRequired();
    const current = await this.page(shop, account);
    if (current !== expected) throw loginRequired();
  }

  async checkLoginStatus(shop) {
    return { is_logged_in:true, username:await this.page(shop, account) };
  }

  scrapeCompany(shop, input) {
    return this.page(shop, page => collectCompany(page, input));
  }

  async checkDraft(shop, input) {
    const verify = () => this.verify(shop, input.expected_username);
    await verify();
    const check = await this.page(shop, page => inspectDraft(page, shop, input));
    await verify();
    return check.receipt;
  }

  async publishOffer(shop, input, assets, reauthorize) {
    const verify = async () => {
      await this.verify(shop, input.expected_username);
      reauthorize();
    };
    await verify();
    return this.page(shop, page => publish(page, shop, input, assets, verify));
  }
}

module.exports = { NativeShopClient };
