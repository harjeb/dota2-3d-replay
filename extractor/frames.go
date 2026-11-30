package main

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"strconv"
)

// frameSpool keeps one reusable sample and a buffered writer for the current
// 30-second window. Only small per-window counters survive in memory. Late
// events and the final horn offset are merged on a sequential read of each window.
type frameSpool struct {
	store   outputStore
	dir     string
	seconds float64
	active  int
	file    io.WriteCloser
	writer  *bufio.Writer
	encoded bytes.Buffer
	encoder *json.Encoder

	entities    []EntityFrame
	ids         []int32
	inventories map[int32]Inventory
	counts      map[int]int
	total       int
	firstRawT   float64
	lastRawT    float64
	err         error
}

func newFrameSpool(store outputStore, outDir string, chunkSec int) (*frameSpool, error) {
	dir, err := store.MkdirTemp(outDir, ".extract-frames-")
	if err != nil {
		return nil, err
	}
	s := &frameSpool{
		store:       store,
		dir:         dir,
		seconds:     float64(chunkSec),
		writer:      bufio.NewWriterSize(io.Discard, 256*1024),
		inventories: make(map[int32]Inventory, 16),
		counts:      make(map[int]int),
	}
	s.encoder = json.NewEncoder(&s.encoded)
	return s, nil
}

func (s *frameSpool) close() {
	if s.file != nil {
		_ = s.file.Close()
		s.file = nil
	}
	_ = s.store.RemoveAll(s.dir)
}

func (s *frameSpool) indexOf(rawT float64) int {
	return max(0, int(math.Floor((rawT-s.firstRawT)/s.seconds)))
}

func (s *frameSpool) path(index int) string {
	return joinSlash(s.dir, fmt.Sprintf("frames_%03d.tmp", index))
}

func (s *frameSpool) flush() error {
	if s.file == nil {
		return nil
	}
	err := errors.Join(s.writer.Flush(), s.file.Close())
	s.file = nil
	return err
}

func (s *frameSpool) begin(rawT float64) error {
	if s.total == 0 {
		s.firstRawT = rawT
	}
	index := s.indexOf(rawT)
	if s.file != nil && s.active == index {
		return nil
	}
	if err := s.flush(); err != nil {
		return err
	}
	// Append also handles a replay whose raw clock briefly moves backwards.
	f, err := s.store.OpenAppend(s.path(index))
	if err != nil {
		return err
	}
	s.active, s.file = index, f
	s.writer.Reset(f)
	clear(s.inventories) // every chunk can be fetched/seeked independently
	return nil
}

func (s *frameSpool) inventoryDelta(id int32, inv Inventory) *Inventory {
	if prev, ok := s.inventories[id]; ok && prev == inv {
		return nil
	}
	s.inventories[id] = inv
	snapshot := new(Inventory)
	*snapshot = inv
	return snapshot
}

func (s *frameSpool) append(rawT float64, f framePayload) error {
	s.encoded.Reset()
	if err := s.encoder.Encode(f); err != nil {
		return err
	}
	// Spool layout: raw time and byte length, then one JSON object (without t).
	var header [12]byte
	binary.LittleEndian.PutUint64(header[:8], math.Float64bits(rawT))
	binary.LittleEndian.PutUint32(header[8:], uint32(s.encoded.Len()))
	if _, err := s.writer.Write(header[:]); err != nil {
		return err
	}
	if _, err := s.writer.Write(s.encoded.Bytes()); err != nil {
		return err
	}
	s.counts[s.active]++
	s.total++
	s.lastRawT = max(s.firstRawT, s.lastRawT, rawT)
	return nil
}

// chunkWriter reuses compression and frame buffers across all chunks. The
// frames are copied straight into gzip while injecting their match-clock time.
// Chunk metadata comes after frames on the wire because From/To are then known.
type chunkWriter struct {
	store   outputStore
	gzip    *gzip.Writer
	reader  *bufio.Reader
	payload []byte
}

func newChunkWriter(store outputStore) *chunkWriter {
	gw, _ := gzip.NewWriterLevel(io.Discard, gzip.BestSpeed)
	return &chunkWriter{store: store, gzip: gw, reader: bufio.NewReaderSize(bytes.NewReader(nil), 256*1024)}
}

func (w *chunkWriter) write(path string, c *chunkMetadata, s *frameSpool, shift float64) (err error) {
	out, err := w.store.Create(path)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, out.Close()) }()
	w.gzip.Reset(out)
	if _, err := io.WriteString(w.gzip, `{"frames":[`); err != nil {
		return err
	}
	if count := s.counts[c.Index]; count > 0 {
		if err := w.copyFrames(c, s.path(c.Index), count, shift); err != nil {
			return err
		}
	}
	meta, err := json.Marshal(c)
	if err != nil {
		return err
	}
	if _, err := io.WriteString(w.gzip, `],`); err != nil {
		return err
	}
	if _, err := w.gzip.Write(meta[1:]); err != nil {
		return err
	}
	return w.gzip.Close()
}

func (w *chunkWriter) copyFrames(c *chunkMetadata, path string, count int, shift float64) error {
	in, err := w.store.Open(path)
	if err != nil {
		return err
	}
	defer in.Close()
	w.reader.Reset(in)
	var header [12]byte
	var prefix [64]byte
	for i := 0; i < count; i++ {
		if _, err := io.ReadFull(w.reader, header[:]); err != nil {
			return err
		}
		t := round1(math.Float64frombits(binary.LittleEndian.Uint64(header[:8])) - shift)
		n := int(binary.LittleEndian.Uint32(header[8:]))
		if cap(w.payload) < n {
			w.payload = make([]byte, n)
		}
		payload := w.payload[:n]
		if _, err := io.ReadFull(w.reader, payload); err != nil {
			return err
		}
		p := prefix[:0]
		if i == 0 {
			c.From = t
		} else {
			p = append(p, ',')
			t = max(c.To, t) // keep interpolation monotone if the demo clock regresses
		}
		c.To = t
		p = append(p, `{"t":`...)
		p = strconv.AppendFloat(p, t, 'f', -1, 64)
		p = append(p, ',')
		if _, err := w.gzip.Write(p); err != nil {
			return err
		}
		if _, err := w.gzip.Write(payload[1 : len(payload)-1]); err != nil { // omit opening brace and Encoder newline
			return err
		}
	}
	return nil
}
