package main

import (
	"flag"
	"os"

	"github.com/sirupsen/logrus"
	"starspace/ali1688-mcp/browser"
	"starspace/ali1688-mcp/configs"
	"starspace/ali1688-mcp/cookies"
)

var version = "1.0.0"

func main() {
	var (
		headless bool
		port     string
		token    string
	)
	flag.BoolVar(&headless, "headless", true, "是否无头模式")
	flag.StringVar(&port, "port", "127.0.0.1:18071", "监听地址与端口（默认仅绑定本机回环）")
	flag.StringVar(&token, "token", "", "鉴权 Token，留空读取 AUTH_TOKEN")
	flag.Parse()
	if token == "" {
		token = os.Getenv("AUTH_TOKEN")
	}

	logrus.Infof("1688-mcp version: %s", version)

	if os.Getenv("STARSPACE_CDP_ID") == "" {
		binPath, err := browser.EnsureBrowser()
		if err != nil {
			logrus.Fatalf("%v", err)
		}
		logrus.Infof("using browser binary: %s", binPath)
	}

	configs.InitHeadless(headless)
	configs.SetFingerprintSeed(configs.ResolveFingerprintSeed(
		cookies.NewLoadCookie(cookies.GetCookiesFilePath())))
	configs.SetProxy(configs.ProxyFromEnv())
	configs.SetUserDataDir(configs.UserDataDirFromEnv())

	aliService := NewAli1688Service()
	appServer := NewAppServer(aliService, token)
	if err := appServer.Start(port); err != nil {
		logrus.Fatalf("failed to run 1688-mcp: %v", err)
	}
}
