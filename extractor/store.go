package main

import (
	"io"
	"os"
	"path/filepath"
	"strings"
)

// outputStore is the whole filesystem surface the extractor needs for its own output.
//
// The CLI writes through a real directory; the WebAssembly build keeps every byte in memory
// so a browser tab can run the same extraction without a filesystem. Paths are
// slash-separated and stay opaque to the caller, so a store may treat them as keys.
type outputStore interface {
	MkdirAll(path string) error
	MkdirTemp(parent, prefix string) (string, error)
	Create(path string) (io.WriteCloser, error)
	OpenAppend(path string) (io.WriteCloser, error)
	Open(path string) (io.ReadCloser, error)
	Remove(path string) error
	RemoveAll(path string) error
	Rename(from, to string) error
}

// joinSlash joins path segments with forward slashes, dropping empty segments.
//
// filepath.Join would emit backslashes on Windows, which would make spool paths differ
// between platforms and between stores.
func joinSlash(parts ...string) string {
	cleaned := make([]string, 0, len(parts))
	for _, part := range parts {
		if part == "" {
			continue
		}
		cleaned = append(cleaned, strings.Trim(part, "/"))
	}
	return strings.Join(cleaned, "/")
}

// osStore writes through the real filesystem.
type osStore struct{}

func (osStore) MkdirAll(path string) error {
	return os.MkdirAll(filepath.FromSlash(path), 0o755)
}

func (osStore) MkdirTemp(parent, prefix string) (string, error) {
	return os.MkdirTemp(filepath.FromSlash(parent), prefix)
}

func (osStore) Create(path string) (io.WriteCloser, error) {
	return os.Create(filepath.FromSlash(path))
}

func (osStore) OpenAppend(path string) (io.WriteCloser, error) {
	return os.OpenFile(filepath.FromSlash(path), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
}

func (osStore) Open(path string) (io.ReadCloser, error) {
	return os.Open(filepath.FromSlash(path))
}

func (osStore) Remove(path string) error {
	return os.Remove(filepath.FromSlash(path))
}

func (osStore) RemoveAll(path string) error {
	return os.RemoveAll(filepath.FromSlash(path))
}

func (osStore) Rename(from, to string) error {
	return os.Rename(filepath.FromSlash(from), filepath.FromSlash(to))
}

// writeAllTo writes `data` to `path`, replacing any previous contents.
func writeAllTo(store outputStore, path string, data []byte) error {
	w, err := store.Create(path)
	if err != nil {
		return err
	}
	if _, err := w.Write(data); err != nil {
		_ = w.Close()
		return err
	}
	return w.Close()
}
