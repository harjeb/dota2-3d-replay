package main

import (
	"testing"

	"github.com/dotabuff/manta"
	"github.com/dotabuff/manta/dota"
	"google.golang.org/protobuf/proto"
)

func TestMurmurHash64BKnownResource(t *testing.T) {
	// Verified directly against pak01_dir.vpk RERL block of pudge_meathook_dragonclaw.vpcf_c
	path := "particles/econ/items/pudge/pudge_dragonclaw/pudge_meathook_dragonclaw_chain.vpcf"
	const want uint64 = 0x0e2fcaeb79dfe506
	got := MurmurHash64B([]byte(path), Source2ResourceSeed)
	if got != want {
		t.Fatalf("MurmurHash64B(%q) = %#018x, want %#018x", path, got, want)
	}
}

func TestParticleDictLookupAndMatch9103756331(t *testing.T) {
	cases := []string{
		"particles/units/heroes/hero_pudge/pudge_meathook.vpcf",
		"particles/units/heroes/hero_spectre/spectre_dispersion.vpcf",
		"particles/units/heroes/hero_lion/lion_spell_impale_ground.vpcf",
		"particles/neutral_fx/generic_creep_sleep.vpcf",
	}
	for _, want := range cases {
		h := MurmurHash64B([]byte(want), Source2ResourceSeed)
		got, ok := LookupParticleName(h)
		if !ok || got != want {
			t.Fatalf("LookupParticleName(%#x) = (%q, %v), want (%q, true)", h, got, ok, want)
		}
	}

	// Check raw unfiltered particle_name_index hashes from real replay 9103756331
	demPath := `F:/dota2-3d-replay/data/replays/9103756331/9103756331_53267123.dem.bz2`
	reader, cleanup, _, _, err := openReplayStream(demPath)
	if err != nil {
		t.Skipf("replay fixture not present: %v", err)
	}
	defer cleanup()
	p, err := manta.NewStreamParser(reader)
	if err != nil {
		t.Fatalf("parser: %v", err)
	}
	seen := make(map[uint64]bool, 256)
	p.Callbacks.OnCDemoPacket(func(m *dota.CDemoPacket) error {
		r := &packetBitReader{buf: m.GetData()}
		for r.remBits() >= 8 {
			tp := r.readUBitVar()
			size := int(r.readVarUint32())
			if size*8 > r.remBits() || size < 0 {
				break
			}
			if tp != msgBaseParticleManager && tp != msgDotaParticleManager {
				r.pos += uint(size) * 8
				continue
			}
			pm := &dota.CUserMsg_ParticleManager{}
			if proto.Unmarshal(r.readBytes(size), pm) == nil {
				if cp := pm.GetCreateParticle(); cp != nil {
					seen[cp.GetParticleNameIndex()] = true
				}
			}
		}
		return nil
	})
	_ = p.Start()
	matched := 0
	for h := range seen {
		if _, ok := LookupParticleName(h); ok {
			matched++
		}
	}
	t.Logf("Unfiltered replay 9103756331 particle_name_index resolved: %d/%d", matched, len(seen))
	if len(seen) > 0 && matched*100/len(seen) < 95 {
		t.Fatalf("expected >=95%% raw particle resolution, got %d/%d", matched, len(seen))
	}
}
