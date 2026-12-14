package protocol

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"image"
	_ "image/jpeg"
	_ "image/png"
	"io"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	MaxProfileAvatarBytes        = 49152
	MaxProfileAvatarDataURLChars = 65536
	MaxProfileAvatarDimension    = 512
)

var (
	pairingSecretRegex      = regexp.MustCompile(`^[A-Za-z0-9_-]{43,86}$`)
	pairingSecretHashRegex  = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)
	pairingDisplayCodeRegex = regexp.MustCompile(`^[A-Z0-9]{8,12}$`)
	avatarDataURLRegex      = regexp.MustCompile(`^data:image/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$`)
	requestNonceRegex       = regexp.MustCompile(`^[A-Za-z0-9_-]{16,64}$`)
)

// WeChatAuthRequest represents the companion HTTP request body for POST /v1/auth/wechat.
// Corresponds to #/$defs/WeChatAuthRequest in protocol/remote/v1/http.schema.json.
type WeChatAuthRequest struct {
	Code          string `json:"code"`
	ClientVersion string `json:"clientVersion"`
	DeviceLabel   string `json:"deviceLabel,omitempty"`
}

// Validate validates WeChatAuthRequest against http.schema.json constraints.
func (r *WeChatAuthRequest) Validate() error {
	if len(r.Code) < 1 || len(r.Code) > 256 {
		return fmt.Errorf("code length %d out of bounds (1-256)", len(r.Code))
	}
	if len(r.ClientVersion) < 1 || len(r.ClientVersion) > 64 {
		return fmt.Errorf("clientVersion length %d out of bounds (1-64)", len(r.ClientVersion))
	}
	if len(r.DeviceLabel) > 64 {
		return fmt.Errorf("deviceLabel length %d out of bounds (max 64)", len(r.DeviceLabel))
	}
	return nil
}

// WeChatAuthResponse represents the companion HTTP response body for POST /v1/auth/wechat.
// Corresponds to #/$defs/WeChatAuthResponse in protocol/remote/v1/http.schema.json.
type WeChatAuthResponse struct {
	AccessToken      string `json:"accessToken"`
	RefreshToken     string `json:"refreshToken"`
	ExpiresIn        int    `json:"expiresIn"`
	RefreshExpiresIn int    `json:"refreshExpiresIn"`
}

// Validate validates WeChatAuthResponse against http.schema.json constraints.
func (r *WeChatAuthResponse) Validate() error {
	if err := ValidateOpaqueToken(r.AccessToken); err != nil {
		return fmt.Errorf("invalid accessToken: %w", err)
	}
	if err := ValidateOpaqueToken(r.RefreshToken); err != nil {
		return fmt.Errorf("invalid refreshToken: %w", err)
	}
	if r.ExpiresIn < 60 || r.ExpiresIn > 86400 {
		return fmt.Errorf("expiresIn %d out of bounds [60, 86400]", r.ExpiresIn)
	}
	if r.RefreshExpiresIn < 60 || r.RefreshExpiresIn > 7776000 {
		return fmt.Errorf("refreshExpiresIn %d out of bounds [60, 7776000]", r.RefreshExpiresIn)
	}
	return nil
}

// RefreshRequest represents the companion HTTP request body for POST /v1/auth/refresh.
// Corresponds to #/$defs/RefreshRequest in protocol/remote/v1/http.schema.json.
type RefreshRequest struct {
	RefreshToken string `json:"refreshToken"`
}

// Validate validates RefreshRequest against http.schema.json constraints.
func (r *RefreshRequest) Validate() error {
	if err := ValidateOpaqueToken(r.RefreshToken); err != nil {
		return fmt.Errorf("invalid refreshToken: %w", err)
	}
	return nil
}

// RefreshResponse represents the companion HTTP response body for POST /v1/auth/refresh.
// Corresponds to #/$defs/RefreshResponse in protocol/remote/v1/http.schema.json.
type RefreshResponse = WeChatAuthResponse

