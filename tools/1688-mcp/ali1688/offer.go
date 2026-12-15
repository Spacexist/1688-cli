package ali1688

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/go-rod/rod"
)

type OfferSKU struct {
	Spec1  string      `json:"SubSku1"`
	Spec2  string      `json:"SubSku2"`
	Price  json.Number `json:"sku_price"`
	Stock  json.Number `json:"sku_stock"`
	Image  string      `json:"sku_image_url"`
	Images []string    `json:"sku_image_urls"`
}

type OfferProduct struct {
	MinOrder   *int32                         `json:"min_order,omitempty"`
	Title      string                         `json:"title"`
	Gallery    []string                       `json:"gallery_image_urls"`
	Details    []string                       `json:"detail_image_urls"`
	SKU        []OfferSKU                     `json:"sku"`
	Attributes []struct{ Name, Value string } `json:"attributes_json"`
	Listing    struct {
		Description string   `json:"description"`
		Bullets     []string `json:"bullet_points"`
		Highlights  []string `json:"highlights"`
		Keywords    string   `json:"keywords"`
	} `json:"listing_json"`
	Shop struct {
		Address  string `json:"send_address"`
		Freight  string `json:"freight_template"`
		Category string `json:"user_category"`
	} `json:"shop_config"`
}
type OfferRequest struct {
	TaskID  string            `json:"task_id"`
	Mode    string            `json:"mode"`
	Confirm bool              `json:"confirm"`
	CatID   string            `json:"cat_id"`
	Cargo   string            `json:"cargo_number"`
	Product OfferProduct      `json:"product"`
	Assets  map[string][]byte `json:"-"`
}
type OfferReceipt struct {
	TaskID   string `json:"task_id"`
	OfferID  string `json:"offer_id,omitempty"`
	DraftID  string `json:"draft_id,omitempty"`
	Uploaded int    `json:"uploaded_images"`
}
type FormError struct{ Message string }

func (e *FormError) Error() string { return e.Message }

var ErrNoReceipt = errors.New("submission result unknown")
var category = regexp.MustCompile("^[1-9][0-9]{0,19}$")
var price = regexp.MustCompile("^[0-9]+([.][0-9]{1,2})?$")

func (r OfferRequest) Validate() error {
	if r.TaskID == "" || (r.Mode != "draft" && !(r.Mode == "live" && r.Confirm)) || !category.MatchString(r.CatID) || strings.TrimSpace(r.Product.Title) == "" {
		return &FormError{"请检查商品标题、类目和上架确认"}
	}
	if len(r.Product.SKU) > 200 || len(r.Product.Gallery) > 40 || len(r.Product.Details) > 60 {
		return &FormError{"超出商品规格或图片数量限制"}
	}
	var available int64
	if r.Product.MinOrder != nil && *r.Product.MinOrder < 1 {
		return &FormError{"起订量须为正整数"}
	}
	for _, sku := range r.Product.SKU {
		p, err := sku.Price.Float64()
		n, e := strconv.ParseInt(sku.Stock.String(), 10, 32)
		if err != nil || e != nil || !price.MatchString(sku.Price.String()) || p <= 0 || n < 0 {
			return &FormError{"请核对 SKU 价格和库存"}
		}
		available += n
	}
	if r.Mode == "live" && r.Product.MinOrder != nil && available < int64(*r.Product.MinOrder) {
		return &FormError{"可售库存须达到起订量，可先保存草稿"}
	}
	if r.Mode == "live" && (len(r.Product.Gallery) == 0 || available == 0) {
		return &FormError{"请填写可售库存并上传主图"}
	}
	return nil
}

//go:embed offer_form.js
var offerForm string

//go:embed offer_receipt.js
var offerReceipt string

func PublishOffer(ctx context.Context, p *rod.Page, in OfferRequest) (OfferReceipt, error) {
	var none OfferReceipt
	if err := in.Validate(); err != nil {
		return none, err
	}
	raw := os.Getenv("ALI1688_PUBLISH_URL")
	if raw == "" {
		raw = "https://offer.1688.com/offer/post/fillProductInfo.htm?catId={cat_id}"
	}
	u, err := url.Parse(strings.ReplaceAll(raw, "{cat_id}", in.CatID))
	if err != nil || u.Scheme != "https" || u.Host != "offer.1688.com" || u.User != nil || !strings.HasPrefix(u.Path, "/offer/post/") {
		return none, &FormError{"请核对发布表单地址"}
	}
	pp := p.Context(ctx)
	if err = pp.Navigate(u.String()); err != nil {
		return none, &FormError{"打开发布页失败"}
	}
	if err = pp.WaitLoad(); err != nil {
		return none, &FormError{"发布页未完成加载"}
	}
	info, err := pp.Info()
	if err != nil {
		return none, &FormError{"无法核对发布页"}
	}
	origin := "https://offer.1688.com"
	if current, e := url.Parse(info.URL); e == nil && current.Scheme == "https" && current.Host == "offer-new.1688.com" && current.User == nil && current.Path == "/popular/publish.htm" {
		if in.Mode != "draft" || current.Query().Get("catId") != in.CatID || current.Query().Has("draftId") || current.Query().Has("offerDraftId") {
			return none, &FormError{"新版发品页仅支持同类目新建草稿"}
		}
		origin = "https://offer-new.1688.com"
	}
	return fillAndSubmit(ctx, pp, in, origin)
}

// There is exactly one submit attempt. Navigation can destroy the JS context
// during the click, so any error from that point requires reconciliation.
func fillAndSubmit(ctx context.Context, p *rod.Page, in OfferRequest, origin string) (OfferReceipt, error) {
	var none OfferReceipt
	if err := CheckPageBlocked(p); err != nil {
		return none, err
	}
	images, err := in.images(ctx)
	if err != nil {
		return none, err
	}
	result, err := p.Eval(offerForm, in, images, origin)
	if err != nil {
		return none, &FormError{"无法填写当前商家的发布表单"}
	}
	if msg := result.Value.Str(); msg != "" {
		if err := CheckPageBlocked(p); err != nil {
			return none, err
		}
		return none, &FormError{msg}
	}
	if err := CheckPageBlocked(p); err != nil {
		return none, err
	}
	prior, err := p.Eval(offerReceipt, origin, in.Mode)
	if err != nil || prior.Value.Str() != "" {
		return none, &FormError{"页面已有旧回执，未再次提交"}
	}
	clicked, err := p.Eval(`(origin,id) => {
      if(location.origin!==origin || !window.__starspaceOffer || window.__starspaceOffer.id!==id) return false;
      const act=window.__starspaceOffer.submit;
      delete window.__starspaceOffer;
      return act();
    }`, origin, in.TaskID)
	if err == nil && !clicked.Value.Bool() {
		return none, &FormError{"发布控件或表单内容已变化，请核对"}
	}
	deadline := time.NewTimer(30 * time.Second)
	defer deadline.Stop()
	tick := time.NewTicker(250 * time.Millisecond)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return none, ErrNoReceipt
		case <-deadline.C:
			return none, ErrNoReceipt
		case <-tick.C:
			value, e := p.Eval(offerReceipt, origin, in.Mode)
			if e != nil {
				continue
			}
			id := value.Value.Str()
			if id == "" {
				continue
			}
			out := OfferReceipt{TaskID: in.TaskID, Uploaded: len(images)}
			if in.Mode == "draft" {
				out.DraftID = id
			} else {
				out.OfferID = id
			}
			return out, nil
		}
	}
}
