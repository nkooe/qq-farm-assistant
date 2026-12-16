package qr

import (
	"bufio"
	"context"
	"crypto/sha1"
	"encoding/base64"
	"encoding/binary"
	"io"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"regexp"
	"strings"
	"testing"
	"time"
)

type pollTransport func(*http.Request) (*http.Response, error)

func (f pollTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestPollQRCodeScanConfirmationSequence(t *testing.T) {
	steps := []struct {
		body, want, last string
	}{
		{`window.wx_errcode=408;window.wx_code='';`, "pending", ""},
		{`window.wx_errcode=404;window.wx_code='';`, "scanned", ""},
		{`window.wx_errcode=408;window.wx_code='';`, "scanned", "404"},
		{`unexpected response`, "unknown", "404"},
		{`window.wx_errcode=408;window.wx_code='';`, "scanned", "404"},
		{`window.wx_errcode="405";window.wx_code="oauth-test-code";`, "authorized", "404"},
	}
	index := 0
	sess := &Session{WXUUID: "test-uuid", Status: "pending"}
	sess.HTTPClient = &http.Client{Transport: pollTransport(func(r *http.Request) (*http.Response, error) {
		step := steps[index]
		if r.URL.Query().Get("uuid") != "test-uuid" || r.URL.Query().Get("last") != step.last {
			t.Fatalf("step %d: unexpected poll query %v", index, r.URL.Query())
		}
		return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(step.body)), Header: make(http.Header)}, nil
	})}
	client := NewClient(time.Second)
	for index = range steps {
		got, err := client.PollQRCode(context.Background(), sess)
		if err != nil || got.Status != steps[index].want {
			t.Fatalf("step %d: got %v, %v; want %s", index, got, err, steps[index].want)
		}
		if index < len(steps)-1 && sess.AuthorizeCode != "" {
			t.Fatalf("step %d: authorized before phone confirmation", index)
		}
	}
	if sess.AuthorizeCode != "oauth-test-code" {
		t.Fatal("authorization code was not retained")
	}
}

func TestPollQRCodeTimeoutAndCancellation(t *testing.T) {
	for _, status := range []string{"pending", "scanned"} {
		sess := &Session{Status: status, HTTPClient: &http.Client{Transport: pollTransport(func(r *http.Request) (*http.Response, error) {
			return nil, context.DeadlineExceeded
		})}}
		got, err := NewClient(time.Second).PollQRCode(context.Background(), sess)
		if err != nil || got.Status != status {
			t.Fatalf("timeout lost %s state: %v, %v", status, got, err)
		}
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		if _, err := NewClient(time.Second).PollQRCode(ctx, sess); err == nil {
			t.Fatal("caller cancellation must stop polling")
		}
	}
}

func TestPollQRCodeRejectsUpstreamHTTPError(t *testing.T) {
	sess := &Session{Status: "pending", HTTPClient: &http.Client{Transport: pollTransport(func(r *http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: http.StatusServiceUnavailable, Body: io.NopCloser(strings.NewReader("service unavailable")), Header: make(http.Header)}, nil
	})}}
	if _, err := NewClient(time.Second).PollQRCode(context.Background(), sess); err == nil {
		t.Fatal("HTTP failure must not be treated as QR expiry or a scan event")
	}
}

func TestClassifyPoll(t *testing.T) {
	tests := []struct {
		name    string
		errCode *int
		code    string
		want    string
	}{
		{name: "waiting", errCode: intPtr(408), want: "pending"},
		{name: "scanned", errCode: intPtr(404), want: "scanned"},
		{name: "cancelled", errCode: intPtr(403), want: "cancelled"},
		{name: "expired", errCode: intPtr(402), want: "expired"},
		{name: "authorized", errCode: intPtr(405), code: "oauth-code", want: "authorized"},
		{name: "authorization without code is unknown", errCode: intPtr(405), want: "unknown"},
		{name: "unrecognized code is unknown", errCode: intPtr(500), want: "unknown"},
		{name: "missing code is unknown", want: "unknown"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := classifyPoll(tt.errCode, tt.code); got != tt.want {
				t.Fatalf("classifyPoll(%v, %q) = %q, want %q", tt.errCode, tt.code, got, tt.want)
			}
		})
	}
}

