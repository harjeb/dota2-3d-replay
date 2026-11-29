package main

import (
	"math"
	"strings"

	"github.com/dotabuff/manta"
)

const (
	source2CellOrigin = 16384.0
	defaultCellSize   = 128.0
)

func round1(v float64) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return 0
	}
	return math.Round(v*10.0) / 10.0
}

// ComputeSource2Coord converts a Source 2 cell + local offset into world units.
func ComputeSource2Coord(cell uint64, vec float32, cellSize float64) float64 {
	if cellSize <= 0 {
		cellSize = defaultCellSize
	}
	return float64(cell)*cellSize + float64(vec) - source2CellOrigin
}

// ReadUint64 reads an unsigned integer property regardless of underlying numeric width.
func ReadUint64(e *manta.Entity, keys ...string) (uint64, bool) {
	for _, k := range keys {
		if v, ok := e.GetUint64(k); ok {
			return v, true
		}
		if v, ok := e.GetUint32(k); ok {
			return uint64(v), true
		}
		if v, ok := e.GetInt32(k); ok && v >= 0 {
			return uint64(v), true
		}
		if raw := e.Get(k); raw != nil {
			switch n := raw.(type) {
			case uint64:
				return n, true
			case uint32:
				return uint64(n), true
			case uint16:
				return uint64(n), true
			case uint8:
				return uint64(n), true
			case int32:
				if n >= 0 {
					return uint64(n), true
				}
			case int64:
				if n >= 0 {
					return uint64(n), true
				}
			}
		}
	}
	return 0, false
}

// ReadInt32 reads a signed integer property across common Source 2 numeric types.
func ReadInt32(e *manta.Entity, keys ...string) (int32, bool) {
	for _, k := range keys {
		if v, ok := e.GetInt32(k); ok {
			return v, true
		}
		if v, ok := e.GetUint32(k); ok {
			return int32(v), true
		}
		if v, ok := e.GetUint64(k); ok {
			return int32(v), true
		}
		if raw := e.Get(k); raw != nil {
			switch n := raw.(type) {
			case int32:
				return n, true
			case int64:
				return int32(n), true
			case uint32:
				return int32(n), true
			case uint64:
				return int32(n), true
			case uint8:
				return int32(n), true
			case int8:
				return int32(n), true
			case float32:
				return int32(math.Round(float64(n))), true
			}
		}
	}
	return 0, false
}

// ReadFloat64 reads a floating-point property.
func ReadFloat64(e *manta.Entity, keys ...string) (float64, bool) {
	for _, k := range keys {
		if v, ok := e.GetFloat32(k); ok {
			return float64(v), true
		}
		if raw := e.Get(k); raw != nil {
			switch n := raw.(type) {
			case float32:
				return float64(n), true
			case float64:
				return n, true
			case int32:
				return float64(n), true
			case uint32:
				return float64(n), true
			case uint64:
				return float64(n), true
			}
		}
	}
	return 0, false
}

// ReadWorldPos extracts full 3D Source 2 world coordinates (x, y, z) from an entity.
func ReadWorldPos(e *manta.Entity) (x, y, z float64, ok bool) {
	cellSize := defaultCellSize
	if bits, okBits := ReadUint64(e, "CBodyComponent.m_cellbits", "m_cellbits"); okBits && bits > 0 && bits <= 12 {
		cellSize = float64(uint64(1) << bits)
	}

	cx, okX := ReadUint64(e, "CBodyComponent.m_cellX", "m_cellX")
	cy, okY := ReadUint64(e, "CBodyComponent.m_cellY", "m_cellY")
	if okX && okY {
		vx, _ := ReadFloat64(e, "CBodyComponent.m_vecX", "m_vecX")
		vy, _ := ReadFloat64(e, "CBodyComponent.m_vecY", "m_vecY")
		cz, okZ := ReadUint64(e, "CBodyComponent.m_cellZ", "m_cellZ")
		vz, _ := ReadFloat64(e, "CBodyComponent.m_vecZ", "m_vecZ")
		x = ComputeSource2Coord(cx, float32(vx), cellSize)
		y = ComputeSource2Coord(cy, float32(vy), cellSize)
		if okZ {
			z = ComputeSource2Coord(cz, float32(vz), cellSize)
		} else {
			z = vz
		}
		// Reject wild uninitialized coordinates
		if math.Abs(x) > 32768 || math.Abs(y) > 32768 || math.Abs(z) > 16384 {
			return 0, 0, 0, false
		}
		return round1(x), round1(y), round1(z), true
	}

	// Fallback: direct m_vecOrigin vector
	for _, k := range []string{"CBodyComponent.m_vecOrigin", "m_vecOrigin"} {
		if raw := e.Get(k); raw != nil {
			if vec, okVec := raw.([]float32); okVec && len(vec) >= 2 {
				x = float64(vec[0])
				y = float64(vec[1])
				if len(vec) >= 3 {
					z = float64(vec[2])
				}
				return round1(x), round1(y), round1(z), true
			}
		}
	}
	return 0, 0, 0, false
}

