package ali1688

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/go-rod/rod"
	"github.com/go-rod/rod/lib/proto"
	"github.com/pkg/errors"
	"github.com/sirupsen/logrus"
	alierr "starspace/ali1688-mcp/errors"
	"starspace/ali1688-mcp/humanize"
)

var (
	reOfferID = regexp.MustCompile(`/offer/(\d+)\.html`)
	reJSONP   = regexp.MustCompile(`^\s*[a-zA-Z0-9_$.]+\(([\s\S]*)\)\s*;?\s*$`)
)

type CompanyScrapeRequest struct {
	CompanyURL     string `json:"company_url"`
	MaxPages       int    `json:"max_pages,omitempty"`
	MaxProducts    int    `json:"max_products,omitempty"`
	IncludeDetails bool   `json:"include_details,omitempty"`
	DetailLimit    int    `json:"detail_limit,omitempty"`
}

type CompanyProfile struct {
	CompanyName   string         `json:"company_name"`
	ShopURL       string         `json:"shop_url"`
	OfferListURL  string         `json:"offer_list_url"`
	MemberID      string         `json:"member_id,omitempty"`
	Location      string         `json:"location,omitempty"`
	TpYears       string         `json:"tp_years,omitempty"`
	RepGmv30d     string         `json:"rep_gmv_30d,omitempty"`
	BuyerCnt90d   string         `json:"byr_cnt_90d,omitempty"`
	ResponseRate  string         `json:"response_rate,omitempty"`
	PickupRate48h string         `json:"pickup_rate_48h,omitempty"`
	DisputeRate   string         `json:"dispute_rate,omitempty"`
	Extra         map[string]any `json:"extra,omitempty"`
}

type OfferSkuRow struct {
	SkuID         string `json:"sku_id,omitempty"`
	SpecID        string `json:"spec_id,omitempty"`
	SubSku1       string `json:"subSku1,omitempty"`
	SubSku2       string `json:"subSku2,omitempty"`
	Price         string `json:"price,omitempty"`
	DiscountPrice string `json:"discountPrice,omitempty"`
	Stock         string `json:"stock,omitempty"`
	ImageURL      string `json:"imageUrl,omitempty"`
	SkuWeight     string `json:"sku_weight,omitempty"`
}

type CompanyProduct struct {
	OfferID          string         `json:"offer_id"`
	Title            string         `json:"title"`
	URL              string         `json:"url"`
	PriceText        string         `json:"price_text,omitempty"`
	Price            string         `json:"price,omitempty"`
	ImageURL         string         `json:"image_url,omitempty"`
	GalleryImageURLs []string       `json:"gallery_image_urls,omitempty"`
	GmtCreate        string         `json:"gmt_create,omitempty"`
	SalesCount       string         `json:"sales_count,omitempty"`
	Moq              string         `json:"moq,omitempty"`
	CategoryID       string         `json:"category_id,omitempty"`
	SkuRows          []OfferSkuRow  `json:"sku_rows,omitempty"`
	DropshipMetrics  map[string]any `json:"dropship_metrics,omitempty"`
}

type ScrapeStats struct {
	PagesVisited   int  `json:"pages_visited"`
	MtopShopcard   int  `json:"mtop_shopcard"`
	MtopOfferList  int  `json:"mtop_offer_list"`
	MtopOfferSku   int  `json:"mtop_offer_sku"`
	DomFallbackHit bool `json:"dom_fallback_hit"`
}

type CompanyScrapeResult struct {
	Company  CompanyProfile   `json:"company"`
	Products []CompanyProduct `json:"products"`
	Stats    ScrapeStats      `json:"stats"`
	FetchedAt string          `json:"fetched_at"`
}

type mtopCapture struct {
	Kind    string
	URL     string
	Payload any
}

type mtopCollector struct {
	mu       sync.Mutex
	targets  map[proto.NetworkRequestID]string
	captured []mtopCapture
}

func newMtopCollector() *mtopCollector {
	return &mtopCollector{
		targets: make(map[proto.NetworkRequestID]string),
	}
}

