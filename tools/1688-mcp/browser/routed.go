package browser

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"

	"github.com/go-rod/rod"
	"github.com/go-rod/rod/lib/proto"
)

// The user owns this browser. Disconnecting must never close their login window.
type routedBrowser struct {
	b      *rod.Browser
	cancel context.CancelFunc
}

func (b *routedBrowser) Close() { b.cancel() }
func (b *routedBrowser) NewPage() *rod.Page {
	page, err := b.b.Page(proto.TargetCreateTarget{Background: true})
	if err != nil {
		panic(err)
	}
	return page
}

func profileURL(dir string) (string, error) {
	data, err := os.ReadFile(filepath.Join(dir, "DevToolsActivePort"))
	if err != nil {
		return "", err
	}
	lines := strings.Fields(string(data))
	if len(lines) != 2 || !regexp.MustCompile("^/devtools/browser/[a-zA-Z0-9_-]+$").MatchString(lines[1]) {
		return "", fmt.Errorf("invalid profile endpoint")
	}
	port, err := strconv.Atoi(lines[0])
	if err != nil || port < 1024 || port > 65535 {
		return "", fmt.Errorf("invalid profile port")
	}
	return fmt.Sprintf("ws://127.0.0.1:%d%s", port, lines[1]), nil
}

func AttachProfile(dir string) Instance {
	url, err := profileURL(dir)
	if err != nil {
		panic(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	b := rod.New().Context(ctx).ControlURL(url)
	if err = b.Connect(); err != nil {
		cancel()
		panic(err)
	}
	return &routedBrowser{b: b, cancel: cancel}
}
