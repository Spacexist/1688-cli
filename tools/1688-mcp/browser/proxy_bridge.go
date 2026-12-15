package browser

import (
	"bufio"
	"crypto/tls"
	"encoding/base64"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/sirupsen/logrus"
	xproxy "golang.org/x/net/proxy"
)

var (
	proxyBridgeMu sync.Mutex
	proxyBridges  = make(map[string]*localProxyBridge)
)

type localProxyBridge struct {
	listenURL string
	server    *http.Server
	listener  net.Listener
}

func (b *localProxyBridge) Close() error {
	if b.server != nil {
		return b.server.Close()
	}
	if b.listener != nil {
		return b.listener.Close()
	}
	return nil
}

// resolveBrowserProxy converts an upstream proxy URL (including auth or socks5h)
// into an unauthenticated 127.0.0.1 local proxy bridge URL usable by Chromium.
func resolveBrowserProxy(rawProxy string) (string, error) {
	rawProxy = strings.TrimSpace(rawProxy)
	if rawProxy == "" {
		return "", nil
	}

	u, err := url.Parse(rawProxy)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return "", fmt.Errorf("invalid proxy URL %q: must include scheme and host", maskProxyCredentials(rawProxy))
	}

	scheme := strings.ToLower(u.Scheme)
	switch scheme {
	case "http", "https", "socks5", "socks5h":
	default:
		return "", fmt.Errorf("unsupported proxy scheme %q", u.Scheme)
	}

	if u.User == nil && scheme != "socks5h" {
		return rawProxy, nil
	}

	return getOrStartProxyBridge(rawProxy, u)
}

func getOrStartProxyBridge(rawProxy string, upstream *url.URL) (string, error) {
	proxyBridgeMu.Lock()
	defer proxyBridgeMu.Unlock()

	if existing, ok := proxyBridges[rawProxy]; ok {
		return existing.listenURL, nil
	}

	bridge, err := startLocalProxyBridge(upstream)
	if err != nil {
		return "", err
	}
	proxyBridges[rawProxy] = bridge
	logrus.Infof("started local auth proxy bridge %s -> %s", bridge.listenURL, maskProxyCredentials(rawProxy))
	return bridge.listenURL, nil
}

func startLocalProxyBridge(upstream *url.URL) (*localProxyBridge, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, fmt.Errorf("listen local proxy bridge: %w", err)
	}

	handler := newProxyBridgeHandler(upstream)
	srv := &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 30 * time.Second,
	}

	bridge := &localProxyBridge{
		listenURL: "http://" + ln.Addr().String(),
		server:    srv,
		listener:  ln,
	}

	go func() {
		if err := srv.Serve(ln); err != nil && err != http.ErrServerClosed {
			logrus.Warnf("local proxy bridge exited unexpectedly: %v", err)
		}
	}()

	return bridge, nil
}

type proxyBridgeHandler struct {
	upstream   *url.URL
	scheme     string
	authHeader string
	socksAuth  *xproxy.Auth
	transport  *http.Transport
}

func newProxyBridgeHandler(upstream *url.URL) *proxyBridgeHandler {
	scheme := strings.ToLower(upstream.Scheme)
	h := &proxyBridgeHandler{
		upstream: upstream,
		scheme:   scheme,
	}

	if upstream.User != nil {
		user := upstream.User.Username()
		pass, _ := upstream.User.Password()
		if scheme == "http" || scheme == "https" {
			token := base64.StdEncoding.EncodeToString([]byte(user + ":" + pass))
			h.authHeader = "Basic " + token
		} else {
			h.socksAuth = &xproxy.Auth{User: user, Password: pass}
		}
	}

	if scheme == "socks5" || scheme == "socks5h" {
		dialer, err := xproxy.SOCKS5("tcp", upstream.Host, h.socksAuth, &net.Dialer{Timeout: 20 * time.Second})
		if err == nil {
			h.transport = &http.Transport{
				Dial:                  dialer.Dial,
				TLSHandshakeTimeout:   20 * time.Second,
				ResponseHeaderTimeout: 60 * time.Second,
			}
		}
	} else {
		h.transport = &http.Transport{
			Proxy:                 http.ProxyURL(upstream),
			TLSHandshakeTimeout:   20 * time.Second,
			ResponseHeaderTimeout: 60 * time.Second,
		}
	}

	return h
}