func classifyMtopEndpoint(rawURL string) string {
	lower := strings.ToLower(rawURL)
	switch {
	case strings.Contains(lower, "mtop.1688.moga.pc.shopcard"):
		return "shopcard"
	case strings.Contains(lower, "mtop.alibaba.alisite.cbu.server.moduleasyncservice"),
		strings.Contains(lower, "mtop.alibaba.alisite.cbu.server.pc.moduleasyncservice"),
		strings.Contains(lower, "mtop.alisite.cbu.winport.sync.moduledata.get"),
		strings.Contains(lower, "mtop.1688.shop.data.get"):
		return "moduleasyncservice"
	case strings.Contains(lower, "mtop.1688.wosc.queryofferskuselectormodel"):
		return "sku_model"
	case strings.Contains(lower, "mtop.1688.mmga.offerdetail.service"):
		return "offer_detail"
	default:
		return ""
	}
}

func unwrapJSONP(raw string) []byte {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil
	}
	if strings.HasPrefix(trimmed, "{") || strings.HasPrefix(trimmed, "[") {
		return []byte(trimmed)
	}
	if matches := reJSONP.FindStringSubmatch(trimmed); len(matches) == 2 {
		return []byte(strings.TrimSpace(matches[1]))
	}
	return nil
}

func (c *mtopCollector) Attach(ctx context.Context, page *rod.Page) context.CancelFunc {
	_ = (proto.NetworkEnable{}).Call(page)
	listenCtx, cancel := context.WithCancel(ctx)
	wait := page.Context(listenCtx).EachEvent(
		func(e *proto.NetworkResponseReceived) {
			kind := classifyMtopEndpoint(e.Response.URL)
			if kind == "" {
				return
			}
			c.mu.Lock()
			c.targets[e.RequestID] = kind + "|" + e.Response.URL
			c.mu.Unlock()
		},
		func(e *proto.NetworkLoadingFinished) {
			c.mu.Lock()
			meta, ok := c.targets[e.RequestID]
			if ok {
				delete(c.targets, e.RequestID)
			}
			c.mu.Unlock()
			if !ok {
				return
			}
			parts := strings.SplitN(meta, "|", 2)
			kind, reqURL := parts[0], ""
			if len(parts) > 1 {
				reqURL = parts[1]
			}
			bodyRes, err := (proto.NetworkGetResponseBody{RequestID: e.RequestID}).Call(page)
			if err != nil || bodyRes == nil {
				return
			}
			rawJSON := unwrapJSONP(bodyRes.Body)
			if len(rawJSON) == 0 {
				return
			}
			var decoded any
			if err := json.Unmarshal(rawJSON, &decoded); err != nil {
				return
			}
			c.mu.Lock()
			c.captured = append(c.captured, mtopCapture{
				Kind:    kind,
				URL:     reqURL,
				Payload: decoded,
			})
			c.mu.Unlock()
		},
	)
	go wait()
	return cancel
}

func (c *mtopCollector) Snapshot() []mtopCapture {
	c.mu.Lock()
	defer c.mu.Unlock()
	out := make([]mtopCapture, len(c.captured))
	copy(out, c.captured)
	return out
}

