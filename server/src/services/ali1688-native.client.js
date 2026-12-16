"use strict";

const { withPage, account, loginRequired } = require("./ali1688-page");
const { inspectDraft, publish } = require("./ali1688-native-offer");
const { collectCompany } = require("./ali1688-native-company");

const {setShopCookies}=require("./ali1688-cookies");

class NativeShopClient {
  constructor(router) {
    this.router = router;
    this.active = 0;
  }

  openCdp(shop, expected) {
    return this.router.lease(shop, expected);
  }

  async page(shop, action, options) {
    this.active++;
    try {
      return await withPage(await this.openCdp(shop), action, options);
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

  // Check the candidate without sharing cookies, local storage or SSO with the active profile.
  verifyCookies(shop, cookies) {
    return this.page(shop, async page => {
      await setShopCookies(page, cookies, {fresh:true});
      const username = await account(page);
      if (!username || (shop.login_username && username !== shop.login_username)) throw loginRequired();
      return username;
    }, {isolated:true});
  }

  updateCookies(shop,cookies) {
    return this.page(shop,page=>setShopCookies(page,cookies));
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

  async publishOffer(shop, input, assets, reauthorize, log) {
    const verify = async () => {
      await this.verify(shop, input.expected_username);
      reauthorize();
    };
    await verify();
    return this.page(shop, page => publish(page, shop, input, assets, verify, log));
  }
}

module.exports = { NativeShopClient };
