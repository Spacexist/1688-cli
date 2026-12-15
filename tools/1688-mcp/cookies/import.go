package cookies

import (
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/go-rod/rod/lib/proto"
)

type rawImportedCookie struct {
	Name           string  `json:"name"`
	Value          string  `json:"value"`
	Domain         string  `json:"domain"`
	Path           string  `json:"path"`
	Secure         bool    `json:"secure"`
	HTTPOnly       bool    `json:"httpOnly"`
	HTTPOnlySnake  bool    `json:"http_only"`
	SameSite       string  `json:"sameSite"`
	Expires        float64 `json:"expires"`
	ExpirationDate float64 `json:"expirationDate"`
}

func normalizeSameSite(raw string) proto.NetworkCookieSameSite {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "strict":
		return proto.NetworkCookieSameSiteStrict
	case "lax":
		return proto.NetworkCookieSameSiteLax
	case "none", "no_restriction":
		return proto.NetworkCookieSameSiteNone
	default:
		return ""
	}
}

func toNetworkCookie(rc rawImportedCookie, defaultExpires proto.TimeSinceEpoch) (*proto.NetworkCookie, bool) {
	name := strings.TrimSpace(rc.Name)
	if name == "" {
		return nil, false
	}
	domain := strings.TrimSpace(rc.Domain)
	if domain == "" {
		domain = ".1688.com"
	}
	path := strings.TrimSpace(rc.Path)
	if path == "" {
		path = "/"
	}
	exp := defaultExpires
	if rc.ExpirationDate > 0 {
		exp = proto.TimeSinceEpoch(rc.ExpirationDate)
	} else if rc.Expires > 0 {
		exp = proto.TimeSinceEpoch(rc.Expires)
	}
	return &proto.NetworkCookie{
		Name:     name,
		Value:    rc.Value,
		Domain:   domain,
		Path:     path,
		Secure:   rc.Secure,
		HTTPOnly: rc.HTTPOnly || rc.HTTPOnlySnake,
		SameSite: normalizeSameSite(rc.SameSite),
		Expires:  exp,
	}, true
}

// ParseCookieInput parses either JSON cookie exports (array / sessionFile / {cookies: [...]})
// or raw HTTP "Cookie:" header strings into Chromium NetworkCookie structs for .1688.com.
func ParseCookieInput(raw any) ([]*proto.NetworkCookie, error) {
	defaultExpires := proto.TimeSinceEpoch(time.Now().Add(30 * 24 * time.Hour).Unix())

	if raw == nil {
		return nil, fmt.Errorf("未提供有效的 Cookie 内容")
	}

	var text string
	switch v := raw.(type) {
	case string:
		text = strings.TrimSpace(v)
	default:
		b, err := json.Marshal(v)
		if err != nil {
			return nil, fmt.Errorf("解析 Cookie 结构失败: %w", err)
		}
		text = strings.TrimSpace(string(b))
	}

	if text == "" {
		return nil, fmt.Errorf("未提供有效的 Cookie 内容")
	}

	if strings.HasPrefix(text, "[") || strings.HasPrefix(text, "{") {
		var list []rawImportedCookie
		if strings.HasPrefix(text, "{") {
			var wrapper struct {
				Cookies []rawImportedCookie `json:"cookies"`
			}
			if err := json.Unmarshal([]byte(text), &wrapper); err != nil {
				return nil, fmt.Errorf("解析 Cookie JSON 失败: %w", err)
			}
			list = wrapper.Cookies
		} else {
			if err := json.Unmarshal([]byte(text), &list); err != nil {
				return nil, fmt.Errorf("解析 Cookie JSON 数组失败: %w", err)
			}
		}

		out := make([]*proto.NetworkCookie, 0, len(list))
		for _, item := range list {
			if ck, ok := toNetworkCookie(item, defaultExpires); ok {
				out = append(out, ck)
			}
		}
		if len(out) == 0 {
			return nil, fmt.Errorf("Cookie JSON 中不包含有效键值")
		}
		return out, nil
	}

	// Raw HTTP Cookie header or semicolon-separated key=value pairs.
	clean := strings.ReplaceAll(text, "\r", " ")
	clean = strings.ReplaceAll(clean, "\n", "; ")
	if len(clean) >= 7 && strings.EqualFold(clean[:7], "cookie:") {
		clean = strings.TrimSpace(clean[7:])
	}
	clean = strings.Trim(clean, "\"'")

	parts := strings.Split(clean, ";")
	out := make([]*proto.NetworkCookie, 0, len(parts))
	seen := make(map[string]int)
	for _, part := range parts {
		kv := strings.TrimSpace(part)
		if kv == "" {
			continue
		}
		eq := strings.IndexByte(kv, '=')
		if eq <= 0 {
			continue
		}
		name := strings.TrimSpace(kv[:eq])
		val := strings.TrimSpace(kv[eq+1:])
		if name == "" {
			continue
		}
		ck := &proto.NetworkCookie{
			Name:    name,
			Value:   val,
			Domain:  ".1688.com",
			Path:    "/",
			Secure:  true,
			Expires: defaultExpires,
		}
		if idx, exists := seen[name]; exists {
			out[idx] = ck
		} else {
			seen[name] = len(out)
			out = append(out, ck)
		}
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("未能从 Cookie 字符串中解析出有效的 name=value 对")
	}
	return out, nil
}
