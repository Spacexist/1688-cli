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

// Serve the real overview shell and modules, replacing only the login/API bootstrap.
func TestOverviewDraftReceipt(t *testing.T) {
	bin := os.Getenv("TEST_CHROME_BIN")
	if bin == "" {
		t.Skip("set TEST_CHROME_BIN for the isolated overview")
	}
	mux := http.NewServeMux()
	mux.Handle("/", http.FileServer(http.Dir(filepath.Join("..", "..", "web"))))
	mux.HandleFunc("/src/overview/main.js", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/javascript")
		fmt.Fprint(w, "document.querySelector('#ovBoot').hidden=true;document.querySelector('#ovApp').hidden=false;")
	})
	s := httptest.NewServer(mux)
	defer s.Close()
	l := launcher.New().Bin(bin).UserDataDir(t.TempDir()).Headless(true).Set("disable-background-networking").
		Set("host-resolver-rules", "MAP * ~NOTFOUND, EXCLUDE 127.0.0.1").Set("no-proxy-server")
	b := rod.New().ControlURL(l.MustLaunch()).MustConnect()
	defer l.Cleanup()
	defer b.MustClose()
	p := b.MustPage(s.URL + "/overview.html").Timeout(20 * time.Second)
	defer p.MustClose()
	p.MustWaitLoad()
	p.MustEval(`async () => {
		const {store}=await import("/src/overview/store.js");
		const {renderDashboardView}=await import("/src/overview/views-dashboard.js");
		const draft_url="https://offer.1688.com/offer/post/fillProductInfo.htm?operator=draft2offer&offerDraftId=123";
		const task={goal:"draft",shop_id:1,shop_name:"模拟店",version:3,cargo_number:"TEST-01",product_name:"单只耳钉",
			updated_at:"2026-01-02T01:07:00Z",batch_id:"batch-"+"b".repeat(40)};
		const draft={...task,status:"draft",draft_id:"123",draft_url};
		const received={source:"created",received_at:"2026-01-02T01:05:00Z",reopened:false,verified:false,missing:[],differences:[]};
		const read={...received,checked_at:"2026-01-02T01:06:00Z",reopened:true};
		store.seller.runs=[
			{...draft,id:"verified",stage:"draft_verified",draft_check:{...read,verified:true}},
			{...draft,id:"changed",stage:"draft_mismatch",draft_check:{...read,source:"existing",missing:["packed_weight_g","处理工艺"],
				differences:[{field:"sku_stock",expected:1,actual:0},{field:"detail_image_urls[1]",expected:"a".repeat(64),actual:"<img src=x>"}]}},
			{...draft,id:"blocked",stage:"draft_check_pending",error_message:"请核对登录账号",draft_check:{...received,source:"reconciled"}},
			{...draft,id:"opening",stage:"draft_received",draft_check:received},
			{...task,id:"lookup",status:"running",stage:"checking_drafts"},
			{...task,id:"known",goal:"preflight",status:"completed",existing_draft_id:"123",can_queue_draft:false},
			{...draft,id:"legacy",shop_id:2,status:"draft",draft_url:"https://example.invalid/"},
			{...draft,id:"stale",stage:"draft_check_pending",draft_check:{...read,verified:true}},
		];
		document.querySelector("#ovMain").innerHTML=renderDashboardView();
		for(const el of document.querySelectorAll("[data-run]"))el.open=true;
	}`)
	for _, width := range []int{360, 390, 1366, 1440} {
		t.Run(fmt.Sprint(width), func(t *testing.T) {
			p.MustSetViewport(width, 844, 1, width < 720)
			result := p.MustEval(`width => {
				document.documentElement.dataset.theme=width===390||width===1440?"alabaster":"obsidian";
				const row=id=>document.querySelector('[data-run="'+id+'"]');
				const has=(id,...parts)=>parts.every(v=>row(id).innerText.includes(v));
				if(innerWidth!==width || !row("changed").offsetWidth) return "viewport";
				if(document.querySelector(".ov-run")!==row("changed") || !has("changed","草稿有差异","详情图第 2 张","包装重量","处理工艺","<img src=x>")) return "mismatch";
				if(row("changed").querySelector("img") || row("changed").querySelector("td:last-child").textContent!=="0") return "unsafe / missing zero";
				if(!has("blocked","回查受阻","请核对登录账号","尚未重新打开") || !has("opening","正在回查","收到草稿号")) return "receipt";
				if(!has("lookup","查找草稿中") || !has("known","仅回查","原草稿号 123") || row("known").querySelector("a")) return "lookup";
				if(!has("verified","草稿已核验","已重新打开","回查时间") || document.querySelectorAll(".ov-run .ok").length!==1) return "verification";
				if(!has("stale","回查受阻","上次回查时间")) return "stale receipt";
				if(!has("legacy","待回查") || row("legacy").querySelector("a") || !row("verified").querySelector("a")) return "link";
				for(const el of document.querySelectorAll(".ov-runs,.ov-run,.ov-run summary,.ov-run-detail,.ov-run-diff,td,th")){
					if(el.scrollWidth>el.clientWidth+1 || el.getBoundingClientRect().right>width) return "overflow "+el.className;
				}
				return "";
			}`, width)
			require.Empty(t, result.Str())
		})
	}
}