// NormalizeCompanyURL validates and normalizes a 1688 shop/company URL, rejecting non-1688 or private hosts.
func NormalizeCompanyURL(rawURL string) (shopOrigin string, offerListURL string, err error) {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return "", "", alierr.ErrInvalidTargetURL
	}
	if !strings.Contains(trimmed, "://") {
		trimmed = "https://" + trimmed
	}
	u, parseErr := url.Parse(trimmed)
	if parseErr != nil || u.Host == "" {
		return "", "", alierr.ErrInvalidTargetURL
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", "", alierr.ErrInvalidTargetURL
	}
	if u.User != nil {
		return "", "", alierr.ErrInvalidTargetURL
	}
	host := strings.ToLower(u.Hostname())
	if host == "" || net.ParseIP(host) != nil {
		return "", "", alierr.ErrInvalidTargetURL
	}
	if host != "1688.com" && !strings.HasSuffix(host, ".1688.com") {
		return "", "", alierr.ErrInvalidTargetURL
	}
	// 拒绝仅传登录页或通用首页而无法定位单店。
	if host == "login.1688.com" || host == "pass.1688.com" {
		return "", "", alierr.ErrInvalidTargetURL
	}

	origin := "https://" + u.Host
	if strings.Contains(strings.ToLower(u.Path), "/page/offerlist") {
		q := u.Query()
		if q.Get("sortType") == "" {
			q.Set("sortType", "timeup")
		}
		target := &url.URL{
			Scheme:   "https",
			Host:     u.Host,
			Path:     u.Path,
			RawQuery: q.Encode(),
		}
		return origin, target.String(), nil
	}

	if memberID := strings.TrimSpace(u.Query().Get("memberId")); memberID != "" {
		q := url.Values{}
		q.Set("memberId", memberID)
		q.Set("sortType", "timeup")
		return origin + "/page/index.htm?memberId=" + url.QueryEscape(memberID), origin + "/page/offerlist.htm?" + q.Encode(), nil
	}

	if strings.Contains(strings.ToLower(u.Path), "/winport/") {
		return origin, (&url.URL{
			Scheme:   "https",
			Host:     u.Host,
			Path:     u.Path,
			RawQuery: u.RawQuery,
		}).String(), nil
	}

	return origin, origin + "/page/offerlist.htm?sortType=timeup", nil
}

func normalizeMediaURL(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	if strings.HasPrefix(s, "//") {
		return "https:" + s
	}
	if strings.HasPrefix(s, "http://") || strings.HasPrefix(s, "https://") {
		return s
	}
	cleaned := strings.TrimPrefix(s, "/")
	if strings.HasPrefix(cleaned, "img/") {
		return "https://cbu01.alicdn.com/" + cleaned
	}
	return s
}

func formatGmtCreate(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	if len(s) == 13 {
		if ms, err := strconv.ParseInt(s, 10, 64); err == nil && ms > 1000000000000 {
			loc := time.FixedZone("CST", 8*3600)
			return time.UnixMilli(ms).In(loc).Format("2006-01-02 15:04:05")
		}
	}
	return s
}

func normalizeOfferURL(raw string, offerID string) string {
	s := normalizeMediaURL(raw)
	if offerID != "" && (s == "" || strings.Contains(strings.ToLower(s), "m.1688.com/offer/")) {
		return fmt.Sprintf("https://detail.1688.com/offer/%s.html", offerID)
	}
	if s != "" && strings.Contains(s, "1688.com") {
		return s
	}
	if offerID != "" {
		return fmt.Sprintf("https://detail.1688.com/offer/%s.html", offerID)
	}
	return s
}

func asString(v any) string {
	switch x := v.(type) {
	case nil:
		return ""
	case string:
		return strings.TrimSpace(x)
	case float64:
		if x == float64(int64(x)) {
			return strconv.FormatInt(int64(x), 10)
		}
		return strconv.FormatFloat(x, 'f', -1, 64)
	case int:
		return strconv.Itoa(x)
	case int64:
		return strconv.FormatInt(x, 10)
	case json.Number:
		return x.String()
	default:
		return ""
	}
}

func findFirstMapValue(root any, keys ...string) string {
	if root == nil {
		return ""
	}
	keySet := make(map[string]struct{}, len(keys))
	for _, k := range keys {
		keySet[strings.ToLower(k)] = struct{}{}
	}
	var walk func(any) string
	walk = func(node any) string {
		switch m := node.(type) {
		case map[string]any:
			for k, v := range m {
				if _, hit := keySet[strings.ToLower(k)]; hit {
					if s := asString(v); s != "" {
						return s
					}
				}
			}
			for _, v := range m {
				if s := walk(v); s != "" {
					return s
				}
			}
		case []any:
			for _, item := range m {
				if s := walk(item); s != "" {
					return s
				}
			}
		}
		return ""
	}
	return walk(root)
}

