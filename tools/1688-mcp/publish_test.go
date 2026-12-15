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
