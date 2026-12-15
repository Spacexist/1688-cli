package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"strconv"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/go-rod/rod"
	"starspace/ali1688-mcp/ali1688"
	alierr "starspace/ali1688-mcp/errors"
)

// Legacy publish calls have no shop ID. The new read-only check requires one.
func matchesShopRoute(id int64) bool {
	route := os.Getenv("STARSPACE_CDP_ID")
	return id == 0 || route == "" || route == "cdp-"+strconv.FormatInt(id, 10)
}

func (s *AppServer) checkDraftHandler(c *gin.Context) {
	var req ali1688.OfferRequest
	raw, err := io.ReadAll(http.MaxBytesReader(c.Writer, c.Request.Body, 2<<20))
	if err != nil || json.Unmarshal(raw, &req) != nil || req.ValidateDraftCheck() != nil || !matchesShopRoute(req.ShopID) {
		respondError(c, http.StatusBadRequest, "DRAFT_CHECK_INVALID", "请核对店铺、账号、货号、商品与草稿号", nil)
		return
	}

	ctx, cancel := context.WithTimeout(c.Request.Context(), 75*time.Second)
	defer cancel()
	var result *ali1688.DraftCheck
	err = s.aliService.withPage(ctx, func(p *rod.Page) error {
		var e error
		result, e = ali1688.CheckDraft(ctx, p, req)
		return e
	})
	switch {
	case errors.Is(err, alierr.ErrVerificationRequired):
		respondServiceError(c, "DRAFT_CHECK_AUTH", "", alierr.ErrVerificationRequired)
	case errors.Is(err, alierr.ErrLoginRequired):
		respondServiceError(c, "DRAFT_CHECK_AUTH", "", alierr.ErrLoginRequired)
	case err != nil:
		message := "草稿回查未完成，请核对店铺后台"
		var failure *ali1688.FormError
		if errors.As(err, &failure) {
			message = failure.Message
		}
		respondError(c, http.StatusUnprocessableEntity, "DRAFT_CHECK_INCOMPLETE", message, nil)
	default:
		respondSuccess(c, result, "草稿查询完成")
	}
}