func mergeCompanyFromShopcard(profile *CompanyProfile, payload any) {
	if v := findFirstMapValue(payload, "companyName", "shopName", "company_name"); v != "" {
		profile.CompanyName = v
	}
	if v := findFirstMapValue(payload, "memberId", "sellerMemberId", "member_id"); v != "" {
		profile.MemberID = v
	}
	if v := findFirstMapValue(payload, "location", "city", "address", "provinceCity"); v != "" {
		profile.Location = v
	}
	if v := findFirstMapValue(payload, "tpYear", "tpYears", "trustYears"); v != "" {
		profile.TpYears = v
	}
	if v := findFirstMapValue(payload, "rep_gmv_30d", "repGmv30d", "gmv30d"); v != "" {
		profile.RepGmv30d = v
	}
	if v := findFirstMapValue(payload, "byr_cnt_90d", "byrCnt90d", "buyerCnt90d"); v != "" {
		profile.BuyerCnt90d = v
	}
	if v := findFirstMapValue(payload, "respRate3m", "responseRate", "consultRespRate"); v != "" {
		profile.ResponseRate = v
	}
	if v := findFirstMapValue(payload, "collectRate48h", "pickupRate48h", "shipRate48h"); v != "" {
		profile.PickupRate48h = v
	}
	if v := findFirstMapValue(payload, "disputeRate", "refundRate", "del_refund_dur"); v != "" {
		profile.DisputeRate = v
	}
	repeatRate := findFirstMapValue(payload, "pcV2CardByrRepeatRate", "repeatRate")
	favCount := findFirstMapValue(payload, "favCount")
	fundDate := findFirstMapValue(payload, "fundDate")
	if repeatRate != "" || favCount != "" || fundDate != "" {
		if profile.Extra == nil {
			profile.Extra = make(map[string]any)
		}
		if repeatRate != "" {
			profile.Extra["repeat_rate"] = repeatRate
		}
		if favCount != "" {
			profile.Extra["fav_count"] = favCount
		}
		if fundDate != "" {
			profile.Extra["fund_date"] = fundDate
		}
	}
}

func extractOfferImages(node map[string]any) []string {
	var out []string
	seen := make(map[string]struct{})
	add := func(raw string) {
		u := normalizeMediaURL(raw)
		if u == "" {
			return
		}
		if _, ok := seen[u]; ok {
			return
		}
		seen[u] = struct{}{}
		out = append(out, u)
	}
	if imgs, ok := node["offerImages"].([]any); ok {
		for _, rawItem := range imgs {
			m, ok := rawItem.(map[string]any)
			if !ok {
				continue
			}
			// Prefer full original imageURI over resized thumbnails.
			uri := asString(m["imageURI"])
			if uri == "" {
				uri = asString(m["size310x310ImageURI"])
			}
			if uri == "" {
				uri = asString(m["summImageURI"])
			}
			add(uri)
		}
	}
	for _, k := range []string{"imageUrl", "picUrl", "imgUrl", "imageURI"} {
		add(asString(node[k]))
	}
	return out
}

func extractOfferPrice(node map[string]any) (priceVal string, priceText string) {
	for _, k := range []string{"offerPrice", "price", "consignPrice", "originalPrice", "handPrice", "minPrice"} {
		if v := asString(node[k]); v != "" {
			priceVal = v
			break
		}
	}
	if priceVal == "" {
		if fp, ok := node["finalPriceVo"].(map[string]any); ok {
			if pv, ok := fp["priceView"].(map[string]any); ok {
				hi := asString(pv["humpHighPart"])
				lo := asString(pv["humpLowPart"])
				if hi != "" {
					priceVal = hi + lo
				}
			}
		}
	}
	for _, k := range []string{"priceDisplay", "priceStr", "offerPrice", "price"} {
		if v := asString(node[k]); v != "" {
			priceText = v
			break
		}
	}
	if priceText == "" {
		priceText = priceVal
	}
	return priceVal, priceText
}

