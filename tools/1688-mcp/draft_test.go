package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/go-rod/rod"
	"github.com/go-rod/rod/lib/launcher"
	"github.com/go-rod/rod/lib/proto"
	"github.com/stretchr/testify/require"
	"starspace/ali1688-mcp/ali1688"
	"starspace/ali1688-mcp/browser"
)

const checkDraftPath = "/api/v1/offer/draft/check"

func TestDraftCheckGuards(t *testing.T) {
	t.Setenv("STARSPACE_CDP_ID", "cdp-2")
	handler := setupRoutes(NewAppServer(NewAli1688Service(), "sample"))
	const body = `{"task_id":"t","shop_id":1,"mode":"draft","cat_id":"123","expected_username":"fixture","product":{"title":"耳钉"}}`
	send := func(req string, auth bool) int {
		w := httptest.NewRecorder()
		r := httptest.NewRequest(http.MethodPost, checkDraftPath, strings.NewReader(req))
		if auth {
			r.Header.Set("Authorization", "Bearer sample")
		}
		handler.ServeHTTP(w, r)
		return w.Code
	}
	require.Equal(t, 401, send(body, false))
	require.Equal(t, 400, send(body, true))
	t.Setenv("STARSPACE_CDP_ID", "cdp-1")
	require.Equal(t, 400, send(strings.Replace(body, "fixture", "", 1), true))
	require.Equal(t, 400, send(strings.Replace(body, `"draft"`, `"live"`, 1), true))
	require.Equal(t, 400, send(strings.Replace(body, `"task_id"`, `"draft_id":"23&x=4","task_id"`, 1), true))
}

type draftBrowser struct {
	b                        *rod.Browser
	list, editor             string
	lists, edits, unexpected atomic.Int32
}

func (f *draftBrowser) Close() {}
func (f *draftBrowser) NewPage() *rod.Page {
	page := f.b.MustPage()
	intercept := page.HijackRequests()
	intercept.MustAdd("*", func(h *rod.Hijack) {
		u := h.Request.URL()
		body := ""
		switch {
		case h.Request.Method() != "GET":
			f.unexpected.Add(1)
		case u.Host == "offer.1688.com" && u.Path == "/app/pages-group/manage-home/index.html":
			f.lists.Add(1)
			body = f.list
		case u.Host == "offer.1688.com" && u.Path == "/offer/post/fillProductInfo.htm" && u.Query().Get("offerDraftId") == "456":
			f.edits.Add(1)
			body = f.editor
		case u.Path != "/favicon.ico":
			f.unexpected.Add(1)
		}
		h.Response.SetHeader("Content-Type", "text/html; charset=utf-8").SetBody("<!doctype html>" + body)
	})
	go intercept.Run()
	return page
}

