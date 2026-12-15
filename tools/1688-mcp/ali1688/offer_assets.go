package ali1688

import (
	"context"
	"encoding/base64"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"
)

const ImageLimit = 12 << 20

var localRef = regexp.MustCompile("^/api/v1/cache/image/[0-9]+/ephemeral/(input|result)-([a-f0-9]{64})([?].*)?$")

// Only the shop process reads public Alibaba media. Resolve the approved host
// once, connect to that address and let TLS verify the original host name.
func readOfferImage(ctx context.Context, src string) ([]byte, error) {
	u, err := url.Parse(src)
	if err != nil || u.Scheme != "https" || u.User != nil || u.Port() != "" {
		return nil, errors.New("invalid image URL")
	}
	host := strings.ToLower(u.Hostname())
	if !strings.HasSuffix(host, ".alicdn.com") && !strings.HasSuffix(host, ".aliimg.com") {
		return nil, errors.New("unsupported image host")
	}
	addresses, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
	if err != nil || len(addresses) == 0 {
		return nil, errors.New("image host unavailable")
	}
	ip := addresses[0].Unmap()
	if !ip.IsGlobalUnicast() || ip.IsPrivate() || ip.IsLoopback() || ip.IsLinkLocalUnicast() {
		return nil, errors.New("non-public address")
	}
	tr := &http.Transport{DisableKeepAlives: true, DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, network, net.JoinHostPort(ip.String(), "443"))
	}}
	client := http.Client{Timeout: 12 * time.Second, Transport: tr, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	req, err := http.NewRequestWithContext(ctx, "GET", src, nil)
	if err != nil {
		return nil, err
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return nil, errors.New("image unavailable")
	}
	return io.ReadAll(io.LimitReader(resp.Body, ImageLimit+1))
}

type browserImage struct {
	Mime string
	Data string
}

// Image bytes stay in memory for this invocation only. File inputs receive
// browser File objects rather than disk paths or reusable download endpoints.
func (in OfferRequest) images(ctx context.Context) (map[string]browserImage, error) {
	refs := append([]string{}, in.Product.Gallery...)
	refs = append(refs, in.Product.Details...)
	for _, s := range in.Product.SKU {
		if s.Image != "" {
			refs = append(refs, s.Image)
		}
		refs = append(refs, s.Images...)
	}
	out := map[string]browserImage{}
	total := 0
	for _, src := range refs {
		if _, ok := out[src]; ok {
			continue
		}
		var b []byte
		var err error
		if m := localRef.FindStringSubmatch(src); m != nil {
			b = in.Assets[m[2]]
		} else {
			b, err = readOfferImage(ctx, src)
		}
		total += len(b)
		if err != nil || len(b) == 0 || len(b) > ImageLimit || total > 48<<20 {
			return nil, &FormError{"图片缺失、来源不受支持或超出大小限制，请重新上传原图"}
		}
		mime := http.DetectContentType(b)
		switch mime {
		case "image/jpeg", "image/png", "image/webp", "image/gif":
		default:
			return nil, &FormError{"不支持该图片格式"}
		}
		out[src] = browserImage{mime, base64.StdEncoding.EncodeToString(b)}
	}
	return out, nil
}