// LogoutRequest represents the companion HTTP request body for POST /v1/sessions/logout.
// Corresponds to #/$defs/LogoutRequest in protocol/remote/v1/http.schema.json.
type LogoutRequest struct{}

// PairingStartRequest represents the companion HTTP request body for POST /v1/pairings/start.
// Corresponds to #/$defs/PairingStartRequest in protocol/remote/v1/http.schema.json.
type PairingStartRequest struct {
	HostID      string `json:"hostId"`
	KeyID       string `json:"keyId"`
	PublicKey   string `json:"publicKey"`
	DisplayName string `json:"displayName"`
	SecretHash  string `json:"secretHash"`
	Proof       string `json:"proof"`
}

// Validate validates PairingStartRequest against http.schema.json constraints.
func (r *PairingStartRequest) Validate() error {
	if !remoteIDRegex.MatchString(r.HostID) {
		return fmt.Errorf("invalid hostId %q: must match RemoteId pattern", r.HostID)
	}
	if !remoteIDRegex.MatchString(r.KeyID) {
		return fmt.Errorf("invalid keyId %q: must match RemoteId pattern", r.KeyID)
	}
	if !ed25519PublicKeyRegex.MatchString(r.PublicKey) {
		return fmt.Errorf("invalid publicKey: must be 43 base64url characters")
	}
	if len(r.DisplayName) < 1 || len(r.DisplayName) > 120 {
		return fmt.Errorf("displayName length %d out of bounds [1, 120]", len(r.DisplayName))
	}
	if !pairingSecretHashRegex.MatchString(r.SecretHash) {
		return fmt.Errorf("invalid secretHash: must be 43 base64url characters")
	}
	if !ed25519SignatureRegex.MatchString(r.Proof) {
		return fmt.Errorf("invalid proof: must be 86 base64url characters")
	}
	return nil
}

// PairingStartResponse represents the companion HTTP response body for POST /v1/pairings/start.
// Corresponds to #/$defs/PairingStartResponse in protocol/remote/v1/http.schema.json.
type PairingStartResponse struct {
	PairingID   string `json:"pairingId"`
	DisplayCode string `json:"displayCode"`
	ExpiresAt   string `json:"expiresAt"`
}

// Validate validates PairingStartResponse against http.schema.json constraints.
func (r *PairingStartResponse) Validate() error {
	if !remoteIDRegex.MatchString(r.PairingID) {
		return fmt.Errorf("invalid pairingId %q: must match RemoteId pattern", r.PairingID)
	}
	if !pairingDisplayCodeRegex.MatchString(r.DisplayCode) {
		return fmt.Errorf("invalid displayCode %q: must match PairingDisplayCode pattern", r.DisplayCode)
	}
	if !timestampRegex.MatchString(r.ExpiresAt) {
		return fmt.Errorf("invalid expiresAt %q: must match Timestamp pattern", r.ExpiresAt)
	}
	return nil
}

// PairingClaimRequest represents the companion HTTP request body for POST /v1/pairings/claim.
// Corresponds to #/$defs/PairingClaimRequest in protocol/remote/v1/http.schema.json.
type PairingClaimRequest struct {
	PairingID string `json:"pairingId"`
	Secret    string `json:"secret"`
}

// Validate validates PairingClaimRequest against http.schema.json constraints.
func (r *PairingClaimRequest) Validate() error {
	if !remoteIDRegex.MatchString(r.PairingID) {
		return fmt.Errorf("invalid pairingId %q: must match RemoteId pattern", r.PairingID)
	}
	if !pairingSecretRegex.MatchString(r.Secret) {
		return fmt.Errorf("invalid secret: must be 43-86 base64url characters")
	}
	return nil
}

