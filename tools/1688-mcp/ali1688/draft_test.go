package ali1688

import (
	"context"
	"crypto/sha256"
	"fmt"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestDraftOriginalEvidence(t *testing.T) {
	data := []byte("\x89PNG\r\n\x1a\nfixture")
	hash := fmt.Sprintf("%x", sha256.Sum256(data))
	wrong := strings.Repeat("b", 64)
	var result DraftCheck
	var calls []string
	result.checkOriginals(context.Background(), []draftOriginal{
		{"gallery_image_urls[0]", hash, "original"},
		{"sku_image_urls[0]", hash, "original"},
		{"detail_image_urls[0]", wrong, "original"},
		{"detail_image_urls[1]", hash, "expired"},
	}, func(_ context.Context, src string) ([]byte, error) {
		calls = append(calls, src)
		if src == "expired" {
			return []byte("<html>login</html>"), nil
		}
		return data, nil
	})
	require.Equal(t, []string{"original", "expired"}, calls)
	require.Equal(t, []DraftDifference{{"detail_image_urls[0]", wrong, hash}}, result.Differences)
	require.Equal(t, []string{"detail_image_urls[1]"}, result.Missing)

	// Invalid hosts are rejected before any DNS lookup or network access.
	result.checkOriginals(context.Background(), []draftOriginal{
		{"sku_image_urls[1]", hash, "https://example.invalid/candidate.png"},
	}, readOfferImage)
	require.Contains(t, result.Missing, "sku_image_urls[1]")
}
