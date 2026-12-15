package main

import (
	"crypto/subtle"
	"net/http"
	"os"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/sirupsen/logrus"
)

func authMiddleware(token string) gin.HandlerFunc {
	expectedToken := []byte(token)
	allowInsecure := os.Getenv("ALI1688_ALLOW_INSECURE_NO_AUTH") == "1"
	return func(c *gin.Context) {
		if token == "" {
			if allowInsecure {
				c.Next()
				return
			}
			c.Header("WWW-Authenticate", "Bearer")
			respondError(c, http.StatusUnauthorized, "AUTH_TOKEN_REQUIRED", "1688-mcp 未配置 AUTH_TOKEN，拒绝匿名访问", nil)
			c.Abort()
			return
		}
		scheme, credentials, found := strings.Cut(c.GetHeader("Authorization"), " ")
		credentials = strings.TrimLeft(credentials, " ")
		if !found || !strings.EqualFold(scheme, "Bearer") ||
			subtle.ConstantTimeCompare([]byte(credentials), expectedToken) != 1 {
			c.Header("WWW-Authenticate", "Bearer")
			respondError(c, http.StatusUnauthorized, "UNAUTHORIZED", "未授权", nil)
			c.Abort()
			return
		}
		c.Next()
	}
}

func isLoopbackOrigin(origin string) bool {
	low := strings.ToLower(strings.TrimSpace(origin))
	return strings.HasPrefix(low, "http://127.0.0.1:") ||
		strings.HasPrefix(low, "http://localhost:") ||
		low == "http://127.0.0.1" ||
		low == "http://localhost"
}

func corsMiddleware() gin.HandlerFunc {
	return func(c *gin.Context) {
		origin := c.GetHeader("Origin")
		if origin != "" && isLoopbackOrigin(origin) {
			c.Header("Access-Control-Allow-Origin", origin)
			c.Header("Vary", "Origin")
		}
		c.Header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
		c.Header("Access-Control-Allow-Headers", "Content-Type, Authorization")
		if c.Request.Method == "OPTIONS" {
			c.AbortWithStatus(http.StatusNoContent)
			return
		}
		c.Next()
	}
}

func errorHandlingMiddleware() gin.HandlerFunc {
	return gin.CustomRecovery(func(c *gin.Context, recovered any) {
		logrus.Errorf("服务器内部错误: %v, path: %s", recovered, c.Request.URL.Path)
		respondError(c, http.StatusInternalServerError, "INTERNAL_ERROR", "服务器内部错误", recovered)
	})
}
