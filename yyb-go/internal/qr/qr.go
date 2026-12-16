package qr

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"yyb_go/internal/protocol"
)

const (
	oauthURL             = "https://open.weixin.qq.com/connect/qrconnect"
	callbackURL          = "https://yybadaccess.3g.qq.com/pc_yyb/pcyyb_oauth"
	loginBufferCookieURL = "https://yybadaccess.3g.qq.com/pc_yyb_auth/pcyyb_get_wx_login_buffer_auth"
	backupYYBHost        = "yybadaccess.sparta.html5.qq.com"
	qrBase               = "https://open.weixin.qq.com/connect/qrcode/"
	longPollBase         = "https://long.open.weixin.qq.com/connect/l/qrconnect"
	maxOAuthResponseBody = 128 * 1024
)

var (
	uuidRE  = regexp.MustCompile(`/connect/qrcode/([^"'>\s]+)`)
	errRE   = regexp.MustCompile(`wx_errcode\s*=\s*["']?(\d+)`)
	codeRE  = regexp.MustCompile(`wx_code\s*=\s*(?:'([^']*)'|"([^"]*)")`)
	titleRE = regexp.MustCompile(`(?is)<title[^>]*>(.*?)</title>`)
	tagsRE  = regexp.MustCompile(`(?s)<[^>]+>`)
	spaceRE = regexp.MustCompile(`\s+`)
)

type Session struct {
	ID             string
	OAuthState     string
	WXUUID         string
	QRCodeURL      string
	CreatedAt      time.Time
	HTTPClient     *http.Client
	Jar            http.CookieJar
	AuthorizeCode  string
	Credentials    *protocol.LoginBufferCredentials
	LoginBuffer    string
	TCPProxy       string
	ProxyMode      string
	ProxyProfileID *int64
	LoginBuffers   *protocol.LoginBufferClient
	Status         string
	Error          string
	OwnerUserID    int64
	OwnerRole      string
	mu             sync.Mutex
}

func (s *Session) Age() time.Duration { return time.Since(s.CreatedAt) }

type ImageResult struct {
	Session    *Session
	ImageBytes []byte
}

type PollResult struct {
	Status  string `json:"status"`
	ErrCode *int   `json:"errcode,omitempty"`
	Code    string `json:"-"`
	Message string `json:"-"`
}

type Client struct {
	timeout      time.Duration
	loginBuffers *protocol.LoginBufferClient
}

func NewClient(timeout time.Duration) *Client {
	return &Client{
		timeout:      timeout,
		loginBuffers: protocol.NewLoginBufferClient(timeout),
	}
}

func (c *Client) LoginBuffers() *protocol.LoginBufferClient { return c.loginBuffers }

func (c *Client) GetQRCodeImage(ctx context.Context) (ImageResult, error) {
	return c.GetQRCodeImageWithProxy(ctx, "", "", nil)
}

func (c *Client) GetQRCodeImageWithProxy(ctx context.Context, proxyMode, tcpProxy string, profileID *int64) (ImageResult, error) {
	return c.GetQRCodeImageWithProxyAndDevice(ctx, proxyMode, tcpProxy, profileID, "", "")
}

func (c *Client) GetQRCodeImageWithProxyAndDevice(ctx context.Context, proxyMode, tcpProxy string, profileID *int64, boundGUID, boundQIMEI36 string) (ImageResult, error) {
	sess, err := c.CreateSessionWithProxyAndDevice(ctx, proxyMode, tcpProxy, profileID, boundGUID, boundQIMEI36)
	if err != nil {
		return ImageResult{}, err
	}
	data, err := c.FetchQRCodeImage(ctx, sess)
	if err != nil {
		return ImageResult{}, err
	}
	return ImageResult{Session: sess, ImageBytes: data}, nil
}

func (c *Client) CreateSession(ctx context.Context) (*Session, error) {
	return c.CreateSessionWithProxy(ctx, "", "", nil)
}

