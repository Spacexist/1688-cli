package main

import (
	"bytes"
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"github.com/go-rod/rod"
	"github.com/go-rod/rod/lib/launcher"
	"github.com/go-rod/rod/lib/proto"
	"github.com/stretchr/testify/require"
	"starspace/ali1688-mcp/browser"
)

// Only the seller HTML is simulated. Network requests from the isolated
// Chromium profile are answered locally and DNS resolution is disabled.
type fixtureBrowser struct{ b *rod.Browser }

func (b fixtureBrowser) Close() {}
func (b fixtureBrowser) NewPage() *rod.Page {
	p := b.b.MustPage()
	if err := b.b.SetCookies([]*proto.NetworkCookieParam{{
		Name: "__cn_logon_id__", Value: "test", Domain: ".1688.com", Path: "/", Secure: true,
	}}); err != nil {
		panic(err)
	}
	router := p.HijackRequests()
	router.MustAdd("*", func(h *rod.Hijack) {
		u := h.Request.URL()
		if u.Host == "offer.1688.com" && u.Query().Get("offerDraftId") == "789" {
			h.Response.Payload().ResponseCode = http.StatusFound
			h.Response.SetHeader("Location", "https://offer-new.1688.com/popular/publish.htm?offerDraftId=789").SetBody("")
			return
		}
		if u.Host == "offer-new.1688.com" && u.Path == "/popular/publish.htm" {
			h.Response.SetHeader("Content-Type", "text/html; charset=utf-8").SetBody(singleDraftHTML)
			return
		}
		if h.Request.URL().Path == "/app/pages-group/manage-home/index.html" {
			h.Response.SetHeader("Content-Type", "text/html; charset=utf-8").SetBody(`<!doctype html>
        <div data-draft-list data-total="0" data-complete="true">草稿箱</div><script>
          if (localStorage.saved) {
            const list = document.querySelector("[data-draft-list]");
            list.dataset.total="1";
            const row=document.createElement("div");
            row.dataset.draftId="456";
            row.dataset.cargoNumber=JSON.parse(localStorage.saved).cargoNumber;
            row.innerText="已保存";
            list.append(row);
          }
        </script>`)
			return
		}
		h.Response.SetHeader("Content-Type", "text/html; charset=utf-8").SetBody(`<!doctype html>
    <input type="hidden" name="catId" value="1037271">
    <input name="SubSku1"><input name="SubSku2"><input name="skuCode">
    <input name="cargoNumber"><input name="unit"><input name="minOrder">
    <input name="subject"><input name="price"><input name="stock">
    <div class="main-image"><input type="file" name="images"></div>
    <input name="process"><input name="packedWeight"><input name="材质"><textarea name="description"></textarea>
    <button onclick="submitFixture(true)">保存草稿</button>
    <button onclick="submitFixture(false)">立即发布</button>
    <script>
      const inputs = [...document.querySelectorAll('input:not([type=file]),textarea')];
      if(new URL(location.href).searchParams.get("offerDraftId")==="456"){
        const saved=JSON.parse(localStorage.saved);
        for(const el of inputs) el.value=saved[el.name];
        const img=document.createElement("img");
        img.dataset.sha256=saved.sha;
        document.querySelector(".main-image").append(img);
      }
      async function submitFixture(draft) {
        const val=name=>document.querySelector('[name="'+name+'"]').value;
        if(val("subject")!=="Edited" || val("price")!=="83.23" || val("stock")!=="31"
          || val("材质")!=="925银" || val("description")!=="shop details"
          || val("process")!=="镀银" || val("packedWeight")!=="6"
          || (draft ? !document.querySelector('[name=images]').files[0]?.size :
            !location.search.includes("offerDraftId=456") || !document.querySelector(".main-image img") || localStorage.published)) return;
        if(!draft) localStorage.published="yes";
        if(draft){
          if (localStorage.saved) return;
          const data=Object.fromEntries(inputs.map(el=>[el.name,el.value]));
          const bytes=await document.querySelector('[name=images]').files[0].arrayBuffer();
          data.sha=[...new Uint8Array(await crypto.subtle.digest("SHA-256",bytes))]
            .map(b=>b.toString(16).padStart(2,"0")).join("");
          localStorage.saved=JSON.stringify(data);
        }
        const receipt=document.createElement('div');
        receipt.className="publish-success";
        receipt.innerText=draft?"草稿保存成功":"发布成功";
        receipt.dataset[draft?"draftId":"offerId"]=draft?"456":"123";
        document.body.append(receipt);
      }
    </script>`)
	})
	go router.Run()
	return p
}

