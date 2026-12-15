package browser

import (
	"encoding/json"
	"fmt"
	"math/rand"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/go-rod/rod"
	"github.com/go-rod/rod/lib/launcher"
	"github.com/go-rod/rod/lib/launcher/flags"
	"github.com/go-rod/rod/lib/proto"
	"github.com/sirupsen/logrus"
	"starspace/ali1688-mcp/cookies"
)

// Instance unifies persistent and ephemeral browser instances.
type Instance interface {
	NewPage() *rod.Page
	Close()
}

type browserConfig struct {
	fingerprintSeed int
	proxy           string
	userDataDir     string
}

type Option func(*browserConfig)

func WithProxy(proxy string) Option {
	return func(c *browserConfig) {
		c.proxy = proxy
	}
}

func WithFingerprintSeed(seed int) Option {
	return func(c *browserConfig) {
		c.fingerprintSeed = seed
	}
}

func WithUserDataDir(dir string) Option {
	return func(c *browserConfig) {
		c.userDataDir = strings.TrimSpace(dir)
	}
}

type managedBrowser struct {
	browser     *rod.Browser
	launcher    *launcher.Launcher
	uaOverride  *proto.NetworkSetUserAgentOverride
	userDataDir string
	ephemeral   bool
}

func (b *managedBrowser) NewPage() *rod.Page {
	page, err := b.browser.Page(proto.TargetCreateTarget{Background: true})
	if err != nil {
		panic(err)
	}
	if b.uaOverride != nil {
		if err := b.uaOverride.Call(page); err != nil {
			logrus.Warnf("apply UA override failed: %v", err)
		}
	}
	return page
}

func (b *managedBrowser) Close() {
	if b.browser != nil {
		_ = b.browser.Close()
	}
	if b.launcher != nil {
		// Kill process only; never remove persistent UserDataDir.
		b.launcher.Kill()
	}
	if b.ephemeral && b.userDataDir != "" {
		_ = os.RemoveAll(b.userDataDir)
	}
}

func autoFingerprintPlatform() string {
	if runtime.GOOS == "darwin" {
		return "macos"
	}
	return "windows"
}

func buildPersistentUAOverride(b *rod.Browser, language string) (*proto.NetworkSetUserAgentOverride, error) {
	ver, err := proto.BrowserGetVersion{}.Call(b)
	if err != nil {
		return nil, err
	}
	fullVersion := strings.TrimPrefix(ver.Product, "Chrome/")
	major := fullVersion
	if i := strings.IndexByte(fullVersion, '.'); i > 0 {
		major = fullVersion[:i]
	}

	ov := &proto.NetworkSetUserAgentOverride{
		UserAgent: ver.UserAgent,
		UserAgentMetadata: &proto.EmulationUserAgentMetadata{
			Brands: []*proto.EmulationUserAgentBrandVersion{
				{Brand: "Not:A-Brand", Version: "99"},
				{Brand: "Google Chrome", Version: major},
				{Brand: "Chromium", Version: major},
			},
			FullVersionList: []*proto.EmulationUserAgentBrandVersion{
				{Brand: "Not:A-Brand", Version: "99.0.0.0"},
				{Brand: "Google Chrome", Version: fullVersion},
				{Brand: "Chromium", Version: fullVersion},
			},
			FullVersion: fullVersion,
		},
	}
	if language != "" {
		primary := language
		if i := strings.IndexByte(language, '-'); i > 0 {
			primary = language[:i]
		}
		ov.AcceptLanguage = language + "," + primary
	}
	return ov, nil
}