func (c *Client) CreateSessionWithProxy(ctx context.Context, proxyMode, tcpProxy string, profileID *int64) (*Session, error) {
	return c.CreateSessionWithProxyAndDevice(ctx, proxyMode, tcpProxy, profileID, "", "")
}

func (c *Client) CreateSessionWithProxyAndDevice(ctx context.Context, proxyMode, tcpProxy string, profileID *int64, boundGUID, boundQIMEI36 string) (*Session, error) {
	jar, err := cookiejar.New(nil)
	if err != nil {
		return nil, err
	}
	hc, err := protocol.NewHTTPClient(c.timeout, tcpProxy)
	if err != nil {
		return nil, err
	}
	hc.Jar = jar
	loginBuffers, err := protocol.NewLoginBufferClientWithProxy(c.timeout, tcpProxy)
	if err != nil {
		return nil, err
	}
	deviceGUID, qimei36, err := resolveAppstoreDevice(ctx, boundGUID, boundQIMEI36, tcpProxy)
	if err != nil {
		return nil, err
	}
	callback, err := url.Parse(callbackURL)
	if err != nil {
		return nil, fmt.Errorf("invalid OAuth callback URL")
	}
	jar.SetCookies(callback, []*http.Cookie{
		{Name: "guid", Value: deviceGUID, Path: "/", Secure: true},
		{Name: "qimei36", Value: qimei36, Path: "/", Secure: true},
	})
	oauthRequestURL, err := buildOAuthURL(deviceGUID)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, oauthRequestURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", yybUserAgent)
	resp, err := hc.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	m := uuidRE.FindStringSubmatch(string(body))
	if len(m) < 2 {
		return nil, fmt.Errorf("failed to parse WeChat QR uuid")
	}
	id, err := randomHex(16)
	if err != nil {
		return nil, err
	}
	wxuuid := m[1]
	return &Session{
		ID:             id,
		OAuthState:     deviceGUID,
		WXUUID:         wxuuid,
		QRCodeURL:      qrBase + wxuuid,
		CreatedAt:      time.Now(),
		HTTPClient:     hc,
		Jar:            jar,
		TCPProxy:       tcpProxy,
		ProxyMode:      proxyMode,
		ProxyProfileID: profileID,
		LoginBuffers:   loginBuffers,
		Status:         "pending",
	}, nil
}

func (c *Client) FetchQRCodeImage(ctx context.Context, sess *Session) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, sess.QRCodeURL, nil)
	if err != nil {
		return nil, err
	}
	resp, err := sess.HTTPClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("QR image HTTP %d", resp.StatusCode)
	}
	return io.ReadAll(resp.Body)
}