func TestNodeToShop(t *testing.T) {
	bin := os.Getenv("TEST_CHROME_BIN")
	if bin == "" {
		t.Skip("set TEST_CHROME_BIN to exercise Node → Go → Chromium")
	}
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("requires Node")
	}
	t.Setenv("ALI1688_PUBLISH_URL", "")
	dir := t.TempDir()
	l := launcher.New().Bin(bin).UserDataDir(filepath.Join(dir, "profile")).Headless(true).
		Set("disable-background-networking").Set("host-resolver-rules", "MAP * ~NOTFOUND, EXCLUDE 127.0.0.1").Set("no-proxy-server")
	b := rod.New().ControlURL(l.MustLaunch()).MustConnect()
	defer l.Cleanup()
	svc := NewAli1688Service()
	svc.pool.factory = func() browser.Instance { return fixtureBrowser{b} }
	svc.pool.cookiePathFn = func() string { return filepath.Join(dir, "fixture.json") }
	defer svc.Close()
	defer func() { _ = b.Close() }()
	t.Run("routed_profile", func(t *testing.T) {
		attached := browser.AttachProfile(filepath.Join(dir, "profile"))
		active := b.MustPage("about:blank")
		defer active.MustClose()
		background := attached.NewPage()
		background.MustClose()
		attached.Close()
		require.Equal(t, "about:blank", active.MustInfo().URL)
	})
	t.Run("reconnect_browser_images", func(t *testing.T) { testPublishAssets(t, b) })
	s := httptest.NewServer(setupRoutes(NewAppServer(svc, "test-key")))
	defer s.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 120*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "node", "--test", "--test-name-pattern=Company scrape", "tests/seller-delivery.test.cjs")
	cmd.Dir = filepath.Join("..", "..", "server")
	cmd.Env = append(os.Environ(), "STARSPACE_TEST_SHOP="+s.URL, "STARSPACE_FIXTURE_PROFILE="+filepath.Join(dir, "profile"))
	logs, err := cmd.CombinedOutput()
	matched := bytes.Contains(logs, []byte("Company scrape"))
	if len(logs) > 2000 {
		logs = logs[len(logs)-2000:]
	}
	require.NoError(t, err, "%s", logs)
	require.True(t, matched, "Node did not run the Company scrape fixture")
	t.Run("single_sku_draft", func(t *testing.T) {
		t.Setenv("ALI1688_PUBLISH_URL", "https://offer-new.1688.com/popular/publish.htm?catId={cat_id}")
		ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, "node", "--test", "--test-name-pattern=F-00221 单店单档", "tests/production-runs.test.cjs")
		cmd.Dir = filepath.Join("..", "..", "server")
		cmd.Env = append(os.Environ(), "STARSPACE_TEST_SHOP="+s.URL)
		logs, err := cmd.CombinedOutput()
		matched := bytes.Contains(logs, []byte("F-00221 单店单档"))
		if len(logs) > 3500 {
			logs = logs[len(logs)-3500:]
		}
		require.NoError(t, err, "%s", logs)
		require.True(t, matched, "Node did not run the single-SKU fixture")
	})
}

// Persistence here belongs to the temporary simulated merchant, so a new
// browser tab can only read values and image digests that were actually saved.
const singleDraftHTML = `<!doctype html><meta charset="utf-8">
  <input type="hidden" name="catId" value="1037271">
  <input name="subject"><input name="cargoNumber"><input name="unit">
  <input name="饰头材质"><input name="杆材质"><input name="饰头尺寸"><input name="穿戴规格"><input name="螺纹类型">
  <input name="minOrder"><input name="price"><input name="stock">
  <input name="SubSku1"><input name="SubSku2"><input name="skuCode">
  <div id="guid-image"><input type="file" name="images"></div>
  <div class="sku-image"><input type="file" name="skuImage"></div>
  <div class="detail-image"><input type="file" name="detailImages" multiple></div>
  <textarea name="description"></textarea>
  <button onclick="save()">保存为草稿</button>
  <script>
    const inputs=[...document.querySelectorAll('input:not([type=file]),textarea')];
    const uploads=[...document.querySelectorAll('input[type=file]')];
    if (location.search.includes("offerDraftId=")) {
      const saved=JSON.parse(localStorage.clover);
      for(const el of inputs) el.value=saved[el.name];
      for(const el of uploads) for(const hash of saved[el.name]) {
        const img=document.createElement("img");
        img.dataset.sha256=hash;
        el.parentNode.append(img);
      }
    }
    async function save() {
      if (localStorage.clover) return;
      const data=Object.fromEntries(inputs.map(el=>[el.name,el.value]));
      for(const el of uploads) {
        data[el.name]=[];
        for(const file of el.files) {
          const bytes=await file.arrayBuffer();
          const digest=await crypto.subtle.digest("SHA-256",bytes);
          data[el.name].push([...new Uint8Array(digest)].map(n=>n.toString(16).padStart(2,"0")).join(""));
        }
      }
      localStorage.clover=JSON.stringify(data);
      document.body.insertAdjacentHTML("beforeend",'<div class="success" data-draft-id="789">保存草稿成功</div>');
    }
  </script>`

