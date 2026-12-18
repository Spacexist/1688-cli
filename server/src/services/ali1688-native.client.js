"use strict";

const { withPage, account, loginRequired } = require("./ali1688-page");
const { inspectDraft, publish } = require("./ali1688-native-offer");
const { collectCompany } = require("./ali1688-native-company");

const {setShopCookies}=require("./ali1688-cookies");
const {publishSession}=require("./ali1688-publish-session");

class NativeShopClient {
  constructor(router) {
    this.router = router;
    this.active = 0;
    this.busy = new Set();
  }

  openCdp(shop, expected) {
    return this.router.lease(shop, expected);
  }

  async page(shop, action, options) {
    const key = this.router.key(shop);
    this.busy.add(key);
    this.active++;
    try {
      return await withPage(await this.openCdp(shop), action, options);
    } finally {
      this.active--;
      this.busy.delete(key);
    }
  }

  createPublishSession(shop) {
    return publishSession(this,shop);
  }

  async verify(shop, expected, session, page) {
    if (!shop.cdp || !expected || expected !== shop.login_username) throw loginRequired();
    const current = session ? await session(shop,page) : await this.page(shop, account);
    if (current !== expected) throw loginRequired();
  }

  async checkLoginStatus(shop, session) {
    return { is_logged_in:true, username:session ? await session(shop) : await this.page(shop, account) };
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

  async checkDraft(shop, input, session) {
    return this.page(shop, async page=>{
      const verify = () => this.verify(shop, input.expected_username, session, page);
      await verify();
      const check = await inspectDraft(page, shop, input);
      await verify();
      return check.receipt;
    });
  }

  async publishOffer(shop, input, assets, reauthorize, log, session) {
    return this.page(shop, async page=>{
      // Each uploader owns a target, a lease and a network listener. Keep the
      // product editor on its original document for the entire operation.
      page.withUploadPage = action=>this.page(shop,action);
      const verify = async reusePage=>{
        await this.verify(shop, input.expected_username, session, reusePage);
        await reauthorize();
      };
      await verify(page);
      return publish(page, shop, input, assets, verify, log);
    });
  }
}

module.exports = { NativeShopClient };