func (c *Client) PollQRCode(ctx context.Context, sess *Session) (PollResult, error) {
	sess.mu.Lock()
	defer sess.mu.Unlock()
	if sess.LoginBuffer != "" {
		return PollResult{Status: "confirmed"}, nil
	}
	if sess.AuthorizeCode != "" {
		code := 405
		return PollResult{Status: "authorized", ErrCode: &code, Code: sess.AuthorizeCode}, nil
	}
	u := longPollBase + "?" + url.Values{
		"uuid": {sess.WXUUID},
		"_":    {strconv.FormatInt(time.Now().UnixMilli(), 10)},
	}.Encode()
	if sess.Status == "scanned" {
		u += "&last=404"
	}
	reqCtx, cancel := context.WithTimeout(ctx, 35*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, u, nil)
	if err != nil {
		return PollResult{}, err
	}
	req.Header.Set("User-Agent", "Mozilla/5.0")
	resp, err := sess.HTTPClient.Do(req)
	if err != nil {
		var timeoutErr net.Error
		if ctx.Err() == nil && (errors.Is(err, context.DeadlineExceeded) || (errors.As(err, &timeoutErr) && timeoutErr.Timeout())) {
			// A long-poll timeout means no new event, not an expired QR session.
			status := "pending"
			if sess.Status == "scanned" {
				status = "scanned"
			}
			return PollResult{Status: status}, nil
		}
		return PollResult{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return PollResult{}, fmt.Errorf("WeChat QR poll HTTP %d", resp.StatusCode)
	}
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return PollResult{}, fmt.Errorf("read WeChat QR poll: %w", err)
	}
	text := string(body)
	errcode, code := parsePoll(text)
	switch status := classifyPoll(errcode, code); status {
	case "pending":
		if sess.Status == "scanned" {
			return PollResult{Status: "scanned", ErrCode: errcode}, nil
		}
		sess.Status = "pending"
		return PollResult{Status: "pending", ErrCode: errcode, Code: code}, nil
	case "scanned":
		sess.Status = "scanned"
		return PollResult{Status: "scanned", ErrCode: errcode, Code: code}, nil
	case "cancelled":
		sess.Status = "cancelled"
		return PollResult{Status: "cancelled", ErrCode: errcode, Code: code}, nil
	case "expired":
		sess.Status = "expired"
		return PollResult{Status: "expired", ErrCode: errcode, Code: code}, nil
	case "authorized":
		sess.AuthorizeCode = code
		sess.Status = "authorized"
		return PollResult{Status: "authorized", ErrCode: errcode, Code: code}, nil
	default:
		// Preserve the last known scan state across an unrecognized response.
		if len(text) > 200 {
			text = text[:200]
		}
		sess.Error = text
		return PollResult{Status: "unknown", ErrCode: errcode, Code: code, Message: text}, nil
	}
}

func (c *Client) GetLoginBuffer(ctx context.Context, sess *Session) (protocol.LoginBufferResult, error) {
	sess.mu.Lock()
	defer sess.mu.Unlock()
	if sess.LoginBuffer != "" && sess.Credentials != nil {
		return protocol.LoginBufferResult{LoginBuffer: sess.LoginBuffer, Credentials: *sess.Credentials}, nil
	}
	if sess.AuthorizeCode == "" {
		return protocol.LoginBufferResult{}, fmt.Errorf("QR session is not authorized yet")
	}
	cb, err := buildOAuthCallbackURL(sess.AuthorizeCode, sess.OAuthState)
	if err != nil {
		return protocol.LoginBufferResult{}, err
	}
	creds, err := fetchOAuthCredentials(ctx, sess.HTTPClient, sess.Jar, cb)
	if err != nil {
		return protocol.LoginBufferResult{}, err
	}
	loginBuffers := sess.LoginBuffers
	if loginBuffers == nil {
		loginBuffers = c.loginBuffers
	}
	lb, err := loginBuffers.FetchLoginBuffer(ctx, creds)
	if err != nil {
		return protocol.LoginBufferResult{}, err
	}
	sess.Credentials = &creds
	sess.LoginBuffer = lb
	sess.Status = "confirmed"
	return protocol.LoginBufferResult{LoginBuffer: lb, Credentials: creds}, nil
}

