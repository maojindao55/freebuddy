package protocol

import (
	"bytes"
	"encoding/base64"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"strings"
	"testing"
)

func TestWeChatAuthRequest_Validation(t *testing.T) {
	tests := []struct {
		name    string
		req     WeChatAuthRequest
		wantErr bool
	}{
		{
			name: "valid request with deviceLabel",
			req: WeChatAuthRequest{
				Code:          "code_12345",
				ClientVersion: "1.0.0",
				DeviceLabel:   "iPhone 15 Pro",
			},
			wantErr: false,
		},
		{
			name: "valid request without deviceLabel",
			req: WeChatAuthRequest{
				Code:          "code_12345",
				ClientVersion: "1.0.0",
			},
			wantErr: false,
		},
		{
			name: "empty code",
			req: WeChatAuthRequest{
				Code:          "",
				ClientVersion: "1.0.0",
			},
			wantErr: true,
		},
		{
			name: "code too long",
			req: WeChatAuthRequest{
				Code:          strings.Repeat("a", 257),
				ClientVersion: "1.0.0",
			},
			wantErr: true,
		},
		{
			name: "empty clientVersion",
			req: WeChatAuthRequest{
				Code:          "code_12345",
				ClientVersion: "",
			},
			wantErr: true,
		},
		{
			name: "clientVersion too long",
			req: WeChatAuthRequest{
				Code:          "code_12345",
				ClientVersion: strings.Repeat("v", 65),
			},
			wantErr: true,
		},
		{
			name: "deviceLabel too long",
			req: WeChatAuthRequest{
				Code:          "code_12345",
				ClientVersion: "1.0.0",
				DeviceLabel:   strings.Repeat("d", 65),
			},
			wantErr: true,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			err := tt.req.Validate()
			if (err != nil) != tt.wantErr {
				t.Errorf("Validate() error = %v, wantErr %v", err, tt.wantErr)
			}
		})
	}
}

func TestWeChatAuthResponse_Validation(t *testing.T) {
	validToken := strings.Repeat("a", 32)

	tests := []struct {
		name    string
		resp    WeChatAuthResponse
		wantErr bool
	}{
		{
			name: "valid response",
			resp: WeChatAuthResponse{
				AccessToken:      validToken,
				RefreshToken:     validToken,
				ExpiresIn:        86400,
				RefreshExpiresIn: 2592000,
			},
			wantErr: false,
		},
		{
			name: "invalid accessToken (too short)",
			resp: WeChatAuthResponse{
				AccessToken:      "short",
				RefreshToken:     validToken,
				ExpiresIn:        86400,
				RefreshExpiresIn: 2592000,
			},
			wantErr: true,
		},
		{
			name: "expiresIn too small",
			resp: WeChatAuthResponse{
				AccessToken:      validToken,
				RefreshToken:     validToken,
				ExpiresIn:        59,
				RefreshExpiresIn: 2592000,
			},
			wantErr: true,
		},
		{
			name: "expiresIn too large",
			resp: WeChatAuthResponse{
				AccessToken:      validToken,
				RefreshToken:     validToken,
				ExpiresIn:        86401,
				RefreshExpiresIn: 2592000,
			},
			wantErr: true,
		},
		{
			name: "refreshExpiresIn too small",
			resp: WeChatAuthResponse{
				AccessToken:      validToken,
				RefreshToken:     validToken,
				ExpiresIn:        86400,
				RefreshExpiresIn: 59,
			},
			wantErr: true,
		},
		{
			name: "refreshExpiresIn too large",
			resp: WeChatAuthResponse{
				AccessToken:      validToken,
				RefreshToken:     validToken,
				ExpiresIn:        86400,
				RefreshExpiresIn: 7776001,
			},
			wantErr: true,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			err := tt.resp.Validate()
			if (err != nil) != tt.wantErr {
				t.Errorf("Validate() error = %v, wantErr %v", err, tt.wantErr)
			}
		})
	}
}

func TestDecodeHTTPJSONBody_DisallowUnknownFields(t *testing.T) {
	// Unknown field should be rejected
	body := `{"code": "abc", "clientVersion": "1.0", "unknownField": "bad"}`
	var req WeChatAuthRequest
	err := DecodeHTTPJSONBody(strings.NewReader(body), &req)
	if err == nil {
		t.Errorf("expected error decoding json with unknown fields, got nil")
	}

	// Valid body should succeed
	validBody := `{"code": "abc", "clientVersion": "1.0"}`
	var validReq WeChatAuthRequest
	err = DecodeHTTPJSONBody(strings.NewReader(validBody), &validReq)
	if err != nil {
		t.Errorf("unexpected error decoding valid json: %v", err)
	}

	// Trailing data should be rejected
	trailingBody := `{"code": "abc", "clientVersion": "1.0"} extra`
	var trailingReq WeChatAuthRequest
	err = DecodeHTTPJSONBody(strings.NewReader(trailingBody), &trailingReq)
	if err == nil {
		t.Errorf("expected error decoding json with trailing data, got nil")
	}
}

