package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/go-rod/rod"
	"starspace/ali1688-mcp/ali1688"
	alierr "starspace/ali1688-mcp/errors"
)

var partName = regexp.MustCompile("^[0-9a-f]{64}$")

// MultipartReader avoids ParseMultipartForm's temporary files. Only one manifest
// and hash-addressed, size-bounded binary image parts are accepted.
func readPublishRequest(r *http.Request) (ali1688.OfferRequest, error) {
	var in ali1688.OfferRequest
	var manifest []byte
	var err error
	assets := make(map[string][]byte)
	const manifestLimit = 2 << 20
	if strings.HasPrefix(r.Header.Get("Content-Type"), "multipart/form-data") {
		reader, e := r.MultipartReader()
		if e != nil {
			return in, e
		}
		for {
			part, e := reader.NextPart()
			if errors.Is(e, io.EOF) {
				break
			}
			if e != nil {
				return in, e
			}
			key := part.FormName()
			if key == "payload" && manifest == nil {
				manifest, err = io.ReadAll(io.LimitReader(part, manifestLimit+1))
				if err != nil || len(manifest) > manifestLimit {
					return in, errors.New("invalid manifest")
				}
				continue
			}
			if !partName.MatchString(key) || assets[key] != nil || len(assets) >= 300 {
				return in, errors.New("invalid image part")
			}
			raw, e := io.ReadAll(io.LimitReader(part, ali1688.ImageLimit+1))
			digest := sha256.Sum256(raw)
			if e != nil || len(raw) > ali1688.ImageLimit || hex.EncodeToString(digest[:]) != key {
				return in, errors.New("invalid image digest or length")
			}
			assets[key] = raw
		}
	} else {
		manifest, err = io.ReadAll(io.LimitReader(r.Body, manifestLimit+1))
		if err != nil || len(manifest) > manifestLimit {
			return in, errors.New("invalid manifest")
		}
	}
	if err = json.Unmarshal(manifest, &in); err != nil {
		return in, err
	}
	in.Assets = assets
	return in, in.Validate()
}

func (s *AppServer) publishOfferHandler(c *gin.Context) {
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 51<<20)
	req, err := readPublishRequest(c.Request)
	if err != nil || !matchesShopRoute(req.ShopID) {
		respondError(c, http.StatusBadRequest, "PUBLISH_INVALID", "请检查类目、标题、图片、SKU 和发布确认", nil)
		return
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), 155*time.Second)
	defer cancel()
	var receipt ali1688.OfferReceipt
	err = s.aliService.withPage(ctx, func(p *rod.Page) error {
		var e error
		receipt, e = ali1688.PublishOffer(ctx, p, req)
		return e
	})
	switch {
	case errors.Is(err, ali1688.ErrNoReceipt):
		respondError(c, http.StatusConflict, "PUBLISH_UNCONFIRMED", "已尝试提交，未取得明确回执，请核对店铺后台", nil)
	case errors.Is(err, alierr.ErrVerificationRequired), errors.Is(err, alierr.ErrLoginRequired):
		respondServiceError(c, "PUBLISH_AUTH", "请检查店铺登录状态", err)
	case err != nil:
		var invalid *ali1688.FormError
		if errors.As(err, &invalid) {
			respondError(c, http.StatusUnprocessableEntity, "PUBLISH_FORM_INVALID", fmt.Sprintf("未提交，%s", invalid.Message), nil)
			return
		}
		respondError(c, http.StatusBadGateway, "PUBLISH_UNCONFIRMED", "浏览器连接异常，请核对店铺后台", nil)
	default:
		respondSuccess(c, receipt, "已收到店铺回执")
	}
}