func fetchOAuthCredentials(ctx context.Context, client *http.Client, jar http.CookieJar, callback string) (protocol.LoginBufferCredentials, error) {
	callbackURL, err := url.Parse(callback)
	if err != nil || !strings.EqualFold(callbackURL.Scheme, "https") || callbackURL.Host == "" {
		return protocol.LoginBufferCredentials{}, fmt.Errorf("invalid OAuth callback URL")
	}
	callbackClient := *client
	callbackClient.Jar = nil
	callbackClient.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	currentURL := callbackURL
	cookies := cookiePairs(jar.Cookies(callbackURL))
	var callbackStatus int
	var callbackCookies []*http.Cookie
	var responseBody []byte
	for redirects := 0; ; redirects++ {
		req, requestErr := http.NewRequestWithContext(ctx, http.MethodGet, currentURL.String(), nil)
		if requestErr != nil {
			return protocol.LoginBufferCredentials{}, requestErr
		}
		setOAuthBrowserHeaders(req)
		if header := cookieHeader(cookies); header != "" {
			req.Header.Set("Cookie", header)
		}
		resp, requestErr := callbackClient.Do(req)
		if requestErr != nil {
			return protocol.LoginBufferCredentials{}, requestErr
		}
		callbackStatus = resp.StatusCode
		setCookies := resp.Cookies()
		callbackCookies = append(callbackCookies, setCookies...)
		jar.SetCookies(currentURL, setCookies)
		for _, cookie := range setCookies {
			if cookie != nil && cookie.Name != "" {
				cookies = upsertCookiePair(cookies, cookie.Name, cookie.Value)
			}
		}
		location := strings.TrimSpace(resp.Header.Get("Location"))
		if location != "" && resp.StatusCode >= http.StatusMultipleChoices && resp.StatusCode < http.StatusBadRequest {
			_ = resp.Body.Close()
			if redirects >= 9 {
				return protocol.LoginBufferCredentials{}, fmt.Errorf("too many OAuth callback redirects")
			}
			nextURL, parseErr := currentURL.Parse(location)
			if parseErr != nil || !strings.EqualFold(nextURL.Scheme, "https") || !isAllowedOAuthHost(nextURL.Hostname()) || (nextURL.Port() != "" && nextURL.Port() != "443") {
				break
			}
			currentURL = nextURL
			continue
		}
		responseBody, _ = io.ReadAll(io.LimitReader(resp.Body, maxOAuthResponseBody))
		_ = resp.Body.Close()
		break
	}
	creds, err := credentialsFromJar(jar, callback, callbackCookies...)
	if err != nil {
		if callbackStatus < http.StatusOK || callbackStatus >= http.StatusMultipleChoices {
			detail := summarizeOAuthFailure(responseBody)
			if detail != "" {
				return protocol.LoginBufferCredentials{}, fmt.Errorf("OAuth callback ended with HTTP %d without required cookies (%s): %w", callbackStatus, detail, err)
			}
			return protocol.LoginBufferCredentials{}, fmt.Errorf("OAuth callback ended with HTTP %d without required cookies: %w", callbackStatus, err)
		}
		return protocol.LoginBufferCredentials{}, err
	}
	return creds, nil
}

func summarizeOAuthFailure(body []byte) string {
	if len(body) == 0 {
		return ""
	}
	var businessError struct {
		Ret     json.RawMessage `json:"ret"`
		Code    json.RawMessage `json:"code"`
		Msg     string          `json:"msg"`
		Message string          `json:"message"`
	}
	if json.Unmarshal(body, &businessError) == nil {
		var code int
		_ = json.Unmarshal(businessError.Ret, &code)
		if code == 0 {
			_ = json.Unmarshal(businessError.Code, &code)
		}
		message := strings.ToUpper(strings.TrimSpace(defaultString(businessError.Msg, businessError.Message)))
		if code == -107 && (message == "RC_NO_AUTH_ERR" || message == "") {
			return "Tencent authorization rejected (business code -107, RC_NO_AUTH_ERR)"
		}
		if code != 0 && code >= -999999 && code <= 999999 {
			return fmt.Sprintf("OAuth callback business error code %d", code)
		}
	}
	content := strings.ToValidUTF8(string(body), "")
	if match := titleRE.FindStringSubmatch(content); len(match) == 2 {
		content = match[1]
	} else {
		content = tagsRE.ReplaceAllString(content, " ")
	}
	content = html.UnescapeString(content)
	content = spaceRE.ReplaceAllString(strings.TrimSpace(content), " ")
	content = strings.ToLower(content)
	known := []struct {
		pattern *regexp.Regexp
		label   string
	}{
		{regexp.MustCompile(`access denied|forbidden`), "access denied"},
		{regexp.MustCompile(`invalid (?:redirect_uri|redirect uri)`), "invalid redirect URI"},
		{regexp.MustCompile(`invalid state|state mismatch`), "state rejected"},
		{regexp.MustCompile(`invalid (?:oauth )?code|code expired|expired code`), "authorization code rejected"},
		{regexp.MustCompile(`captcha|verification required|human verification`), "verification required"},
		{regexp.MustCompile(`risk control|risk check|suspicious request`), "risk check rejected request"},
		{regexp.MustCompile(`request blocked|blocked request`), "request blocked"},
	}
	for _, candidate := range known {
		if candidate.pattern.MatchString(content) {
			return candidate.label
		}
	}
	sum := sha256.Sum256(body)
	return fmt.Sprintf("unclassified response, %d bytes, sha256=%x", len(body), sum[:6])
}