func TestPairingStartRequest_Validation(t *testing.T) {
	validReq := PairingStartRequest{
		HostID:      "host_fixture_001",
		KeyID:       "key_fixture_001",
		PublicKey:   "lOhSPcVH0HCbHmoHOAIYvjzEOt2BRSwiZcnwdrE8w3o",
		DisplayName: "Fixture Mac",
		SecretHash:  "qgeEI70okEszmn4i2gOEyYGCheOGTlxBG1o4eOmOC8g",
		Proof:       "AykLrT_xph4I3hbpTAaLc_whrQS75oPkNThtfJ_fEEt27nx2v6B2tIsHz2nhWiuhg7RsY6Tm88_VTnam_593Ag",
	}

	tests := []struct {
		name    string
		modify  func(r *PairingStartRequest)
		wantErr bool
	}{
		{
			name:    "valid",
			modify:  func(r *PairingStartRequest) {},
			wantErr: false,
		},
		{
			name: "invalid hostId",
			modify: func(r *PairingStartRequest) {
				r.HostID = ""
			},
			wantErr: true,
		},
		{
			name: "invalid keyId",
			modify: func(r *PairingStartRequest) {
				r.KeyID = "-bad-start"
			},
			wantErr: true,
		},
		{
			name: "short publicKey",
			modify: func(r *PairingStartRequest) {
				r.PublicKey = "short"
			},
			wantErr: true,
		},
		{
			name: "empty displayName",
			modify: func(r *PairingStartRequest) {
				r.DisplayName = ""
			},
			wantErr: true,
		},
		{
			name: "displayName too long",
			modify: func(r *PairingStartRequest) {
				r.DisplayName = strings.Repeat("x", 121)
			},
			wantErr: true,
		},
		{
			name: "invalid secretHash length",
			modify: func(r *PairingStartRequest) {
				r.SecretHash = "short"
			},
			wantErr: true,
		},
		{
			name: "invalid proof length",
			modify: func(r *PairingStartRequest) {
				r.Proof = "short"
			},
			wantErr: true,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			req := validReq
			tt.modify(&req)
			err := req.Validate()
			if (err != nil) != tt.wantErr {
				t.Errorf("Validate() error = %v, wantErr %v", err, tt.wantErr)
			}
		})
	}
}

func TestPairingStartResponse_Validation(t *testing.T) {
	validResp := PairingStartResponse{
		PairingID:   "pair_fixture_001",
		DisplayCode: "AB12CD34",
		ExpiresAt:   "2026-09-01T10:05:00.000Z",
	}

	tests := []struct {
		name    string
		modify  func(r *PairingStartResponse)
		wantErr bool
	}{
		{
			name:    "valid",
			modify:  func(r *PairingStartResponse) {},
			wantErr: false,
		},
		{
			name: "invalid pairingId",
			modify: func(r *PairingStartResponse) {
				r.PairingID = ""
			},
			wantErr: true,
		},
		{
			name: "short displayCode",
			modify: func(r *PairingStartResponse) {
				r.DisplayCode = "ABC"
			},
			wantErr: true,
		},
		{
			name: "lowercase displayCode",
			modify: func(r *PairingStartResponse) {
				r.DisplayCode = "ab12cd34"
			},
			wantErr: true,
		},
		{
			name: "invalid expiresAt",
			modify: func(r *PairingStartResponse) {
				r.ExpiresAt = "not-a-timestamp"
			},
			wantErr: true,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			resp := validResp
			tt.modify(&resp)
			err := resp.Validate()
			if (err != nil) != tt.wantErr {
				t.Errorf("Validate() error = %v, wantErr %v", err, tt.wantErr)
			}
		})
	}
}