func parseOfferItemsFromAny(root any, out *[]CompanyProduct, seen map[string]int) {
	switch node := root.(type) {
	case map[string]any:
		oid := asString(node["offerId"])
		if oid == "" {
			oid = asString(node["id"])
		}
		title := asString(node["subject"])
		if title == "" {
			title = asString(node["title"])
		}
		if title == "" {
			title = asString(node["offerTitle"])
		}
		rawURL := asString(node["detailUrl"])
		if rawURL == "" {
			rawURL = asString(node["offerDetailUrl"])
		}
		if rawURL == "" {
			rawURL = asString(node["url"])
		}
		if oid == "" && rawURL != "" {
			if m := reOfferID.FindStringSubmatch(rawURL); len(m) == 2 {
				oid = m[1]
			}
		}
		gallery := extractOfferImages(node)
		imgURL := ""
		if len(gallery) > 0 {
			imgURL = gallery[0]
		}
		if oid != "" && oid != "0" && title != "" {
			priceVal, priceText := extractOfferPrice(node)
			gmtCreate := formatGmtCreate(asString(node["gmtCreate"]))
			// A recent edit is not evidence that the offer was newly listed.
			sales := ""
			for _, sk := range []string{"quantitySum", "thirtySaleQuantity", "saleQuantity", "ninetySaleQuantity", "saleCount", "bookedCount"} {
				if v := asString(node[sk]); v != "" && v != "0" {
					sales = v
					break
				}
			}
			if sales == "" {
				sales = asString(node["bookedCount"])
			}
			moq := ""
			for _, mk := range []string{"quantityBegin", "beginAmount", "moq"} {
				if v := asString(node[mk]); v != "" && v != "0" {
					moq = v
					break
				}
			}
			prod := CompanyProduct{
				OfferID:          oid,
				Title:            title,
				URL:              normalizeOfferURL(rawURL, oid),
				PriceText:        priceText,
				Price:            priceVal,
				ImageURL:         imgURL,
				GalleryImageURLs: gallery,
				GmtCreate:        gmtCreate,
				SalesCount:       sales,
				Moq:              moq,
			}
			if idx, exists := seen[oid]; exists {
				if (*out)[idx].ImageURL == "" && prod.ImageURL != "" {
					(*out)[idx].ImageURL = prod.ImageURL
				}
				if len((*out)[idx].GalleryImageURLs) == 0 && len(prod.GalleryImageURLs) > 0 {
					(*out)[idx].GalleryImageURLs = prod.GalleryImageURLs
				}
				if (*out)[idx].Price == "" && prod.Price != "" {
					(*out)[idx].Price = prod.Price
					(*out)[idx].PriceText = prod.PriceText
				}
				if (*out)[idx].GmtCreate == "" && prod.GmtCreate != "" {
					(*out)[idx].GmtCreate = prod.GmtCreate
				}
			} else {
				seen[oid] = len(*out)
				*out = append(*out, prod)
			}
		}
		for _, v := range node {
			parseOfferItemsFromAny(v, out, seen)
		}
	case []any:
		for _, item := range node {
			parseOfferItemsFromAny(item, out, seen)
		}
	}
}

