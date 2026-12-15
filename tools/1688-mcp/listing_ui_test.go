package main

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/go-rod/rod"
	"github.com/go-rod/rod/lib/launcher"
	"github.com/stretchr/testify/require"
)

func TestListingConsole(t *testing.T) {
	bin := os.Getenv("TEST_CHROME_BIN")
	if bin == "" {
		t.Skip("set TEST_CHROME_BIN for Studio console")
	}
	mux := http.NewServeMux()
	mux.Handle("/", http.FileServer(http.Dir(filepath.Join("..", "..", "web"))))
	mux.Handle("/shared/", http.StripPrefix("/shared", http.FileServer(http.Dir(filepath.Join("..", "..", "shared")))))
	mux.HandleFunc("/src/auth-bootstrap.js", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/javascript")
		fmt.Fprint(w, `
    const p = {platform:"1688",platform_id:"A",product_name:"多规格耳钉",version:3,cargo_number:"F-00221",
      gallery_image_urls:["/a.png","/b.png","/c.png"],sku_count:2,
      sku:[{sku_id:"gold",sku_price:"4.24",sku_stock:0},{sku_id:"silver",sku_price:"4.60",sku_stock:12}]};
    const record = {...p,task_id:"t",batch_id:"batch1",draft_id:"789",status:"draft",stage:"draft_check_pending",
      draft_url:"https://offer.1688.com/offer/post/fillProductInfo.htm?operator=draft2offer&offerDraftId=789",
      draft_check:{differences:[{field:"sku[gold].sku_stock",expected:0,actual:"<script>"}]}};
    window.writes=[];
    window.FashionClipAuth={
      ensureAuthenticated:async()=>({tenant:{id:1},user:{username:"运营",id:1},features:{allow_1688:true}}),
      fetch:async(url,opts)=>{
        const path=new URL(url,location.href).pathname.split("/api/v1/")[1];
        const result = {
          "studio/products":{items:[p],total:1,counts:{all:1}},
          "studio/products/1688/A":{product:p,stages:{},review_note:{text:"核实规格图",version:2,product_id:1}},
          "1688/shops":{shops:[{id:1,name:"模拟店",login_username:"fixture"}]},
          "1688/delivery_center":{items:[record],counts:{total:1,approval:0,check:1,attention:0,verified:0},batches:[]},
          "1688/listing_preview":{items:[{...p,fields:[],blockers:[],final_digest:"d"}]}
        }[path];
        if(!result) writes.push(path);
        return Response.json({ok:true,data:result});
      }
    };
  `)
	})
	srv := httptest.NewServer(mux)
	defer srv.Close()
	l := launcher.New().Bin(bin).UserDataDir(t.TempDir()).Headless(true).Set("disable-background-networking").
		Set("host-resolver-rules", "MAP * ~NOTFOUND, EXCLUDE 127.0.0.1").Set("no-proxy-server")
	b := rod.New().ControlURL(l.MustLaunch()).MustConnect()
	defer l.Cleanup()
	defer b.MustClose()
	page := b.MustPage(srv.URL + "/studio.html").Timeout(35 * time.Second)
	defer page.MustClose()
	page.MustWaitLoad()
	for _, width := range []int{1366, 1440, 1920, 360, 390} {
		t.Run(fmt.Sprint(width), func(t *testing.T) {
			page.MustSetViewport(width, 844, 1, width < 720)
			res := page.MustEval(`async width=>{
     const el=s=>document.querySelector(s), click=s=>el(s)?.click();
     const wait=async fn=>{for(let i=0;i<100;i++){if(fn())return true;await new Promise(r=>setTimeout(r,20))}};
     if(!await wait(()=>!el("#stConsole").hidden)) return el("#stBootText").innerText;
     click('[data-act="stage-pick"][data-index="2"]');
     click('[data-filter="pending"]');
     await new Promise(r=>setTimeout(r,50));
     el("#centerScroll").scrollTop=100;
     const top=el("#centerScroll").scrollTop;
     click("#stConsole");
     if(!await wait(()=>el("#listing[open] #lsAll"))) return el("#listing").innerText;
     const check=()=>[...document.querySelectorAll("#listing main,#lsBody,#listing header,#listing .ls-table,#lsDrawer[open]")].find(e=>e.scrollWidth>e.clientWidth+2 || e.getBoundingClientRect().right>width+1);
     if(check())return "table overflow: "+check().outerHTML.slice(0,80);
     click('[data-op="card-check"]');
     if(!await wait(()=>el("#lsStatus")?.value==="check"))return "filter";
     click('[data-op="detail"]');
     if(!await wait(()=>el("#lsDrawer[open]")))return "drawer";
     const drawer = el("#lsDrawer");
     if(!drawer.innerText.includes("789")|| !drawer.innerText.includes("sku[gold].sku_stock")|| drawer.querySelector("script"))return "receipt";
     if(check())return "drawer overflow: "+check().outerHTML.slice(0,80);
     click('[data-op="close"]');
     await wait(()=>!el("#listing[aria-busy]"));
     if(width===1440)history.back();else click('[data-op="back"]');
     if(!await wait(()=>!el("#listing").open))return "back";
     if(el("#centerScroll").scrollTop!==top || !el('.film-item.active[data-index="2"]') ||
         !el('.f-chip.active[data-filter="pending"]') || el("#stNoteText").value!=="核实规格图") return "lost state";
     return writes.join(",")
   }`, width)
			require.Empty(t, res.Str())
		})
	}
}
