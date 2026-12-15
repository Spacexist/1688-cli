package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"sync"
	"time"

	"github.com/go-rod/rod"
	"github.com/sirupsen/logrus"
	"starspace/ali1688-mcp/browser"
	"starspace/ali1688-mcp/configs"
	"starspace/ali1688-mcp/cookies"
)

const defaultIdleTTL = 10 * time.Minute

type cookieFileSignature struct {
	exists bool
	hash   [32]byte
}

func readCookieSignature(path string) cookieFileSignature {
	data, err := os.ReadFile(path)
	if err != nil {
		return cookieFileSignature{}
	}
	return cookieFileSignature{
		exists: true,
		hash:   sha256.Sum256(data),
	}
}

type browserPool struct {
	slot chan struct{}

	mu        sync.Mutex
	browser   browser.Instance
	cookieSig cookieFileSignature
	idleTimer *time.Timer
	closed    bool

	idleTTL      time.Duration
	factory      func() browser.Instance
	cookiePathFn func() string
}

func newBrowserPool() *browserPool {
	p := &browserPool{
		slot:    make(chan struct{}, 1),
		idleTTL: defaultIdleTTL,
		factory: func() browser.Instance {
			return newPersistentBrowser()
		},
		cookiePathFn: cookies.GetCookiesFilePath,
	}
	return p
}

func (p *browserPool) ensureInit() {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.slot == nil {
		p.slot = make(chan struct{}, 1)
	}
	if p.factory == nil {
		p.factory = newPersistentBrowser
	}
	if p.cookiePathFn == nil {
		p.cookiePathFn = cookies.GetCookiesFilePath
	}
}

// WithPage 串行借用常驻浏览器标签页执行业务操作，结束后仅关闭标签页。
func (p *browserPool) WithPage(ctx context.Context, fn func(*rod.Page) error) (retErr error) {
	p.ensureInit()

	select {
	case p.slot <- struct{}{}:
		defer func() { <-p.slot }()
	case <-ctx.Done():
		return ctx.Err()
	}

	if err := ctx.Err(); err != nil {
		return err
	}

	p.stopIdleTimer()
	defer p.scheduleIdleClose()

	page, err := p.openPage()
	if err != nil {
		return err
	}
	defer safeClosePage(page)

	defer func() {
		if r := recover(); r != nil {
			logrus.Errorf("浏览器页面执行发生 panic，将重置常驻浏览器实例: %v", r)
			p.resetBrowser()
			retErr = fmt.Errorf("浏览器操作异常: %v", r)
		}
	}()

	return fn(page)
}

func (p *browserPool) openPage() (*rod.Page, error) {
	p.mu.Lock()
	defer p.mu.Unlock()

	if p.closed {
		return nil, errors.New("browser pool is closed")
	}

	currentSig := readCookieSignature(p.cookiePathFn())
	if p.browser != nil && p.cookieSig != currentSig {
		logrus.Info("检测到 cookies 文件已更新，重建常驻浏览器以重载登录态")
		p.closeBrowserLocked()
	}

	for attempt := 0; attempt < 2; attempt++ {
		if p.browser == nil {
			b, err := safeCreateBrowser(p.factory)
			if err != nil {
				return nil, err
			}
			p.browser = b
			p.cookieSig = currentSig
			logrus.Infof("1688 常驻浏览器已就绪 (cookie_sig=%s)", hex.EncodeToString(currentSig.hash[:6]))
		}

		page, err := safeNewPage(p.browser)
		if err == nil {
			return page, nil
		}

		logrus.Warnf("复用常驻浏览器打开标签页失败（第 %d 次），准备重建浏览器: %v", attempt+1, err)
		p.closeBrowserLocked()
		currentSig = readCookieSignature(p.cookiePathFn())
	}

	return nil, errors.New("无法从常驻浏览器创建页面，已重试重建仍失败")
}

func (p *browserPool) Reset() {
	p.ensureInit()
	p.slot <- struct{}{}
	defer func() { <-p.slot }()
	p.resetBrowser()
}

func (p *browserPool) Close() {
	p.ensureInit()
	p.slot <- struct{}{}
	defer func() { <-p.slot }()

	p.mu.Lock()
	defer p.mu.Unlock()
	p.closed = true
	p.stopIdleTimerLocked()
	p.closeBrowserLocked()
}

func (p *browserPool) resetBrowser() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.stopIdleTimerLocked()
	p.closeBrowserLocked()
}

func (p *browserPool) closeBrowserLocked() {
	if p.browser == nil {
		return
	}
	b := p.browser
	p.browser = nil
	p.cookieSig = cookieFileSignature{}
	safeCloseBrowser(b)
}

func (p *browserPool) stopIdleTimer() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.stopIdleTimerLocked()
}

func (p *browserPool) stopIdleTimerLocked() {
	if p.idleTimer != nil {
		p.idleTimer.Stop()
		p.idleTimer = nil
	}
}

func (p *browserPool) scheduleIdleClose() {
	p.mu.Lock()
	defer p.mu.Unlock()

	if p.closed || p.browser == nil || p.idleTTL <= 0 {
		return
	}

	p.stopIdleTimerLocked()
	ttl := p.idleTTL
	p.idleTimer = time.AfterFunc(ttl, func() {
		select {
		case p.slot <- struct{}{}:
			defer func() { <-p.slot }()
		default:
			return
		}
		p.mu.Lock()
		defer p.mu.Unlock()
		if p.browser != nil {
			logrus.Infof("1688 浏览器空闲超过 %s，自动回收以释放内存", ttl)
			p.idleTimer = nil
			p.closeBrowserLocked()
		}
	})
}

func newPersistentBrowser() browser.Instance {
	if os.Getenv("STARSPACE_CDP_ID") != "" {
		return browser.AttachProfile(configs.UserDataDir())
	}
	return browser.NewBrowser(
		configs.IsHeadless(),
		browser.WithFingerprintSeed(configs.FingerprintSeed()),
		browser.WithProxy(configs.Proxy()),
		browser.WithUserDataDir(configs.UserDataDir()),
	)
}

func newEphemeralBrowser() browser.Instance {
	return browser.NewBrowser(
		configs.IsHeadless(),
		browser.WithFingerprintSeed(configs.FingerprintSeed()),
		browser.WithProxy(configs.Proxy()),
	)
}

func safeCreateBrowser(factory func() browser.Instance) (b browser.Instance, err error) {
	defer func() {
		if r := recover(); r != nil {
			b = nil
			err = fmt.Errorf("启动浏览器失败: %v", r)
		}
	}()
	b = factory()
	if b == nil {
		return nil, errors.New("浏览器工厂返回空实例")
	}
	return b, nil
}

func safeNewPage(b browser.Instance) (page *rod.Page, err error) {
	defer func() {
		if r := recover(); r != nil {
			page = nil
			err = fmt.Errorf("创建标签页 panic: %v", r)
		}
	}()
	return b.NewPage(), nil
}

func safeCloseBrowser(b browser.Instance) {
	defer func() {
		if r := recover(); r != nil {
			logrus.Warnf("关闭浏览器时发生 panic（已忽略）: %v", r)
		}
	}()
	b.Close()
}

func safeClosePage(page *rod.Page) {
	if page == nil {
		return
	}
	defer func() {
		if r := recover(); r != nil {
			logrus.Debugf("关闭标签页时发生 panic（已忽略）: %v", r)
		}
	}()
	if err := page.Close(); err != nil {
		logrus.Debugf("关闭标签页返回错误: %v", err)
	}
}
