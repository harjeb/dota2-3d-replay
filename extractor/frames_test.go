package main

import (
	"compress/gzip"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func readTestChunk(t *testing.T, dir string, e ChunkIndexEntry) Chunk {
	t.Helper()
	f, err := os.Open(filepath.Join(dir, e.File))
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	g, err := gzip.NewReader(f)
	if err != nil {
		t.Fatal(err)
	}
	defer g.Close()
	var c Chunk
	if err := json.NewDecoder(g).Decode(&c); err != nil {
		t.Fatal(err)
	}
	return c
}

func TestStreamFramesWithLateHornAndEvents(t *testing.T) {
	dir := t.TempDir()
	st := newExtractorState(nil, osStore{}, dir, 5, 30, 0)
	s, err := newFrameSpool(osStore{}, dir, st.chunkDurationSec)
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
		if i == 3 {
			// The preceding window is already fully on disk before finalization.
			info, err := os.Stat(s.path(0))
			if err != nil || info.Size() == 0 {
				t.Fatalf("previous window was not flushed: %v", err)
			}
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
	// Still-active projectile started in the first window and is only resolved at EOF.
	st.trackingProjs[42] = &activeProjectile{ev: ProjectileEvent{Handle: 42, TStart: 129.6, TEnd: 131}}
	st.allPings = append(st.allPings, PingEvent{T: 130})
	st.allTrees = append(st.allTrees, TreeEvent{T: 160}) // event-only window
	m, err := st.finalizeAndWrite()
	if err != nil {
		t.Fatal(err)
	}
	if m.Schema != "dota2-3d-replay/v2" || m.Stats.TotalFrames != 5 || m.StartTime != -75 || m.EndTime != -44.8 || len(m.Chunks) != 3 {
		t.Fatalf("unexpected manifest: %+v", m)
	}
	c0 := readTestChunk(t, dir, m.Chunks[0])
	c1 := readTestChunk(t, dir, m.Chunks[1])
	c2 := readTestChunk(t, dir, m.Chunks[2])
	if len(c0.Frames) != 3 || len(c1.Frames) != 2 || c2.Frames == nil || len(c2.Frames) != 0 || c0.From != -75 || c0.To != -45.2 || c1.From != -45 || c1.To != -44.8 {
		t.Fatalf("unexpected chunk time bounds or frame counts: %+v", m.Chunks)
	}
	if len(c0.Projectiles) != 1 || c0.Projectiles[0].TStart != -45.4 || c0.Projectiles[0].TEnd != -44 || len(c1.Pings) != 1 || c1.Pings[0].T != -45 || len(c2.Trees) != 1 || c2.Trees[0].T != -15 {
		t.Fatal("late events were not bucketed and shifted with the frame clock")
	}
	for i, tc := range []struct {
		e    EntityFrame
		want *Inventory
	}{
		{c0.Frames[0].Entities[0], &items},
		{c0.Frames[1].Entities[0], nil},
		{c0.Frames[2].Entities[0], &empty},
		{c1.Frames[0].Entities[0], &empty},
		{c1.Frames[1].Entities[0], nil},
	} {
		if tc.e.K != KindHero || tc.e.X != float32(123.45678) || (tc.want == nil) != (tc.e.It == nil) || (tc.want != nil && *tc.want != *tc.e.It) {
			t.Fatalf("frame %d: unexpected entity or inventory: %+v", i, tc.e)
		}
	}
	s.close()
	if _, err := os.Stat(s.dir); !os.IsNotExist(err) {
		t.Fatalf("temporary spool remains: %v", err)
	}
}

func TestStreamWithoutHornAndWithClockRegression(t *testing.T) {
	dir := t.TempDir()
	st := newExtractorState(nil, osStore{}, dir, 5, 30, 0)
	s, err := newFrameSpool(osStore{}, dir, st.chunkDurationSec)
	if err != nil {
		t.Fatal(err)
	}
	defer s.close()
	st.frames = s
	for _, rawT := range []float64{25, 54.9, 55.1, 53, 55.2} {
		if err := s.begin(rawT); err != nil {
			t.Fatal(err)
		}
		if err := s.append(rawT, framePayload{Entities: []EntityFrame{{K: KindRune}}}); err != nil {
			t.Fatal(err)
		}
	}
	m, err := st.finalizeAndWrite()
	if err != nil {
		t.Fatal(err)
	}
	if m.StartTime != 0 || m.EndTime != 30.2 || len(m.Chunks) != 2 {
		t.Fatalf("unexpected fallback time bounds: %+v", m)
	}
	c := readTestChunk(t, dir, m.Chunks[0])
	if len(c.Frames) != 3 || c.Frames[0].T != 0 || c.Frames[1].T != 29.9 || c.Frames[2].T != 29.9 {
		t.Fatalf("revisited chunk lost a frame or broke ordering: %+v", c.Frames)
	}
}
