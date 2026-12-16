package httpapi

import (
	"context"
	"testing"
	"time"

	"yyb_go/internal/protocol"
)

func TestBoundAppstoreDeviceUsesOnlyTheOwnedAccountCredentials(t *testing.T) {
	t.Setenv("YYB_KEEPALIVE_INTERVAL", "0")
	t.Setenv("GIN_MODE", "test")
	app, err := NewApp(Config{ResourceRoot: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	defer app.Close()

	status := "alive"
	credentials := protocol.LoginBufferCredentials{
		OpenID:        "wx-bound",
		AccessToken:   "private-access",
		DeviceGUID:    "3fe3a92a0f5c42debd8dc2f8df1c2192",
		DeviceQIMEI36: "0123456789abcdef0123456789abcdef0123",
		ExpiresAt:     time.Now().Add(time.Hour).Unix(),
	}
	if _, err := app.db.UpsertAccount(context.Background(), credentials.OpenID, "private-buffer", 1001, "user", nil, nil, nil, nil, credentials.ToMap(), &status); err != nil {
		t.Fatal(err)
	}

	guid, qimei, err := app.boundAppstoreDevice(context.Background(), credentials.OpenID, 1001)
	if err != nil {
		t.Fatal(err)
	}
	if guid != credentials.DeviceGUID || qimei != credentials.DeviceQIMEI36 {
		t.Fatalf("bound identity mismatch: got %q / %q", guid, qimei)
	}
	if _, _, err := app.boundAppstoreDevice(context.Background(), credentials.OpenID, 1002); err == nil {
		t.Fatal("another user's account identity was returned")
	}
}