// PairingPreviewResponse represents the companion HTTP response body for POST /v1/pairings/preview.
// Corresponds to #/$defs/PairingPreviewResponse in protocol/remote/v1/http.schema.json.
type PairingPreviewResponse struct {
	HostID      string `json:"hostId"`
	DisplayName string `json:"displayName"`
	ExpiresAt   string `json:"expiresAt"`
}

// Validate validates PairingPreviewResponse against http.schema.json constraints.
func (r *PairingPreviewResponse) Validate() error {
	if !remoteIDRegex.MatchString(r.HostID) {
		return fmt.Errorf("invalid hostId %q: must match RemoteId pattern", r.HostID)
	}
	if len(r.DisplayName) < 1 || len(r.DisplayName) > 120 {
		return fmt.Errorf("displayName length %d out of bounds [1, 120]", len(r.DisplayName))
	}
	if _, err := time.Parse(time.RFC3339Nano, r.ExpiresAt); err != nil {
		return fmt.Errorf("invalid expiresAt %q: must be RFC3339 timestamp", r.ExpiresAt)
	}
	return nil
}

// OwnedHost represents a paired computer owned by the authenticated user.
type OwnedHost struct {
	HostID      string `json:"hostId"`
	DisplayName string `json:"displayName"`
	Online      bool   `json:"online"`
}

// OwnedHostsResponse represents the companion HTTP response body for GET /v1/hosts.
// Corresponds to #/$defs/OwnedHostsResponse in protocol/remote/v1/http.schema.json.
type OwnedHostsResponse struct {
	Hosts []OwnedHost `json:"hosts"`
}

// Validate validates OwnedHostsResponse against http.schema.json constraints.
func (r *OwnedHostsResponse) Validate() error {
	if r.Hosts == nil {
		return fmt.Errorf("hosts must not be nil")
	}
	for i, h := range r.Hosts {
		if !remoteIDRegex.MatchString(h.HostID) {
			return fmt.Errorf("hosts[%d]: invalid hostId %q: must match RemoteId pattern", i, h.HostID)
		}
		if len(h.DisplayName) < 1 || len(h.DisplayName) > 120 {
			return fmt.Errorf("hosts[%d]: displayName length %d out of bounds [1, 120]", i, len(h.DisplayName))
		}
	}
	return nil
}

// PairingClaimResponse represents the companion HTTP response body for POST /v1/pairings/claim.
// Corresponds to #/$defs/PairingClaimResponse in protocol/remote/v1/http.schema.json.
type PairingClaimResponse struct {
	HostID      string `json:"hostId"`
	KeyID       string `json:"keyId,omitempty"`
	DisplayName string `json:"displayName"`
}

// PairingCancelRequest is the frozen /v1/pairings/cancel HTTP body.
type PairingCancelRequest struct {
	HostID     string `json:"hostId"`
	PairingID  string `json:"pairingId"`
	SecretHash string `json:"secretHash"`
	Proof      string `json:"proof"`
}

func (r *PairingCancelRequest) Validate() error {
	if !remoteIDRegex.MatchString(r.HostID) || !remoteIDRegex.MatchString(r.PairingID) ||
		!pairingSecretHashRegex.MatchString(r.SecretHash) || !ed25519SignatureRegex.MatchString(r.Proof) {
		return fmt.Errorf("invalid pairing cancellation")
	}
	return nil
}

type PairingCancelResponse struct {
	PairingID string `json:"pairingId"`
	Cancelled bool   `json:"cancelled"`
}

func (r *PairingCancelResponse) Validate() error {
	if !remoteIDRegex.MatchString(r.PairingID) || !r.Cancelled {
		return fmt.Errorf("invalid pairing cancel response")
	}
	return nil
}

type HostRevokeRequest struct {
	HostID string `json:"hostId"`
}

func (r *HostRevokeRequest) Validate() error {
	if !remoteIDRegex.MatchString(r.HostID) {
		return fmt.Errorf("invalid hostId")
	}
	return nil
}

