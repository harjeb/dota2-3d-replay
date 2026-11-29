package main

import (
	"bufio"
	"bytes"
	"compress/gzip"
	_ "embed"
	"sync"
)

// Source2ResourceSeed is the standard 64-bit MurmurHash2B seed used by Source 2
// resource IDs (RERL blocks and CUserMsg_ParticleManager particle_name_index).
const Source2ResourceSeed uint32 = 0xEDABCDEF

//go:embed particle_names.txt.gz
var particleNamesGZ []byte

var (
	particleDictOnce sync.Once
	particleDictMap  map[uint64]string
)

// MurmurHash64B computes the canonical 64-bit MurmurHash2B hash matching Source 2's
// compiled resource identifier hashing (`((uint64(h1) << 32) | uint64(h2))`).
func MurmurHash64B(data []byte, seed uint32) uint64 {
	const m uint32 = 0x5bd1e995
	const r = 24

	n := len(data)
	h1 := seed ^ uint32(n)
	var h2 uint32

	i := 0
	for n-i >= 8 {
		k1 := uint32(data[i]) | uint32(data[i+1])<<8 | uint32(data[i+2])<<16 | uint32(data[i+3])<<24
		k1 *= m
		k1 ^= k1 >> r
		k1 *= m
		h1 *= m
		h1 ^= k1
		i += 4

		k2 := uint32(data[i]) | uint32(data[i+1])<<8 | uint32(data[i+2])<<16 | uint32(data[i+3])<<24
		k2 *= m
		k2 ^= k2 >> r
		k2 *= m
		h2 *= m
		h2 ^= k2
		i += 4
	}

	if n-i >= 4 {
		k1 := uint32(data[i]) | uint32(data[i+1])<<8 | uint32(data[i+2])<<16 | uint32(data[i+3])<<24
		k1 *= m
		k1 ^= k1 >> r
		k1 *= m
		h1 *= m
		h1 ^= k1
		i += 4
	}

	switch n - i {
	case 3:
		h2 ^= uint32(data[i+2]) << 16
		fallthrough
	case 2:
		h2 ^= uint32(data[i+1]) << 8
		fallthrough
	case 1:
		h2 ^= uint32(data[i])
		h2 *= m
	}

	h1 ^= h2 >> 18
	h1 *= m
	h2 ^= h1 >> 22
	h2 *= m
	h1 ^= h2 >> 17
	h1 *= m
	h2 ^= h1 >> 19
	h2 *= m

	return (uint64(h1) << 32) | uint64(h2)
}

func initParticleDict() {
	particleDictMap = make(map[uint64]string, 90000)
	if len(particleNamesGZ) == 0 {
		return
	}
	zr, err := gzip.NewReader(bytes.NewReader(particleNamesGZ))
	if err != nil {
		return
	}
	defer zr.Close()

	sc := bufio.NewScanner(zr)
	sc.Buffer(make([]byte, 0, 64*1024), 1024*1024)
	for sc.Scan() {
		stem := sc.Text()
		if stem == "" {
			continue
		}
		full := stem + ".vpcf"
		h := MurmurHash64B([]byte(full), Source2ResourceSeed)
		particleDictMap[h] = full
	}
}

// LookupParticleName resolves a Source 2 particle_name_index 64-bit hash to its
// `.vpcf` resource path using the embedded VPK dictionary.
func LookupParticleName(hash uint64) (string, bool) {
	particleDictOnce.Do(initParticleDict)
	name, ok := particleDictMap[hash]
	return name, ok
}