func buildOAuthURL(state string) (string, error) {
	if strings.TrimSpace(state) == "" {
		return "", fmt.Errorf("OAuth state is required")
	}
	redirect := callbackURL + "?" + url.Values{"login_type": {"WX"}}.Encode()
	parsed, err := url.Parse(oauthURL)
	if err != nil {
		return "", err
	}
	parsed.RawQuery = url.Values{
		"appid":         {"wxd44977328b36e647"},
		"redirect_uri":  {redirect},
		"response_type": {"code"},
		"scope":         {"snsapi_login,snsapi_runtime_pcsdk"},
		"state":         {state},
		"fast_login":    {"1"},
		"self_redirect": {"true"},
	}.Encode()
	parsed.Fragment = "wechat_redirect"
	return parsed.String(), nil
}

func buildOAuthCallbackURL(code, state string) (string, error) {
	if strings.TrimSpace(code) == "" || strings.TrimSpace(state) == "" {
		return "", fmt.Errorf("OAuth code and state are required")
	}
	return callbackURL + "?" + url.Values{
		"login_type": {"WX"},
		"code":       {code},
		"state":      {state},
	}.Encode(), nil
}

func setOAuthBrowserHeaders(req *http.Request) {
	req.Header.Set("User-Agent", yybUserAgent)
	req.Header.Set("Referer", "https://open.weixin.qq.com/")
}

type cookiePair struct {
	name  string
	value string
}

func cookiePairs(cookies []*http.Cookie) []cookiePair {
	pairs := make([]cookiePair, 0, len(cookies))
	for _, cookie := range cookies {
		if cookie != nil && cookie.Name != "" {
			pairs = upsertCookiePair(pairs, cookie.Name, cookie.Value)
		}
	}
	return pairs
}

func upsertCookiePair(cookies []cookiePair, name, value string) []cookiePair {
	for i := range cookies {
		if cookies[i].name == name {
			cookies[i].value = value
			return cookies
		}
	}
	return append(cookies, cookiePair{name: name, value: value})
}

func cookieHeader(cookies []cookiePair) string {
	values := make([]string, 0, len(cookies))
	for _, cookie := range cookies {
		if cookie.name != "" {
			values = append(values, cookie.name+"="+cookie.value)
		}
	}
	return strings.Join(values, "; ")
}

func isAllowedOAuthHost(host string) bool {
	return strings.EqualFold(host, "yybadaccess.3g.qq.com") || strings.EqualFold(host, backupYYBHost)
}

func (c *Client) RefreshLoginBuffer(ctx context.Context, creds protocol.LoginBufferCredentials) (protocol.LoginBufferResult, error) {
	return c.loginBuffers.RefreshLoginBuffer(ctx, creds)
}

func (c *Client) RefreshLoginBufferWithProxy(ctx context.Context, creds protocol.LoginBufferCredentials, tcpProxy string) (protocol.LoginBufferResult, error) {
	client, err := protocol.NewLoginBufferClientWithProxy(c.timeout, tcpProxy)
	if err != nil {
		return protocol.LoginBufferResult{}, err
	}
	return client.RefreshLoginBuffer(ctx, creds)
}

func DataURIJPEG(data []byte) string {
	return "data:image/jpeg;base64," + base64.StdEncoding.EncodeToString(data)
}

