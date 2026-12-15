package main

import (
	"context"
	"net/http"
	"os"
	"os/signal"
	"sync"
	"syscall"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/sirupsen/logrus"
)

type AppServer struct {
	aliService   *Ali1688Service
	mcpServer    *mcp.Server
	router       *gin.Engine
	httpServer   *http.Server
	authToken    string
	shutdownCh   chan struct{}
	shutdownOnce sync.Once
}

func NewAppServer(aliService *Ali1688Service, authToken string) *AppServer {
	appServer := &AppServer{
		aliService: aliService,
		authToken:  authToken,
		shutdownCh: make(chan struct{}),
	}
	appServer.mcpServer = InitMCPServer(appServer)
	return appServer
}

func (s *AppServer) RequestShutdown() {
	if s == nil || s.shutdownCh == nil {
		return
	}
	s.shutdownOnce.Do(func() {
		close(s.shutdownCh)
	})
}

func (s *AppServer) Start(port string) error {
	s.router = setupRoutes(s)
	s.httpServer = &http.Server{
		Addr:    port,
		Handler: s.router,
	}

	go func() {
		logrus.Infof("启动 1688-mcp HTTP 服务: %s", port)
		if err := s.httpServer.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			logrus.Fatalf("1688-mcp 启动失败: %v", err)
		}
	}()

	quit := make(chan os.Signal, 1)
	signal.Notify(quit, syscall.SIGINT, syscall.SIGTERM)
	select {
	case <-quit:
	case <-s.shutdownCh:
		logrus.Infof("收到管理接口优雅退出指令")
	}

	logrus.Infof("正在关闭 1688-mcp...")
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	if err := s.httpServer.Shutdown(ctx); err != nil {
		logrus.Warnf("HTTP 优雅关闭超时: %v", err)
	}
	if s.aliService != nil {
		s.aliService.Close()
	}
	return nil
}
