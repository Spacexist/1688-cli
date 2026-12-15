package ali1688

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
	"time"

	"github.com/go-rod/rod"
	"github.com/go-rod/rod/lib/launcher"
	"github.com/stretchr/testify/require"
)

func TestOfferValidation(t *testing.T) {
	in := OfferRequest{TaskID: "task", Mode: "live", CatID: "123", Product: OfferProduct{Title: "Test", Gallery: []string{"main"}, SKU: []OfferSKU{{Price: "1.20", Stock: "3"}}}}
	require.Error(t, in.Validate())
	in.Confirm = true
	require.NoError(t, in.Validate())
	minimum := int32(2)
	in.Product.MinOrder = &minimum
	in.Product.SKU[0].Stock = "2"
	require.NoError(t, in.Validate())
	in.Product.SKU[0].Stock = "1"
	require.ErrorContains(t, in.Validate(), "起订量")
	in.Mode = "draft"
	require.NoError(t, in.Validate())
	minimum = 0
	require.Error(t, in.Validate())
	in.Product.MinOrder = nil
	in.Mode = "live"
	in.Product.SKU[0].Stock = "0"
	require.Error(t, in.Validate())
	in.Mode = "draft"
	require.NoError(t, in.Validate())
	in.Product.SKU[0].Price = "-1"
	require.Error(t, in.Validate())
}

// No merchant connection or user browser profile. This fixture exercises the
// same DOM writer, file inputs, mode selection and receipt reader as production.
func TestMerchantForm(t *testing.T) {
	bin := os.Getenv("TEST_CHROME_BIN")
	if bin == "" {
		t.Skip("set TEST_CHROME_BIN for isolated browser integration")
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		fmt.Fprint(w, `<!doctype html><input name="subject"><textarea name="description"></textarea>
        <input type="file" name="images" multiple><input type="file" name="detailImages">
        <div class="sku-row"><input name="SubSku1"><input name="price"><input name="stock"></div>
        <div class="sku-row"><input name="SubSku1"><input name="price"><input name="stock"></div>
        <button onclick="save(true)">保存草稿</button><button onclick="save(false)">立即发布</button>
        <script>
        window.submissions=0;
        function save(draft){
          window.submissions++;
          const el=document.createElement("div");
          el.className="success";
          el.innerText=draft?"草稿保存成功":"发布成功";
          el.dataset[draft?"draftId":"offerId"]=draft?"781":"925";
          document.body.append(el)
        }
        </script>`)
	}))
	defer srv.Close()
	l := launcher.New().Bin(bin).UserDataDir(t.TempDir()).Headless(true).Set("disable-background-networking")
	browser := rod.New().ControlURL(l.MustLaunch()).MustConnect()
	defer browser.MustClose()
	t.Run("quantity draft", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		p := browser.MustPage(srv.URL + "?catId=123").Context(ctx)
		defer p.MustClose()
		p.MustWaitLoad()
		p.MustEval(`()=>{document.body.innerHTML = '<div id="guid-title"><div class="module-cbu-title"><input></div></div>'+
		  '<div class="decorate-cat-prop" cat-prop-id="1398"><input></div>'+
		  '<table class="module-cbu-interval-table"><thead><tr><th>操作</th><th>购买数量</th><th>单价</th></tr></thead>'+
		  '<tbody><tr><td></td><td data-next-table-col="1"><input></td><td data-next-table-col="2"><input></td></tr></tbody></table>'+
		  '<table class="module-sku-table-container"><thead><tr><th>颜色</th><th>可售数量<br>批量设置</th></tr></thead>'+
		  '<tbody><tr><td>紫色</td><td data-next-table-col="1"><input></td></tr></tbody></table>'+
		  '<a id="saveDraftButton">保存草稿</a>';
		  document.querySelector("#saveDraftButton").onclick=()=>{window.submissions++;document.body.insertAdjacentHTML("beforeend",
		  '<div class="success">保存草稿成功<a href="https://offer.1688.com/offer/post/fillProductInfo.htm?offerDraftId=12345">查看</a></div>')};
		}`)
		min := int32(2)
		in := OfferRequest{TaskID: "single", Mode: "draft", CatID: "123", Cargo: "F-1", Product: OfferProduct{
			Title: "耳钉", MinOrder: &min, SKU: []OfferSKU{{Spec1: "颜色:蓝色", Price: "4.24", Stock: "1"}},
		}}
		_, err := fillAndSubmit(ctx, p, in, srv.URL)
		require.ErrorContains(t, err, "规格不匹配")
		require.Equal(t, 0, p.MustEval(`()=>window.submissions`).Int())
		in.Product.SKU[0].Spec1 = "颜色:紫色"
		out, err := fillAndSubmit(ctx, p, in, srv.URL)
		require.NoError(t, err)
		require.Equal(t, "12345", out.DraftID)
		require.Equal(t, "耳钉|F-1|2|4.24|1", p.MustEval(`()=>[...document.querySelectorAll("input")].map(x=>x.value).join("|")`).Str())
		require.Equal(t, 1, p.MustEval(`()=>window.submissions`).Int())
	})
	raw, _ := base64.StdEncoding.DecodeString("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")
	sha := fmt.Sprintf("%x", sha256.Sum256(raw))
	ref := "/api/v1/cache/image/1/ephemeral/input-" + sha
	for _, mode := range []string{"draft", "live"} {
		t.Run(mode, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			p := browser.MustPage(srv.URL + "?catId=123").Context(ctx)
			defer p.MustClose()
			p.MustWaitLoad()
			in := OfferRequest{TaskID: "task1", Mode: mode, Confirm: mode == "live", CatID: "123", Assets: map[string][]byte{sha: raw}}
			require.NoError(t, json.Unmarshal([]byte(`{"title":"戒指", "sku":[{"SubSku1":"银","sku_price":"23.5","sku_stock":0},{"SubSku1":"金","sku_price":"50","sku_stock":11}],"listing_json":{"description":"中文详情"}}`), &in.Product))
			in.Product.Gallery = []string{ref}
			in.Product.Details = []string{ref}
			out, err := fillAndSubmit(ctx, p, in, srv.URL)
			require.NoError(t, err)
			if mode == "draft" {
				require.Equal(t, "781", out.DraftID)
				require.Empty(t, out.OfferID)
			} else {
				require.Equal(t, "925", out.OfferID)
				require.Empty(t, out.DraftID)
			}
			require.Equal(t, "戒指|中文详情|银|23.5|0|金|50|11", p.MustEval(`()=>[...document.querySelectorAll('input:not([type=file]),textarea')].map(x=>x.value).join('|')`).Str())
			require.Equal(t, 2, p.MustEval(`()=>[...document.querySelectorAll('input[type=file]')].filter(x=>x.files[0]?.size>0).length`).Int())
			require.Equal(t, 1, p.MustEval(`()=>window.submissions`).Int())
			require.Empty(t, p.MustEval(offerReceipt, srv.URL, map[string]string{"live": "draft", "draft": "live"}[mode]).Str())
		})
	}
}