// ReadYaw extracts the entity's facing yaw angle in degrees [0, 360).
func ReadYaw(e *manta.Entity) float64 {
	if y, ok := ReadFloat64(e, "CBodyComponent.m_angRotation[1]", "m_angRotation[1]"); ok {
		return normalizeDeg(y)
	}
	for _, k := range []string{"CBodyComponent.m_angRotation", "m_angRotation"} {
		if raw := e.Get(k); raw != nil {
			switch v := raw.(type) {
			case []float32:
				if len(v) >= 2 {
					return normalizeDeg(float64(v[1]))
				}
			case []float64:
				if len(v) >= 2 {
					return normalizeDeg(v[1])
				}
			}
		}
	}
	return 0
}

func normalizeDeg(deg float64) float64 {
	if math.IsNaN(deg) || math.IsInf(deg, 0) {
		return 0
	}
	r := math.Mod(deg, 360.0)
	if r < 0 {
		r += 360.0
	}
	return round1(r)
}

// ActivityFromNetworkActivity maps Source 2 m_NetworkActivity GameActivity_t codes
// to compact 3D animation activity codes. Returns (0, false) for unmapped values.
func ActivityFromNetworkActivity(netAct int32) (uint8, bool) {
	switch netAct {
	case 1500, 1501: // ACT_DOTA_IDLE, ACT_DOTA_IDLE_RARE
		return ActivityIdle, true
	case 1502: // ACT_DOTA_RUN
		return ActivityMove, true
	case 1503, 1504, 1505, 1666: // ACT_DOTA_ATTACK, ATTACK2, ATTACK_EVENT, ATTACK_STATUE
		return ActivityAttack, true
	case 1506: // ACT_DOTA_DIE
		return ActivityDead, true
	case 1510, 1511, 1512, 1513, 1514, 1515, // ACT_DOTA_CAST_ABILITY_1..6
		1519, 1520, 1521, 1522, 1523, 1524, 1525, // ACT_DOTA_CHANNEL_ABILITY_1..6 / variants
		1728: // ACT_DOTA_TELEPORT
		return ActivityCast, true
	default:
		return ActivityIdle, false
	}
}

// DecodeUnitStateFlags translates Source 2 m_nUnitState64 into compact Status bitmask.
func DecodeUnitStateFlags(state64 uint64, isFlying bool) uint32 {
	var flags uint32
	if state64&(1<<5) != 0 || state64&(1<<6) != 0 { // stunned or hexed
		flags |= StatusStunned
	}
	if state64&(1<<3) != 0 { // silenced
		flags |= StatusSilenced
	}
	if state64&(1<<9) != 0 || state64&(1<<42) != 0 { // magic immune or debuff immune
		flags |= StatusMagicImmune
	}
	if state64&(1<<7) != 0 { // invisible
		flags |= StatusInvisible
	}
	if state64&(1<<0) != 0 { // rooted
		flags |= StatusRooted
	}
	if state64&(1<<1) != 0 { // disarmed
		flags |= StatusDisarmed
	}
	if isFlying || state64&(1<<25) != 0 { // flying movement
		flags |= StatusFlying
	}
	return flags
}

// HandleToEntityIndex converts a Source 2 entity handle to its entity index (low 14 bits).
func HandleToEntityIndex(handle uint64) int32 {
	if handle == 0 || handle == 0xFFFFFFFF || handle == 0xFFFFFF || handle == 0x3FFF || handle == 0x1FFFFF {
		return -1
	}
	idx := int32(handle & 0x3FFF)
	if idx == 0x3FFF || idx <= 0 {
		return -1
	}
	return idx
}