func TestCredentialsFromJarReadsLoginBufferPathScopedCookies(t *testing.T) {
	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	callback, err := url.Parse(callbackURL)
	if err != nil {
		t.Fatal(err)
	}
	jar.SetCookies(callback, []*http.Cookie{
		{Name: "guid", Value: "fixture-guid", Path: "/", Secure: true},
		{Name: "qimei36", Value: "fixture-qimei", Path: "/", Secure: true},
		{Name: "openid", Value: "fixture-openid", Path: "/pc_yyb_auth", Secure: true},
		{Name: "accesstoken", Value: "fixture-access-token", Path: "/pc_yyb_auth", Secure: true},
		{Name: "refreshtoken", Value: "fixture-refresh-token", Path: "/pc_yyb_auth", Secure: true},
	})

	creds, err := credentialsFromJar(jar, callback.String())
	if err != nil {
		t.Fatalf("path-scoped auth cookies were missed: %v", err)
	}
	if creds.OpenID != "fixture-openid" || creds.AccessToken != "fixture-access-token" || creds.RefreshToken != "fixture-refresh-token" || creds.DeviceGUID != "fixture-guid" || creds.DeviceQIMEI36 != "fixture-qimei" {
		t.Fatal("path-scoped OAuth credentials were not extracted")
	}
}

func TestCredentialsFromJarErrorNamesMissingFieldsWithoutCookieValues(t *testing.T) {
	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	callback, err := url.Parse(callbackURL)
	if err != nil {
		t.Fatal(err)
	}
	jar.SetCookies(callback, []*http.Cookie{{Name: "openid", Value: "fixture-openid"}})

	_, err = credentialsFromJar(jar, callback.String())
	if err == nil || err.Error() != "OAuth callback did not provide required cookies: accesstoken" {
		t.Fatalf("unexpected missing-cookie error: %v", err)
	}
	if strings.Contains(err.Error(), "fixture-openid") {
		t.Fatal("OAuth error must not expose cookie values")
	}
}

func TestBuildOAuthURLMatchesFirstPartyLoginParameters(t *testing.T) {
	state, err := newDeviceGUID()
	if err != nil {
		t.Fatal(err)
	}
	if len(state) != 32 || !regexp.MustCompile(`^[0-9a-f]{32}$`).MatchString(state) {
		t.Fatalf("OAuth state must match the 32-character lowercase hex device GUID format")
	}
	raw, err := buildOAuthURL(state)
	if err != nil {
		t.Fatal(err)
	}
	u, err := url.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	query := u.Query()
	if query.Get("state") != state || query.Get("appid") != "wxd44977328b36e647" || query.Get("scope") != "snsapi_login,snsapi_runtime_pcsdk" {
		t.Fatalf("unexpected OAuth query: %#v", query)
	}
	if !strings.Contains(u.RawQuery, "redirect_uri=https%3A%2F%2F") {
		t.Fatalf("redirect_uri was not URL encoded: %s", u.RawQuery)
	}
	redirect, err := url.Parse(query.Get("redirect_uri"))
	if err != nil || redirect.Query().Get("login_type") != "WX" {
		t.Fatalf("unexpected callback URI: %v", redirect)
	}
	if u.Fragment != "wechat_redirect" {
		t.Fatalf("OAuth fragment = %q, want wechat_redirect", u.Fragment)
	}
}

func TestYYBDeviceIdentityUsesVersionFourGUIDAndQIMEI36(t *testing.T) {
	guid, err := newDeviceGUID()
	if err != nil {
		t.Fatal(err)
	}
	qimei, err := newQIMEI36()
	if err != nil {
		t.Fatal(err)
	}
	if len(guid) != 32 || !regexp.MustCompile(`^[0-9a-f]{32}$`).MatchString(guid) {
		t.Fatalf("device GUID has invalid format: %q", guid)
	}
	if guid[12] != '4' || !strings.ContainsRune("89ab", rune(guid[16])) {
		t.Fatalf("device GUID is not UUID v4: %q", guid)
	}
	if len(qimei) != 36 || !regexp.MustCompile(`^[0-9a-f]{36}$`).MatchString(qimei) {
		t.Fatalf("qimei36 has invalid format: %q", qimei)
	}
}