func (h *proxyBridgeHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodConnect {
		h.handleConnect(w, r)
		return
	}
	h.handleHTTP(w, r)
}

func (h *proxyBridgeHandler) dialUpstreamTunnel(targetAddr string) (io.ReadWriteCloser, io.Reader, error) {
	if h.scheme == "socks5" || h.scheme == "socks5h" {
		dialer, err := xproxy.SOCKS5("tcp", h.upstream.Host, h.socksAuth, &net.Dialer{Timeout: 20 * time.Second})
		if err != nil {
			return nil, nil, err
		}
		conn, err := dialer.Dial("tcp", targetAddr)
		if err != nil {
			return nil, nil, err
		}
		return conn, conn, nil
	}

	var upConn net.Conn
	var err error
	dialer := &net.Dialer{Timeout: 20 * time.Second}
	if h.scheme == "https" {
		upConn, err = tls.DialWithDialer(dialer, "tcp", h.upstream.Host, &tls.Config{
			ServerName: h.upstream.Hostname(),
			MinVersion: tls.VersionTLS12,
		})
	} else {
		upConn, err = dialer.Dial("tcp", h.upstream.Host)
	}
	if err != nil {
		return nil, nil, err
	}

	reqLine := fmt.Sprintf("CONNECT %s HTTP/1.1\r\nHost: %s\r\n", targetAddr, targetAddr)
	if h.authHeader != "" {
		reqLine += fmt.Sprintf("Proxy-Authorization: %s\r\n", h.authHeader)
	}
	reqLine += "Proxy-Connection: Keep-Alive\r\n\r\n"

	if _, err := io.WriteString(upConn, reqLine); err != nil {
		upConn.Close()
		return nil, nil, err
	}

	br := bufio.NewReader(upConn)
	dummyReq := &http.Request{Method: http.MethodConnect}
	resp, err := http.ReadResponse(br, dummyReq)
	if err != nil {
		upConn.Close()
		return nil, nil, err
	}
	resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		upConn.Close()
		return nil, nil, fmt.Errorf("upstream proxy CONNECT rejected with status %s", resp.Status)
	}

	return upConn, io.MultiReader(br, upConn), nil
}

func (h *proxyBridgeHandler) handleConnect(w http.ResponseWriter, r *http.Request) {
	upConn, upReader, err := h.dialUpstreamTunnel(r.Host)
	if err != nil {
		http.Error(w, "upstream proxy connect failed: "+err.Error(), http.StatusBadGateway)
		return
	}

	hj, ok := w.(http.Hijacker)
	if !ok {
		upConn.Close()
		http.Error(w, "hijacking not supported", http.StatusInternalServerError)
		return
	}

	clientConn, clientBuf, err := hj.Hijack()
	if err != nil {
		upConn.Close()
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}

	if _, err := io.WriteString(clientConn, "HTTP/1.1 200 Connection Established\r\n\r\n"); err != nil {
		clientConn.Close()
		upConn.Close()
		return
	}

	var clientReader io.Reader = clientConn
	if clientBuf != nil && clientBuf.Reader.Buffered() > 0 {
		clientReader = io.MultiReader(clientBuf.Reader, clientConn)
	}

	go func() {
		defer clientConn.Close()
		defer upConn.Close()
		_, _ = io.Copy(upConn, clientReader)
	}()

	go func() {
		defer clientConn.Close()
		defer upConn.Close()
		_, _ = io.Copy(clientConn, upReader)
	}()
}

func (h *proxyBridgeHandler) handleHTTP(w http.ResponseWriter, r *http.Request) {
	if h.transport == nil {
		http.Error(w, "proxy transport unavailable", http.StatusBadGateway)
		return
	}
	outReq := r.Clone(r.Context())
	outReq.RequestURI = ""
	outReq.Header.Del("Proxy-Connection")
	outReq.Header.Del("Proxy-Authorization")

	resp, err := h.transport.RoundTrip(outReq)
	if err != nil {
		http.Error(w, "upstream proxy request failed: "+err.Error(), http.StatusBadGateway)
		return
	}
	defer resp.Body.Close()

	for k, vals := range resp.Header {
		for _, v := range vals {
			w.Header().Add(k, v)
		}
	}
	w.WriteHeader(resp.StatusCode)
	_, _ = io.Copy(w, resp.Body)
}