func extractDomSnapshot(page *rod.Page) (company CompanyProfile, domProducts []CompanyProduct, err error) {
	res, err := page.Timeout(12 * time.Second).Eval(`() => {
		const txt = (el) => (el && el.textContent ? el.textContent.trim() : "");
		const companySels = [
			".shop-name", ".company-name", ".header-company-name",
			"[data-company-name]", ".enterprise-name", "title"
		];
		let companyName = "";
		const skipTitles = /^(全部商品页|商品列表|首页|店铺推荐|阿里巴巴)$/i;
		for (const s of companySels) {
			const el = document.querySelector(s);
			let t = txt(el).replace(/\s*[-_|].*阿里巴巴.*$/i, "").replace(/店铺推荐$/, "").trim();
			if (t && !skipTitles.test(t) && (s !== "title" || !/全部商品|商品列表/i.test(t))) {
				companyName = t;
				break;
			}
		}
		const locEl = document.querySelector(".address, .company-address, [data-location], .location");
		const tpEl = document.querySelector(".tp-year, .tp-age, [data-tp-year]");

		const products = [];
		const seen = new Set();
		const links = Array.from(document.querySelectorAll("a[href*='detail.1688.com/offer/']"));
		for (const a of links) {
			const href = a.href || a.getAttribute("href") || "";
			const m = href.match(/\/offer\/(\d+)\.html/);
			if (!m) continue;
			const offerId = m[1];
			if (seen.has(offerId)) continue;
			const card = a.closest("li, .offer-list-row, .offer-card, .common-offer-card, div") || a;
			const imgEl = card.querySelector("img") || a.querySelector("img");
			const img = imgEl ? (imgEl.getAttribute("data-src") || imgEl.getAttribute("data-lazyload-src") || imgEl.src || "") : "";
			let title = a.getAttribute("title") || (imgEl ? imgEl.getAttribute("alt") : "") || "";
			if (!title) {
				const tEl = card.querySelector(".title, .offer-title, .subject, [title]");
				title = (tEl ? (tEl.getAttribute("title") || txt(tEl)) : "") || txt(a);
			}
			title = String(title || "").replace(/\s+/g, " ").trim();
			if (!title) continue;
			const pEl = card.querySelector(".price, .price-num, [class*='price']");
			const priceText = txt(pEl).replace(/\s+/g, "");
			const sEl = card.querySelector(".sale-num, .sold, [class*='sale'], [class*='booked']");
			const sales = txt(sEl).replace(/\s+/g, "");
			seen.add(offerId);
			products.push({
				offer_id: offerId,
				title,
				url: "https://detail.1688.com/offer/" + offerId + ".html",
				price_text: priceText,
				price: priceText.replace(/[^0-9.]/g, ""),
				image_url: img,
				sales_count: sales
			});
		}

		return JSON.stringify({
			company: {
				company_name: companyName,
				location: txt(locEl),
				tp_years: txt(tpEl),
				has_context: Boolean(window.context || window.__INIT_DATA__)
			},
			products
		});
	}`)
	if err != nil {
		return company, nil, err
	}
	var payload struct {
		Company  CompanyProfile   `json:"company"`
		Products []CompanyProduct `json:"products"`
	}
	dec := json.NewDecoder(bytes.NewBufferString(res.Value.String()))
	dec.UseNumber()
	if err := dec.Decode(&payload); err != nil {
		return company, nil, err
	}
	for i := range payload.Products {
		payload.Products[i].ImageURL = normalizeMediaURL(payload.Products[i].ImageURL)
		if payload.Products[i].ImageURL != "" {
			payload.Products[i].GalleryImageURLs = []string{payload.Products[i].ImageURL}
		}
	}
	return payload.Company, payload.Products, nil
}

func extractDetailGallery(page *rod.Page) []string {
	res, err := page.Timeout(5 * time.Second).Eval(`() => {
		const out = [];
		const seen = new Set();
		const pushUrl = (u) => {
			if (!u || typeof u !== "string") return;
			let s = u.trim();
			if (s.startsWith("//")) s = "https:" + s;
			if (!/^https?:\/\//i.test(s)) return;
			if (seen.has(s)) return;
			seen.add(s);
			out.push(s);
		};
		document.querySelectorAll(".detail-gallery-turn img, .od-gallery-list img, .detail-gallery-img img").forEach((img) => {
			pushUrl(img.getAttribute("data-src") || img.src || "");
		});
		return JSON.stringify(out.slice(0, 12));
	}`)
	if err != nil {
		return nil
	}
	var urls []string
	if err := json.Unmarshal([]byte(res.Value.String()), &urls); err != nil {
		return nil
	}
	return urls
}

func extractSkuRowsFromAny(root any) []OfferSkuRow {
	var rows []OfferSkuRow
	seen := make(map[string]struct{})
	var walk func(any)
	walk = func(node any) {
		switch m := node.(type) {
		case map[string]any:
			skuID := asString(m["skuId"])
			specID := asString(m["specId"])
			price := asString(m["price"])
			if price == "" {
				price = asString(m["discountPrice"])
			}
			stock := asString(m["canBookCount"])
			if stock == "" {
				stock = asString(m["stock"])
			}
			if (skuID != "" || specID != "") && (price != "" || stock != "") {
				key := skuID + "|" + specID
				if _, ok := seen[key]; !ok {
					seen[key] = struct{}{}
					rows = append(rows, OfferSkuRow{
						SkuID:         skuID,
						SpecID:        specID,
						SubSku1:       asString(m["firstProp"]),
						SubSku2:       asString(m["secondProp"]),
						Price:         price,
						DiscountPrice: asString(m["discountPrice"]),
						Stock:         stock,
						ImageURL:      normalizeMediaURL(asString(m["imageUrl"])),
						SkuWeight:     asString(m["skuWeight"]),
					})
				}
			}
			for _, v := range m {
				walk(v)
			}
		case []any:
			for _, item := range m {
				walk(item)
			}
		}
	}
	walk(root)
	return rows
}

