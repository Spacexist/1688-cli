"use strict";
const path=require("node:path");
const {ShopBrowserRouter}=require("./ali1688-cdp-router");
const {NativeShopClient}=require("./ali1688-native.client");
const {appError}=require("../kernel/errors");

class Ali1688ProcessManager {
  constructor({runtimeDirectory}={}) {
    this.runtimeDirectory=runtimeDirectory || path.resolve(__dirname,"../../../data/runtime");
    this.router=new ShopBrowserRouter(this.runtimeDirectory);
    this.nativeClient=new NativeShopClient(this.router);
  }
  hasActiveWork() { return this.router.pending.size>0 || this.nativeClient.active>0; }
  shopBusy(shop) {
    const key = this.router.key(shop);
    return this.router.pending.has(key) || this.nativeClient.busy.has(key);
  }
  async ensureStarted(shop) {
    if (!shop?.cdp) throw appError("请先在多店管理中绑定该店的独立 Chrome。",409,"CDP_UNBOUND");
    await this.router.connect(shop);
    return true;
  }
  async closeAll() { this.router.close(); }
}
module.exports={Ali1688ProcessManager};
