package main

import (
	"errors"
	"net/http"
	"os"

	"github.com/gin-gonic/gin"
	"github.com/sirupsen/logrus"
	"starspace/ali1688-mcp/cookies"
	alierr "starspace/ali1688-mcp/errors"
)

func respondServiceError(c *gin.Context, defaultCode, defaultMsg string, err error) {
	switch {
	case errors.Is(err, alierr.ErrVerificationRequired):
		respondError(c, http.StatusTooManyRequests, "VERIFICATION_REQUIRED",
			"1688 触发滑块/安全核验，已暂停操作，请在浏览器人工完成后重试", err.Error())
	case errors.Is(err, alierr.ErrLoginRequired):
		respondError(c, http.StatusUnauthorized, "LOGIN_REQUIRED",
			"1688 登录态已失效，请重新扫码登录", err.Error())
	case errors.Is(err, alierr.ErrInvalidTargetURL):
		respondError(c, http.StatusBadRequest, "INVALID_TARGET_URL",
			"请输入合法的 https://*.1688.com 店铺或公司主页 URL", err.Error())
	default:
		respondError(c, http.StatusInternalServerError, defaultCode, defaultMsg, err.Error())
	}
}

func respondError(c *gin.Context, statusCode int, code, message string, details any) {
	if statusCode < http.StatusInternalServerError {
		logrus.Warnf("%s %s %d (%s)", c.Request.Method, c.Request.URL.Path, statusCode, code)
	} else {
		logrus.Errorf("%s %s %d (%s)", c.Request.Method, c.Request.URL.Path, statusCode, code)
	}
	c.JSON(statusCode, ErrorResponse{
		Error:   message,
		Code:    code,
		Details: details,
	})
}

func respondSuccess(c *gin.Context, data any, message string) {
	logrus.Infof("%s %s %d", c.Request.Method, c.Request.URL.Path, http.StatusOK)
	c.JSON(http.StatusOK, SuccessResponse{
		Success: true,
		Data:    data,
		Message: message,
	})
}

func healthHandler(c *gin.Context) {
	respondSuccess(c, map[string]any{
		"status":        "healthy",
		"service":       "1688-mcp",
		"cdp_id":        os.Getenv("STARSPACE_CDP_ID"),
		"offer_publish": true,
		"draft_check":   true,
	}, "服务正常")
}

func (s *AppServer) checkLoginStatusHandler(c *gin.Context) {
	status, err := s.aliService.CheckLoginStatus(c.Request.Context())
	if err != nil {
		respondServiceError(c, "STATUS_CHECK_FAILED", "检查 1688 登录状态失败", err)
		return
	}
	respondSuccess(c, status, "检查登录状态成功")
}

func (s *AppServer) getLoginQrcodeHandler(c *gin.Context) {
	res, err := s.aliService.GetLoginQrcode(c.Request.Context())
	if err != nil {
		respondServiceError(c, "QRCODE_FAILED", "获取 1688 登录二维码失败", err)
		return
	}
	respondSuccess(c, res, "获取登录二维码成功")
}

func (s *AppServer) deleteCookiesHandler(c *gin.Context) {
	if err := s.aliService.DeleteCookies(c.Request.Context()); err != nil {
		respondError(c, http.StatusInternalServerError, "DELETE_COOKIES_FAILED", "删除 cookies 失败", err.Error())
		return
	}
	respondSuccess(c, map[string]any{
		"cookie_path": cookies.GetCookiesFilePath(),
	}, "cookies 已清理")
}

func (s *AppServer) importCookiesHandler(c *gin.Context) {
	var req ImportCookiesAPIRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		respondError(c, http.StatusBadRequest, "INVALID_REQUEST", "请提供有效的 cookies 参数", err.Error())
		return
	}
	verify := true
	if req.Verify != nil {
		verify = *req.Verify
	}
	res, err := s.aliService.ImportCookies(c.Request.Context(), req.Cookies, verify)
	if err != nil {
		respondError(c, http.StatusBadRequest, "IMPORT_COOKIES_FAILED", err.Error(), nil)
		return
	}
	respondSuccess(c, res, "Cookie 导入处理完成")
}

func (s *AppServer) scrapeCompanyHandler(c *gin.Context) {
	var req CompanyScrapeAPIRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		respondError(c, http.StatusBadRequest, "INVALID_REQUEST", "请求参数错误", err.Error())
		return
	}
	res, err := s.aliService.ScrapeCompany(c.Request.Context(), &req)
	if err != nil {
		respondServiceError(c, "COMPANY_SCRAPE_FAILED", "采集 1688 公司页面失败", err)
		return
	}
	respondSuccess(c, res, "采集公司页面成功")
}

func (s *AppServer) shutdownHandler(c *gin.Context) {
	respondSuccess(c, map[string]any{"shutting_down": true}, "正在优雅关闭 1688-mcp")
	go s.RequestShutdown()
}