func parsePoll(text string) (*int, string) {
	var out *int
	if m := errRE.FindStringSubmatch(text); len(m) == 2 {
		n, _ := strconv.Atoi(m[1])
		out = &n
	}
	code := ""
	if m := codeRE.FindStringSubmatch(text); len(m) == 3 {
		code = m[1] + m[2]
	}
	return out, code
}

func classifyPoll(errcode *int, code string) string {
	if errcode == nil {
		return "unknown"
	}
	switch *errcode {
	case 408:
		return "pending"
	case 404:
		return "scanned"
	case 403:
		return "cancelled"
	case 402:
		return "expired"
	case 405:
		if code != "" {
			return "authorized"
		}
	}
	return "unknown"
}

func credentialsFromJar(jar http.CookieJar, rawURL string, responseCookies ...*http.Cookie) (protocol.LoginBufferCredentials, error) {
	var cookies []*http.Cookie
	// Cookies can be scoped to the OAuth callback or to the login-buffer API.
	// Query both paths on the callback host so a path-scoped auth cookie is
	// not mistaken for a missing OAuth credential after a redirect.
	cookieURLs := []string{rawURL}
	callback, err := url.Parse(rawURL)
	if err == nil {
		hosts := []string{callback.Host}
		if !strings.EqualFold(callback.Hostname(), backupYYBHost) {
			hosts = append(hosts, backupYYBHost)
		}
		for _, host := range hosts {
			loginBufferURL := *callback
			loginBufferURL.Host = host
			loginBufferURL.Path = "/pc_yyb_auth/pcyyb_get_wx_login_buffer_auth"
			loginBufferURL.RawQuery = ""
			loginBufferURL.Fragment = ""
			cookieURLs = append(cookieURLs, loginBufferURL.String())
			rootURL := &url.URL{Scheme: callback.Scheme, Host: host}
			cookieURLs = append(cookieURLs, rootURL.String())
		}
	}
	// Keep support for the configured production login-buffer host if a
	// deployment routes OAuth callbacks through a different YYB subdomain.
	cookieURLs = append(cookieURLs, loginBufferCookieURL)
	for _, raw := range cookieURLs {
		u, parseErr := url.Parse(raw)
		if parseErr == nil {
			cookies = append(cookies, jar.Cookies(u)...)
		}
	}
	cookies = append(cookies, responseCookies...)
	values := map[string]string{}
	for _, ck := range cookies {
		name := strings.ToLower(strings.TrimSpace(ck.Name))
		if name != "" && values[name] == "" {
			values[name] = ck.Value
		}
	}
	openid := strings.TrimSpace(values["openid"])
	accessToken := strings.TrimSpace(values["accesstoken"])
	if openid == "" || accessToken == "" {
		missing := make([]string, 0, 2)
		if openid == "" {
			missing = append(missing, "openid")
		}
		if accessToken == "" {
			missing = append(missing, "accesstoken")
		}
		return protocol.LoginBufferCredentials{}, fmt.Errorf("OAuth callback did not provide required cookies: %s", strings.Join(missing, ", "))
	}
	expiresIn := int64(7200)
	if values["expires_in"] != "" {
		if n, err := strconv.ParseInt(values["expires_in"], 10, 64); err == nil && n > 0 {
			expiresIn = n
		}
	}
	return protocol.LoginBufferCredentials{
		OpenID:        openid,
		AccessToken:   accessToken,
		RefreshToken:  strings.TrimSpace(values["refreshtoken"]),
		LoginType:     defaultString(strings.TrimSpace(values["logintype"]), "WX"),
		Nickname:      values["nickname"],
		ExpiresAt:     time.Now().Unix() + expiresIn,
		ExpiresIn:     expiresIn,
		DeviceGUID:    strings.TrimSpace(values["guid"]),
		DeviceQIMEI36: strings.TrimSpace(values["qimei36"]),
	}, nil
}

func defaultString(s, def string) string {
	if s == "" {
		return def
	}
	return s
}

func randomHex(n int) (string, error) {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}
