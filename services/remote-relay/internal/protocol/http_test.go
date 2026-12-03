package protocol

import (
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
