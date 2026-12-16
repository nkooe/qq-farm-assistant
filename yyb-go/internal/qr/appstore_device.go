package qr

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/sha1"
	"crypto/tls"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"

	"yyb_go/internal/protocol"
)

const (
	yybUserAgent       = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0 CefView/1.0 (Windows; en-us) YYBAppClient/5.10.7600.6722 Safari/537.36"
	yybSubscribeHost   = "yybadaccessuse.3g.qq.com"
	yybSubscribePath   = "/pcyyb/subscribe"
	yybSubscribeTarget = yybSubscribeHost + ":443"
	yybWSMagic         = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
	yybRegisterTries   = 2
)

func newDeviceGUID() (string, error) {
	var raw [16]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", fmt.Errorf("generate YYB device identity")
	}
	raw[6] = (raw[6] & 0x0f) | 0x40
	raw[8] = (raw[8] & 0x3f) | 0x80
	return hex.EncodeToString(raw[:]), nil
}

func newQIMEI36() (string, error) {
	var raw [18]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", fmt.Errorf("generate YYB device identity")
	}
	return hex.EncodeToString(raw[:]), nil
}

func normalizeDeviceGUID(value string) (string, error) {
	value = strings.ToLower(strings.TrimSpace(strings.ReplaceAll(value, "-", "")))
	if len(value) != 32 {
		return "", fmt.Errorf("stored YYB device GUID is invalid")
	}
	if _, err := hex.DecodeString(value); err != nil {
		return "", fmt.Errorf("stored YYB device GUID is invalid")
	}
	return value, nil
}

func normalizeDeviceQIMEI36(value string) string {
	value = strings.ToLower(strings.TrimSpace(value))
	if len(value) != 36 {
		return ""
	}
	if _, err := hex.DecodeString(value); err != nil {
		return ""
	}
	return value
}

func resolveAppstoreDevice(ctx context.Context, boundGUID, boundQIMEI36, tcpProxy string) (string, string, error) {
	return resolveAppstoreDeviceWith(ctx, boundGUID, boundQIMEI36, func(ctx context.Context, guid string) error {
		return registerYYBDevice(ctx, guid, tcpProxy)
	})
}

func resolveAppstoreDeviceWith(ctx context.Context, boundGUID, boundQIMEI36 string, register func(context.Context, string) error) (string, string, error) {
	guid := strings.TrimSpace(boundGUID)
	if guid != "" {
		var err error
		guid, err = normalizeDeviceGUID(guid)
		if err != nil {
			return "", "", err
		}
	} else {
		var err error
		guid, err = newDeviceGUID()
		if err != nil {
			return "", "", err
		}
	}
	qimei36 := normalizeDeviceQIMEI36(boundQIMEI36)
	if qimei36 == "" {
		var err error
		qimei36, err = newQIMEI36()
		if err != nil {
			return "", "", err
		}
	}
	if err := register(ctx, guid); err != nil {
		return "", "", err
	}
	return guid, qimei36, nil
}

func registerYYBDevice(ctx context.Context, guid, tcpProxy string) error {
	var lastErr error
	for attempt := 0; attempt < yybRegisterTries; attempt++ {
		registerCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
		err := registerYYBDeviceOnce(registerCtx, guid, tcpProxy)
		cancel()
		if err == nil {
			return nil
		}
		lastErr = err
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if attempt+1 < yybRegisterTries {
			timer := time.NewTimer(300 * time.Millisecond)
			select {
			case <-ctx.Done():
				timer.Stop()
				return ctx.Err()
			case <-timer.C:
			}
		}
	}
	return fmt.Errorf("register YYB device GUID failed: %w", lastErr)
}

func registerYYBDeviceOnce(ctx context.Context, guid, tcpProxy string) error {
	if len(guid) != 32 || strings.Trim(guid, "0123456789abcdef") != "" {
		return fmt.Errorf("invalid YYB device GUID")
	}
	conn, err := protocol.DialTCPContext(ctx, yybSubscribeTarget, tcpProxy, 15*time.Second)
	if err != nil {
		return fmt.Errorf("connect YYB device registration: %w", err)
	}
	defer conn.Close()
	if deadline, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(deadline)
	}
	tlsConn := tls.Client(conn, &tls.Config{
		ServerName: yybSubscribeHost,
		MinVersion: tls.VersionTLS12,
	})
	if err := tlsConn.HandshakeContext(ctx); err != nil {
		return fmt.Errorf("TLS handshake with YYB device registration failed: %w", err)
	}
	stopCancellation := context.AfterFunc(ctx, func() { _ = tlsConn.SetDeadline(time.Now()) })
	defer stopCancellation()
	return websocketRegisterGUID(tlsConn, yybSubscribeHost, yybSubscribePath, guid)
}

