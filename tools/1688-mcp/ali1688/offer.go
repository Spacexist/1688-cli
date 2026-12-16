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

// Products may store a numeric measure as a JSON string or a number. Preserve
// empty dimensions and never infer package weight from a SKU's net weight.
type OfferMeasure string

func (m *OfferMeasure) UnmarshalJSON(raw []byte) error {
	var value string
	if len(raw) > 0 && raw[0] == '"' {
		if err := json.Unmarshal(raw, &value); err != nil {
			return err
		}
	} else if string(raw) != "null" {
		value = string(raw)
	}
	*m = OfferMeasure(strings.TrimSpace(value))
	return nil
}

type OfferSKU struct {
	ID     string       `json:"sku_id,omitempty"`
	Spec1  string       `json:"SubSku1"`
	Spec2  string       `json:"SubSku2"`
	Price  json.Number  `json:"sku_price"`
	Stock  json.Number  `json:"sku_stock"`
	Image  string       `json:"sku_image_url"`
	Images []string     `json:"sku_image_urls"`
	Weight OfferMeasure `json:"sku_weight,omitempty"`
	Length OfferMeasure `json:"sku_length,omitempty"`
	Width  OfferMeasure `json:"sku_width,omitempty"`
	Height OfferMeasure `json:"sku_height,omitempty"`
}

type OfferTerms struct {
	Mode   string `json:"mode"`
	Custom bool   `json:"custom"`
	Prices []struct {
		From  string `json:"from"`
		Price string `json:"price"`
	} `json:"prices"`
	Dispatch []struct {
		End  string `json:"end"`
		Code string `json:"code"`
	} `json:"dispatch"`
}

