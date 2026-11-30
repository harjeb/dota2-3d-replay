package main

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
)

// memStore keeps extractor output in RAM instead of on disk.
//
// This is what lets the WebAssembly build run unchanged inside a browser: the frame spool
// and the gzip chunk writer still see a store, but every byte lands in a map that the
// JavaScript host can read back when the extraction finishes.
type memStore struct {
	mu    sync.RWMutex
	files map[string]*memBlob
	seq   int
}

type memBlob struct {
	mu   sync.Mutex
	data []byte
}

func newMemStore() *memStore {
	return &memStore{files: make(map[string]*memBlob)}
}

var errClosedWriter = errors.New("memStore: write on closed writer")

func (m *memStore) blob(path string) *memBlob {
	m.mu.Lock()
	defer m.mu.Unlock()
	b, ok := m.files[path]
	if !ok {
		b = &memBlob{}
		m.files[path] = b
	}
	return b
}

// MkdirAll is a no-op: namespaces are implied by the file keys.
func (m *memStore) MkdirAll(string) error { return nil }

// MkdirTemp hands out a unique prefix; no directory is actually created.
func (m *memStore) MkdirTemp(parent, prefix string) (string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.seq++
	return joinSlash(parent, prefix+strconv.Itoa(m.seq)), nil
}

func (m *memStore) Create(path string) (io.WriteCloser, error) {
	return &memWriter{blob: m.blob(path), truncate: true}, nil
}

func (m *memStore) OpenAppend(path string) (io.WriteCloser, error) {
	return &memWriter{blob: m.blob(path)}, nil
}

func (m *memStore) Open(path string) (io.ReadCloser, error) {
	m.mu.RLock()
	b, ok := m.files[path]
	m.mu.RUnlock()
	if !ok {
		return nil, fmt.Errorf("%s: %w", path, os.ErrNotExist)
	}
	b.mu.Lock()
	snapshot := append([]byte(nil), b.data...)
	b.mu.Unlock()
	return io.NopCloser(bytes.NewReader(snapshot)), nil
}

func (m *memStore) Remove(path string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.files, path)
	return nil
}

// RemoveAll drops a path and everything nested under it.
func (m *memStore) RemoveAll(path string) error {
	prefix := path
	if prefix != "" && !strings.HasSuffix(prefix, "/") {
		prefix += "/"
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	for key := range m.files {
		if key == path || strings.HasPrefix(key, prefix) {
			delete(m.files, key)
		}
	}
	return nil
}

func (m *memStore) Rename(from, to string) error {
	m.mu.Lock()
	b, ok := m.files[from]
	if ok {
		delete(m.files, from)
		m.files[to] = b
	}
	m.mu.Unlock()
	if !ok {
		return fmt.Errorf("%s: %w", from, os.ErrNotExist)
	}
	return nil
}

// Snapshot returns every stored file, keyed by path, for handing back to the host.
func (m *memStore) Snapshot() map[string][]byte {
	m.mu.RLock()
	keys := make([]string, 0, len(m.files))
	for key := range m.files {
		keys = append(keys, key)
	}
	m.mu.RUnlock()
	sort.Strings(keys)

	out := make(map[string][]byte, len(keys))
	for _, key := range keys {
		m.mu.RLock()
		b := m.files[key]
		m.mu.RUnlock()
		if b == nil {
			continue
		}
		b.mu.Lock()
		out[key] = append([]byte(nil), b.data...)
		b.mu.Unlock()
	}
	return out
}

// Size reports the stored byte count for one file, or -1 when absent.
func (m *memStore) Size(path string) int {
	m.mu.RLock()
	b := m.files[path]
	m.mu.RUnlock()
	if b == nil {
		return -1
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	return len(b.data)
}

type memWriter struct {
	blob     *memBlob
	buf      bytes.Buffer
	truncate bool
	closed   bool
}

func (w *memWriter) Write(p []byte) (int, error) {
	if w.closed {
		return 0, errClosedWriter
	}
	return w.buf.Write(p)
}

func (w *memWriter) Close() error {
	if w.closed {
		return nil
	}
	w.closed = true
	w.blob.mu.Lock()
	defer w.blob.mu.Unlock()
	if w.truncate {
		w.blob.data = append([]byte(nil), w.buf.Bytes()...)
		return nil
	}
	w.blob.data = append(w.blob.data, w.buf.Bytes()...)
	return nil
}
