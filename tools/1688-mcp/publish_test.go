package main

import (
	"bytes"
	"crypto/sha256"
	"fmt"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
	"starspace/ali1688-mcp/browser"
)

func TestPublishRouteRequiresAuthenticationAndConfirmation(t *testing.T) {
	srv := NewAppServer(NewAli1688Service(), "test-key")
	defer srv.aliService.Close()
	router := setupRoutes(srv)
	for _, tc := range []struct {
		key    string
		status int
	}{{"", 401}, {"Bearer test-key", 400}} {
		body := strings.NewReader(`{"task_id":"pt1","mode":"live","cat_id":"123","product":{"title":"商品","sku":[{"sku_price":"10.00","sku_stock":20}],"gallery_image_urls":["main"]}}`)
		r := httptest.NewRequest(http.MethodPost, "/api/v1/offer/publish", body)
		r.Header.Set("Authorization", tc.key)
		r.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		router.ServeHTTP(w, r)
		require.Equal(t, tc.status, w.Code)
	}
}
func TestLiveRequiresOriginalDraftAndBoundShop(t *testing.T) {
	t.Setenv("STARSPACE_CDP_ID", "cdp-2")
	const body = `{"task_id":"task-1","mode":"live","confirm":true,"shop_id":2,"expected_username":"sample","draft_id":"456",
		"cat_id":"123","cargo_number":"A","product":{"title":"商品","unit":"只","min_order":1,
		"sku":[{"sku_price":"10.00","sku_stock":20}],"gallery_image_urls":["main"]}}`
	const route = "/api/v1/offer/publish"
	in, err := readPublishRequest(httptest.NewRequest(http.MethodPost, route, strings.NewReader(body)))
	require.NoError(t, err)
	require.True(t, matchesShopRoute(in.ShopID))
	service := NewAli1688Service()
	defer service.Close()
	opened := false
	service.pool.factory = func() browser.Instance { opened = true; return nil }
	handler := setupRoutes(NewAppServer(service, "sample"))
	for _, item := range [][2]string{
		{"456", ""}, {"456", "not-a-draft"}, {"true", "false"}, {"sample", ""},
		{"\"shop_id\":2", "\"shop_id\":1"}, {"\"shop_id\":2", "\"shop_id\":0"},
	} {
		payload := strings.Replace(body, item[0], item[1], 1)
		req := httptest.NewRequest(http.MethodPost, route, strings.NewReader(payload))
		req.Header.Set("Authorization", "Bearer sample")
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		require.Equal(t, http.StatusBadRequest, w.Code)
	}
	require.False(t, opened)
}

func TestPublishMultipartIntegrity(t *testing.T) {
	b := []byte("in-memory fixture")
	digest := fmt.Sprintf("%x", sha256.Sum256(b))
	for _, id := range []string{digest, strings.Repeat("0", 64)} {
		var body bytes.Buffer
		w := multipart.NewWriter(&body)
		require.NoError(t, w.WriteField("payload", `{"task_id":"pt1","mode":"draft","cat_id":"123","product":{"title":"商品","sku":[{"sku_price":"19.90","sku_stock":0}]}}`))
		part, err := w.CreateFormFile(id, id)
		require.NoError(t, err)
		_, err = part.Write(b)
		require.NoError(t, err)
		require.NoError(t, w.Close())
		r := httptest.NewRequest(http.MethodPost, "/api/v1/offer/publish", &body)
		r.Header.Set("Content-Type", w.FormDataContentType())
		in, err := readPublishRequest(r)
		if id != digest {
			require.Error(t, err)
			continue
		}
		require.NoError(t, err)
		require.Equal(t, b, in.Assets[digest])
		require.Equal(t, "19.90", in.Product.SKU[0].Price.String())
	}
}
