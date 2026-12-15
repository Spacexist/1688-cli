package main

import (
	"context"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"github.com/go-rod/rod"
	"github.com/go-rod/rod/lib/launcher"
	"github.com/stretchr/testify/require"
	"starspace/ali1688-mcp/browser"
)

// Only the seller HTML is simulated. Network requests from the isolated
// Chromium profile are answered locally and DNS resolution is disabled.
type fixtureBrowser struct{ b *rod.Browser }

func (b fixtureBrowser) Close() {}
func (b fixtureBrowser) NewPage() *rod.Page {
	p := b.b.MustPage()
	router := p.HijackRequests()
	router.MustAdd("*", func(h *rod.Hijack) {
		h.Response.SetHeader("Content-Type", "text/html; charset=utf-8").SetBody(`<!doctype html>
    <input name="subject"><input name="price"><input name="stock">
    <input type="file" name="images"><input name="材质"><textarea name="description"></textarea>
    <button onclick="submitFixture(true)">保存草稿</button>
    <button onclick="submitFixture(false)">立即发布</button>
    <script>
      function submitFixture(draft) {
        const val=name=>document.querySelector('[name="'+name+'"]').value;
        if(val("subject")!=="Edited" || val("price")!=="83.23" || val("stock")!=="31"
          || val("材质")!=="925银" || val("description")!=="shop details"
          || !document.querySelector('[name=images]').files[0]?.size) return;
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
		Set("disable-background-networking").Set("host-resolver-rules", "MAP * ~NOTFOUND").Set("no-proxy-server")
	b := rod.New().ControlURL(l.MustLaunch()).MustConnect()
	svc := NewAli1688Service()
	svc.pool.factory = func() browser.Instance { return fixtureBrowser{b} }
	svc.pool.cookiePathFn = func() string { return filepath.Join(dir, "fixture.json") }
	defer svc.Close()
	defer func() { _ = b.Close() }()
	s := httptest.NewServer(setupRoutes(NewAppServer(svc, "test-key")))
	defer s.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 35*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "node", "--test", "--test-name-pattern=Company scrape", "tests/seller-delivery.test.cjs")
	cmd.Dir = filepath.Join("..", "..", "server")
	cmd.Env = append(os.Environ(), "STARSPACE_TEST_SHOP="+s.URL, "STARSPACE_FIXTURE_PROFILE="+filepath.Join(dir, "profile"))
	logs, err := cmd.CombinedOutput()
	if len(logs) > 2000 {
		logs = logs[len(logs)-2000:]
	}
	require.NoError(t, err, "%s", logs)
	require.Contains(t, string(logs), "Company scrape")
}
