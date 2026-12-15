package humanize

import (
	"context"
	"crypto/rand"
	"math/big"
	"time"
)

// DelayMs waits a pseudo-human randomized duration between minMs and maxMs, honoring context cancellation.
func DelayMs(ctx context.Context, minMs, maxMs int) {
	if maxMs <= minMs {
		maxMs = minMs + 1
	}
	span := big.NewInt(int64(maxMs - minMs))
	offset := int64(0)
	if n, err := rand.Int(rand.Reader, span); err == nil {
		offset = n.Int64()
	}
	t := time.NewTimer(time.Duration(minMs+int(offset)) * time.Millisecond)
	defer t.Stop()
	select {
	case <-t.C:
	case <-ctx.Done():
	}
}