type HostRevokeResponse struct {
	HostID  string `json:"hostId"`
	Revoked bool   `json:"revoked"`
}

func (r *HostRevokeResponse) Validate() error {
	if !remoteIDRegex.MatchString(r.HostID) || !r.Revoked {
		return fmt.Errorf("invalid host revoke response")
	}
	return nil
}

// Validate validates PairingClaimResponse against http.schema.json constraints.
func (r *PairingClaimResponse) Validate() error {
	if !remoteIDRegex.MatchString(r.HostID) {
		return fmt.Errorf("invalid hostId %q: must match RemoteId pattern", r.HostID)
	}
	if r.KeyID != "" && !remoteIDRegex.MatchString(r.KeyID) {
		return fmt.Errorf("invalid keyId %q: must match RemoteId pattern", r.KeyID)
	}
	if len(r.DisplayName) < 1 || len(r.DisplayName) > 120 {
		return fmt.Errorf("displayName length %d out of bounds [1, 120]", len(r.DisplayName))
	}
	return nil
}

// OwnerProfile represents the authorized owner's display profile.
// Corresponds to common.schema.json#/$defs/OwnerProfile.
type OwnerProfile struct {
	Nickname      string `json:"nickname,omitempty"`
	AvatarDataURL string `json:"avatarDataUrl,omitempty"`
	AvatarStatus  string `json:"avatarStatus,omitempty"`
	UpdatedAt     string `json:"updatedAt"`
}

// OwnerProfileResponse represents the companion HTTP response body for GET/POST /v1/profile and POST /v1/hosts/owner-profile.
type OwnerProfileResponse struct {
	Profile *OwnerProfile `json:"profile"`
}

// OwnerProfileUpdateRequest represents the companion HTTP request body for POST /v1/profile.
type OwnerProfileUpdateRequest struct {
	Nickname      *string `json:"nickname,omitempty"`
	AvatarDataURL *string `json:"avatarDataUrl,omitempty"`
	ClearAvatar   bool    `json:"clearAvatar,omitempty"`
	WeChatCode    string  `json:"wechatCode,omitempty"`
}

// HostOwnerProfileRequest represents the host-signed companion HTTP request body for POST /v1/hosts/owner-profile.
type HostOwnerProfileRequest struct {
	HostID    string `json:"hostId"`
	KeyID     string `json:"keyId"`
	Timestamp string `json:"timestamp"`
	Nonce     string `json:"nonce"`
	Proof     string `json:"proof"`
}

func validateProfileNickname(nickname string, allowEmpty bool) error {
	if !utf8.ValidString(nickname) {
		return fmt.Errorf("nickname must be valid UTF-8")
	}
	runes := utf8.RuneCountInString(nickname)
	if !allowEmpty && runes < 1 {
		return fmt.Errorf("nickname must not be empty")
	}
	if runes > 64 {
		return fmt.Errorf("nickname length %d out of bounds (max 64)", runes)
	}
	for _, ch := range nickname {
		if ch < 0x20 || ch == 0x7f {
			return fmt.Errorf("nickname contains invalid control characters")
		}
	}
	return nil
}

// Validate validates OwnerProfile against common.schema.json constraints.
func (p *OwnerProfile) Validate() error {
	if p.Nickname != "" {
		if err := validateProfileNickname(p.Nickname, false); err != nil {
			return err
		}
	}
	if p.AvatarDataURL != "" {
		if len(p.AvatarDataURL) > MaxProfileAvatarDataURLChars || !avatarDataURLRegex.MatchString(p.AvatarDataURL) {
			return fmt.Errorf("invalid avatarDataUrl")
		}
	}
	if p.AvatarStatus != "" {
		switch p.AvatarStatus {
		case "none", "pending", "approved", "rejected":
		default:
			return fmt.Errorf("invalid avatarStatus %q", p.AvatarStatus)
		}
	}
	if !timestampRegex.MatchString(p.UpdatedAt) {
		return fmt.Errorf("invalid updatedAt %q: must match Timestamp pattern", p.UpdatedAt)
	}
	if _, err := time.Parse(time.RFC3339Nano, p.UpdatedAt); err != nil {
		return fmt.Errorf("invalid updatedAt %q: %w", p.UpdatedAt, err)
	}
	return nil
}

