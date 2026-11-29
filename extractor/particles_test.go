package main

import "testing"

type testBitWriter struct {
	buf []byte
	pos uint
}

func (w *testBitWriter) writeBits(v uint64, n uint) {
	for i := uint(0); i < n; i++ {
		if w.pos>>3 >= uint(len(w.buf)) {
			w.buf = append(w.buf, 0)
		}
		if (v>>i)&1 == 1 {
			w.buf[w.pos>>3] |= 1 << (w.pos & 7)
		}
		w.pos++
	}
}

func (w *testBitWriter) writeUBitVar(v uint32) {
	switch {
	case v < 16:
		w.writeBits(uint64(v), 6)
	case v < 1<<8:
		w.writeBits(uint64(v&15)|16, 6)
		w.writeBits(uint64(v>>4), 4)
	case v < 1<<12:
		w.writeBits(uint64(v&15)|32, 6)
		w.writeBits(uint64(v>>4), 8)
	default:
		w.writeBits(uint64(v&15)|48, 6)
		w.writeBits(uint64(v>>4), 28)
	}
}

func (w *testBitWriter) writeVarUint32(v uint32) {
	for {
		b := v & 0x7f
		v >>= 7
		if v != 0 {
			w.writeBits(uint64(b|0x80), 8)
		} else {
			w.writeBits(uint64(b), 8)
			return
		}
	}
}

func TestPacketBitReaderRoundTrip(t *testing.T) {
	w := &testBitWriter{}
	msgs := []struct {
		tp   uint32
		body []byte
	}{
		{4, []byte{0x01, 0x02}},
		{145, []byte{0x08, 0x05, 0x10, 0x2a}},
		{489, make([]byte, 200)},
		{3000, []byte{0xff}},
	}
	for _, m := range msgs {
		w.writeUBitVar(m.tp)
		w.writeVarUint32(uint32(len(m.body)))
		for _, b := range m.body {
			w.writeBits(uint64(b), 8)
		}
	}
	r := &packetBitReader{buf: w.buf}
	for i, m := range msgs {
		tp := r.readUBitVar()
		size := int(r.readVarUint32())
		if tp != m.tp || size != len(m.body) {
			t.Fatalf("msg %d: got type=%d size=%d, want type=%d size=%d", i, tp, size, m.tp, len(m.body))
		}
		body := r.readBytes(size)
		for j := range body {
			if body[j] != m.body[j] {
				t.Fatalf("msg %d byte %d mismatch: %#x != %#x", i, j, body[j], m.body[j])
			}
		}
	}
	if r.remBits() >= 8 {
		t.Fatalf("expected stream fully consumed, %d bits left", r.remBits())
	}
}
