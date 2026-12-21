package im

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
)

// MediaStore persists content-addressed JPEG bytes outside SQLite.
// Implementations must make Put idempotent and Delete safe for missing keys.
type MediaStore interface {
	Put(ctx context.Context, key string, data []byte) error
	Get(ctx context.Context, key string) ([]byte, error)
	Delete(ctx context.Context, key string) error
}

var mediaKeyRE = regexp.MustCompile("^[0-9a-f]{64}$")

func mediaKey(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func etagMatches(ifNoneMatch, etag string) bool {
	if etag == "" || strings.TrimSpace(ifNoneMatch) == "" {
		return false
	}
	for _, raw := range strings.Split(ifNoneMatch, ",") {
		candidate := strings.TrimSpace(raw)
		if candidate == "*" {
			return true
		}
		candidate = strings.TrimPrefix(candidate, "W/")
		candidate = strings.TrimSpace(candidate)
		if candidate == etag {
			return true
		}
	}
	return false
}

type diskMediaStore struct {
	root string
}

func newDiskMediaStore(root string) MediaStore {
	return &diskMediaStore{root: root}
}

func (d *diskMediaStore) pathFor(key string) (string, error) {
	if !mediaKeyRE.MatchString(key) {
		return "", Invalid
	}
	return filepath.Join(d.root, key[:2], key+".jpg"), nil
}

func (d *diskMediaStore) Put(_ context.Context, key string, data []byte) error {
	target, err := d.pathFor(key)
	if err != nil {
		return err
	}
	if _, err := os.Stat(target); err == nil {
		return nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	dir := filepath.Dir(target)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, key+".tmp-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Chmod(0600); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, target); err != nil {
		return err
	}
	cleanup = false
	return nil
}

func (d *diskMediaStore) Get(_ context.Context, key string) ([]byte, error) {
	target, err := d.pathFor(key)
	if err != nil {
		return nil, err
	}
	data, err := os.ReadFile(target)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, Missing
		}
		return nil, err
	}
	return data, nil
}

func (d *diskMediaStore) Delete(_ context.Context, key string) error {
	target, err := d.pathFor(key)
	if err != nil {
		return err
	}
	err = os.Remove(target)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

type memoryMediaStore struct {
	mu   sync.RWMutex
	data map[string][]byte
}

func newMemoryMediaStore() MediaStore {
	return &memoryMediaStore{data: make(map[string][]byte)}
}

func (m *memoryMediaStore) Put(_ context.Context, key string, data []byte) error {
	if !mediaKeyRE.MatchString(key) {
		return Invalid
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.data[key]; ok {
		return nil
	}
	m.data[key] = append([]byte(nil), data...)
	return nil
}

func (m *memoryMediaStore) Get(_ context.Context, key string) ([]byte, error) {
	if !mediaKeyRE.MatchString(key) {
		return nil, Invalid
	}
	m.mu.RLock()
	defer m.mu.RUnlock()
	raw, ok := m.data[key]
	if !ok {
		return nil, Missing
	}
	return append([]byte(nil), raw...), nil
}

func (m *memoryMediaStore) Delete(_ context.Context, key string) error {
	if !mediaKeyRE.MatchString(key) {
		return Invalid
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.data, key)
	return nil
}