// ClassifyEntity determines the 3D replay entity kind and clean name from a Source 2 class name.
func ClassifyEntity(e *manta.Entity) (kind EntityKind, name string, ok bool) {
	cls := e.GetClassName()
	switch {
	case strings.HasPrefix(cls, "CDOTA_Unit_Hero_"):
		heroSuffix := strings.ToLower(strings.TrimPrefix(cls, "CDOTA_Unit_Hero_"))
		// Check if illusion via m_hReplicatingOtherHeroModel (valid entity handle points to source hero;
		// real heroes carry invalid CHandle 0xFFFFFF / 0xFFFFFFFF / 0x3FFF).
		if rep, okRep := ReadUint64(e, "m_hReplicatingOtherHeroModel"); okRep && HandleToEntityIndex(rep) > 0 {
			return KindIllusion, "npc_dota_hero_" + heroSuffix, true
		}
		return KindHero, "npc_dota_hero_" + heroSuffix, true

	case cls == "CDOTA_BaseNPC_Tower":
		return KindBuilding, resolveUnitName(e, "dota_tower"), true
	case cls == "CDOTA_BaseNPC_Barracks":
		return KindBuilding, resolveUnitName(e, "dota_barracks"), true
	case cls == "CDOTA_BaseNPC_Fort":
		return KindBuilding, resolveUnitName(e, "dota_ancient"), true
	case cls == "CDOTA_Unit_Fountain":
		return KindBuilding, "dota_fountain", true
	case cls == "CDOTA_BaseNPC_Watch_Tower":
		return KindBuilding, "dota_outpost", true
	case cls == "CDOTA_BaseNPC_LotusPool" || cls == "CDOTA_BaseNPC_Twin_Gate":
		return KindBuilding, strings.ToLower(strings.TrimPrefix(cls, "CDOTA_BaseNPC_")), true
	case cls == "CDOTA_BaseNPC_Building":
		return KindBuilding, resolveUnitName(e, "dota_building"), true

	case cls == "CDOTA_BaseNPC_Creep_Lane" || cls == "CDOTA_BaseNPC_Creep_Siege":
		return KindCreep, resolveUnitName(e, strings.ToLower(strings.TrimPrefix(cls, "CDOTA_BaseNPC_"))), true

	case cls == "CDOTA_Unit_Roshan":
		return KindNeutral, "npc_dota_roshan", true
	case cls == "CDOTA_Unit_Miniboss":
		return KindNeutral, "npc_dota_miniboss", true
	case cls == "CDOTA_BaseNPC_Creep_Neutral":
		return KindNeutral, resolveUnitName(e, "npc_dota_neutral"), true

	case cls == "CDOTA_NPC_Observer_Ward":
		return KindWard, "observer_ward", true
	case cls == "CDOTA_NPC_Observer_Ward_TrueSight":
		return KindWard, "sentry_ward", true

	case cls == "CDOTA_Unit_Courier":
		return KindCourier, "npc_dota_courier", true

	case cls == "CDOTA_Item_Rune":
		runeType, _ := ReadInt32(e, "m_iRuneType")
		return KindRune, runeTypeName(runeType), true

	case cls == "CDOTA_BaseNPC_Creep" ||
		cls == "CDOTA_BaseNPC_Additive" ||
		cls == "CDOTA_Unit_SpiritBear" ||
		cls == "CDOTA_Unit_VisageFamiliar" ||
		cls == "CDOTA_Unit_Broodmother_Web" ||
		cls == "CDOTA_BaseNPC_Venomancer_PlagueWard" ||
		cls == "CDOTA_BaseNPC_ShadowShaman_SerpentWard" ||
		cls == "CDOTA_Unit_Undying_Tombstone" ||
		cls == "CDOTA_BaseNPC_Invoker_Forged_Spirit":
		return KindSummon, resolveUnitName(e, strings.ToLower(strings.TrimPrefix(cls, "CDOTA_"))), true
	}
	return KindUnknown, "", false
}

func resolveUnitName(e *manta.Entity, fallback string) string {
	for _, k := range []string{"m_pEntity.m_nameStringTableIndex", "m_pEntity.m_nameStringableIndex", "m_iszUnitName"} {
		if s, ok := e.GetString(k); ok && s != "" {
			return s
		}
	}
	return fallback
}

func runeTypeName(t int32) string {
	switch t {
	case 0:
		return "rune_doubledamage"
	case 1:
		return "rune_haste"
	case 2:
		return "rune_illusion"
	case 3:
		return "rune_invis"
	case 4:
		return "rune_regen"
	case 5:
		return "rune_bounty"
	case 6:
		return "rune_arcane"
	case 7:
		return "rune_water"
	case 8:
		return "rune_xp"
	case 9:
		return "rune_shield"
	default:
		return "rune_unknown"
	}
}

func classifyBuildingKind(cls, name string) string {
	l := strings.ToLower(cls + " " + name)
	switch {
	case strings.Contains(l, "fort") || strings.Contains(l, "ancient"):
		return "ancient"
	case strings.Contains(l, "fountain"):
		return "fountain"
	case strings.Contains(l, "barracks") || strings.Contains(l, "rax"):
		return "barracks"
	case strings.Contains(l, "watch_tower") || strings.Contains(l, "outpost"):
		return "outpost"
	case strings.Contains(l, "tower"):
		return "tower"
	default:
		return "filler"
	}
}
