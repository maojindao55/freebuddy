package store

import (
	"bytes"
	"context"
	"errors"
	"testing"
	"time"
)

func TestProfileStore_LifecycleAndModerationResolution(t *testing.T) {
	db, err := Open(":memory:")
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer db.Close()

	ctx := context.Background()
	if err := RunMigrations(ctx, db.DB); err != nil {
		t.Fatalf("RunMigrations: %v", err)
	}

	ps := NewProfileStore(db.DB)
	now := time.Date(2026, 12, 6, 12, 0, 0, 0, time.UTC)
	exp := now.Add(10 * time.Minute)
	pendingBytes := []byte{0x89, 'P', 'N', 'G', 1, 2, 3, 4}

	if _, err := ps.GetProfile(ctx, "subj_missing"); !errors.Is(err, ErrProfileNotFound) {
		t.Fatalf("expected ErrProfileNotFound, got %v", err)
	}

	err = ps.UpsertProfile(ctx, &OwnerProfileRecord{
		OwnerSubject:          "subj_01",
		Nickname:              "Alice",
		AvatarStatus:          "pending",
		PendingAvatarMIME:     "image/png",
		PendingAvatarData:     pendingBytes,
		PendingMediaToken:     "tok_0123456789abcdef0123456789abcdef",
		PendingMediaExpiresAt: &exp,
		PendingTraceID:        "trace_01",
		UpdatedAt:             now,
	})
	if err != nil {
		t.Fatalf("UpsertProfile: %v", err)
	}

	mime, gotBytes, err := ps.GetPendingMediaByToken(ctx, "tok_0123456789abcdef0123456789abcdef", now.Add(time.Minute))
	if err != nil || mime != "image/png" || !bytes.Equal(gotBytes, pendingBytes) {
		t.Fatalf("GetPendingMediaByToken unexpected: mime=%q err=%v", mime, err)
	}
	if _, _, err := ps.GetPendingMediaByToken(ctx, "tok_0123456789abcdef0123456789abcdef", exp.Add(time.Second)); !errors.Is(err, ErrPendingMediaNotFound) {
		t.Fatalf("expected ErrPendingMediaNotFound after expiry, got %v", err)
	}

	resolved, err := ps.ResolveMediaCheckByTraceID(ctx, "trace_01", true, now.Add(2*time.Minute))
	if err != nil {
		t.Fatalf("ResolveMediaCheckByTraceID approve: %v", err)
	}
	if resolved.AvatarStatus != "approved" || resolved.AvatarMIME != "image/png" || !bytes.Equal(resolved.AvatarData, pendingBytes) {
		t.Fatalf("expected approved avatar bytes, got %+v", resolved)
	}
	if resolved.PendingTraceID != "" || resolved.PendingMediaToken != "" || len(resolved.PendingAvatarData) != 0 {
		t.Fatalf("expected pending fields cleared after approval, got %+v", resolved)
	}

	// Upload replacement and reject via trace ID
	err = ps.UpsertProfile(ctx, &OwnerProfileRecord{
		OwnerSubject:          "subj_01",
		Nickname:              "Alice",
		AvatarMIME:            resolved.AvatarMIME,
		AvatarData:            resolved.AvatarData,
		AvatarStatus:          "pending",
		PendingAvatarMIME:     "image/jpeg",
		PendingAvatarData:     []byte{0xff, 0xd8, 0xff},
		PendingMediaToken:     "tok_fedcba9876543210fedcba9876543210",
		PendingMediaExpiresAt: &exp,
		PendingTraceID:        "trace_02",
		UpdatedAt:             now.Add(3 * time.Minute),
	})
	if err != nil {
		t.Fatalf("UpsertProfile replacement: %v", err)
	}

	rejected, err := ps.ResolveMediaCheckByTraceID(ctx, "trace_02", false, now.Add(4*time.Minute))
	if err != nil {
		t.Fatalf("ResolveMediaCheckByTraceID reject: %v", err)
	}
	if rejected.AvatarStatus != "rejected" || rejected.AvatarMIME != "" || len(rejected.AvatarData) != 0 {
		t.Fatalf("expected cleared avatar on rejection, got %+v", rejected)
	}
}