func clickNextOfferPage(page *rod.Page) bool {
	res, err := page.Timeout(5 * time.Second).Eval(`() => {
		const sels = [
			".fui-next:not(.fui-disabled)",
			"a.next:not(.disabled)",
			"button.next:not([disabled])",
			"[aria-label='下一页']:not([disabled])"
		];
		for (const s of sels) {
			const el = document.querySelector(s);
			if (el) { el.click(); return true; }
		}
		return false;
	}`)
	return err == nil && res.Value.Bool()
}

// ScrapeCompanyByURL opens a 1688 company/shop page, captures MTOP responses + SSR/DOM data, and returns company metrics & newest products.
func ScrapeCompanyByURL(ctx context.Context, page *rod.Page, req CompanyScrapeRequest) (*CompanyScrapeResult, error) {
	shopOrigin, offerListURL, err := NormalizeCompanyURL(req.CompanyURL)
	if err != nil {
		return nil, err
	}

	maxPages := req.MaxPages
	if maxPages <= 0 {
		maxPages = 2
	}
	if maxPages > 5 {
		maxPages = 5
	}
	maxProducts := req.MaxProducts
	if maxProducts <= 0 {
		maxProducts = 40
	}
	if maxProducts > 100 {
		maxProducts = 100
	}
	detailLimit := req.DetailLimit
	if detailLimit <= 0 {
		detailLimit = 5
	}
	if detailLimit > 10 {
		detailLimit = 10
	}

	collector := newMtopCollector()
	cancelListen := collector.Attach(ctx, page)
	defer cancelListen()

	pp := page.Context(ctx).Timeout(45 * time.Second)
	var homeCompanyHint CompanyProfile
	// 先快速访问店铺首页捕获公司档案（pc.moduleasyncservice / shopcard），再进全部商品页拉新品。
	if shopOrigin != "" && !strings.EqualFold(shopOrigin, offerListURL) {
		homeURL := shopOrigin
		if !strings.Contains(homeURL, "/page/") && !strings.Contains(homeURL, "?") {
			homeURL += "/"
		}
		if navErr := pp.Navigate(homeURL); navErr == nil {
			_ = pp.WaitLoad()
			humanize.DelayMs(ctx, 1600, 2400)
			if err := CheckPageBlocked(pp); err != nil {
				return nil, err
			}
			if hc, _, homeErr := extractDomSnapshot(pp); homeErr == nil {
				homeCompanyHint = hc
			}
		}
	}

	if err := pp.Navigate(offerListURL); err != nil {
		return nil, errors.Wrap(err, "导航到目标 1688 店铺失败")
	}
	_ = pp.WaitLoad()
	humanize.DelayMs(ctx, 1800, 2800)

	if err := CheckPageBlocked(pp); err != nil {
		return nil, err
	}

	// 轻微人类滚动以触发懒加载与 MTOP 列表请求。
	_, _ = pp.Eval(`() => { window.scrollBy(0, 620); }`)
	humanize.DelayMs(ctx, 1000, 1600)

	result := &CompanyScrapeResult{
		Company: CompanyProfile{
			ShopURL:      shopOrigin,
			OfferListURL: offerListURL,
			CompanyName:  homeCompanyHint.CompanyName,
			Location:     homeCompanyHint.Location,
			TpYears:      homeCompanyHint.TpYears,
		},
		FetchedAt: time.Now().Format(time.RFC3339),
	}
	seen := make(map[string]int)

	for p := 1; p <= maxPages; p++ {
		if err := CheckPageBlocked(pp); err != nil {
			return nil, err
		}
		result.Stats.PagesVisited++

		domCompany, domProds, domErr := extractDomSnapshot(pp)
		if domErr == nil {
			if result.Company.CompanyName == "" && domCompany.CompanyName != "" {
				result.Company.CompanyName = domCompany.CompanyName
			}
			if result.Company.Location == "" && domCompany.Location != "" {
				result.Company.Location = domCompany.Location
			}
			if result.Company.TpYears == "" && domCompany.TpYears != "" {
				result.Company.TpYears = domCompany.TpYears
			}
			if len(domProds) > 0 {
				result.Stats.DomFallbackHit = true
				for _, dp := range domProds {
					if _, exists := seen[dp.OfferID]; !exists {
						seen[dp.OfferID] = len(result.Products)
						result.Products = append(result.Products, dp)
					}
				}
			}
		}

		if len(result.Products) >= maxProducts || p == maxPages {
			break
		}
		if !clickNextOfferPage(pp) {
			break
		}
		humanize.DelayMs(ctx, 1600, 2800)
	}

	// 合并监听到的 MTOP 接口响应（精确覆盖或补充最新字段）。
	captures := collector.Snapshot()
	for _, capItem := range captures {
		switch capItem.Kind {
		case "shopcard":
			result.Stats.MtopShopcard++
			mergeCompanyFromShopcard(&result.Company, capItem.Payload)
		case "moduleasyncservice":
			result.Stats.MtopOfferList++
			mergeCompanyFromShopcard(&result.Company, capItem.Payload)
			parseOfferItemsFromAny(capItem.Payload, &result.Products, seen)
		}
	}

	// 按发布时间倒序排列，确保最新商品排在最前。
	sort.SliceStable(result.Products, func(i, j int) bool {
		gi, gj := result.Products[i].GmtCreate, result.Products[j].GmtCreate
		if gi != gj {
			return gi > gj
		}
		return result.Products[i].OfferID > result.Products[j].OfferID
	})

	if len(result.Products) > maxProducts {
		result.Products = result.Products[:maxProducts]
	}

	// 可选：低频进入部分新品详情页抓取精细 SKU / 重量 / 铺货参谋数据。
	if req.IncludeDetails && len(result.Products) > 0 {
		limit := len(result.Products)
		if limit > detailLimit {
			limit = detailLimit
		}
		for i := 0; i < limit; i++ {
			if err := ctx.Err(); err != nil {
				break
			}
			detailPage := page.Context(ctx).Timeout(30 * time.Second)
			if navErr := detailPage.Navigate(result.Products[i].URL); navErr != nil {
				logrus.Warnf("visit detail %s failed: %v", result.Products[i].OfferID, navErr)
				continue
			}
			_ = detailPage.WaitLoad()
			humanize.DelayMs(ctx, 1500, 2600)
			if blkErr := CheckPageBlocked(detailPage); blkErr != nil {
				return nil, blkErr
			}
			// 读取详情页上下文中的图集、属性与 MTOP 捕获。
			detailCap := collector.Snapshot()
			for _, capItem := range detailCap {
				switch capItem.Kind {
				case "sku_model":
					result.Stats.MtopOfferSku++
					if len(result.Products[i].SkuRows) == 0 {
						result.Products[i].SkuRows = extractSkuRowsFromAny(capItem.Payload)
					}
				case "offer_detail":
					if m, ok := capItem.Payload.(map[string]any); ok {
						result.Products[i].DropshipMetrics = m
					}
				}
			}
			if imgs := extractDetailGallery(detailPage); len(imgs) > 0 {
				result.Products[i].GalleryImageURLs = imgs
				if result.Products[i].ImageURL == "" {
					result.Products[i].ImageURL = imgs[0]
				}
			}
		}
	}

	if result.Company.CompanyName == "" {
		result.Company.CompanyName = strings.TrimPrefix(strings.TrimPrefix(shopOrigin, "https://"), "http://")
	}

	if len(result.Products) == 0 && result.Company.RepGmv30d == "" && result.Company.Location == "" {
		return result, alierr.ErrCompanyDataEmpty
	}
	return result, nil
}
