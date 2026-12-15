// The Go test launches a temporary Chrome profile with external DNS disabled.
// Fulfill both requests in memory. The production CDP page reader observes Network events.
const assert = require("node:assert/strict");
const { readActiveCdpUrl, connectCdp } = require("../src/services/ali1688-traffic.fetcher");
const { readSellerPage } = require("../src/services/ali1688-seller.fetcher");
const { SellerSnapshot } = require("../src/services/ali1688-seller-data");

module.exports = async function sellerFixture() {
  const endpoint = await readActiveCdpUrl(process.env.STARSPACE_FIXTURE_PROFILE);
  assert.ok(endpoint, "missing isolated browser endpoint");
  const browser = await connectCdp(endpoint);
  const url = "https://h5api.m.1688.com/h5/mtop.1688.offermanage.offerlistquery/1.0/";
  const data = { lifePeriod: "all", isFromSearch: false, showType: "valid", isSellOut: false };
  const script = url + "?data=" + encodeURIComponent(JSON.stringify(data));
  const page = '<!doctype html><script src="' + script + '"></script>';
  const response = "cb(" + JSON.stringify({ ret: ["SUCCESS::OK"], data: {
    totalCount: 1, items: [{ offerId: "123", subject: "Edited", statusName: "上架中", availableStock: 31 }]
  } }) + ");";
  const client = {
    onEvent: null,
    async send(method, params, session, timeout) {
      if (method === "Page.navigate") await browser.send("Fetch.enable", {}, session);
      return browser.send(method, params, session, timeout);
    }
  };
  browser.onEvent = e => {
    if (e.method !== "Fetch.requestPaused") return client.onEvent?.(e);
    const { requestId, request } = e.params;
    const doc = e.params.resourceType === "Document";
    const body = doc ? page : request.url === script ? response : "";
    browser.send("Fetch.fulfillRequest", { requestId, responseCode: body ? 200 : 404,
      responseHeaders: [{ name: "Content-Type", value: doc ? "text/html" : "application/javascript; charset=utf-8" }],
      body: Buffer.from(body).toString("base64")
    }, e.sessionId).catch(() => {});
  };
  try {
    const s = new SellerSnapshot();
    await readSellerPage(client, "https://offer.1688.com/app/pages-group/manage-home/index.html", s);
    return s.finish();
  } finally { browser.close(); }
};