func launchManagedBrowser(headless bool, binPath, effectiveProxy string, seed int, userDataDir string, ephemeral bool, extraFlags map[string]string, cookiesJSON string) Instance {
	var absDir string
	var err error
	if ephemeral {
		absDir, err = os.MkdirTemp("", "ali1688-ephemeral-")
		if err != nil {
			panic(fmt.Sprintf("创建临时浏览器目录失败: %v", err))
		}
	} else {
		absDir, err = filepath.Abs(userDataDir)
		if err != nil {
			panic(fmt.Sprintf("解析持久化浏览器目录失败 (%s): %v", userDataDir, err))
		}
		if err := os.MkdirAll(absDir, 0o755); err != nil {
			panic(fmt.Sprintf("创建持久化浏览器目录失败 (%s): %v", absDir, err))
		}
	}

	l := launcher.New().
		Headless(headless).UserDataDir(absDir).
		Bin(binPath)

	if seed <= 0 {
		seed = rand.Intn(89999) + 10000
	}
	platform := autoFingerprintPlatform()
	l = l.Set("fingerprint", strconv.Itoa(seed)).
		Set("fingerprint-platform", platform)

	for k, v := range extraFlags {
		l = l.Set(flags.Flag(k), v)
	}
	if effectiveProxy != "" {
		l = l.Proxy(effectiveProxy)
	}

	controlURL := l.MustLaunch()
	rodBrowser := rod.New().
		ControlURL(controlURL).
		MustConnect()

	if cookiesJSON != "" {
		var cks []*proto.NetworkCookie
		if err := json.Unmarshal([]byte(cookiesJSON), &cks); err != nil {
			logrus.Warnf("failed to unmarshal cookies: %v", err)
		} else if len(cks) > 0 {
			rodBrowser.MustSetCookies(cks...)
		}
	}

	mb := &managedBrowser{
		browser:     rodBrowser,
		launcher:    l,
		userDataDir: absDir,
		ephemeral:   ephemeral,
	}
	if ov, err := buildPersistentUAOverride(rodBrowser, "zh-CN"); err != nil {
		logrus.Warnf("build persistent UA override failed, skip: %v", err)
	} else {
		mb.uaOverride = ov
	}

	logrus.Infof("1688 browser launched: ephemeral=%v user_data_dir=%s platform=%s seed=%d started=%s",
		ephemeral, absDir, platform, seed, time.Now().Format(time.RFC3339))
	return mb
}

func maskProxyCredentials(proxyURL string) string {
	u, err := url.Parse(proxyURL)
	if err != nil || u.User == nil {
		return proxyURL
	}
	cred := "***"
	if _, hasPassword := u.User.Password(); hasPassword {
		cred = "***:***"
	}
	return strings.Replace(proxyURL, u.User.String()+"@", cred+"@", 1)
}

func NewBrowser(headless bool, options ...Option) Instance {
	cfg := &browserConfig{}
	for _, opt := range options {
		opt(cfg)
	}

	binPath, err := EnsureBrowser()
	if err != nil {
		panic(fmt.Sprintf("内置浏览器不可用，拒绝启动: %v", err))
	}

	extraFlags := map[string]string{"fingerprint-brand": "Chrome"}
	if cfg.proxy != "" {
		extraFlags["force-webrtc-ip-handling-policy"] = "disable_non_proxied_udp"
	}

	effectiveProxy := ""
	if cfg.proxy != "" {
		effectiveProxy, err = resolveBrowserProxy(cfg.proxy)
		if err != nil {
			panic(fmt.Sprintf("代理配置无效，拒绝降级直连: %v", err))
		}
		logrus.Infof("Using proxy: %s", maskProxyCredentials(cfg.proxy))
	}

	cookiePath := cookies.GetCookiesFilePath()
	cookieLoader := cookies.NewLoadCookie(cookiePath)
	cookiesJSON := ""
	if data, err := cookieLoader.LoadCookies(); err == nil {
		cookiesJSON = string(data)
	}

	ephemeral := cfg.userDataDir == ""
	return launchManagedBrowser(headless, binPath, effectiveProxy, cfg.fingerprintSeed, cfg.userDataDir, ephemeral, extraFlags, cookiesJSON)
}