// Validate validates OwnerProfileResponse against http.schema.json constraints.
func (r *OwnerProfileResponse) Validate() error {
	if r.Profile != nil {
		return r.Profile.Validate()
	}
	return nil
}

// Validate validates OwnerProfileUpdateRequest against http.schema.json constraints.
func (r *OwnerProfileUpdateRequest) Validate() error {
	if r.Nickname != nil {
		if err := validateProfileNickname(*r.Nickname, true); err != nil {
			return err
		}
	}
	if r.AvatarDataURL != nil {
		if _, _, err := DecodeAndValidateAvatarDataURL(*r.AvatarDataURL); err != nil {
			return err
		}
	}
	if len(r.WeChatCode) > 256 {
		return fmt.Errorf("wechatCode length %d out of bounds (max 256)", len(r.WeChatCode))
	}
	return nil
}

// Validate validates HostOwnerProfileRequest against http.schema.json constraints.
func (r *HostOwnerProfileRequest) Validate() error {
	if !remoteIDRegex.MatchString(r.HostID) {
		return fmt.Errorf("invalid hostId %q: must match RemoteId pattern", r.HostID)
	}
	if !remoteIDRegex.MatchString(r.KeyID) {
		return fmt.Errorf("invalid keyId %q: must match RemoteId pattern", r.KeyID)
	}
	if !timestampRegex.MatchString(r.Timestamp) {
		return fmt.Errorf("invalid timestamp %q: must match Timestamp pattern", r.Timestamp)
	}
	if _, err := time.Parse(time.RFC3339Nano, r.Timestamp); err != nil {
		return fmt.Errorf("invalid timestamp %q: %w", r.Timestamp, err)
	}
	if !requestNonceRegex.MatchString(r.Nonce) {
		return fmt.Errorf("invalid nonce")
	}
	if !ed25519SignatureRegex.MatchString(r.Proof) {
		return fmt.Errorf("invalid proof")
	}
	return nil
}

// DecodeAndValidateAvatarDataURL parses a bounded JPEG/PNG/WebP base64 data URL,
// verifies its decoded binary image signature and dimensions (<= 512x512), and checks
// that the declared MIME type matches the actual image format.
func DecodeAndValidateAvatarDataURL(dataURL string) (string, []byte, error) {
	if len(dataURL) == 0 || len(dataURL) > MaxProfileAvatarDataURLChars {
		return "", nil, fmt.Errorf("avatarDataUrl length %d out of bounds", len(dataURL))
	}
	matches := avatarDataURLRegex.FindStringSubmatch(dataURL)
	if len(matches) != 3 {
		return "", nil, fmt.Errorf("avatarDataUrl must be a base64 JPEG, PNG, or WebP data URL")
	}
	declaredSubtype := matches[1]
	raw, err := base64.StdEncoding.DecodeString(matches[2])
	if err != nil {
		return "", nil, fmt.Errorf("avatarDataUrl contains invalid base64: %w", err)
	}
	if len(raw) == 0 || len(raw) > MaxProfileAvatarBytes {
		return "", nil, fmt.Errorf("avatar image byte size %d out of bounds [1, %d]", len(raw), MaxProfileAvatarBytes)
	}

	var width, height int
	var detectedSubtype string
	if isWebPHeader(raw) {
		w, h, err := decodeWebPDimensions(raw)
		if err != nil {
			return "", nil, err
		}
		width, height = w, h
		detectedSubtype = "webp"
	} else {
		cfg, format, err := image.DecodeConfig(bytes.NewReader(raw))
		if err != nil {
			return "", nil, fmt.Errorf("avatar image is invalid or unsupported: %w", err)
		}
		width, height = cfg.Width, cfg.Height
		detectedSubtype = strings.ToLower(format)
	}

	if detectedSubtype != declaredSubtype {
		return "", nil, fmt.Errorf("avatar image format %q does not match declared subtype %q", detectedSubtype, declaredSubtype)
	}
	if width <= 0 || height <= 0 || width > MaxProfileAvatarDimension || height > MaxProfileAvatarDimension {
		return "", nil, fmt.Errorf("avatar dimensions %dx%d exceed %dx%d", width, height, MaxProfileAvatarDimension, MaxProfileAvatarDimension)
	}
	return "image/" + declaredSubtype, raw, nil
}

