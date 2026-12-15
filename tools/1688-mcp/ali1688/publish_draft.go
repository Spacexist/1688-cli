package ali1688

import (
	"context"
	"net/url"

	"github.com/go-rod/rod"
)

// Live work never fills a fresh form or uploads images. Reopen the approved
// draft and check every field before the single permitted click.
func publishVerifiedDraft(ctx context.Context, page *rod.Page, in OfferRequest) (OfferReceipt, error) {
	var none OfferReceipt
	if !draftNumber.MatchString(in.DraftID) || !in.Confirm || in.ExpectedUsername == "" || in.ShopID <= 0 {
		return none, &FormError{"正式发布须指定已核验的草稿和店铺账号"}
	}
	if err := in.validateDraftFields(); err != nil {
		return none, err
	}
	read := in
	read.Mode, read.Confirm = "draft", false
	p := page.Context(ctx)
	check, err := CheckDraft(ctx, p, read)
	if err != nil {
		return none, err
	}
	if !check.Found || !check.Reopened || check.DraftID != in.DraftID || check.ShopID != in.ShopID ||
		len(check.Missing) > 0 || len(check.Differences) > 0 {
		return none, &FormError{"草稿内容已变化，请重新回查并审批"}
	}
	info, err := p.Info()
	if err != nil {
		return none, &FormError{"无法核对草稿页面"}
	}
	u, err := url.Parse(info.URL)
	if err != nil || u.Scheme != "https" || (u.Host != "offer-new.1688.com" && u.Host != "offer.1688.com") {
		return none, &FormError{"当前发布页尚未接通，请人工核验"}
	}
	origin := "https://" + u.Host
	prior, err := p.Eval(offerReceipt, origin, "live")
	if err != nil || prior.Value.Str() != "" {
		return none, &FormError{"页面已有回执，请人工核对"}
	}
	if err := checkDraftSession(p, in.ExpectedUsername); err != nil {
		return none, err
	}
	in.ExpectedUsername = ""
	clicked, err := p.Eval(withOfferFields(draftRead), in, check.originals)
	if err == nil && !clicked.Value.Bool() {
		return none, &FormError{"字段已变化或类目发布控件未接通，请人工处理"}
	}
	return waitForReceipt(ctx, p, in, origin, 0)
}
