package main

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
)

// runSyntheticExtraction pushes a tiny synthetic replay through whichever store is given and
// returns the manifest it produced.
func runSyntheticExtraction(t *testing.T, store outputStore, dir string) *Manifest {
	t.Helper()
	st := newExtractorState(nil, store, dir, 5, 30, 0)
	s, err := newFrameSpool(store, dir, st.chunkDurationSec)
	if err != nil {
		t.Fatal(err)
	}
	defer s.close()
	st.frames = s

	var empty Inventory
	for i := range empty {
		empty[i] = -1
	}
	items := empty
	items[4] = 8
	for i, rawT := range []float64{100, 100.2, 129.8, 130, 130.2} {
		if err := s.begin(rawT); err != nil {
			t.Fatal(err)
		}
		inv := items
		if i >= 2 {
			inv = empty
		}
		e := EntityFrame{ID: 3, K: KindHero, X: 123.45678, It: s.inventoryDelta(3, inv)}
		if err := s.append(rawT, framePayload{Day: true, Entities: []EntityFrame{e}}); err != nil {
			t.Fatal(err)
		}
	}
	st.gameStartTime = 175
	st.hasGameStart = true
	st.trackingProjs[42] = &activeProjectile{ev: ProjectileEvent{Handle: 42, TStart: 129.6, TEnd: 131}}
	st.allPings = append(st.allPings, PingEvent{T: 130})
	st.allTrees = append(st.allTrees, TreeEvent{T: 160})

	m, err := st.finalizeAndWrite()
	if err != nil {
		t.Fatal(err)
	}
	return m
}

// TestMemStoreProducesSameChunkBytesAsOSStore is the contract that lets the WebAssembly build
// share the extraction code with the CLI: the in-memory store must emit byte-identical chunks,
// since the gzip payload is what the browser decodes.
func TestMemStoreProducesSameChunkBytesAsOSStore(t *testing.T) {
	fsDir := t.TempDir()
	fsManifest := runSyntheticExtraction(t, osStore{}, fsDir)

	mem := newMemStore()
	memManifest := runSyntheticExtraction(t, mem, "out")

	if fsManifest.Stats.TotalFrames != memManifest.Stats.TotalFrames {
		t.Fatalf("frame count differs: fs=%d mem=%d", fsManifest.Stats.TotalFrames, memManifest.Stats.TotalFrames)
	}
	if len(fsManifest.Chunks) != len(memManifest.Chunks) {
		t.Fatalf("chunk count differs: fs=%d mem=%d", len(fsManifest.Chunks), len(memManifest.Chunks))
	}

	snapshot := mem.Snapshot()
	for i, entry := range memManifest.Chunks {
		fsEntry := fsManifest.Chunks[i]
		if entry.File != fsEntry.File || entry.Frames != fsEntry.Frames {
			t.Fatalf("chunk index %d differs: mem=%+v fs=%+v", i, entry, fsEntry)
		}
		want, err := os.ReadFile(filepath.Join(fsDir, filepath.FromSlash(entry.File)))
		if err != nil {
			t.Fatal(err)
		}
		got, ok := snapshot[joinSlash("out", entry.File)]
		if !ok {
			t.Fatalf("memStore is missing %s", entry.File)
		}
		if !bytes.Equal(want, got) {
			t.Fatalf("chunk %s differs between stores (%d vs %d bytes)", entry.File, len(want), len(got))
		}
	}

	if _, ok := snapshot[joinSlash("out", "manifest.json")]; !ok {
		t.Fatal("memStore did not receive the manifest")
	}
	if left := mem.Size(joinSlash("out", "manifest.json")); left <= 0 {
		t.Fatalf("manifest size = %d", left)
	}
}

func TestMemStoreFileSemantics(t *testing.T) {
	m := newMemStore()

	w, err := m.Create("a/b.txt")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := w.Write([]byte("hello")); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}

	// Append keeps prior content, Create truncates it.
	app, err := m.OpenAppend("a/b.txt")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := app.Write([]byte(" world")); err != nil {
		t.Fatal(err)
	}
	if err := app.Close(); err != nil {
		t.Fatal(err)
	}
	if got := m.Size("a/b.txt"); got != len("hello world") {
		t.Fatalf("append size = %d, want %d", got, len("hello world"))
	}

	reader, err := m.Open("a/b.txt")
	if err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, 32)
	n, _ := reader.Read(buf)
	_ = reader.Close()
	if string(buf[:n]) != "hello world" {
		t.Fatalf("read = %q", string(buf[:n]))
	}

	trunc, err := m.Create("a/b.txt")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := trunc.Write([]byte("x")); err != nil {
		t.Fatal(err)
	}
	if err := trunc.Close(); err != nil {
		t.Fatal(err)
	}
	if got := m.Size("a/b.txt"); got != 1 {
		t.Fatalf("truncate size = %d, want 1", got)
	}

	// Rename moves, RemoveAll clears a subtree, Open reports a missing file.
	if err := m.Rename("a/b.txt", "a/c.txt"); err != nil {
		t.Fatal(err)
	}
	if m.Size("a/b.txt") != -1 || m.Size("a/c.txt") != 1 {
		t.Fatal("rename did not move the blob")
	}
	if err := m.RemoveAll("a"); err != nil {
		t.Fatal(err)
	}
	if m.Size("a/c.txt") != -1 {
		t.Fatal("RemoveAll left a file behind")
	}
	if _, err := m.Open("a/c.txt"); err == nil {
		t.Fatal("Open succeeded for a missing path")
	}
	if err := m.Rename("missing", "elsewhere"); err == nil {
		t.Fatal("Rename succeeded for a missing path")
	}

	// MkdirTemp hands out distinct paths; MkdirAll is a no-op.
	first, err := m.MkdirTemp("out", ".extract-")
	if err != nil {
		t.Fatal(err)
	}
	second, err := m.MkdirTemp("out", ".extract-")
	if err != nil {
		t.Fatal(err)
	}
	if first == second {
		t.Fatalf("MkdirTemp reused %q", first)
	}
	if err := m.MkdirAll("out/nested"); err != nil {
		t.Fatal(err)
	}
}
