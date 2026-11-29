package main

import (
	"fmt"
	"os"
	"path/filepath"
	"slices"
)

func (st *extractorState) writeChunks(particles []ParticleEvent, startT, shift float64) ([]ChunkIndexEntry, error) {
	s := st.frames
	if err := s.flush(); err != nil {
		return nil, err
	}
	chunks := make(map[int]*chunkMetadata, len(s.counts))
	getChunk := func(idx int) *chunkMetadata {
		c := chunks[idx]
		if c == nil {
			from := round1(startT + float64(idx)*s.seconds)
			c = &chunkMetadata{
				Index:       idx,
				From:        from,
				To:          round1(from + s.seconds),
				Projectiles: []ProjectileEvent{},
				Events:      []SpatialEvent{},
				Pings:       []PingEvent{},
				Trees:       []TreeEvent{},
				Particles:   []ParticleEvent{},
			}
			chunks[idx] = c
		}
		return c
	}
	for idx := range s.counts {
		getChunk(idx)
	}
	// Bucket events by the same raw clock as the frames, then shift their wire times.
	for _, pr := range st.allProjectiles {
		c := getChunk(s.indexOf(pr.TStart))
		pr.TStart, pr.TEnd = round1(pr.TStart-shift), round1(pr.TEnd-shift)
		c.Projectiles = append(c.Projectiles, pr)
	}
	for _, ev := range st.allEvents {
		c := getChunk(s.indexOf(ev.T))
		ev.T = round1(ev.T - shift)
		c.Events = append(c.Events, ev)
	}
	for _, pg := range st.allPings {
		c := getChunk(s.indexOf(pg.T))
		pg.T = round1(pg.T - shift)
		c.Pings = append(c.Pings, pg)
	}
	for _, tr := range st.allTrees {
		c := getChunk(s.indexOf(tr.T))
		tr.T = round1(tr.T - shift)
		c.Trees = append(c.Trees, tr)
	}
	for _, pe := range particles {
		idx := s.indexOf(pe.T0)
		pe.T0, pe.T1 = round1(pe.T0-shift), round1(pe.T1-shift)
		if pe.T1 < startT {
			continue
		}
		c := getChunk(idx)
		c.Particles = append(c.Particles, pe)
	}

	indices := make([]int, 0, len(chunks))
	for idx := range chunks {
		indices = append(indices, idx)
	}
	slices.Sort(indices)
	entries := make([]ChunkIndexEntry, 0, len(indices))
	w := newChunkWriter()
	staged := filepath.Join(s.dir, "chunks")
	if err := os.Mkdir(staged, 0o755); err != nil {
		return nil, err
	}
	for _, idx := range indices {
		c := chunks[idx]
		name := fmt.Sprintf("chunk_%03d.json.gz", idx)
		if err := w.write(filepath.Join(staged, name), c, s, shift); err != nil {
			return nil, fmt.Errorf("chunk %d: %w", idx, err)
		}
		if s.counts[idx] > 0 {
			if err := os.Remove(s.path(idx)); err != nil {
				return nil, err
			}
		}
		entries = append(entries, ChunkIndexEntry{
			Index: idx, From: c.From, To: c.To, Frames: s.counts[idx], File: "chunks/" + name,
		})
	}
	if err := os.MkdirAll(filepath.Join(st.outDir, "chunks"), 0o755); err != nil {
		return nil, err
	}
	for _, entry := range entries {
		if err := os.Rename(filepath.Join(s.dir, entry.File), filepath.Join(st.outDir, entry.File)); err != nil {
			return nil, err
		}
	}
	return entries, nil
}
