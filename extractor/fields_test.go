package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/dotabuff/manta"
)

// TestDumpAbilityAndItemFields prints the raw properties of live ability and item entities.
//
// Field names and semantics are not documented and differ between patches: a cooldown may be
// "remaining" or "end timestamp", and a wrong name reads as zero rather than failing. Run it
// against a real replay before trusting any cooldown extraction:
//
//	DUMP_DEM=../data/replays/<id>/<file>.dem.bz2 go test ./... -run TestDumpAbilityFields -v
func TestDumpAbilityAndItemFields(t *testing.T) {
	dem := os.Getenv("DUMP_DEM")
	if dem == "" {
		matches, _ := filepath.Glob("../data/replays/*/*.dem*")
		if len(matches) == 0 {
			t.Skip("set DUMP_DEM to a replay file")
		}
		dem = matches[0]
	}
	// The stored replay is compressed; reuse the extractor's own magic-byte sniffing.
	reader, cleanup, format, _, err := openReplayStream(dem)
	if err != nil {
		t.Fatalf("open %s: %v", dem, err)
	}
	defer cleanup()
	t.Logf("replay %s (%s)", filepath.Base(dem), format)

	abilityCandidates := []string{
		"m_flCooldown", "m_fCooldown", "m_flCooldownLength", "m_flCooldownStart",
		"m_flCooldownEnd", "m_iLevel", "m_bInAbilityPhase", "m_flCastStartTime",
		"m_flChannelStartTime", "m_iManaCost", "m_bHidden", "m_bAutoCastState",
	}
	itemCandidates := []string{
		"m_flCooldown", "m_fCooldown", "m_flCooldownLength", "m_flCooldownStart",
		"m_iCurrentCharges", "m_iStackCount", "m_bDisassembled", "m_bToggleState",
		"m_iSharability", "m_bPurchasable", "m_iLevel",
	}

	seenAbilities, seenItems := 0, 0
	dump := func(prefix string, e *manta.Entity, candidates []string) {
		fmt.Printf("--- %s class=%s index=%d\n", prefix, e.GetClassName(), e.GetIndex())
		for _, name := range candidates {
			v := e.Get(name)
			if v == nil {
				continue
			}
			fmt.Printf("      %-26s = %v  (%T)\n", name, v, v)
		}
	}

	p, err := manta.NewStreamParser(reader)
	if err != nil {
		t.Fatalf("parser: %v", err)
	}
	if err := p.Start(); err != nil {
		t.Logf("parser stopped: %v", err)
	}

	// FilterEntity walks everything the parser loaded, so no entity callback is needed.
	for _, e := range p.FilterEntity(func(e *manta.Entity) bool {
		return strings.HasPrefix(e.GetClassName(), "CDOTA_Ability_")
	}) {
		if seenAbilities >= 4 {
			break
		}
		seenAbilities++
		dump("ability", e, abilityCandidates)
	}
	for _, e := range p.FilterEntity(func(e *manta.Entity) bool {
		return strings.HasPrefix(e.GetClassName(), "CDOTA_Item_")
	}) {
		if seenItems >= 4 {
			break
		}
		seenItems++
		dump("item", e, itemCandidates)
	}

	fmt.Printf("dumped %d ability and %d item entities\n", seenAbilities, seenItems)
	if seenAbilities == 0 {
		t.Skip("no ability entities in this replay")
	}
}
