package main

import (
	"math"
	"testing"
)

func TestComputeSource2Coord(t *testing.T) {
	// Cell 128, vec 0 -> world 0.0 (origin)
	if got := ComputeSource2Coord(128, 0, 128); math.Abs(got-0) > 1e-6 {
		t.Fatalf("expected 0, got %v", got)
	}
	// River Z: cell 129, vec 0 -> 128.0
	if got := ComputeSource2Coord(129, 0, 128); math.Abs(got-128) > 1e-6 {
		t.Fatalf("expected 128, got %v", got)
	}
	// Radiant highground: cell 131, vec 0 -> 384.0
	if got := ComputeSource2Coord(131, 0, 128); math.Abs(got-384) > 1e-6 {
		t.Fatalf("expected 384, got %v", got)
	}
	// Negative X: cell 72, vec 64.5 -> 72*128 + 64.5 - 16384 = -7103.5
	if got := ComputeSource2Coord(72, 64.5, 128); math.Abs(got-(-7103.5)) > 1e-4 {
		t.Fatalf("expected -7103.5, got %v", got)
	}
}

func TestNormalizeDeg(t *testing.T) {
	if got := normalizeDeg(-90); got != 270 {
		t.Fatalf("expected 270, got %v", got)
	}
	if got := normalizeDeg(450.25); got != 90.3 {
		t.Fatalf("expected 90.3, got %v", got)
	}
}

func TestDecodeUnitStateFlags(t *testing.T) {
	// Stunned (bit 5) + Debuff Immune (bit 42) + Flying (isFlying=true)
	mask := uint64(1<<5) | uint64(1<<42)
	flags := DecodeUnitStateFlags(mask, true)
	if flags&StatusStunned == 0 {
		t.Fatal("expected StatusStunned")
	}
	if flags&StatusMagicImmune == 0 {
		t.Fatal("expected StatusMagicImmune from debuff immune bit 42")
	}
	if flags&StatusFlying == 0 {
		t.Fatal("expected StatusFlying")
	}
	if flags&StatusSilenced != 0 {
		t.Fatal("unexpected StatusSilenced")
	}
}

func TestHandleToEntityIndex(t *testing.T) {
	for _, invalid := range []uint64{0, 0x3FFF, 0x1FFFFF, 0xFFFFFF, 0xFFFFFFFF} {
		if got := HandleToEntityIndex(invalid); got != -1 {
			t.Fatalf("expected -1 for invalid handle %#x, got %d", invalid, got)
		}
	}
	if got := HandleToEntityIndex(0x00420000 | 315); got != 315 {
		t.Fatalf("expected 315, got %d", got)
	}
	if got := HandleToEntityIndex(0x770592); got != 0x592 {
		t.Fatalf("expected %d, got %d", 0x592, got)
	}
}

func TestNormHeroKey(t *testing.T) {
	if got := normHeroKey("npc_dota_hero_spirit_breaker"); got != "spiritbreaker" {
		t.Fatalf("expected spiritbreaker, got %q", got)
	}
	if got := normHeroKey("CDOTA_Unit_Hero_SpiritBreaker"); got == "" {
		t.Fatal("unexpected empty normHeroKey")
	}
}

func TestStringInterner(t *testing.T) {
	si := newStringInterner()
	a := si.Intern("npc_dota_hero_axe")
	b := si.Intern("npc_dota_hero_lina")
	a2 := si.Intern("npc_dota_hero_axe")
	empty := si.Intern("dota_unknown")
	if a != 0 || b != 1 || a2 != 0 || empty != -1 {
		t.Fatalf("unexpected intern indices: a=%d b=%d a2=%d empty=%d", a, b, a2, empty)
	}
}

func TestActivityFromNetworkActivity(t *testing.T) {
	cases := []struct {
		netAct int32
		want   uint8
		ok     bool
	}{
		{1500, ActivityIdle, true},
		{1502, ActivityMove, true},
		{1503, ActivityAttack, true},
		{1504, ActivityAttack, true},
		{1505, ActivityAttack, true},
		{1506, ActivityDead, true},
		{1510, ActivityCast, true},
		{1523, ActivityCast, true},
		{1728, ActivityCast, true},
		{1534, ActivityIdle, false}, // ACT_DOTA_SPAWN should not trigger cast
	}
	for _, tc := range cases {
		got, ok := ActivityFromNetworkActivity(tc.netAct)
		if ok != tc.ok || (ok && got != tc.want) {
			t.Fatalf("ActivityFromNetworkActivity(%d) = (%d, %v), want (%d, %v)", tc.netAct, got, ok, tc.want, tc.ok)
		}
	}
}
