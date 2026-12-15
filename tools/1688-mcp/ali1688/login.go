package ali1688

import (
	"context"
	"encoding/base64"
	"net/url"
	"strings"
	"time"

	"github.com/go-rod/rod"
	"github.com/go-rod/rod/lib/proto"
	"github.com/pkg/errors"
	alierr "starspace/ali1688-mcp/errors"
)

type LoginAction struct {
	page *rod.Page
}

type CurrentUser struct {
	Nickname string `json:"nickname"`
	UserID   string `json:"user_id"`
}

func NewLogin(page *rod.Page) *LoginAction {
	return &LoginAction{page: page}
}

func extract1688CookieIdentity(page *rod.Page) (loggedIn bool, nick string) {
	cks, err := page.Cookies([]string{
		"https://www.1688.com",
		"https://work.1688.com",
		"https://login.1688.com",
		"https://offer.1688.com",
		"https://offer-new.1688.com",
	})
	if err != nil {
		return false, ""
	}
	hasAuthCookie := false
	identity := make(map[string]string)
	for _, ck := range cks {
		name := strings.TrimSpace(ck.Name)
		val := strings.TrimSpace(ck.Value)
		if val == "" {
			continue
		}
		if name == "cookie2" || name == "__cn_logon_id__" || name == "sgcookie" {
			hasAuthCookie = true
		}
		if name == "__cn_logon_id__" || name == "lid" || name == "_nk_" {
			if decoded, err := url.QueryUnescape(val); err == nil && decoded != "" {
				val = decoded
			}
			if previous, seen := identity[name]; seen && previous != val {
				// Conflicting values for the same identity on different domains.
				identity[name] = ""
			} else {
				identity[name] = val
			}
		}
	}
	// CDP cookie order is unspecified. A nickname cannot override a login ID.
	for _, key := range []string{"__cn_logon_id__", "lid", "_nk_"} {
		if value, seen := identity[key]; seen {
			return hasAuthCookie && value != "", value
		}
	}
	return false, ""
}

func (a *LoginAction) CheckLoginStatus(ctx context.Context) (bool, *CurrentUser, error) {
	pp := a.page.Context(ctx).Timeout(35 * time.Second)
	if err := pp.Navigate("https://work.1688.com/"); err != nil {
		return false, nil, errors.Wrap(err, "navigate 1688 work page failed")
	}
	_ = pp.WaitLoad()
	time.Sleep(1500 * time.Millisecond)

	if err := CheckPageBlocked(pp); err != nil {
		if errors.Is(err, alierr.ErrLoginRequired) {
			return false, nil, nil
		}
		return false, nil, err
	}

	ok, nick := extract1688CookieIdentity(pp)
	if !ok {
		// 若已在 work.1688.com 且存在基础会话 Cookie，则尝试从页面 DOM 读取账号名。
		domRes, evalErr := pp.Timeout(5 * time.Second).Eval(`() => {
			if (/login\.(1688|taobao)\.com/i.test(location.href)) return "";
			const sels = [".member-name", ".user-nick", ".account-name", ".topbar-user", "[data-member-id]"];
			for (const s of sels) {
				const el = document.querySelector(s);
				const t = el && el.textContent ? el.textContent.trim() : "";
				if (t) return t.slice(0, 60);
			}
			return "";
		}`)
		if evalErr == nil && domRes.Value.String() != "" {
			nick = domRes.Value.String()
			ok = true
		}
	}
	if !ok {
		return false, nil, nil
	}
	return true, &CurrentUser{Nickname: nick, UserID: nick}, nil
}

func (a *LoginAction) trySwitchToQrTab(page *rod.Page) {
	switchScript := `() => {
		const sels = [
			".qrcode-login",
			".login-switch-tab .icon-qrcode",
			"[data-spm-click*='qrcode']",
			"#J_Static2Quick",
			".icon-qrcode"
		];
		for (const s of sels) {
			const el = document.querySelector(s);
			if (el) { el.click(); return true; }
		}
		return false;
	}`
	_, _ = page.Eval(switchScript)
	if iframes, err := page.Elements("iframe"); err == nil {
		for _, ifr := range iframes {
			if f, ferr := ifr.Frame(); ferr == nil && f != nil {
				_, _ = f.Eval(switchScript)
			}
		}
	}
}

func (a *LoginAction) findQrcodeImageDataURL(page *rod.Page) (string, error) {
	findInTarget := func(target *rod.Page) (string, bool) {
		for _, sel := range []string{
			"#J_QRCodeImg img",
			".qrcode-img img",
			"img[src*='qrlogin']",
			"#J_QRCodeImg canvas",
			".qrcode-img canvas",
		} {
			el, err := target.Timeout(1200 * time.Millisecond).Element(sel)
			if err != nil || el == nil {
				continue
			}
			box, err := el.Shape()
			if err != nil || box == nil {
				continue
			}
			pngBytes, err := el.Screenshot(proto.PageCaptureScreenshotFormatPng, 100)
			if err == nil && len(pngBytes) > 0 {
				return "data:image/png;base64," + base64.StdEncoding.EncodeToString(pngBytes), true
			}
		}
		return "", false
	}

	if src, ok := findInTarget(page); ok {
		return src, nil
	}
	if iframes, err := page.Elements("iframe"); err == nil {
		for _, ifr := range iframes {
			if f, ferr := ifr.Frame(); ferr == nil && f != nil {
				if src, ok := findInTarget(f); ok {
					return src, nil
				}
			}
		}
	}
	return "", errors.New("未在 1688 登录页找到二维码控件，可尝试切换到手动浏览器窗口登录")
}

func (a *LoginAction) FetchQrcodeImage(ctx context.Context) (string, bool, error) {
	loggedIn, _, err := a.CheckLoginStatus(ctx)
	if err == nil && loggedIn {
		return "", true, nil
	}

	pp := a.page.Context(ctx).Timeout(35 * time.Second)
	if err := pp.Navigate("https://login.1688.com/member/signin.htm"); err != nil {
		return "", false, errors.Wrap(err, "navigate 1688 login page failed")
	}
	_ = pp.WaitLoad()
	time.Sleep(1800 * time.Millisecond)

	a.trySwitchToQrTab(pp)
	time.Sleep(1000 * time.Millisecond)

	dataURL, err := a.findQrcodeImageDataURL(pp)
	if err != nil {
		return "", false, err
	}
	return dataURL, false, nil
}

func (a *LoginAction) WaitForLogin(ctx context.Context) bool {
	pp := a.page.Context(ctx)
	ticker := time.NewTicker(800 * time.Millisecond)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return false
		case <-ticker.C:
			ok, _ := extract1688CookieIdentity(pp)
			if !ok {
				continue
			}
			info, err := pp.Info()
			if err != nil {
				continue
			}
			lowerURL := strings.ToLower(info.URL)
			if !strings.Contains(lowerURL, "login.1688.com") && !strings.Contains(lowerURL, "login.taobao.com") {
				return true
			}
		}
	}
}
