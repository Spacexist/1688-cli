package main

import (
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func setupRoutes(appServer *AppServer) *gin.Engine {
	gin.SetMode(gin.ReleaseMode)

	router := gin.New()
	router.Use(gin.Logger())
	router.Use(gin.Recovery())
	router.Use(errorHandlingMiddleware())
	router.Use(corsMiddleware())

	router.GET("/health", healthHandler)

	mcpHandler := mcp.NewStreamableHTTPHandler(
		func(r *http.Request) *mcp.Server {
			return appServer.mcpServer
		},
		&mcp.StreamableHTTPOptions{
			JSONResponse: true,
			Stateless:    true,
		},
	)
	mcpHTTPHandler := http.NewCrossOriginProtection().Handler(mcpHandler)

	protected := router.Group("")
	protected.Use(authMiddleware(appServer.authToken))

	protected.Any("/mcp", gin.WrapH(mcpHTTPHandler))
	protected.Any("/mcp/*path", gin.WrapH(mcpHTTPHandler))

	api := protected.Group("/api/v1")
	{
		api.GET("/login/status", appServer.checkLoginStatusHandler)
		api.GET("/login/qrcode", appServer.getLoginQrcodeHandler)
		api.POST("/login/cookies", appServer.importCookiesHandler)
		api.DELETE("/login/cookies", appServer.deleteCookiesHandler)
		api.POST("/company/scrape", appServer.scrapeCompanyHandler)
		api.POST("/offer/publish", appServer.publishOfferHandler)
		api.POST("/offer/draft/check", appServer.checkDraftHandler)
		api.POST("/admin/shutdown", appServer.shutdownHandler)
	}

	return router
}