// Use an isolated profile and intercept every request. No DNS, seller session,
// remote image downloads or writes to an external shop are involved.
func TestDraftCheckInBrowser(t *testing.T) {
	bin := os.Getenv("TEST_CHROME_BIN")
	if bin == "" {
		t.Skip("set TEST_CHROME_BIN to exercise draft readback")
	}
	t.Setenv("STARSPACE_CDP_ID", "cdp-1")
	dir := t.TempDir()
	l := launcher.New().Bin(bin).UserDataDir(filepath.Join(dir, "profile")).Headless(true).
		Set("disable-background-networking").Set("host-resolver-rules", "MAP * ~NOTFOUND").Set("no-proxy-server")
	b := rod.New().ControlURL(l.MustLaunch()).MustConnect()
	defer l.Cleanup()
	defer b.MustClose()

	a, z := strings.Repeat("a", 64), strings.Repeat("b", 64)
	const img = "/api/v1/cache/image/1/ephemeral/input-"
	product := fmt.Sprintf(`{
        "title":"镂空四叶草","unit":"只","min_order":2,"packed_weight_g":20,
        "gallery_image_urls":["%[1]s%[2]s"],"detail_image_urls":["%[1]s%[2]s","%[1]s%[3]s"],
        "sku":[{"sku_id":"F0022101","SubSku1":"颜色:变色坦桑","sku_price":"4.24","sku_stock":1,
          "sku_image_url":"%[1]s%[3]s","sku_length":"0.6","sku_weight":5}],
        "attributes_json":[{"name":"饰头材质","value":"环保铜"}],
        "listing_json":{"description":"单只装"}
    }`, img, a, z)
	const cargo = "F-00221-镂空四叶草十字架"
	const empty = `<div data-draft-list data-total="0" data-complete="true"></div>`
	const loading = `<div data-draft-list data-total="0"></div>`
	const noDrafts = `<div data-draft-list data-total="0">暂无草稿</div>`
	const row = `<div data-draft-id="456" data-cargo-number="` + cargo + `">耳钉</div>`
	const list = `<div data-draft-list data-total="1">` + row + `</div>`
	const duplicate = `<div data-draft-list data-total="2">` + row + row + `</div>`
	const partial = `<div data-draft-list data-total="2">` + row + `</div>`
	const mismatch = `<input type="hidden" name="draftId" value="999">`
	const verification = `<div class="nc-container">平台验证</div>`
	editor := fmt.Sprintf(`<input name="catId" type="hidden" value="123">
      <input name="subject" value="镂空四叶草"><input name="cargoNumber" value="%[1]s">
      <select name="unit"><option value="1">只</option></select>
      <input name="饰头材质" value="环保铜"><textarea name="description">单只装</textarea>
      <input name="packedWeight" data-unit="kg" value="0.02">
      <table class="module-cbu-interval-table"><thead><tr><th>购买数量</th><th>单价</th></tr></thead>
        <tbody><tr><td data-next-table-col="0"><input value="2"></td><td data-next-table-col="1"><input value="4.240"></td></tr></tbody></table>
      <table class="module-sku-table-container"><thead><tr><th>颜色</th><th>商家编码</th><th>可售数量</th></tr></thead>
        <tbody><tr><td>变色坦桑</td><td data-next-table-col="1"><input value="F0022101"></td>
        <td data-next-table-col="2"><input value="1"></td></tr></tbody></table>
      <input name="skuWeight" value="5"><input name="skuLength" data-unit="mm" value="6">
      <div class="main-image"><img data-sha256="%[2]s"></div>
      <div class="sku-image"><img data-sha256="%[3]s"></div>
      <div class="detail-image"><img data-sha256="%[2]s"><img data-sha256="%[3]s"></div>
      <button onclick="fetch('/submit',{method:'POST'})">保存草稿</button>`, cargo, a, z)
	changed := strings.NewReplacer(
		"4.240", "8.50", cargo, "F-00221", "环保铜", "钛", "单只装", "双只装",
		`<img data-sha256="`+a+`"><img data-sha256="`+z+`">`,
		`<img data-sha256="`+z+`"><img data-sha256="`+a+`">`,
		`class="sku-image"><img data-sha256="`+z+`"`, `class="sku-image"><img alt="unknown"`,
	).Replace(editor) + `<input name="工艺" required>`
	reserved := editor + `<input name="price" value="4.24"><input name="username" value="ignored">
	  <input type="password" name="private" value="ignored"><form><input name="another" value="ignored"></form>`

	for _, test := range []struct {
		name, list, editor, cargo, id, account, errorCode string
		lists, edits                                      int32
	}{
		{"recover by full cargo", list, editor, cargo, "", "fixture", "", 1, 1},
		{"known ID bypasses list", duplicate, editor, cargo, "456", "fixture", "", 0, 1},
		{"differences", empty, changed, cargo, "456", "fixture", "", 0, 1},
		{"reserved", empty, reserved, cargo, "456", "fixture", "", 0, 1},
		{"legacy empty", empty, editor, "", "", "fixture", "", 1, 0},
		{"empty text", noDrafts, editor, cargo, "", "fixture", "", 1, 0},
		{"initial zero", loading, editor, cargo, "", "fixture", "DRAFT_CHECK_INCOMPLETE", 1, 0},
		{"legacy nonempty", list, editor, "", "", "fixture", "DRAFT_CHECK_INCOMPLETE", 1, 0},
		{"no match", list, editor, "F-00221", "", "fixture", "", 1, 0},
		{"duplicate", duplicate, editor, cargo, "", "fixture", "DRAFT_CHECK_INCOMPLETE", 1, 0},
		{"partial", partial, editor, cargo, "", "fixture", "DRAFT_CHECK_INCOMPLETE", 1, 0},
		{"wrong id", empty, mismatch + editor, cargo, "456", "fixture", "DRAFT_CHECK_INCOMPLETE", 0, 1},
		{"wrong account", empty, editor, cargo, "", "other", "LOGIN_REQUIRED", 0, 0},
		{"challenge", verification, editor, cargo, "", "fixture", "VERIFICATION_REQUIRED", 1, 0},
	} {
		t.Run(test.name, func(t *testing.T) {
			require.NoError(t, b.SetCookies([]*proto.NetworkCookieParam{
				{Name: "__cn_logon_id__", Value: "fixture", Domain: ".1688.com", Path: "/", Secure: true},
				{Name: "_nk_", Value: "other", Domain: ".1688.com", Path: "/", Secure: true},
			}))
			fake := &draftBrowser{b: b, list: test.list, editor: test.editor}
			service := NewAli1688Service()
			service.pool.factory = func() browser.Instance { return fake }
			service.pool.cookiePathFn = func() string { return filepath.Join(dir, "missing.json") }
			defer service.Close()
			handler := setupRoutes(NewAppServer(service, "sample"))
			payloadProduct := product
			if test.name == "reserved" {
				payloadProduct = strings.Replace(product, `"attributes_json":[`, `"attributes_json":[
				    {"name":"price","value":"1"},{"name":"username","value":"x"},
				    {"name":"private","value":"x"},{"name":"another","value":"x"},`, 1)
			}
			body := fmt.Sprintf(`{"task_id":"t","shop_id":1,"mode":"draft","cat_id":"123",
                "cargo_number":%q,"draft_id":%q,"expected_username":%q,"product":%s}`,
				test.cargo, test.id, test.account, payloadProduct)
			w := httptest.NewRecorder()
			r := httptest.NewRequest(http.MethodPost, checkDraftPath, strings.NewReader(body))
			r.Header.Set("Authorization", "Bearer sample")
			handler.ServeHTTP(w, r)
			var payload struct {
				Data ali1688.DraftCheck
				Code string
			}
			require.NoError(t, json.Unmarshal(w.Body.Bytes(), &payload))
			require.Equal(t, test.errorCode, payload.Code, w.Body.String())
			require.Equal(t, test.lists, fake.lists.Load())
			require.Equal(t, test.edits, fake.edits.Load())
			require.Zero(t, fake.unexpected.Load())
			if test.errorCode != "" {
				require.GreaterOrEqual(t, w.Code, 400)
				require.False(t, payload.Data.Complete)
				return
			}
			check := payload.Data
			require.Equal(t, 200, w.Code)
			require.Equal(t, "t", check.TaskID)
			require.EqualValues(t, 1, check.ShopID)
			require.Equal(t, test.edits == 1, check.Found)
			require.Equal(t, check.Found, check.Reopened)
			if check.Found {
				require.Equal(t, "456", check.DraftID)
			} else {
				require.True(t, check.Complete)
			}
			if test.name == "differences" {
				var fields []string
				for _, d := range check.Differences {
					fields = append(fields, d.Field)
				}
				require.ElementsMatch(t, []string{"cargo_number", "description", "attributes_json.饰头材质", "sku_price", "detail_image_urls[0]", "detail_image_urls[1]"}, fields)
				require.ElementsMatch(t, []string{"sku_image_urls[0]", "工艺"}, check.Missing)
				return
			}
			require.Equal(t, []ali1688.DraftDifference{}, check.Differences)
			if test.name == "reserved" {
				require.ElementsMatch(t, []string{"attributes_json.price", "attributes_json.username", "attributes_json.private", "attributes_json.another"}, check.Missing)
				require.NotContains(t, w.Body.String(), "ignored")
				return
			}
			require.Equal(t, []string{}, check.Missing)
		})
	}
	t.Run("approved multi SKU draft keeps reversed rows and zero stock", func(t *testing.T) {
		require.NoError(t, b.SetCookies([]*proto.NetworkCookieParam{
			{Name: "__cn_logon_id__", Value: "fixture", Domain: ".1688.com", Path: "/", Secure: true},
		}))
		form := fmt.Sprintf(`<input name="catId" value="123"><input name="subject" value="耳钉">
		<input name="cargoNumber" value="F-2"><input name="unit" value="只"><input name="minOrder" value="2">
		<input name="sendAddressId" value="A1"><input name="freightTemplate" value="T1"><input name="userCategory" value="C1">
		<div class="main-image"><img data-sha256="%[1]s"></div>
		<div data-sku-row><input name="sku_id" value="silver"><input name="price" value="4.60">
		<input name="stock" value="12"><div class="sku-image"><img data-sha256="%[2]s"></div></div>
		<div data-sku-row><input name="sku_id" value="gold"><input name="price" value="4.24">
		<input name="stock" value="0"><div class="sku-image"><img data-sha256="%[1]s"></div></div>
		<button onclick="window.clicks=(window.clicks||0)+1;document.querySelector('.success').innerText='发布成功'">确认发布</button>
		<div class="success" data-offer-id="955"></div>`, a, z)
		var in ali1688.OfferRequest
		require.NoError(t, json.Unmarshal([]byte(fmt.Sprintf(`{"task_id":"t","shop_id":1,"mode":"live","confirm":true,"cat_id":"123",
			"expected_username":"fixture","cargo_number":"F-2","draft_id":"456","product":{"title":"耳钉","unit":"只","min_order":2,
			"gallery_image_urls":["%[1]s%[2]s"],"sku":[{"sku_id":"gold","sku_price":"4.24","sku_stock":0,"sku_image_url":"%[1]s%[2]s"},
			{"sku_id":"silver","sku_price":"4.60","sku_stock":12,"sku_image_url":"%[1]s%[3]s"}]}}`, img, a, z)), &in))
		in.Product.Shop.Address, in.Product.Shop.Freight, in.Product.Shop.Category = "A1", "T1", "C1"
		for i, html := range []string{form, strings.Replace(form, "T1", "T2", 1),
			strings.Replace(form, "A1", "A2", 1), strings.Replace(form, "C1", "C2", 1),
			strings.Replace(form, `value="0"`, `value=""`, 1),
			strings.Replace(form, "silver", "gold", 1), strings.Replace(form, z, a, 1)} {
			fake := &draftBrowser{b: b, editor: html}
			p := fake.NewPage()
			defer p.MustClose()
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			receipt, err := ali1688.PublishOffer(ctx, p, in)
			if i == 0 {
				require.NoError(t, err)
				require.Equal(t, "955", receipt.OfferID)
				require.Equal(t, 1, p.MustEval("()=>window.clicks").Int())
			} else {
				require.Error(t, err)
				require.Zero(t, p.MustEval("()=>window.clicks||0").Int())
			}
			require.Zero(t, fake.unexpected.Load())
		}
	})
}