func TestPairingPreviewResponse_Validation(t *testing.T) {
	valid := PairingPreviewResponse{
		HostID:      "host_fixture_001",
		DisplayName: "Fixture Mac",
		ExpiresAt:   "2026-12-03T15:00:00.000Z",
	}
	if err := valid.Validate(); err != nil {
		t.Fatalf("expected valid preview response, got %v", err)
	}
	for _, tc := range []struct {
		name string
		mod  func(*PairingPreviewResponse)
	}{
		{"invalid hostId", func(r *PairingPreviewResponse) { r.HostID = "bad id" }},
		{"empty displayName", func(r *PairingPreviewResponse) { r.DisplayName = "" }},
		{"oversized displayName", func(r *PairingPreviewResponse) { r.DisplayName = strings.Repeat("x", 121) }},
		{"invalid expiresAt", func(r *PairingPreviewResponse) { r.ExpiresAt = "not-a-timestamp" }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := valid
			tc.mod(&r)
			if err := r.Validate(); err == nil {
				t.Errorf("expected error for %s", tc.name)
			}
		})
	}
}

func TestOwnedHostsResponse_Validation(t *testing.T) {
	valid := OwnedHostsResponse{
		Hosts: []OwnedHost{
			{HostID: "host_fixture_001", DisplayName: "Fixture Mac", Online: true},
		},
	}
	if err := valid.Validate(); err != nil {
		t.Fatalf("expected valid owned hosts response, got %v", err)
	}
	if err := (&OwnedHostsResponse{Hosts: []OwnedHost{}}).Validate(); err != nil {
		t.Fatalf("expected empty slice valid, got %v", err)
	}
	for _, tc := range []struct {
		name string
		resp OwnedHostsResponse
	}{
		{"nil hosts", OwnedHostsResponse{}},
		{"invalid hostId", OwnedHostsResponse{Hosts: []OwnedHost{{HostID: "bad id", DisplayName: "Mac", Online: false}}}},
		{"empty displayName", OwnedHostsResponse{Hosts: []OwnedHost{{HostID: "host_1", DisplayName: "", Online: true}}}},
		{"oversized displayName", OwnedHostsResponse{Hosts: []OwnedHost{{HostID: "host_1", DisplayName: strings.Repeat("x", 121), Online: true}}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if err := tc.resp.Validate(); err == nil {
				t.Errorf("expected error for %s", tc.name)
			}
		})
	}
}

func TestPairingClaimRequest_Validation(t *testing.T) {
	validReq := PairingClaimRequest{
		PairingID: "pair_fixture_001",
		Secret:    "cGFpcmluZy1zZWNyZXQtZml4dHVyZS1ieXRlcy0zMiE",
	}

	tests := []struct {
		name    string
		modify  func(r *PairingClaimRequest)
		wantErr bool
	}{
		{
			name:    "valid",
			modify:  func(r *PairingClaimRequest) {},
			wantErr: false,
		},
		{
			name: "invalid pairingId",
			modify: func(r *PairingClaimRequest) {
				r.PairingID = ""
			},
			wantErr: true,
		},
		{
			name: "short secret",
			modify: func(r *PairingClaimRequest) {
				r.Secret = "short"
			},
			wantErr: true,
		},
		{
			name: "invalid secret characters",
			modify: func(r *PairingClaimRequest) {
				r.Secret = "cGFpcmluZy1zZWNyZXQtZml4dHVyZS1ieXRlcy0zMiE=" // padding not allowed
			},
			wantErr: true,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			req := validReq
			tt.modify(&req)
			err := req.Validate()
			if (err != nil) != tt.wantErr {
				t.Errorf("Validate() error = %v, wantErr %v", err, tt.wantErr)
			}
		})
	}
}

func TestPairingClaimResponse_Validation(t *testing.T) {
	validResp := PairingClaimResponse{
		HostID:      "host_fixture_001",
		KeyID:       "key_fixture_001",
		DisplayName: "Fixture Mac",
	}

	tests := []struct {
		name    string
		modify  func(r *PairingClaimResponse)
		wantErr bool
	}{
		{
			name:    "valid with keyId",
			modify:  func(r *PairingClaimResponse) {},
			wantErr: false,
		},
		{
			name: "valid without keyId",
			modify: func(r *PairingClaimResponse) {
				r.KeyID = ""
			},
			wantErr: false,
		},
		{
			name: "invalid hostId",
			modify: func(r *PairingClaimResponse) {
				r.HostID = ""
			},
			wantErr: true,
		},
		{
			name: "invalid displayName",
			modify: func(r *PairingClaimResponse) {
				r.DisplayName = ""
			},
			wantErr: true,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			resp := validResp
			tt.modify(&resp)
			err := resp.Validate()
			if (err != nil) != tt.wantErr {
				t.Errorf("Validate() error = %v, wantErr %v", err, tt.wantErr)
			}
		})
	}
}

func TestGeneratePairingIDAndDisplayCode(t *testing.T) {
	id := GeneratePairingID()
	if !remoteIDRegex.MatchString(id) {
		t.Errorf("GeneratePairingID produced invalid RemoteId: %q", id)
	}

	code := GenerateDisplayCode()
	if !pairingDisplayCodeRegex.MatchString(code) {
		t.Errorf("GenerateDisplayCode produced invalid PairingDisplayCode: %q", code)
	}
}