func testPublishAssets(t *testing.T, b *rod.Browser) {
	mux := http.NewServeMux()
	mux.Handle("/src/", http.FileServer(http.Dir(filepath.Join("..", "..", "web"))))
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		fmt.Fprint(w, "<!doctype html><body></body>")
	})
	s := httptest.NewServer(mux)
	defer s.Close()
	page := b.MustPage(s.URL).Timeout(10 * time.Second)
	defer page.MustClose()
	page.MustWaitLoad()
	value, err := page.Eval(`async () => {
        const {idbAssetOp} = await import("/src/shared-app/local-assets.js");
        const {preparePublishAssets} = await import("/src/ali1688/publish-assets.js");
        const sha="a".repeat(64), ref="/api/v1/cache/image/1/ephemeral/result-"+sha+"?sig=test";
        const blob=new Blob(["test"],{type:"image/png"});
        await idbAssetOp("readwrite", store => store.put({key:"/api/v1:1:"+sha,scope:"/api/v1:1",
          sha256:sha,bytes:blob.size,blob,mime:blob.type}));
        const calls=[];
        window.FashionClipAuth={fetch:async (url,init)=>{
          calls.push([url,init.headers["X-Image-Sha256"],init.headers["X-Image-Bytes"],await init.body.text()]);
          return Response.json({ok:true,data:{image_url:ref.replace("result-","input-")}});
        }};
        const item={product_platform:"1688",product_platform_id:"1"};
        const api={get:async()=>({product:{version:2,gallery_image_urls:[ref],detail_image_urls:[ref],sku:[{sku_image_url:ref}]}})};
        await preparePublishAssets(api,{tenant_id:1},[item]);
        if(item.version!==2 || JSON.stringify(calls)!==JSON.stringify([["/api/v1/cache/assets",sha,"4","test"]])) return false;
        try {await preparePublishAssets(api,{tenant_id:1},[{...item,version:1}]);return false;} catch {}
        const other="b".repeat(64);
        const saved=await api.get();
        saved.product.cargo_number="F-00221";
        saved.product.detail_image_urls.push(ref.replace(sha,other));
        saved.product.image_storage={mode:"server",asset_ids:[sha,other]};
        await preparePublishAssets({get:async()=>saved},{tenant_id:1},[item]);
        if(calls.length!==1) return false;
        saved.product.image_storage={mode:"local"};
        try {await preparePublishAssets({get:async()=>saved},{tenant_id:1},[item]);return false;}
        catch (error) {if (!/F-00221.*详情图第 2 张/.test(error.message)) return false;}
        const {store}=await import("/src/canvas/store.js");
        const {uploadProductImages}=await import("/src/canvas/assets.js");
        store.profile={tenant_id:1};
        await uploadProductImages(saved.product,[other]);
        return calls.length===3 && calls.every(row=>row[1]===sha);
    }`)
	require.NoError(t, err)
	require.True(t, value.Value.Bool())
	t.Run("overview", func(t *testing.T) {
		result, err := page.Eval(`async () => {
			const {store} = await import("/src/overview/store.js");
			const {renderDashboardView} = await import("/src/overview/views-dashboard.js");
			store.scrapeJobs = [{status:"running"}];
			store.publishTasks = [{status:"draft"},{status:"submitted"},{status:"live"},{status:"live",stage:"seller_verified"}];
			document.body.innerHTML = renderDashboardView();
			const text = document.body.innerText;
			return ["近期任务","进行中 1","已存草稿 1","待核实 1","已核实 1"].every(s => text.includes(s))
				&& !document.querySelector('a[href*="canvas"]');
		}`)
		require.NoError(t, err)
		require.True(t, result.Value.Bool())
	})
}
