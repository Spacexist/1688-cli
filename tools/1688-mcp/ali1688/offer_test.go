package ali1688

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"testing"
	"time"

	"github.com/go-rod/rod"
	"github.com/go-rod/rod/lib/launcher"
	"github.com/go-rod/rod/lib/proto"
	"github.com/stretchr/testify/require"
	alierr "starspace/ali1688-mcp/errors"
)

func TestOfferValidation(t *testing.T) {
	in := OfferRequest{TaskID: "task", Mode: "live", CatID: "123", Product: OfferProduct{Title: "Test", Gallery: []string{"main"}, SKU: []OfferSKU{{Price: "1.20", Stock: "3"}}}}
	require.Error(t, in.Validate())
	in.Confirm = true
	require.Error(t, in.Validate())
	in.ShopID, in.ExpectedUsername, in.DraftID = 1, "fixture", "456"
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

func TestDraftPageAndMeasurements(t *testing.T) {
	var in OfferRequest
	require.NoError(t, json.Unmarshal([]byte(`{
		"task_id":"test","mode":"draft","cat_id":"123","product":{
			"title":"耳钉","packed_weight_g":null,
			"sku":[{"sku_price":4.24,"sku_stock":1,"sku_length":"","sku_width":"6.7","sku_height":1,"sku_weight":0}]
		}}`), &in))
	require.NoError(t, in.Validate())
	require.Equal(t, OfferMeasure("6.7"), in.Product.SKU[0].Width)
	require.Empty(t, in.Product.PackedWeightG)
	require.ErrorContains(t, in.validateDraftFields(), "完整货号、销售单位、主图、起订量")
	const base = "https://offer-new.1688.com/popular/publish.htm?catId=123"
	ordinary, err := url.Parse(base + "&operator=new&channelType=pcDefault")
	require.NoError(t, err)
	require.True(t, newOfferPage(ordinary, in))
	for _, address := range []string{base, base + "&draftId=555", base + "&offerDraftId=555",
		base + "&operator=edit", base + "&operator=new&operator=edit", base + "&isItemEdit=true",
		base + "&channelType=pcExcel", "https://offer-new.1688.com/aigc/publish.htm?catId=123",
		base + "&offerId=666", base + "&catId=999", "https://offer-new.1688.com/popular/publish.htm?catId=999",
		"https://offer.1688.com/offer/post/fillProductInfo.htm?operator=draft2offer&offerDraftId=555"} {
		u, err := url.Parse(address)
		require.NoError(t, err)
		require.Equal(t, address == base, newOfferPage(u, in), address)
	}
	in.DraftID = "555"
	_, err = PublishOffer(context.Background(), nil, in)
	require.ErrorContains(t, err, "回查")
	in.DraftID = ""
	in.Product.PackedWeightG = "0"
	require.ErrorContains(t, in.Validate(), "包装重量")
	in.Product.PackedWeightG = "12"
	in.Product.SKU[0].Width = "6.7 mm"
	require.ErrorContains(t, in.Validate(), "长宽高")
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
	l := launcher.New().Bin(bin).UserDataDir(t.TempDir()).Headless(true).Set("disable-background-networking").
		Set("host-resolver-rules", "MAP * ~NOTFOUND, EXCLUDE 127.0.0.1").Set("no-proxy-server")
	browser := rod.New().ControlURL(l.MustLaunch()).MustConnect()
	defer l.Cleanup() // Wait for Chrome to release the isolated profile before Go removes the test directory.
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
	t.Run("single SKU draft, required fields and ordered images", func(t *testing.T) {
		t.Setenv("ALI1688_PUBLISH_URL", "https://offer-new.1688.com/popular/publish.htm?catId={cat_id}")
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		p := browser.MustPage().Context(ctx)
		defer p.MustClose()
		require.NoError(t, browser.SetCookies([]*proto.NetworkCookieParam{{
			Name: "__cn_logon_id__", Value: "fixture", Domain: ".1688.com", Path: "/", Secure: true,
		}}))
		router := p.HijackRequests()
		router.MustAdd("*", func(h *rod.Hijack) {
			h.Response.SetHeader("Content-Type", "text/html; charset=utf-8").SetBody(`<!doctype html>
		    <div id="guid-title"><div class="module-cbu-title"><input name="subject"></div></div>
		    <input name="cargoNumber"><select name="unit"><option>双</option><option value="one">只</option></select>
		    <div class="decorate-cat-prop"><label>材质</label><select name="material"><option>银</option><option>钛合金</option></select></div>
		    <input name="process" required aria-label="处理工艺"><input name="packageWeight" data-unit="kg" required aria-label="包装重量">
		    <textarea name="description"></textarea>
		    <div id="guid-image"><input type="file" hidden></div>
		    <table class="module-cbu-interval-table"><thead><tr><th>购买数量</th><th>单价</th></tr></thead>
		      <tbody><tr><td data-next-table-col="0"><input name="min"></td><td data-next-table-col="1"><input name="price"></td></tr></tbody></table>
		    <table class="module-sku-table-container"><thead><tr><th>颜色</th><th>纯度</th><th>可售数量</th><th>商家编码</th></tr></thead>
		      <tbody><tr><td>变色坦桑</td><td>单只</td><td data-next-table-col="2"><input name="stock"></td>
		        <td data-next-table-col="3"><input name="code"></td></tr></tbody></table>
		    <div class="sku-image"><input type="file"></div>
		    <input name="skuWeight"><input name="sku_length"><input name="sku_width" data-unit="毫米"><input name="skuHeight">
		    <div id="guid-detail"><input type="file" multiple></div>
		    <button onclick="save()">保存草稿</button><button onclick="window.submissions++">立即发布</button>
		    <script>
		      window.submissions = 0;
		      const main = document.querySelector("#guid-image");
		      main.querySelector("input").onchange = event => {
		        main.dataset.uploadStatus = "uploading";
		        window.uploadedFile = event.target.files[0].type;
		        event.target.value = "";
		        setTimeout(() => {
		          const preview = document.createElement("img");
		          preview.dataset.originalSrc = "https://img.alicdn.com/mock-image.png";
		          main.append(preview);
		          main.dataset.uploadStatus = "done";
		          if (document.querySelector("[name=process]").value === "切换账号")
		            document.cookie = "__cn_logon_id__=changed; Domain=.1688.com; Path=/; Secure";
		        }, 800);
		      };
		      function save() {
		        window.submissions++;
		        const id = main.dataset.uploadStatus === "done" ? "781" : "999";
		        document.body.insertAdjacentHTML("beforeend", '<div class="success" data-draft-id="'+id+'">保存草稿成功</div>');
		      }
		    </script>`)
		})
		go router.Run()
		gif, err := base64.StdEncoding.DecodeString("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==")
		require.NoError(t, err)
		second := fmt.Sprintf("%x", sha256.Sum256(gif))
		in := OfferRequest{TaskID: "single", Mode: "draft", CatID: "123", Cargo: "F-00221-镂空四叶草十字架", ExpectedUsername: "fixture",
			Assets: map[string][]byte{sha: raw, second: gif}}
		require.NoError(t, json.Unmarshal([]byte(`{
			"title":"耳钉","min_order":2,"unit":"只","process":null,"packed_weight_g":null,
			"sku":[{"sku_id":"F0022101","SubSku1":"颜色:变色坦桑","SubSku2":"纯度:单只","sku_price":4.24,
				"sku_stock":1,"sku_weight":2,"sku_length":"3.5","sku_width":1.2,"sku_height":"1"}],
			"listing_json":{"description":"单只计价"},"attributes_json":[{"name":"材质","value":"钛合金"}]
		}`), &in.Product))
		in.Product.Gallery = []string{ref}
		in.Product.SKU[0].Image = ref
		in.Product.Details = []string{"/api/v1/cache/image/1/ephemeral/input-" + second, ref}
		_, err = PublishOffer(ctx, p, in)
		require.ErrorContains(t, err, "处理工艺、包装重量")
		require.Equal(t, 0, p.MustEval(`() => window.submissions`).Int())
		require.Empty(t, p.MustEval(`() => document.querySelector("[name=packageWeight]").value`).Str())
		in.Product.PackedWeightG, in.Product.Process = "12", "切换账号"
		require.NoError(t, in.validateDraftFields())
		_, err = PublishOffer(ctx, p, in)
		require.ErrorIs(t, err, alierr.ErrLoginRequired)
		require.Equal(t, 0, p.MustEval(`() => window.submissions`).Int())
		p.MustEval(`() => { document.cookie = "__cn_logon_id__=fixture; Domain=.1688.com; Path=/; Secure" }`)
		in.Product.Process = "电镀"
		out, err := PublishOffer(ctx, p, in)
		require.NoError(t, err)
		require.Equal(t, "781", out.DraftID)
		require.Equal(t, 2, out.Uploaded)
		require.Equal(t, 1, p.MustEval(`() => window.submissions`).Int())
		require.Equal(t, "耳钉|F-00221-镂空四叶草十字架|one|钛合金|电镀|0.012|单只计价|2|4.24|1|F0022101|2|3.5|12|1",
			p.MustEval(`() => [...document.querySelectorAll("[name]")].map(el=>el.value).join("|")`).Str())
		require.Equal(t, "image/png|image/png|image/gif,image/png", p.MustEval(`() =>
		  [window.uploadedFile, ...[...document.querySelectorAll(".sku-image input,#guid-detail input")].map(el=>[...el.files].map(f=>f.type).join(","))].join("|")`).Str())
	})
	t.Run("quantity prices and dispatch tiers", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		p := browser.MustPage(srv.URL + "?catId=123")
		defer p.MustClose()
		p.MustWaitLoad()
		p.MustEval(`() => {
		  document.body.innerHTML = '<input name="subject"><input name="unit"><input name="stock"><input type="checkbox" name="customSupply">'+
		    '<table class="module-cbu-interval-table"><thead><tr><th>购买数量</th><th>单价</th></tr></thead>'+
		    '<tbody><tr><td><input></td><td><input></td></tr><tr><td><input></td><td><input></td></tr></tbody></table>'+
		    '<table data-field="dispatch"><tbody><tr><td><input name="end"><select name="serviceCode"><option value="ssbxsfh">48小时发货</option></select></td></tr>'+
		    '<tr><td><select name="serviceCode"><option value="wtfh">5天发货</option></select></td></tr></tbody></table>'+
		    '<button>保存草稿</button>';
		  document.querySelector("button").onclick = () => document.body.insertAdjacentHTML("beforeend",'<output role="status" data-draft-id="888">草稿保存成功</output>');
		}`)
		in := OfferRequest{TaskID: "terms", Mode: "draft", CatID: "123"}
		require.NoError(t, json.Unmarshal([]byte(`{"title":"耳钉","min_order":2,"unit":"对","sku":[{"sku_price":"8","sku_stock":50}],
		  "sale_terms":{"mode":"quantity","custom":true,"prices":[{"from":"2","price":"8"},{"from":"10","price":"7"}],
		  "dispatch":[{"end":"12","code":"ssbxsfh"},{"end":"","code":"wtfh"}]}}`), &in.Product))
		_, err := fillAndSubmit(ctx, p, in, srv.URL)
		require.NoError(t, err)
		require.Equal(t, "2|8|10|7|12", p.MustEval(`() => [...document.querySelectorAll("table input")].map(el=>el.value).join("|")`).Str())
	})
	t.Run("no default specification and no retry on lost receipt", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		p := browser.MustPage(srv.URL + "?catId=123")
		defer p.MustClose()
		p.MustWaitLoad()
		p.MustEval(`() => {
			document.body.innerHTML = '<input name="subject"><input name="price"><input name="stock"><button>保存草稿</button>';
			document.querySelector("button").onclick = () => window.submissions++;
		}`)
		in := OfferRequest{TaskID: "lost", Mode: "draft", CatID: "123", Product: OfferProduct{Title: "耳钉", SKU: []OfferSKU{{Spec1: "颜色:紫色", Price: "4.24", Stock: "1"}}}}
		_, err := fillAndSubmit(ctx, p, in, srv.URL)
		require.ErrorContains(t, err, "规格不匹配")
		require.Equal(t, 0, p.MustEval(`() => window.submissions`).Int())
		p.MustEval(`() => document.body.insertAdjacentHTML("beforeend", '<input name="SubSku1">')`)
		limit, stop := context.WithTimeout(ctx, 2*time.Second)
		defer stop()
		_, err = fillAndSubmit(limit, p.Context(limit), in, srv.URL)
		require.ErrorIs(t, err, ErrNoReceipt)
		require.Equal(t, 1, p.MustEval(`() => window.submissions`).Int())
	})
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
			if mode == "live" {
				require.Error(t, err)
				require.Empty(t, out.OfferID)
				require.Zero(t, p.MustEval("()=>window.submissions||0").Int())
				return
			}
			require.NoError(t, err)
			require.Equal(t, "781", out.DraftID)
			require.Empty(t, out.OfferID)
			require.Equal(t, "戒指|中文详情|银|23.5|0|金|50|11", p.MustEval(`()=>[...document.querySelectorAll('input:not([type=file]),textarea')].map(x=>x.value).join('|')`).Str())
			require.Equal(t, 2, p.MustEval(`()=>[...document.querySelectorAll('input[type=file]')].filter(x=>x.files[0]?.size>0).length`).Int())
			require.Equal(t, 1, p.MustEval(`()=>window.submissions`).Int())
			require.Empty(t, p.MustEval(offerReceipt, srv.URL, "live").Str())
		})
	}
}
