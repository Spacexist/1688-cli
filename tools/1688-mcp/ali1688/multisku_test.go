package ali1688

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/go-rod/rod"
	"github.com/go-rod/rod/lib/launcher"
	"github.com/stretchr/testify/require"
)

// The merchant origin is intercepted before navigation. The draft is never
// submitted to an external site, even if an assertion fails.
func TestTwoSKUs(t *testing.T) {
	bin := os.Getenv("TEST_CHROME_BIN")
	if bin == "" {
		t.Skip("set TEST_CHROME_BIN for multi-SKU browser checks")
	}
	l := launcher.New().Bin(bin).UserDataDir(t.TempDir()).Headless(true).
		Set("disable-background-networking").Set("host-resolver-rules", "MAP * ~NOTFOUND").Set("no-proxy-server")
	b := rod.New().ControlURL(l.MustLaunch()).MustConnect()
	defer l.Cleanup()
	defer b.MustClose()
	p := b.MustPage().Timeout(25 * time.Second)
	defer p.MustClose()
	router := p.HijackRequests()
	router.MustAdd("*", func(h *rod.Hijack) {
		h.Response.SetHeader("Content-Type", "text/html; charset=utf-8").SetBody(`<!doctype html>
    <input name="subject"><input name="cargoNumber"><input name="unit"><input name="minOrder">
    <button data-action="add-sku" onclick="add()">添加规格行</button><button>保存草稿</button>
    <div class="detail-image"><input type="file" name="detailImages" multiple></div>
    <script>
      function add(){
        const el=document.createElement("div");el.className="sku-row";
        el.innerHTML='<input name="skuCode"><span data-sale-attribute="颜色"><select><option value=""></option><option>金色</option><option>银色</option></select></span>'+
          '<input name="price"><input name="stock"><input name="skuLength"><input name="skuWeight"><div class="sku-image"><input type="file" name="skuImage"></div>';
        document.body.append(el);
      }
    </script>`)
	})
	go router.Run()
	const origin = "https://offer-new.1688.com"
	p.MustNavigate(origin + "/popular/publish.htm?catId=123").MustWaitLoad()
	a, z := strings.Repeat("a", 64), strings.Repeat("b", 64)
	const stem = "/api/v1/cache/image/1/ephemeral/input-"
	var req OfferRequest
	require.NoError(t, json.Unmarshal([]byte(`{"mode":"draft","cat_id":"123","cargo_number":"A","task_id":"t","product":{
  "title":"耳钉","unit":"只","min_order":2,"sku":[
    {"sku_id":"gold","SubSku1":"颜色:金色","sku_price":"4.24","sku_stock":0,"sku_length":"1","sku_weight":3},
    {"sku_id":"silver","SubSku1":"颜色:银色","sku_price":"4.60","sku_stock":12,"sku_length":"2","sku_weight":5}]}}`), &req))
	req.Product.SKU[0].Image = stem + a
	req.Product.SKU[1].Image = stem + z
	req.Product.Details = []string{stem + a, stem + z}
	images := map[string]any{stem + a: map[string]string{"Data": "YQ==", "Mime": "image/png"}, stem + z: map[string]string{"Data": "Yg==", "Mime": "image/png"}}
	require.Empty(t, p.MustEval(withOfferFields(offerForm), req, images, origin).Str())
	require.True(t, p.MustEval(`async (a,z)=>{
   const rows=[...document.querySelectorAll(".sku-row")];
   for(const [i,r] of rows.entries()){
     const file=r.querySelector('[type=file]').files[0];
     if(await file.text()!==["a","b"][i])return false;
     r.querySelector(".sku-image").innerHTML='<img data-sha256="'+[a,z][i]+'">';
   }
   document.querySelector(".detail-image").innerHTML='<img data-sha256="'+a+'"><img data-sha256="'+z+'">';
   document.body.append(rows[0]);
   history.replaceState(null,"","?catId=123&offerDraftId=456");
   return true;
 }`, a, z).Bool())
	req.DraftID = "456"
	read := func() DraftCheck {
		var check DraftCheck
		require.NoError(t, p.MustEval(withOfferFields(draftRead), req).Unmarshal(&check))
		return check
	}
	good := read()
	require.True(t, good.Reopened)
	require.Empty(t, good.Differences)
	require.Empty(t, good.Missing)
	p.MustEval(`()=>{
	  window.publishCount=0;
	  const button=document.createElement("button");
	  button.innerText="立即发布";
	  button.onclick=()=>window.publishCount++;
	  document.body.append(button);
	}`)
	req.Mode, req.Confirm = "live", true
	require.True(t, p.MustEval(withOfferFields(draftRead), req, []draftOriginal{}).Bool())
	p.MustEval(`()=>{
   const [s,g]=document.querySelectorAll(".sku-image img");
   [s.dataset.sha256,g.dataset.sha256]=[g.dataset.sha256,s.dataset.sha256];
   const d=document.querySelector(".detail-image");d.append(d.firstChild);
   document.querySelectorAll("[name=stock]")[1].value="";
 }`)
	require.False(t, p.MustEval(withOfferFields(draftRead), req, []draftOriginal{}).Bool())
	require.Equal(t, 1, p.MustEval(`()=>window.publishCount`).Int())
	bad := read()
	var fields []string
	for _, d := range bad.Differences {
		fields = append(fields, d.Field)
	}
	require.ElementsMatch(t, []string{"sku[gold].sku_image_urls[0]", "sku[silver].sku_image_urls[0]", "detail_image_urls[0]", "detail_image_urls[1]"}, fields)
	require.Contains(t, bad.Missing, "sku[gold].sku_stock")
	p.MustEval(`()=>document.querySelector(".sku-row").remove()`)
	require.Contains(t, read().Missing, "sku[silver].row")

	t.Run("merged colour cells and reordered size rows", func(t *testing.T) {
		p.MustEval(`() => {
			history.replaceState(null,"","?catId=123&operator=new");
			document.body.innerHTML = '<input name="subject"><input name="cargoNumber"><input name="unit"><input name="minOrder">'+
			  '<table class="module-sku-table-container"><thead><tr><th>颜色</th><th>尺码</th><th>单价</th><th>可售数量</th><th>商家编码</th></tr></thead>'+
			  '<tbody>'+["银色","金色"].map(color=>[10,8].map(size=>"<tr>"+(size===10?'<td rowspan="2">'+color+'</td>':'')+
			    "<td>"+size+"mm</td><td><input></td><td><input></td><td><input></td></tr>").join("")).join("")+
			  '</tbody></table><button onclick="window.saves++">保存草稿</button>';
			window.saves=0;
		}`)
		var matrix OfferRequest
		require.NoError(t, json.Unmarshal([]byte(`{"mode":"draft","cat_id":"123","cargo_number":"A","task_id":"matrix","product":{
			"title":"耳圈","unit":"只","min_order":1,"sku":[
			{"sku_id":"G8","SubSku1":"颜色:金色","SubSku2":"尺码:8mm","sku_price":"4.2","sku_stock":21},
			{"sku_id":"G10","SubSku1":"颜色:金色","SubSku2":"尺码:10mm","sku_price":"4.5","sku_stock":22},
			{"sku_id":"S8","SubSku1":"颜色:银色","SubSku2":"尺码:8mm","sku_price":"5.2","sku_stock":31},
			{"sku_id":"S10","SubSku1":"颜色:银色","SubSku2":"尺码:10mm","sku_price":"5.5","sku_stock":32}]}}`), &matrix))
		require.Empty(t, p.MustEval(withOfferFields(offerForm), matrix, images, origin).Str())
		require.Equal(t, "5.5|32|S10|5.2|31|S8|4.5|22|G10|4.2|21|G8",
			p.MustEval(`()=>[...document.querySelectorAll("tbody input")].map(el=>el.value).join("|")`).Str())
		require.True(t, p.MustEval(`()=>window.__starspaceOffer.submit()`).Bool())
		p.MustEval(`()=>history.replaceState(null,"","?catId=123&offerDraftId=456")`)
		matrix.DraftID = "456"
		var check DraftCheck
		require.NoError(t, p.MustEval(withOfferFields(draftRead), matrix).Unmarshal(&check))
		require.True(t, check.Reopened)
		require.Empty(t, check.Missing)
		require.Empty(t, check.Differences)
		p.MustEval(`() => {
			history.replaceState(null,"","?catId=123&operator=new");
			document.querySelector("td").rowSpan=1;
		}`)
		require.False(t, p.MustEval(`()=>window.__starspaceOffer.submit()`).Bool())
		require.Equal(t, 1, p.MustEval(`()=>window.saves`).Int())
	})
}