func isWebPHeader(raw []byte) bool {
	return len(raw) >= 12 && string(raw[0:4]) == "RIFF" && string(raw[8:12]) == "WEBP"
}

func decodeWebPDimensions(raw []byte) (int, int, error) {
	if !isWebPHeader(raw) || len(raw) < 20 {
		return 0, 0, fmt.Errorf("invalid WebP header")
	}
	riffSize := binary.LittleEndian.Uint32(raw[4:8])
	if uint64(riffSize)+8 > uint64(len(raw)) {
		return 0, 0, fmt.Errorf("truncated WebP container")
	}
	chunk := string(raw[12:16])
	switch chunk {
	case "VP8 ":
		if len(raw) < 30 || raw[23] != 0x9d || raw[24] != 0x01 || raw[25] != 0x2a {
			return 0, 0, fmt.Errorf("invalid WebP VP8 frame")
		}
		w := int(binary.LittleEndian.Uint16(raw[26:28]) & 0x3fff)
		h := int(binary.LittleEndian.Uint16(raw[28:30]) & 0x3fff)
		return w, h, nil
	case "VP8L":
		if len(raw) < 25 || raw[20] != 0x2f {
			return 0, 0, fmt.Errorf("invalid WebP VP8L frame")
		}
		bits := binary.LittleEndian.Uint32(raw[21:25])
		w := int(bits&0x3fff) + 1
		h := int((bits>>14)&0x3fff) + 1
		return w, h, nil
	case "VP8X":
		if len(raw) < 30 {
			return 0, 0, fmt.Errorf("invalid WebP VP8X chunk")
		}
		w := (int(raw[24]) | int(raw[25])<<8 | int(raw[26])<<16) + 1
		h := (int(raw[27]) | int(raw[28])<<8 | int(raw[29])<<16) + 1
		return w, h, nil
	default:
		return 0, 0, fmt.Errorf("unsupported WebP chunk %q", chunk)
	}
}

// GeneratePairingID generates a random pairing ID matching RemoteId.
func GeneratePairingID() string {
	var buf [16]byte
	_, _ = rand.Read(buf[:])
	return "pair_" + hex.EncodeToString(buf[:])
}

// GenerateDisplayCode generates a caption-only locator matching PairingDisplayCode ([A-Z0-9]{8,12}).
func GenerateDisplayCode() string {
	const charset = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"
	var buf [8]byte
	_, _ = rand.Read(buf[:])
	for i := range buf {
		buf[i] = charset[int(buf[i])%len(charset)]
	}
	return string(buf[:])
}

// DecodeHTTPJSONBody decodes JSON strictly, disallowing unknown fields and verifying EOF.
func DecodeHTTPJSONBody(r io.Reader, v interface{}) error {
	dec := json.NewDecoder(r)
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		return fmt.Errorf("failed to decode JSON: %w", err)
	}
	// Verify no trailing tokens
	if err := dec.Decode(&struct{}{}); err != io.EOF {
		return fmt.Errorf("unexpected trailing data in JSON body")
	}
	return nil
}