type OfferProduct struct {
	Terms         *OfferTerms                    `json:"sale_terms,omitempty"`
	Unit          string                         `json:"unit,omitempty"`
	Process       string                         `json:"process,omitempty"`
	PackedWeightG OfferMeasure                   `json:"packed_weight_g,omitempty"`
	MinOrder      *int32                         `json:"min_order,omitempty"`
	Title         string                         `json:"title"`
	Gallery       []string                       `json:"gallery_image_urls"`
	Details       []string                       `json:"detail_image_urls"`
	SKU           []OfferSKU                     `json:"sku"`
	Attributes    []struct{ Name, Value string } `json:"attributes_json"`
	Listing       struct {
		Description string   `json:"description"`
		Bullets     []string `json:"bullet_points"`
		Highlights  []string `json:"highlights"`
		Keywords    string   `json:"keywords"`
	} `json:"listing_json"`
	Shop struct {
		Address     string `json:"send_address"`
		Freight     string `json:"freight_template"`
		FreightType string `json:"freight_type,omitempty"`
		Category    string `json:"user_category"`
	} `json:"shop_config"`
}
type OfferRequest struct {
	ExpectedUsername string            `json:"expected_username,omitempty"`
	ShopID           int64             `json:"shop_id,omitempty"`
	DraftID          string            `json:"draft_id,omitempty"`
	TaskID           string            `json:"task_id"`
	Mode             string            `json:"mode"`
	Confirm          bool              `json:"confirm"`
	CatID            string            `json:"cat_id"`
	Cargo            string            `json:"cargo_number"`
	Product          OfferProduct      `json:"product"`
	Assets           map[string][]byte `json:"-"`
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
var measure = regexp.MustCompile("^[0-9]+([.][0-9]+)?$")

func (m OfferMeasure) valid(allowZero bool) bool {
	if m == "" {
		return true
	}
	value, err := strconv.ParseFloat(string(m), 64)
	return err == nil && measure.MatchString(string(m)) && (value > 0 || allowZero)
}

func (r OfferRequest) Validate() error {
	if r.TaskID == "" || (r.Mode != "draft" && !(r.Mode == "live" && r.Confirm)) || !category.MatchString(r.CatID) || strings.TrimSpace(r.Product.Title) == "" {
		return &FormError{"请检查商品标题、类目和上架确认"}
	}
	if r.Mode == "live" && (r.ShopID <= 0 || strings.TrimSpace(r.ExpectedUsername) == "" || !draftNumber.MatchString(r.DraftID)) {
		return &FormError{"正式发布须指定已核验的草稿和店铺账号"}
	}
	if len(r.Product.SKU) > 200 || len(r.Product.Gallery) > 40 || len(r.Product.Details) > 60 {
		return &FormError{"超出商品规格或图片数量限制"}
	}
	var available int64
	if !r.Product.PackedWeightG.valid(false) {
		return &FormError{"请核对包装重量（克）"}
	}
	if r.Product.MinOrder != nil && *r.Product.MinOrder < 1 {
		return &FormError{"起订量须为正整数"}
	}
	for _, sku := range r.Product.SKU {
		if !sku.Weight.valid(true) || !sku.Length.valid(false) || !sku.Width.valid(false) || !sku.Height.valid(false) {
			return &FormError{"请核对 SKU 重量（克）和长宽高（厘米）"}
		}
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

//go:embed offer_fields.js
var offerFields string

// Both the writer and the independent readback run with the same controls
// and unit conversions. The catalog contains only embedded source code.
func withOfferFields(script string) string {
	return "(...args) => (" + script + ")((" + offerFields + ")(), ...args)"
}

//go:embed offer_receipt.js
var offerReceipt string

func PublishOffer(ctx context.Context, p *rod.Page, in OfferRequest) (OfferReceipt, error) {
	var none OfferReceipt
	if err := in.Validate(); err != nil {
		return none, err
	}
	if in.Mode == "live" {
		return publishVerifiedDraft(ctx, p, in)
	}
	if in.DraftID != "" {
		return none, &FormError{"已知草稿号，请先回查，不能新建"}
	}
	raw := os.Getenv("ALI1688_PUBLISH_URL")
	if raw == "" {
		raw = "https://offer.1688.com/offer/post/fillProductInfo.htm?catId={cat_id}"
	}
	u, err := url.Parse(strings.ReplaceAll(raw, "{cat_id}", in.CatID))
	if err != nil || !newOfferPage(u, in) {
		return none, &FormError{"请核对发布表单地址"}
	}
	pp := p.Context(ctx)
	if err = pp.Navigate(u.String()); err != nil {
		return none, &FormError{"打开发布页失败"}
	}
	if err = pp.WaitLoad(); err != nil {
		return none, &FormError{"发布页未完成加载"}
	}
	if err = CheckPageBlocked(pp); err != nil {
		return none, err
	}
	info, err := pp.Info()
	if err != nil {
		return none, &FormError{"无法核对发布页"}
	}
	current, err := url.Parse(info.URL)
	if err != nil || !newOfferPage(current, in) {
		return none, &FormError{"请核对发布页、商品类目和草稿状态，新版仅支持同类目新建草稿"}
	}
	if current.Host == "offer-new.1688.com" {
		if err := in.validateDraftFields(); err != nil {
			return none, err
		}
	}
	return fillAndSubmit(ctx, pp, in, "https://"+current.Host)
}

func (in OfferRequest) validateDraftFields() error {
	var missing []string
	if strings.TrimSpace(in.Cargo) == "" {
		missing = append(missing, "完整货号")
	}
	if strings.TrimSpace(in.Product.Unit) == "" {
		missing = append(missing, "销售单位")
	}
	if len(in.Product.Gallery) == 0 {
		missing = append(missing, "主图")
	}
	if len(in.Product.SKU) == 0 {
		missing = append(missing, "SKU")
	}
	if in.Product.MinOrder == nil {
		missing = append(missing, "起订量")
	}
	if len(missing) > 0 {
		return &FormError{"请补齐或核对新版草稿字段：" + strings.Join(missing, "、")}
	}
	return nil
}

func newOfferPage(u *url.URL, in OfferRequest) bool {
	if in.Mode != "draft" || u.Scheme != "https" || u.User != nil {
		return false
	}
	q, err := url.ParseQuery(u.RawQuery)
	if err != nil || q.Has("draftId") || q.Has("offerDraftId") || q.Has("offerId") || q.Get("operator") == "draft2offer" {
		return false
	}
	for _, key := range []string{"catId", "categoryId"} {
		if q.Has(key) && (len(q[key]) != 1 || q.Get(key) != in.CatID) {
			return false
		}
	}
	if u.Host == "offer-new.1688.com" {
		for key, value := range map[string]string{"operator": "new", "edit": "false", "isItemEdit": "false"} {
			if q.Has(key) && (len(q[key]) != 1 || q.Get(key) != value) {
				return false
			}
		}
		for _, channel := range q["channelType"] {
			if channel == "pcExcel" {
				return false
			}
		}
		return u.Path == "/popular/publish.htm" && q.Get("catId") == in.CatID
	}
	return u.Host == "offer.1688.com" && strings.HasPrefix(u.Path, "/offer/post/")
}

// There is exactly one submit attempt. Navigation can destroy the JS context
// during the click, so any error from that point requires reconciliation.
func fillAndSubmit(ctx context.Context, p *rod.Page, in OfferRequest, origin string) (OfferReceipt, error) {
	var none OfferReceipt
	if in.Mode != "draft" || in.DraftID != "" {
		return none, &FormError{"新建表单只能用于保存新草稿"}
	}
	if err := CheckPageBlocked(p); err != nil {
		return none, err
	}
	username := in.ExpectedUsername
	in.ExpectedUsername = ""
	if err := checkOfferAccount(p, username); err != nil {
		return none, err
	}
	images, err := in.images(ctx)
	if err != nil {
		return none, err
	}
	result, err := p.Eval(withOfferFields(offerForm), in, images, origin)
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
	if err := checkOfferAccount(p, username); err != nil {
		return none, err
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
	return waitForReceipt(ctx, p, in, origin, len(images))
}

func waitForReceipt(ctx context.Context, p *rod.Page, in OfferRequest, origin string, uploaded int) (OfferReceipt, error) {
	var none OfferReceipt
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
			out := OfferReceipt{TaskID: in.TaskID, Uploaded: uploaded}
			if in.Mode == "draft" {
				out.DraftID = id
			} else {
				out.OfferID = id
			}
			return out, nil
		}
	}
}
