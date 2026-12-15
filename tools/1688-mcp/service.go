package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"time"

	"github.com/go-rod/rod"
	"github.com/sirupsen/logrus"
	"starspace/ali1688-mcp/ali1688"
	"starspace/ali1688-mcp/cookies"
	alierr "starspace/ali1688-mcp/errors"
)

type Ali1688Service struct {
	logins loginSessions
	pool   *browserPool
}

func NewAli1688Service() *Ali1688Service {
	return &Ali1688Service{
		pool: newBrowserPool(),
	}
}

func (s *Ali1688Service) browserPool() *browserPool {
	if s.pool == nil {
		s.pool = newBrowserPool()
	}
	return s.pool
}

func (s *Ali1688Service) withPage(ctx context.Context, fn func(*rod.Page) error) error {
	return s.browserPool().WithPage(ctx, fn)
}

func (s *Ali1688Service) Close() {
	s.logins.cancelActive()
	if s.pool != nil {
		s.pool.Close()
	}
}

func (s *Ali1688Service) CheckLoginStatus(ctx context.Context) (*LoginStatusResponse, error) {
	var resp *LoginStatusResponse
	err := s.withPage(ctx, func(page *rod.Page) error {
		loginAction := ali1688.NewLogin(page)
		loggedIn, user, err := loginAction.CheckLoginStatus(ctx)
		if err != nil {
			return err
		}
		r := &LoginStatusResponse{IsLoggedIn: loggedIn}
		if loggedIn && user != nil {
			r.Username = user.Nickname
			r.UserID = user.UserID
		}
		resp = r
		return nil
	})
	if err != nil {
		return nil, err
	}
	return resp, nil
}

func (s *Ali1688Service) GetLoginQrcode(ctx context.Context) (*LoginQrcodeResponse, error) {
	if os.Getenv("STARSPACE_CDP_ID") != "" {
		return nil, errors.New("请在绑定的浏览器窗口登录")
	}
	b := newEphemeralBrowser()
	handedOff := false
	defer func() {
		if !handedOff {
			b.Close()
		}
	}()

	page := b.NewPage()
	loginAction := ali1688.NewLogin(page)
	img, loggedIn, err := loginAction.FetchQrcodeImage(ctx)
	if err != nil {
		return nil, err
	}

	timeout := 4 * time.Minute
	if !loggedIn {
		s.waitScanInBackground(loginAction, page, b.Close, timeout)
		handedOff = true
	}

	return &LoginQrcodeResponse{
		Timeout: func() string {
			if loggedIn {
				return "0s"
			}
			return timeout.String()
		}(),
		Img:        img,
		IsLoggedIn: loggedIn,
	}, nil
}

func (s *Ali1688Service) waitScanInBackground(loginAction *ali1688.LoginAction, page *rod.Page, closeBrowser func(), timeout time.Duration) {
	ctxTimeout, cancel := context.WithTimeout(context.Background(), timeout)
	seq := s.logins.start(cancel)
	logrus.Infof("等待 1688 扫码登录，会话 #%d，超时 %s", seq, timeout)

	go func() {
		defer closeBrowser()
		defer cancel()
		defer s.logins.finish(seq)

		if loginAction.WaitForLogin(ctxTimeout) {
			if err := saveCookies(page); err != nil {
				logrus.Errorf("1688 扫码成功但保存 cookies 失败，会话 #%d: %v", seq, err)
				return
			}
			if s.pool != nil {
				s.pool.Reset()
			}
			logrus.Infof("1688 扫码登录成功，cookies 已保存，会话 #%d", seq)
			return
		}
		logrus.Infof("1688 登录会话 #%d 结束，未检测到扫码", seq)
	}()
}

func saveCookies(page *rod.Page) error {
	cks, err := page.Browser().GetCookies()
	if err != nil {
		return err
	}
	data, err := json.Marshal(cks)
	if err != nil {
		return err
	}
	loader := cookies.NewLoadCookie(cookies.GetCookiesFilePath())
	return loader.SaveCookies(data)
}

func (s *Ali1688Service) DeleteCookies(ctx context.Context) error {
	loader := cookies.NewLoadCookie(cookies.GetCookiesFilePath())
	if err := loader.DeleteCookies(); err != nil {
		return err
	}
	if s.pool != nil {
		s.pool.Reset()
	}
	return nil
}

func (s *Ali1688Service) ImportCookies(ctx context.Context, rawCookies any, verify bool) (*ImportCookiesResponse, error) {
	parsed, err := cookies.ParseCookieInput(rawCookies)
	if err != nil {
		return nil, err
	}
	data, err := json.Marshal(parsed)
	if err != nil {
		return nil, err
	}
	loader := cookies.NewLoadCookie(cookies.GetCookiesFilePath())
	if err := loader.SaveCookies(data); err != nil {
		return nil, err
	}
	if s.pool != nil {
		s.pool.Reset()
	}

	resp := &ImportCookiesResponse{
		ImportedCount: len(parsed),
	}
	if !verify {
		resp.Message = "Cookie 已保存，未执行联机验态"
		return resp, nil
	}

	resp.Verified = true
	status, err := s.CheckLoginStatus(ctx)
	if err != nil {
		switch {
		case errors.Is(err, alierr.ErrVerificationRequired):
			resp.Code = "VERIFICATION_REQUIRED"
		case errors.Is(err, alierr.ErrLoginRequired):
			resp.Code = "LOGIN_REQUIRED"
		default:
			resp.Code = "STATUS_CHECK_FAILED"
		}
		resp.Message = err.Error()
		return resp, nil
	}

	resp.IsLoggedIn = status != nil && status.IsLoggedIn
	if status != nil {
		resp.Username = status.Username
	}
	if !resp.IsLoggedIn {
		resp.Code = "LOGIN_REQUIRED"
		resp.Message = "Cookie 已保存但 1688 返回未登录（请确认包含 cookie2 等 HttpOnly 登录凭证）"
	} else {
		resp.Message = "Cookie 导入并验证在线"
	}
	return resp, nil
}

func (s *Ali1688Service) ScrapeCompany(ctx context.Context, req *CompanyScrapeAPIRequest) (*ali1688.CompanyScrapeResult, error) {
	var result *ali1688.CompanyScrapeResult
	err := s.withPage(ctx, func(page *rod.Page) error {
		r, err := ali1688.ScrapeCompanyByURL(ctx, page, ali1688.CompanyScrapeRequest{
			CompanyURL:     req.CompanyURL,
			MaxPages:       req.MaxPages,
			MaxProducts:    req.MaxProducts,
			IncludeDetails: req.IncludeDetails,
			DetailLimit:    req.DetailLimit,
		})
		if err != nil {
			return err
		}
		result = r
		return nil
	})
	if err != nil {
		return nil, err
	}
	return result, nil
}
