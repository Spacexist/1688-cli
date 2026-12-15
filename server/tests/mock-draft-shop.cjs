// An isolated shop with an initially empty, fully enumerated draft list.
function mockDraftShop(username = "fixture") {
  return {
    async checkLoginStatus() { return { is_logged_in: true, username }; },
    async checkDraft(shop, body) {
      const route = { task_id: body.task_id, shop_id: shop.id };
      return body.draft_id ? { ...route, found: true, draft_id: body.draft_id,
        reopened: true, differences: [], missing: [] } : { ...route, found: false, complete: true };
    }
  };
}
module.exports = { mockDraftShop };