func TestResolveAppstoreDeviceReRegistersAndReusesBoundIdentity(t *testing.T) {
	guid := "3FE3A92A0F5C42DEBD8DC2F8DF1C2192"
	qimei := "0123456789ABCDEF0123456789ABCDEF0123"
	var registered []string
	gotGUID, gotQIMEI, err := resolveAppstoreDeviceWith(context.Background(), guid, qimei, func(_ context.Context, value string) error {
		registered = append(registered, value)
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if gotGUID != strings.ToLower(guid) || gotQIMEI != strings.ToLower(qimei) {
		t.Fatalf("bound identity changed: guid=%q qimei=%q", gotGUID, gotQIMEI)
	}
	if len(registered) != 1 || registered[0] != gotGUID {
		t.Fatalf("registered identities = %v, want the bound GUID %q", registered, gotGUID)
	}
}

func TestResolveAppstoreDeviceMintsAndRegistersIdentityWhenUnbound(t *testing.T) {
	var registered string
	gotGUID, gotQIMEI, err := resolveAppstoreDeviceWith(context.Background(), "", "", func(_ context.Context, value string) error {
		registered = value
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if gotGUID != registered || len(gotGUID) != 32 || !regexp.MustCompile(`^[0-9a-f]{32}$`).MatchString(gotGUID) {
		t.Fatalf("new identity was not registered: guid=%q registered=%q", gotGUID, registered)
	}
	if len(gotQIMEI) != 36 || !regexp.MustCompile(`^[0-9a-f]{36}$`).MatchString(gotQIMEI) {
		t.Fatalf("new qimei36 has invalid format: %q", gotQIMEI)
	}
}

func TestResolveAppstoreDeviceRejectsInvalidBoundGUID(t *testing.T) {
	called := false
	_, _, err := resolveAppstoreDeviceWith(context.Background(), "not-a-guid", "", func(_ context.Context, _ string) error {
		called = true
		return nil
	})
	if err == nil || called {
		t.Fatalf("invalid stored GUID should fail before registration: err=%v called=%v", err, called)
	}
}

func TestYYBSubscribeRegistersGUIDWithMaskedWebSocketFrame(t *testing.T) {
	client, server := net.Pipe()
	defer client.Close()
	defer server.Close()
	guid := "3fe3a92a0f5c42debd8dc2f8df1c2192"
	type observed struct {
		headers string
		payload string
		err     error
	}
	done := make(chan observed, 1)
	go func() {
		reader := bufio.NewReader(server)
		var request strings.Builder
		for {
			line, err := reader.ReadString('\n')
			if err != nil {
				done <- observed{err: err}
				return
			}
			request.WriteString(line)
			if line == "\r\n" {
				break
			}
		}
		key := ""
		for _, line := range strings.Split(request.String(), "\r\n") {
			name, value, ok := strings.Cut(line, ":")
			if ok && strings.EqualFold(strings.TrimSpace(name), "Sec-WebSocket-Key") {
				key = strings.TrimSpace(value)
			}
		}
		if key == "" {
			done <- observed{headers: request.String(), err: io.ErrUnexpectedEOF}
			return
		}
		hash := sha1.Sum([]byte(key + yybWSMagic))
		accept := base64.StdEncoding.EncodeToString(hash[:])
		if _, err := io.WriteString(server, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: "+accept+"\r\n\r\n"); err != nil {
			done <- observed{headers: request.String(), err: err}
			return
		}
		frameHead := make([]byte, 2)
		if _, err := io.ReadFull(reader, frameHead); err != nil {
			done <- observed{headers: request.String(), err: err}
			return
		}
		length := int(frameHead[1] & 0x7f)
		if length == 126 {
			var encoded [2]byte
			if _, err := io.ReadFull(reader, encoded[:]); err != nil {
				done <- observed{headers: request.String(), err: err}
				return
			}
			length = int(binary.BigEndian.Uint16(encoded[:]))
		}
		mask := make([]byte, 4)
		if frameHead[1]&0x80 == 0 {
			done <- observed{headers: request.String(), err: io.ErrUnexpectedEOF}
			return
		}
		if _, err := io.ReadFull(reader, mask); err != nil {
			done <- observed{headers: request.String(), err: err}
			return
		}
		payload := make([]byte, length)
		if _, err := io.ReadFull(reader, payload); err != nil {
			done <- observed{headers: request.String(), err: err}
			return
		}
		for i := range payload {
			payload[i] ^= mask[i%len(mask)]
		}
		done <- observed{headers: request.String(), payload: string(payload)}
	}()
	if err := websocketRegisterGUID(client, yybSubscribeHost, yybSubscribePath, guid); err != nil {
		t.Fatalf("websocketRegisterGUID failed: %v", err)
	}
	got := <-done
	if got.err != nil {
		t.Fatal(got.err)
	}
	if !strings.HasPrefix(got.headers, "GET /pcyyb/subscribe HTTP/1.1\r\n") || !strings.Contains(got.headers, "User-Agent: "+yybUserAgent) {
		t.Fatalf("unexpected registration request headers: %q", got.headers)
	}
	if got.payload != `{"guid":"`+guid+`","type":2}` {
		t.Fatalf("registration payload = %q", got.payload)
	}
}

func TestBuildOAuthCallbackURIRetainsOriginalState(t *testing.T) {
	code := "fixture-authorization-code"
	state, err := newDeviceGUID()
	if err != nil {
		t.Fatal(err)
	}
	raw, err := buildOAuthCallbackURL(code, state)
	if err != nil {
		t.Fatal(err)
	}
	u, err := url.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	if u.Query().Get("login_type") != "WX" || u.Query().Get("code") != code || u.Query().Get("state") != state {
		t.Fatal("OAuth callback did not preserve the login type, code, and original state")
	}
}

func TestOAuthRedirectCookieSurvivesFinalForbiddenLanding(t *testing.T) {
	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	identityURL, err := url.Parse(callbackURL)
	if err != nil {
		t.Fatal(err)
	}
	jar.SetCookies(identityURL, []*http.Cookie{
		{Name: "guid", Value: "fixture-guid", Path: "/", Secure: true},
		{Name: "qimei36", Value: "fixture-qimei", Path: "/", Secure: true},
	})
	requests := 0
	client := &http.Client{Jar: jar, Transport: pollTransport(func(r *http.Request) (*http.Response, error) {
		requests++
		if r.Header.Get("User-Agent") != yybUserAgent || r.Header.Get("Referer") != "https://open.weixin.qq.com/" {
			t.Errorf("OAuth hand-back did not use the YYB desktop identity headers: %#v", r.Header)
		}
		cookie := r.Header.Get("Cookie")
		if !strings.Contains(cookie, "guid=fixture-guid") || !strings.Contains(cookie, "qimei36=fixture-qimei") {
			t.Errorf("OAuth hand-back omitted identity cookies: %q", cookie)
		}
		header := make(http.Header)
		if requests == 1 {
			header.Set("Location", "https://"+backupYYBHost+"/pc_yyb_auth/landing")
			return &http.Response{StatusCode: http.StatusFound, Header: header, Body: io.NopCloser(strings.NewReader("")), Request: r}, nil
		}
		header.Add("Set-Cookie", "openid=fixture-openid; Path=/pc_yyb_auth; Secure")
		header.Add("Set-Cookie", "accesstoken=fixture-access-token; Path=/pc_yyb_auth; Secure")
		header.Add("Set-Cookie", "refreshtoken=fixture-refresh-token; Path=/pc_yyb_auth; Secure")
		return &http.Response{StatusCode: http.StatusForbidden, Header: header, Body: io.NopCloser(strings.NewReader("blocked landing page")), Request: r}, nil
	})}

	creds, err := fetchOAuthCredentials(context.Background(), client, jar, callbackURL+"?code=fixture-code&state=fixture-state&login_type=WX")
	if err != nil {
		t.Fatalf("redirect cookies should survive a forbidden landing page: %v", err)
	}
	if requests != 2 || creds.OpenID != "fixture-openid" || creds.AccessToken != "fixture-access-token" || creds.RefreshToken != "fixture-refresh-token" {
		t.Fatal("OAuth redirect cookies were not recovered after the callback redirect")
	}
}

func TestOAuthCallbackDoesNotFollowCrossHostRedirect(t *testing.T) {
	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	requests := 0
	client := &http.Client{Jar: jar, Transport: pollTransport(func(r *http.Request) (*http.Response, error) {
		requests++
		header := make(http.Header)
		header.Set("Location", "https://other.example/collect")
		return &http.Response{StatusCode: http.StatusFound, Header: header, Body: io.NopCloser(strings.NewReader("")), Request: r}, nil
	})}
	_, err = fetchOAuthCredentials(context.Background(), client, jar, callbackURL+"?code=fixture-code&state=fixture-state&login_type=WX")
	if err == nil || !strings.Contains(err.Error(), "HTTP 302") || requests != 1 {
		t.Fatalf("unexpected cross-host redirect handling: err=%v requests=%d", err, requests)
	}
}

func TestSummarizeOAuthFailureIsAllowlistedAndDoesNotExposeResponseValues(t *testing.T) {
	got := summarizeOAuthFailure([]byte(`<html><head><title>Access Denied</title></head><body>code=secret-code openid=secret-openid</body></html>`))
	if got != "access denied" {
		t.Fatalf("unexpected safe OAuth failure summary: %q", got)
	}
	if strings.Contains(got, "secret") {
		t.Fatal("OAuth failure summary exposed response values")
	}
	unknown := summarizeOAuthFailure([]byte(`<html><title>opaque</title><body>secret body</body></html>`))
	if strings.Contains(unknown, "secret") || !strings.Contains(unknown, "sha256=") {
		t.Fatalf("unexpected unknown failure summary: %q", unknown)
	}
}

func TestSummarizeOAuthFailureExplainsTencentNoAuthResponseSafely(t *testing.T) {
	got := summarizeOAuthFailure([]byte(`{"ret":-107,"msg":"RC_NO_AUTH_ERR","openid":"private-openid","code":"private-code"}`))
	want := "Tencent authorization rejected (business code -107, RC_NO_AUTH_ERR)"
	if got != want {
		t.Fatalf("summary = %q, want %q", got, want)
	}
	if strings.Contains(got, "private") {
		t.Fatal("OAuth failure summary exposed response values")
	}
}

func intPtr(v int) *int { return &v }