func makeTestPNGDataURL(t *testing.T, w, h int) string {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	img.Set(0, 0, color.RGBA{R: 16, G: 185, B: 129, A: 255})
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("png.Encode: %v", err)
	}
	return "data:image/png;base64," + base64.StdEncoding.EncodeToString(buf.Bytes())
}

func makeTestJPEGDataURL(t *testing.T, w, h int) string {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	img.Set(0, 0, color.RGBA{R: 16, G: 185, B: 129, A: 255})
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: 75}); err != nil {
		t.Fatalf("jpeg.Encode: %v", err)
	}
	return "data:image/jpeg;base64," + base64.StdEncoding.EncodeToString(buf.Bytes())
}

func TestOwnerProfileValidationAndAvatarDecode(t *testing.T) {
	pngURL := makeTestPNGDataURL(t, 16, 16)
	mime, raw, err := DecodeAndValidateAvatarDataURL(pngURL)
	if err != nil {
		t.Fatalf("expected valid PNG avatar, got %v", err)
	}
	if mime != "image/png" || len(raw) == 0 {
		t.Fatalf("unexpected decode result mime=%q len=%d", mime, len(raw))
	}

	jpegURL := makeTestJPEGDataURL(t, 32, 32)
	mime, _, err = DecodeAndValidateAvatarDataURL(jpegURL)
	if err != nil || mime != "image/jpeg" {
		t.Fatalf("expected valid JPEG avatar, got mime=%q err=%v", mime, err)
	}

	// Valid minimal VP8L WebP 16x16
	vp8l := []byte{
		'R', 'I', 'F', 'F', 17, 0, 0, 0, 'W', 'E', 'B', 'P',
		'V', 'P', '8', 'L', 5, 0, 0, 0,
		0x2f, 15, 15 << 2, 0, 0,
	}
	// Fix 14-bit packing: (w-1)=15, (h-1)=15 -> bits = 15 | (15 << 14) = 0x0003C00F
	vp8l[21] = 0x0f
	vp8l[22] = 0xc0
	vp8l[23] = 0x03
	vp8l[24] = 0x00
	webpURL := "data:image/webp;base64," + base64.StdEncoding.EncodeToString(vp8l)
	mime, _, err = DecodeAndValidateAvatarDataURL(webpURL)
	if err != nil || mime != "image/webp" {
		t.Fatalf("expected valid WebP avatar, got mime=%q err=%v", mime, err)
	}

	// MIME mismatch (PNG bytes declared as JPEG)
	mismatched := strings.Replace(pngURL, "data:image/png;", "data:image/jpeg;", 1)
	if _, _, err := DecodeAndValidateAvatarDataURL(mismatched); err == nil {
		t.Fatal("expected MIME mismatch error")
	}

	// Oversized dimensions (>512)
	tooLargeDim := makeTestPNGDataURL(t, 513, 16)
	if _, _, err := DecodeAndValidateAvatarDataURL(tooLargeDim); err == nil {
		t.Fatal("expected dimension error")
	}

	// Oversized payload (>48 KiB)
	huge := "data:image/png;base64," + base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{0x00}, MaxProfileAvatarBytes+1))
	if _, _, err := DecodeAndValidateAvatarDataURL(huge); err == nil {
		t.Fatal("expected payload size error")
	}

	nick := "Alice"
	badNick := "bad\nline"
	updateReq := OwnerProfileUpdateRequest{Nickname: &nick, AvatarDataURL: &pngURL, WeChatCode: "code_1"}
	if err := updateReq.Validate(); err != nil {
		t.Fatalf("expected valid OwnerProfileUpdateRequest, got %v", err)
	}
	if err := (&OwnerProfileUpdateRequest{Nickname: &badNick}).Validate(); err == nil {
		t.Fatal("expected control character error")
	}

	hostReq := HostOwnerProfileRequest{
		HostID:    "host_fixture_001",
		KeyID:     "key_fixture_001",
		Timestamp: "2026-12-03T15:00:00.000Z",
		Nonce:     "nonce_0123456789abcdef",
		Proof:     strings.Repeat("a", 86),
	}
	if err := hostReq.Validate(); err != nil {
		t.Fatalf("expected valid HostOwnerProfileRequest, got %v", err)
	}
	hostReq.Nonce = "short"
	if err := hostReq.Validate(); err == nil {
		t.Fatal("expected short nonce error")
	}
}
