package httpapi

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"yyb_go/internal/store"
)

func TestCleanupRetiredLoginDataPreservesProxyProfiles(t *testing.T) {
	root := t.TempDir()
	res, err := ensureResources(root)
	if err != nil {
		t.Fatal(err)
	}
	db, err := store.Open(filepath.Join(res.DB, DefaultDBFilename))
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if _, err := db.UpsertAccount(ctx, "retired-openid", "retired-login-buffer", 1001, "user", nil, nil, nil, nil, map[string]any{"access_token": "retired-secret"}, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := db.UpsertProxyProfile(ctx, 0, "kept proxy", "socks5", "127.0.0.1", 1080, "", "proxy-secret", false, 1000, true); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	if err := CleanupRetiredLoginData(Config{ResourceRoot: root}); err != nil {
		t.Fatal(err)
	}
	db, err = store.Open(filepath.Join(res.DB, DefaultDBFilename))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	accounts, err := db.ListAccounts(ctx)
	if err != nil || len(accounts) != 0 {
		t.Fatalf("retired accounts survived: %#v, %v", accounts, err)
	}
	profiles, err := db.ListProxyProfiles(ctx, "admin", 1000)
	if err != nil || len(profiles) != 1 || profiles[0].Name != "kept proxy" {
		t.Fatalf("proxy profiles were not preserved: %#v, %v", profiles, err)
	}
}

func TestProxyStoreModeDoesNotExposeLoginRoutes(t *testing.T) {
	root := t.TempDir()
	res, err := ensureResources(root)
	if err != nil {
		t.Fatal(err)
	}
	db, err := store.Open(filepath.Join(res.DB, DefaultDBFilename))
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if _, err := db.UpsertAccount(ctx, "retired-openid", "retired-login-buffer", 1001, "user", nil, nil, nil, nil, map[string]any{"access_token": "retired-secret"}, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := db.UpsertProxyProfile(ctx, 0, "kept proxy", "socks5", "127.0.0.1", 1080, "", "proxy-secret", false, 1000, true); err != nil {
		t.Fatal(err)
	}
	for _, file := range []string{
		filepath.Join(res.Avatars, "1001-retired-openid.jpg"),
		filepath.Join(res.QR, "retired.jpg"),
		filepath.Join(res.Templates, "scan.html"),
		filepath.Join(res.Static, "retired.js"),
	} {
		if err := os.WriteFile(file, []byte("retired login resource"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	app, err := NewApp(Config{ResourceRoot: root, ProxyStoreOnly: true})
	if err != nil {
		t.Fatal(err)
	}
	defer app.Close()
	if app.keepaliveCancel != nil {
		t.Fatal("proxy store started the legacy credential keepalive loop")
	}
	accounts, err := app.db.ListAccounts(ctx)
	if err != nil || len(accounts) != 0 {
		t.Fatalf("retired login accounts survived: %#v, %v", accounts, err)
	}
	profiles, err := app.db.ListProxyProfiles(ctx, "admin", 1000)
	if err != nil || len(profiles) != 1 || profiles[0].Name != "kept proxy" {
		t.Fatalf("proxy profiles were not preserved: %#v, %v", profiles, err)
	}
	for _, retiredPath := range []string{res.Avatars, res.QR, res.Templates, res.Static} {
		if _, err := os.Stat(retiredPath); !os.IsNotExist(err) {
			t.Errorf("retired login resource directory remains: %s, err=%v", filepath.Base(retiredPath), err)
		}
	}

	previous := ApiToken
	ApiToken = "proxy-store-test-token"
	t.Cleanup(func() { ApiToken = previous })

	for _, path := range []string{"/", "/scan", "/docs", "/openapi.json", "/token", "/qr", "/wx/qrcodeauth", "/wxapp/getCode", "/accounts", "/accounts/yyb"} {
		request := httptest.NewRequest(http.MethodGet, path, nil)
		request.Header.Set("Authorization", "Bearer proxy-store-test-token")
		request.Header.Set("X-Farm-Role", "admin")
		request.Header.Set("X-Farm-User-ID", "1000")
		response := httptest.NewRecorder()
		app.Handler().ServeHTTP(response, request)
		if response.Code != http.StatusNotFound {
			t.Errorf("GET %s status = %d, want 404", path, response.Code)
		}
	}
	healthRequest := httptest.NewRequest(http.MethodGet, "/health", nil)
	healthResponse := httptest.NewRecorder()
	app.Handler().ServeHTTP(healthResponse, healthRequest)
	if healthResponse.Code != http.StatusOK || !strings.Contains(healthResponse.Body.String(), `"mode":"proxy-store-only"`) {
		t.Fatalf("proxy store health response = %d %s", healthResponse.Code, healthResponse.Body.String())
	}
}