func websocketRegisterGUID(conn net.Conn, host, path, guid string) error {
	var keyBytes [16]byte
	if _, err := rand.Read(keyBytes[:]); err != nil {
		return fmt.Errorf("create WebSocket handshake key")
	}
	key := base64.StdEncoding.EncodeToString(keyBytes[:])
	request := "GET " + path + " HTTP/1.1\r\n" +
		"Host: " + host + "\r\n" +
		"Upgrade: websocket\r\n" +
		"Connection: Upgrade\r\n" +
		"Sec-WebSocket-Key: " + key + "\r\n" +
		"Sec-WebSocket-Version: 13\r\n" +
		"User-Agent: " + yybUserAgent + "\r\n\r\n"
	if err := writeAll(conn, []byte(request)); err != nil {
		return fmt.Errorf("send YYB WebSocket handshake: %w", err)
	}
	reader := bufio.NewReader(conn)
	statusLine, err := reader.ReadString('\n')
	if err != nil {
		return fmt.Errorf("read YYB WebSocket handshake: %w", err)
	}
	statusFields := strings.Fields(statusLine)
	if len(statusFields) < 2 || statusFields[1] != strconv.Itoa(http.StatusSwitchingProtocols) {
		return fmt.Errorf("YYB WebSocket handshake was refused")
	}
	headers := make(map[string]string)
	for total := len(statusLine); ; {
		line, readErr := reader.ReadString('\n')
		total += len(line)
		if readErr != nil {
			return fmt.Errorf("read YYB WebSocket handshake headers: %w", readErr)
		}
		if total > 32*1024 {
			return fmt.Errorf("YYB WebSocket handshake headers too large")
		}
		if line == "\r\n" || line == "\n" {
			break
		}
		name, value, ok := strings.Cut(line, ":")
		if ok {
			headers[strings.ToLower(strings.TrimSpace(name))] = strings.TrimSpace(value)
		}
	}
	acceptHash := sha1.Sum([]byte(key + yybWSMagic))
	expectedAccept := base64.StdEncoding.EncodeToString(acceptHash[:])
	connectionUpgrade := false
	for _, token := range strings.Split(headers["connection"], ",") {
		connectionUpgrade = connectionUpgrade || strings.EqualFold(strings.TrimSpace(token), "upgrade")
	}
	if !strings.EqualFold(headers["upgrade"], "websocket") || !connectionUpgrade || headers["sec-websocket-accept"] != expectedAccept {
		return fmt.Errorf("YYB WebSocket handshake validation failed")
	}
	payload := []byte(`{"guid":"` + guid + `","type":2}`)
	frame, err := maskedTextFrame(payload)
	if err != nil {
		return err
	}
	if err := writeAll(conn, frame); err != nil {
		return fmt.Errorf("send YYB device registration frame: %w", err)
	}
	return nil
}

func maskedTextFrame(payload []byte) ([]byte, error) {
	if len(payload) > 65535 {
		return nil, fmt.Errorf("YYB registration frame too large")
	}
	var mask [4]byte
	if _, err := rand.Read(mask[:]); err != nil {
		return nil, fmt.Errorf("create YYB registration frame mask")
	}
	frame := make([]byte, 0, 2+8+len(payload))
	frame = append(frame, 0x81)
	switch n := len(payload); {
	case n < 126:
		frame = append(frame, 0x80|byte(n))
	case n <= 65535:
		frame = append(frame, 0x80|126, byte(n>>8), byte(n))
	}
	frame = append(frame, mask[:]...)
	for i, value := range payload {
		frame = append(frame, value^mask[i%len(mask)])
	}
	return frame, nil
}

func writeAll(w io.Writer, data []byte) error {
	for len(data) > 0 {
		n, err := w.Write(data)
		if err != nil {
			return err
		}
		if n == 0 {
			return io.ErrShortWrite
		}
		data = data[n:]
	}
	return nil
}
