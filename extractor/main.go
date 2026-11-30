package main

import (
	"bufio"
	"compress/bzip2"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/dotabuff/manta"
	"github.com/dotabuff/manta/dota"
	"github.com/klauspost/compress/zstd"
)

type stringInterner struct {
	list  []string
	index map[string]int32
}

func newStringInterner() *stringInterner {
	return &stringInterner{
		list:  make([]string, 0, 256),
		index: make(map[string]int32, 256),
	}
}

func (s *stringInterner) Intern(val string) int32 {
	if val == "" || val == "dota_unknown" {
		return -1
	}
	if i, ok := s.index[val]; ok {
		return i
	}
	i := int32(len(s.list))
	s.list = append(s.list, val)
	s.index[val] = i
	return i
}

type trackedPos struct {
	x, y, z float64
}

type activeProjectile struct {
	ev ProjectileEvent
}

type extractorState struct {
	parser           *manta.Parser
	strings          *stringInterner
	store            outputStore
	outDir           string
	sampleHz         int
	chunkDurationSec int
	matchIDOverride  uint64

	tickInterval  float64
	serverTick    uint32
	mapName       string
	matchID       uint64
	gameMode      int32
	gameWinner    int32
	gameStartTime float64 // raw m_flGameStartTime
	gameTime      float64 // raw m_fGameTime
	hasGameStart  bool
	isPaused      bool
	timeOfDay     float64
	isNightForced bool

	radiantScore int32
	direScore    int32

	gamerules      *manta.Entity
	playerResource *manta.Entity
	dataRadiant    *manta.Entity
	dataDire       *manta.Entity

	// Active spatial entities keyed by entity index
	spatial   map[int32]*manta.Entity
	prevPos   map[int32]trackedPos
	seenEnts  map[int32]bool
	buildings map[int32]BuildingDescriptor
	heroes    map[int32]HeroDescriptor

	// Player names from CDemoFileInfo or PlayerResource
	playerNamesByHero map[string]string
	playerTeamBySlot  map[int32]int32

	// Recent activity timestamps (raw gameTime) for animation hints
	lastCastAt       map[string]float64
	lastAttackAt     map[string]float64
	lastCastAtByID   map[int32]float64
	lastAttackAtByID map[int32]float64

	// Active projectiles awaiting Destroy/Expire
	linearProjs   map[int32]*activeProjectile
	trackingProjs map[int32]*activeProjectile

	// Active Source 2 particle effects (spell / item VFX) keyed by particle index
	activeParticles   map[uint32]*activeParticle
	finishedParticles []finishedParticle

	frames *frameSpool

	// Events remain buffered until we can assign late records to their chunks.
	allProjectiles []ProjectileEvent
	allEvents      []SpatialEvent
	allPings       []PingEvent
	allTrees       []TreeEvent
	timeline       []TimelineMarker
	goldByMinute   map[int][2]int32 // minute -> [radiantNW, direNW]

	worldBounds   WorldBounds
	hasBounds     bool
	hasNonZeroZ   bool
	hasVisionMask bool

	lastSampleTick uint32
	sampleStepTick uint32
	// lastSampleTime is the match clock of the previous sample; sampling is paced by this
	// rather than by tick counts.
	lastSampleTime float64
	sourceFormat   string
	demFile        string
	demBytes       int64

	// onProgress, when set, receives the current match clock during parsing. The wasm host
	// uses it to report progress; the CLI leaves it nil.
	onProgress    func(gameSeconds float64)
	progressTicks uint32
}

// maxRequestedHz is the highest sampling rate a caller may ask for.
//
// A Dota 2 replay stores one snapshot per server tick (30/s), so the achievable output rate is
// capped by that, not by this constant: asking for 60 Hz yields one frame per tick, i.e. 30 Hz.
// The request is still accepted (and reported in the manifest) so clients can offer the option
// without having to know the replay's tick rate up front.
const maxRequestedHz = 60

func newExtractorState(p *manta.Parser, store outputStore, outDir string, sampleHz, chunkSec int, matchID uint64) *extractorState {
	if sampleHz < 1 {
		sampleHz = 15
	}
	if sampleHz > maxRequestedHz {
		sampleHz = maxRequestedHz
	}
	if chunkSec < 10 {
		chunkSec = 30
	}
	return &extractorState{
		parser:            p,
		strings:           newStringInterner(),
		store:             store,
		outDir:            outDir,
		sampleHz:          sampleHz,
		chunkDurationSec:  chunkSec,
		matchIDOverride:   matchID,
		tickInterval:      1.0 / 30.0,
		sampleStepTick:    uint32(math.Max(1, math.Round(30.0/float64(sampleHz)))),
		spatial:           make(map[int32]*manta.Entity, 512),
		prevPos:           make(map[int32]trackedPos, 512),
		seenEnts:          make(map[int32]bool, 4096),
		buildings:         make(map[int32]BuildingDescriptor, 64),
		heroes:            make(map[int32]HeroDescriptor, 16),
		playerNamesByHero: make(map[string]string, 16),
		playerTeamBySlot:  make(map[int32]int32, 16),
		lastCastAt:        make(map[string]float64, 32),
		lastAttackAt:      make(map[string]float64, 32),
		lastCastAtByID:    make(map[int32]float64, 128),
		lastAttackAtByID:  make(map[int32]float64, 128),
		linearProjs:       make(map[int32]*activeProjectile, 64),
		trackingProjs:     make(map[int32]*activeProjectile, 128),
		activeParticles:   make(map[uint32]*activeParticle, 256),
		goldByMinute:      make(map[int][2]int32, 120),
	}
}

// effectiveSampleHz is the rate actually written to chunks, measured rather than assumed.
//
// Deriving it from the tick interval does not work: manta's tick counter advances at the
// demo's own rate, which is not necessarily the 30/s a live server uses (a 35 minute replay
// here yields 15 samples per second even when every tick is sampled). Frames divided by the
// match duration is what the chunks really contain.
func (st *extractorState) effectiveSampleHz(duration float64) int {
	if duration <= 0 || st.frames == nil || st.frames.total == 0 {
		return st.sampleHz
	}
	rate := math.Round(float64(st.frames.total) / duration)
	if rate < 1 {
		return 1
	}
	return int(rate)
}

func (st *extractorState) currentRawTime() float64 {
	var pausedTicks int32
	if st.gamerules != nil {
		if gt, ok := ReadFloat64(st.gamerules, "m_pGameRules.m_fGameTime", "dota_gamerules_data.m_fGameTime", "m_fGameTime"); ok && gt > 0 {
			st.gameTime = gt
		}
		if gs, ok := ReadFloat64(st.gamerules, "m_pGameRules.m_flGameStartTime", "dota_gamerules_data.m_flGameStartTime", "m_flGameStartTime"); ok && gs > 0 {
			st.gameStartTime = gs
			st.hasGameStart = true
		}
		if paused, ok := st.gamerules.GetBool("m_pGameRules.m_bGamePaused"); ok {
			st.isPaused = paused
		} else if paused, ok := st.gamerules.GetBool("dota_gamerules_data.m_bGamePaused"); ok {
			st.isPaused = paused
		}
		if pt, ok := ReadInt32(st.gamerules, "m_pGameRules.m_nTotalPausedTicks", "dota_gamerules_data.m_nTotalPausedTicks"); ok && pt > 0 {
			pausedTicks = pt
		}
		if tod, ok := ReadFloat64(st.gamerules, "m_pGameRules.m_flNetTimeOfDay", "dota_gamerules_data.m_flNetTimeOfDay"); ok && tod > 0 {
			st.timeOfDay = tod
		} else if todInt, ok := ReadInt32(st.gamerules, "m_pGameRules.m_iNetTimeOfDay", "dota_gamerules_data.m_iNetTimeOfDay"); ok && todInt >= 0 {
			st.timeOfDay = float64(todInt) / 65535.0
		}
		nsNight, okNS := st.gamerules.GetBool("m_pGameRules.m_bIsNightstalkerNight")
		if !okNS {
			nsNight, _ = st.gamerules.GetBool("dota_gamerules_data.m_bIsNightstalkerNight")
		}
		tmpNight, okTN := st.gamerules.GetBool("m_pGameRules.m_bIsTemporaryNight")
		if !okTN {
			tmpNight, _ = st.gamerules.GetBool("dota_gamerules_data.m_bIsTemporaryNight")
		}
		st.isNightForced = nsNight || tmpNight
	}
	if st.gameTime > 0 {
		return st.gameTime
	}
	baseTick := st.serverTick
	if baseTick == 0 {
		baseTick = st.parser.Tick
	}
	effTick := int64(baseTick) - int64(pausedTicks)
	if effTick < 0 {
		effTick = 0
	}
	return float64(effTick) * st.tickInterval
}

func (st *extractorState) isDaytime() bool {
	if st.isNightForced {
		return false
	}
	// Dota 2 m_flNetTimeOfDay: 0.25..0.75 is day, otherwise night.
	if st.timeOfDay > 0 {
		return st.timeOfDay >= 0.25 && st.timeOfDay < 0.75
	}
	// Fallback from horn-relative 5-minute cycle
	t := st.currentRawTime() - st.gameStartTime
	if t < 0 {
		return true
	}
	return (int(t)/300)%2 == 0
}

func (st *extractorState) updateBounds(x, y, z float64) {
	if math.Abs(x) > 12000 || math.Abs(y) > 12000 {
		return
	}
	if !st.hasBounds {
		st.worldBounds = WorldBounds{MinX: x, MaxX: x, MinY: y, MaxY: y, MinZ: z, MaxZ: z}
		st.hasBounds = true
	} else {
		if x < st.worldBounds.MinX {
			st.worldBounds.MinX = x
		}
		if x > st.worldBounds.MaxX {
			st.worldBounds.MaxX = x
		}
		if y < st.worldBounds.MinY {
			st.worldBounds.MinY = y
		}
		if y > st.worldBounds.MaxY {
			st.worldBounds.MaxY = y
		}
		if z < st.worldBounds.MinZ {
			st.worldBounds.MinZ = z
		}
		if z > st.worldBounds.MaxZ {
			st.worldBounds.MaxZ = z
		}
	}
	if math.Abs(z) > 1.0 {
		st.hasNonZeroZ = true
	}
}

func (st *extractorState) lookupCombatName(idx uint32) string {
	if name, ok := st.parser.LookupStringByIndex("CombatLogNames", int32(idx)); ok {
		return name
	}
	return ""
}

func (st *extractorState) lookupUnitName(e *manta.Entity) string {
	if idx, ok := ReadInt32(e, "m_iUnitNameStringTableIndex"); ok && idx >= 0 {
		if s, okStr := st.parser.LookupStringByIndex("UnitNames", idx); okStr && s != "" {
			return s
		}
	}
	return ""
}

func (st *extractorState) lookupEntityName(e *manta.Entity) string {
	if idx, ok := ReadInt32(e, "m_pEntity.m_nameStringTableIndex", "m_pEntity.m_nameStringableIndex"); ok && idx >= 0 {
		if s, okStr := st.parser.LookupStringByIndex("EntityNames", idx); okStr && s != "" {
			return s
		}
	}
	for _, k := range []string{"m_pEntity.m_nameStringTableIndex", "m_pEntity.m_nameStringableIndex"} {
		if s, ok := e.GetString(k); ok && s != "" {
			return s
		}
	}
	return ""
}

func (st *extractorState) registerCallbacks() {
	p := st.parser

	p.Callbacks.OnCSVCMsg_ServerInfo(func(m *dota.CSVCMsg_ServerInfo) error {
		if ti := m.GetTickInterval(); ti > 0 {
			st.tickInterval = float64(ti)
			st.sampleStepTick = uint32(math.Max(1, math.Round(1.0/(st.tickInterval*float64(st.sampleHz)))))
		}
		if mn := m.GetMapName(); mn != "" {
			st.mapName = mn
		}
		return nil
	})

	p.Callbacks.OnCDemoFileInfo(func(m *dota.CDemoFileInfo) error {
		gi := m.GetGameInfo().GetDota()
		if gi == nil {
			return nil
		}
		if gi.GetMatchId() > 0 {
			st.matchID = gi.GetMatchId()
		}
		st.gameMode = gi.GetGameMode()
		st.gameWinner = gi.GetGameWinner()
		for _, pi := range gi.GetPlayerInfo() {
			if pi.GetHeroName() != "" && pi.GetPlayerName() != "" {
				st.playerNamesByHero[strings.ToLower(pi.GetHeroName())] = pi.GetPlayerName()
				st.playerNamesByHero[normHeroKey(pi.GetHeroName())] = pi.GetPlayerName()
			}
		}
		return nil
	})

	p.OnEntity(func(e *manta.Entity, op manta.EntityOp) error {
		cls := e.GetClassName()
		idx := e.GetIndex()

		switch cls {
		case "CDOTAGamerulesProxy":
			st.gamerules = e
			return nil
		case "CDOTA_PlayerResource":
			st.playerResource = e
			return nil
		case "CDOTA_DataRadiant":
			st.dataRadiant = e
			return nil
		case "CDOTA_DataDire":
			st.dataDire = e
			return nil
		case "CDOTA_TempTree":
			if x, y, z, ok := ReadWorldPos(e); ok {
				rawT := st.currentRawTime()
				if op.Flag(manta.EntityOpCreated) {
					st.allTrees = append(st.allTrees, TreeEvent{T: rawT, Action: "spawn", ID: idx, X: x, Y: y, Z: z})
				} else if op.Flag(manta.EntityOpDeleted) {
					st.allTrees = append(st.allTrees, TreeEvent{T: rawT, Action: "remove", ID: idx, X: x, Y: y, Z: z})
				}
			}
			return nil
		}

		if op.Flag(manta.EntityOpDeleted) {
			delete(st.spatial, idx)
			delete(st.prevPos, idx)
			delete(st.frames.inventories, idx)
			return nil
		}

		kind, name, ok := ClassifyEntity(e)
		if !ok {
			return nil
		}

		st.spatial[idx] = e
		st.seenEnts[idx] = true

		if kind == KindBuilding {
			if _, exists := st.buildings[idx]; !exists {
				if x, y, z, okPos := ReadWorldPos(e); okPos {
					team, _ := ReadInt32(e, "m_iTeamNum")
					mhp, _ := ReadInt32(e, "m_iMaxHealth")
					entName := st.lookupEntityName(e)
					if entName == "" {
						entName = name
					}
					st.buildings[idx] = BuildingDescriptor{
						EntityID: idx,
						Name:     entName,
						Kind:     classifyBuildingKind(cls, entName),
						Team:     team,
						X:        x,
						Y:        y,
						Z:        z,
						Yaw:      ReadYaw(e),
						MaxHP:    mhp,
					}
				}
			}
		} else if kind == KindHero {
			if _, exists := st.heroes[idx]; !exists {
				team, _ := ReadInt32(e, "m_iTeamNum")
				pid, _ := ReadInt32(e, "m_iPlayerID", "m_nPlayerOwnerID")
				heroNpc := name
				if resolved := st.lookupEntityName(e); strings.HasPrefix(resolved, "npc_dota_hero_") {
					heroNpc = resolved
				}
				heroKey := strings.TrimPrefix(heroNpc, "npc_dota_hero_")
				slot := st.resolveHeroSlot(idx, pid, team)
				if slot < 0 {
					slot = pid
				}
				st.heroes[idx] = HeroDescriptor{
					EntityID:   idx,
					Key:        heroKey,
					NpcName:    heroNpc,
					PlayerID:   pid,
					PlayerSlot: slot,
					Team:       team,
				}
				if pid >= 0 {
					st.playerTeamBySlot[pid] = team
				}
				if slot >= 0 {
					st.playerTeamBySlot[slot] = team
				}
			}
		}
		return nil
	})

	// Linear projectiles (Mirana Arrow, Pudge Hook, Dragon Slave, Shockwave, etc.)
	p.Callbacks.OnCDOTAUserMsg_CreateLinearProjectile(func(m *dota.CDOTAUserMsg_CreateLinearProjectile) error {
		rawT := st.currentRawTime()
		handle := m.GetHandle()
		orig := m.GetOrigin()
		vel := m.GetVelocity()
		var sx, sy, sz, vx, vy float64
		if orig != nil {
			sx, sy, sz = round1(float64(orig.GetX())), round1(float64(orig.GetY())), round1(float64(orig.GetZ()))
		}
		if vel != nil {
			vx, vy = round1(float64(vel.GetX())), round1(float64(vel.GetY()))
		}
		speed := math.Hypot(vx, vy)
		dist := float64(m.GetDistance())
		estDur := 1.2
		if speed > 10 && dist > 10 {
			estDur = math.Min(10.0, dist/speed)
		}
		var team int32
		srcIdx := m.GetEntindex()
		if srcEnt := st.parser.FindEntity(srcIdx); srcEnt != nil {
			team, _ = ReadInt32(srcEnt, "m_iTeamNum")
			if sz == 0 {
				if _, _, ez, ok := ReadWorldPos(srcEnt); ok {
					sz = ez
				}
			}
		}
		ev := ProjectileEvent{
			Handle:   handle,
			Type:     "linear",
			TStart:   rawT,
			TEnd:     rawT + estDur,
			SrcID:    srcIdx,
			SX:       sx,
			SY:       sy,
			SZ:       sz,
			VX:       vx,
			VY:       vy,
			Speed:    round1(speed),
			Radius:   round1(float64(m.GetFowRadius())),
			Distance: round1(dist),
			Team:     team,
			NameIdx:  st.strings.Intern("linear_projectile"),
		}
		if path, ok := LookupParticleName(m.GetParticleIndex()); ok && m.GetParticleIndex() != 0 {
			ev.VpcfIdx = st.strings.Intern(path)
		}
		st.linearProjs[handle] = &activeProjectile{ev: ev}
		return nil
	})

	p.Callbacks.OnCDOTAUserMsg_DestroyLinearProjectile(func(m *dota.CDOTAUserMsg_DestroyLinearProjectile) error {
		rawT := st.currentRawTime()
		h := m.GetHandle()
		if ap, ok := st.linearProjs[h]; ok {
			if rawT > ap.ev.TStart {
				ap.ev.TEnd = rawT
			}
			st.allProjectiles = append(st.allProjectiles, ap.ev)
			delete(st.linearProjs, h)
		}
		return nil
	})

	// Tracking projectiles (ranged attacks, Storm Hammer, Magic Missile, Tower shots, etc.)
	recordTracking := func(handle int32, srcHandle, tgtHandle uint32, srcLoc, tgtLoc *dota.CMsgVector, speed int32, isAttack bool, particleHash int64) {
		rawT := st.currentRawTime()
		srcIdx := HandleToEntityIndex(uint64(srcHandle))
		tgtIdx := HandleToEntityIndex(uint64(tgtHandle))
		var sx, sy, sz, tx, ty, tz float64
		var team int32

		if srcLoc != nil {
			sx, sy, sz = round1(float64(srcLoc.GetX())), round1(float64(srcLoc.GetY())), round1(float64(srcLoc.GetZ()))
		}
		if srcIdx > 0 {
			if srcEnt := st.parser.FindEntity(srcIdx); srcEnt != nil {
				team, _ = ReadInt32(srcEnt, "m_iTeamNum")
				if ex, ey, ez, ok := ReadWorldPos(srcEnt); ok {
					if srcLoc == nil {
						sx, sy, sz = ex, ey, ez
					}
				}
				if _, hName, ok := ClassifyEntity(srcEnt); ok && isAttack {
					st.lastAttackAt[normHeroKey(hName)] = rawT
				}
			}
		}
		if isAttack && srcIdx > 0 {
			st.lastAttackAtByID[srcIdx] = rawT
		}
		if tgtLoc != nil {
			tx, ty, tz = round1(float64(tgtLoc.GetX())), round1(float64(tgtLoc.GetY())), round1(float64(tgtLoc.GetZ()))
		}
		if tgtIdx > 0 {
			if tgtEnt := st.parser.FindEntity(tgtIdx); tgtEnt != nil {
				if ex, ey, ez, ok := ReadWorldPos(tgtEnt); ok {
					tx, ty, tz = ex, ey, ez
				}
			}
		}
		if sx == 0 && sy == 0 && tx == 0 && ty == 0 {
			return
		}
		spd := float64(speed)
		if spd <= 0 {
			spd = 900
		}
		dist := math.Hypot(tx-sx, ty-sy)
		estDur := math.Max(0.15, math.Min(4.0, dist/spd))
		ev := ProjectileEvent{
			Handle:   handle,
			Type:     "tracking",
			TStart:   rawT,
			TEnd:     rawT + estDur,
			SrcID:    srcIdx,
			TgtID:    tgtIdx,
			SX:       sx,
			SY:       sy,
			SZ:       sz,
			TX:       tx,
			TY:       ty,
			TZ:       tz,
			Speed:    round1(spd),
			IsAttack: isAttack,
			Team:     team,
			NameIdx:  st.strings.Intern(ternary(isAttack, "attack_projectile", "spell_projectile")),
		}
		if particleHash != 0 {
			if path, ok := LookupParticleName(uint64(particleHash)); ok {
				ev.VpcfIdx = st.strings.Intern(path)
			}
		}
		if handle > 0 {
			st.trackingProjs[handle] = &activeProjectile{ev: ev}
		} else {
			st.allProjectiles = append(st.allProjectiles, ev)
		}
	}

	p.Callbacks.OnCDOTAUserMsg_TE_Projectile(func(m *dota.CDOTAUserMsg_TE_Projectile) error {
		recordTracking(m.GetHandle(), m.GetSource(), m.GetTarget(), nil, m.GetTargetLoc(), m.GetMoveSpeed(), m.GetIsAttack(), m.GetParticleSystemHandle())
		return nil
	})

	p.Callbacks.OnCDOTAUserMsg_TE_ProjectileLoc(func(m *dota.CDOTAUserMsg_TE_ProjectileLoc) error {
		recordTracking(m.GetHandle(), m.GetSource(), m.GetTarget(), m.GetSourceLoc(), m.GetTargetLoc(), m.GetMoveSpeed(), m.GetIsAttack(), m.GetParticleSystemHandle())
		return nil
	})

	p.Callbacks.OnCDOTAUserMsg_TE_DestroyProjectile(func(m *dota.CDOTAUserMsg_TE_DestroyProjectile) error {
		rawT := st.currentRawTime()
		h := m.GetHandle()
		if ap, ok := st.trackingProjs[h]; ok {
			if rawT > ap.ev.TStart {
				ap.ev.TEnd = rawT
			}
			st.allProjectiles = append(st.allProjectiles, ap.ev)
			delete(st.trackingProjs, h)
		}
		return nil
	})

	// Map pings
	p.Callbacks.OnCDOTAUserMsg_LocationPing(func(m *dota.CDOTAUserMsg_LocationPing) error {
		lp := m.GetLocationPing()
		if lp == nil {
			return nil
		}
		pid := m.GetPlayerId()
		team := st.playerTeamBySlot[pid]
		st.allPings = append(st.allPings, PingEvent{
			T:        st.currentRawTime(),
			PlayerID: pid,
			Team:     team,
			X:        float64(lp.GetX()),
			Y:        float64(lp.GetY()),
			Z:        256,
			PingType: lp.GetType(),
			Direct:   lp.GetDirectPing(),
		})
		return nil
	})

	// Combat log events (deaths, casts, items, buildings, roshan, buybacks, tree cuts, runes, teleports)
	p.Callbacks.OnCMsgDOTACombatLogEntry(func(m *dota.CMsgDOTACombatLogEntry) error {
		rawT := float64(m.GetTimestamp())
		if rawT <= 0 {
			rawT = st.currentRawTime()
		}
		attacker := st.lookupCombatName(m.GetAttackerName())
		target := st.lookupCombatName(m.GetTargetName())
		inflictor := st.lookupCombatName(m.GetInflictorName())
		ex := round1(float64(m.GetLocationX()))
		ey := round1(float64(m.GetLocationY()))
		var ez float64
		if ex == 0 && ey == 0 {
			if px, py, pz, ok := st.findHeroPosByNpc(attacker); ok {
				ex, ey, ez = px, py, pz
			}
		} else {
			if _, _, pz, ok := st.findHeroPosByNpc(attacker); ok {
				ez = pz
			} else if _, _, pz, ok := st.findHeroPosByNpc(target); ok {
				ez = pz
			}
		}

		switch m.GetType() {
		case dota.DOTA_COMBATLOG_TYPES_DOTA_COMBATLOG_DEATH:
			if m.GetIsTargetHero() && !m.GetIsTargetIllusion() {
				if px, py, pz, ok := st.findHeroPosByNpc(target); ok {
					ex, ey, ez = px, py, pz
				}
				team := int32(m.GetAttackerTeam())
				if team == 2 {
					st.radiantScore++
				} else if team == 3 {
					st.direScore++
				}
				st.allEvents = append(st.allEvents, SpatialEvent{
					T: rawT, Type: "death",
					ActorIdx: st.strings.Intern(attacker), TargetIdx: st.strings.Intern(target), AbilityIdx: st.strings.Intern(inflictor),
					X: ex, Y: ey, Z: ez, Team: team,
				})
				st.timeline = append(st.timeline, TimelineMarker{
					T: rawT, Kind: "kill", Team: team,
					Label: fmt.Sprintf("%s killed %s", shortUnit(attacker), shortUnit(target)),
					X:     ex, Y: ey, Z: ez, Actor: shortUnit(attacker), Target: shortUnit(target),
				})
			} else if target == "npc_dota_roshan" {
				st.allEvents = append(st.allEvents, SpatialEvent{
					T: rawT, Type: "roshan",
					ActorIdx: st.strings.Intern(attacker), TargetIdx: st.strings.Intern(target),
					X: ex, Y: ey, Z: ez, Team: int32(m.GetAttackerTeam()),
				})
				st.timeline = append(st.timeline, TimelineMarker{
					T: rawT, Kind: "roshan", Team: int32(m.GetAttackerTeam()),
					Label: "Roshan slain by " + shortUnit(attacker),
					X:     ex, Y: ey, Z: ez, Actor: shortUnit(attacker),
				})
			} else if target == "npc_dota_miniboss" {
				st.allEvents = append(st.allEvents, SpatialEvent{
					T: rawT, Type: "tormentor",
					ActorIdx: st.strings.Intern(attacker), TargetIdx: st.strings.Intern(target),
					X: ex, Y: ey, Z: ez, Team: int32(m.GetAttackerTeam()),
				})
				st.timeline = append(st.timeline, TimelineMarker{
					T: rawT, Kind: "tormentor", Team: int32(m.GetAttackerTeam()),
					Label: "Tormentor slain by " + shortUnit(attacker),
					X:     ex, Y: ey, Z: ez, Actor: shortUnit(attacker),
				})
			}

		case dota.DOTA_COMBATLOG_TYPES_DOTA_COMBATLOG_DAMAGE:
			if m.GetIsAttackerHero() && !m.GetIsAttackerIllusion() && (inflictor == "" || inflictor == "dota_unknown") && attacker != "" {
				st.lastAttackAt[normHeroKey(attacker)] = rawT
			}

		case dota.DOTA_COMBATLOG_TYPES_DOTA_COMBATLOG_ABILITY:
			if m.GetIsAttackerHero() && !m.GetIsAttackerIllusion() {
				st.lastCastAt[normHeroKey(attacker)] = rawT
				st.allEvents = append(st.allEvents, SpatialEvent{
					T: rawT, Type: "ability",
					ActorIdx: st.strings.Intern(attacker), TargetIdx: st.strings.Intern(target), AbilityIdx: st.strings.Intern(inflictor),
					X: ex, Y: ey, Z: ez, Team: int32(m.GetAttackerTeam()),
				})
			}

		case dota.DOTA_COMBATLOG_TYPES_DOTA_COMBATLOG_ITEM:
			if m.GetIsAttackerHero() && !m.GetIsAttackerIllusion() {
				st.lastCastAt[normHeroKey(attacker)] = rawT
				evType := "item"
				if inflictor == "item_smoke_of_deceit" {
					evType = "smoke"
				}
				st.allEvents = append(st.allEvents, SpatialEvent{
					T: rawT, Type: evType,
					ActorIdx: st.strings.Intern(attacker), TargetIdx: st.strings.Intern(target), AbilityIdx: st.strings.Intern(inflictor),
					X: ex, Y: ey, Z: ez, Team: int32(m.GetAttackerTeam()),
				})
			}

		case dota.DOTA_COMBATLOG_TYPES_DOTA_COMBATLOG_TEAM_BUILDING_KILL:
			st.allEvents = append(st.allEvents, SpatialEvent{
				T: rawT, Type: "building",
				ActorIdx: st.strings.Intern(attacker), TargetIdx: st.strings.Intern(target),
				X: ex, Y: ey, Z: ez, Team: int32(m.GetAttackerTeam()),
			})
			st.timeline = append(st.timeline, TimelineMarker{
				T: rawT, Kind: "building", Team: int32(m.GetAttackerTeam()),
				Label: "Destroyed " + shortUnit(target),
				X:     ex, Y: ey, Z: ez,
				Target: shortUnit(target),
			})

		case dota.DOTA_COMBATLOG_TYPES_DOTA_COMBATLOG_BUYBACK:
			st.allEvents = append(st.allEvents, SpatialEvent{
				T: rawT, Type: "buyback",
				ActorIdx: st.strings.Intern(attacker), TargetIdx: st.strings.Intern(target),
				X: ex, Y: ey, Z: ez, Value: int32(m.GetValue()),
			})
			st.timeline = append(st.timeline, TimelineMarker{
				T: rawT, Kind: "buyback", Label: "Buyback",
			})

		case dota.DOTA_COMBATLOG_TYPES_DOTA_COMBATLOG_AEGIS_TAKEN:
			st.allEvents = append(st.allEvents, SpatialEvent{
				T: rawT, Type: "aegis",
				ActorIdx: st.strings.Intern(attacker), TargetIdx: st.strings.Intern(target),
				X: ex, Y: ey, Z: ez,
			})
			st.timeline = append(st.timeline, TimelineMarker{
				T: rawT, Kind: "aegis", Label: shortUnit(attacker) + " picked up Aegis",
				X: ex, Y: ey, Z: ez, Actor: shortUnit(attacker),
			})

		case dota.DOTA_COMBATLOG_TYPES_DOTA_COMBATLOG_PICKUP_RUNE:
			st.allEvents = append(st.allEvents, SpatialEvent{
				T: rawT, Type: "rune",
				ActorIdx: st.strings.Intern(attacker), Value: int32(m.GetRuneType()),
				X: ex, Y: ey, Z: ez,
			})

		case dota.DOTA_COMBATLOG_TYPES_DOTA_COMBATLOG_UNIT_TELEPORTED:
			st.allEvents = append(st.allEvents, SpatialEvent{
				T: rawT, Type: "teleport",
				ActorIdx: st.strings.Intern(target),
				X:        ex, Y: ey, Z: ez,
			})

		case dota.DOTA_COMBATLOG_TYPES_DOTA_COMBATLOG_TREE_CUT:
			st.allTrees = append(st.allTrees, TreeEvent{
				T: rawT, Action: "cut", X: ex, Y: ey, Z: ez,
			})
		}
		return nil
	})

	// Per-tick sampler
	p.Callbacks.OnCNETMsg_Tick(func(m *dota.CNETMsg_Tick) error {
		if nt := m.GetTick(); nt > 0 {
			st.serverTick = nt
		}
		rawT := st.currentRawTime()
		if rawT <= 0 || st.isPaused {
			return nil
		}
		// Wait until at least one hero exists before sampling
		if len(st.heroes) == 0 {
			return nil
		}
		// Sample on the match clock, not on tick counts. manta's tick counter advances at the
		// demo's own rate, so a stride derived from an assumed 30 ticks/s silently halves the
		// requested rate: asking for 30 Hz produced 15 frames/s before this.
		if st.lastSampleTime > 0 && rawT-st.lastSampleTime < 1.0/float64(st.sampleHz)*0.999 {
			return nil
		}
		st.lastSampleTime = rawT
		st.lastSampleTick = p.Tick
		st.frames.err = st.sampleFrame(rawT)
		return st.frames.err
	})

	st.registerParticleCallbacks(p)
}

func normHeroKey(name string) string {
	s := strings.ToLower(name)
	s = strings.TrimPrefix(s, "npc_dota_hero_")
	return strings.ReplaceAll(s, "_", "")
}

func (st *extractorState) findHeroPosByNpc(npc string) (float64, float64, float64, bool) {
	if npc == "" {
		return 0, 0, 0, false
	}
	want := normHeroKey(npc)
	for _, h := range st.heroes {
		if normHeroKey(h.Key) == want {
			if e, ok := st.spatial[h.EntityID]; ok {
				return ReadWorldPos(e)
			}
		}
	}
	return 0, 0, 0, false
}

// resolveHeroSlot maps a hero entity / playerID to its 0..9 PlayerResource slot
// (handles both legacy 0..9 player IDs and modern Source 2 even IDs 0,2,4..18).
func (st *extractorState) resolveHeroSlot(entID, pid, team int32) int32 {
	if st.playerResource != nil && entID > 0 {
		for slot := int32(0); slot < 10; slot++ {
			sk := fmt.Sprintf("%04d", slot)
			if h, ok := ReadUint64(st.playerResource, "m_vecPlayerTeamData."+sk+".m_hSelectedHero"); ok {
				if HandleToEntityIndex(h) == entID {
					return slot
				}
			}
		}
	}
	var dataEnt *manta.Entity
	if team == 2 {
		dataEnt = st.dataRadiant
	} else if team == 3 {
		dataEnt = st.dataDire
	}
	if dataEnt != nil && pid >= 0 {
		for ts := int32(0); ts < 5; ts++ {
			tk := fmt.Sprintf("%04d", ts)
			if p, ok := ReadInt32(dataEnt, "m_vecDataTeam."+tk+".m_nPlayerID"); ok && p == pid {
				if team == 3 {
					return 5 + ts
				}
				return ts
			}
		}
	}
	if team == 3 && pid >= 10 && pid <= 18 && pid%2 == 0 {
		return pid / 2
	}
	if pid >= 0 && pid <= 9 {
		return pid
	}
	return -1
}

func (st *extractorState) readHeroTelemetry(entID, pid, team int32) (nw, lh, dn, kl, dt, as int32) {
	slot := st.resolveHeroSlot(entID, pid, team)
	if slot < 0 || slot > 9 {
		return
	}
	if h, ok := st.heroes[entID]; ok && h.PlayerSlot != slot {
		h.PlayerSlot = slot
		st.heroes[entID] = h
	}
	slotKey := fmt.Sprintf("%04d", slot)
	if st.playerResource != nil {
		kl, _ = ReadInt32(st.playerResource, "m_vecPlayerTeamData."+slotKey+".m_iKills")
		dt, _ = ReadInt32(st.playerResource, "m_vecPlayerTeamData."+slotKey+".m_iDeaths")
		as, _ = ReadInt32(st.playerResource, "m_vecPlayerTeamData."+slotKey+".m_iAssists")
		lh, _ = ReadInt32(st.playerResource, "m_vecPlayerTeamData."+slotKey+".m_iLastHitCount")
		dn, _ = ReadInt32(st.playerResource, "m_vecPlayerTeamData."+slotKey+".m_iDenyCount")
	}
	// Team-local slot 0..4 for DataRadiant / DataDire
	teamSlot := slot
	if team == 3 && slot >= 5 {
		teamSlot = slot - 5
	}
	if teamSlot >= 0 && teamSlot < 5 {
		tKey := fmt.Sprintf("%04d", teamSlot)
		var dataEnt *manta.Entity
		if team == 2 {
			dataEnt = st.dataRadiant
		} else if team == 3 {
			dataEnt = st.dataDire
		}
		if dataEnt != nil {
			if v, ok := ReadInt32(dataEnt, "m_vecDataTeam."+tKey+".m_iNetWorth"); ok && v > 0 {
				nw = v
			} else if v, ok := ReadInt32(dataEnt, "m_vecDataTeam."+tKey+".m_iTotalEarnedGold"); ok && v > 0 {
				nw = v
			}
			if lh == 0 {
				lh, _ = ReadInt32(dataEnt, "m_vecDataTeam."+tKey+".m_iLastHitCount")
			}
			if dn == 0 {
				dn, _ = ReadInt32(dataEnt, "m_vecDataTeam."+tKey+".m_iDenyCount")
			}
		}
	}
	return
}

// itemSlotKeys are the hero inventory handles, in wire order: 6 inventory slots, 3 backpack
// slots, then the TP and neutral-item slots.
var itemSlotKeys = [...]string{
	"m_hItems.0000", "m_hItems.0001", "m_hItems.0002", "m_hItems.0003", "m_hItems.0004", "m_hItems.0005",
	"m_hItems.0006", "m_hItems.0007", "m_hItems.0008", "m_hItems.0015", "m_hItems.0016",
}

func (st *extractorState) readHeroItems(e *manta.Entity) Inventory {
	var out Inventory
	for i, key := range itemSlotKeys {
		out[i] = -1
		h, ok := ReadUint64(e, key)
		if !ok {
			continue
		}
		idx := HandleToEntityIndex(h)
		if idx < 0 {
			continue
		}
		itemEnt := st.parser.FindEntity(idx)
		if itemEnt == nil {
			continue
		}
		name := st.lookupEntityName(itemEnt)
		if name == "" {
			name = strings.ToLower(strings.TrimPrefix(itemEnt.GetClassName(), "CDOTA_Item_"))
		}
		if name != "" {
			out[i] = st.strings.Intern(name)
		}
	}
	return out
}

// readHeroItemCooldowns reports the inventory slots whose item is currently cooling down.
//
// Slots that are ready are omitted rather than sent as zeroes: a typical frame has none, and
// the array would otherwise repeat 11 entries in every frame of every chunk.
func (st *extractorState) readHeroItemCooldowns(e *manta.Entity) []ItemCooldown {
	var out []ItemCooldown
	for slot, key := range itemSlotKeys {
		h, ok := ReadUint64(e, key)
		if !ok {
			continue
		}
		idx := HandleToEntityIndex(h)
		if idx < 0 {
			continue
		}
		itemEnt := st.parser.FindEntity(idx)
		if itemEnt == nil {
			continue
		}
		// Same field semantics as abilities: remaining seconds, plus the full length.
		remaining, _ := ReadFloat64(itemEnt, "m_fCooldown")
		if remaining <= 0 {
			continue
		}
		total, _ := ReadFloat64(itemEnt, "m_flCooldownLength")
		out = append(out, ItemCooldown{
			int32(slot),
			int32(math.Round(remaining * 10)),
			int32(math.Round(math.Max(0, total) * 10)),
		})
	}
	return out
}

func (st *extractorState) readHeroAbilities(e *manta.Entity) []AbilitySnap {
	out := make([]AbilitySnap, 0, 6)
	for slot := 0; slot < 8; slot++ {
		h, ok := ReadUint64(e, fmt.Sprintf("m_vecAbilities.%04d", slot), fmt.Sprintf("m_hAbilities.%04d", slot))
		if !ok {
			continue
		}
		idx := HandleToEntityIndex(h)
		if idx < 0 {
			continue
		}
		abEnt := st.parser.FindEntity(idx)
		if abEnt == nil {
			continue
		}
		name := st.lookupEntityName(abEnt)
		if name == "" || strings.HasPrefix(name, "special_bonus_") || strings.HasPrefix(name, "generic_hidden") {
			continue
		}
		lv, _ := ReadInt32(abEnt, "m_iLevel")
		// m_fCooldown counts *down* in seconds alongside the match clock; m_flCooldownLength is
		// the full length. Treating m_fCooldown as an end timestamp (as this once did) reads as
		// always-ready, because a remaining cooldown is never greater than the current time.
		cdRemaining, _ := ReadFloat64(abEnt, "m_fCooldown")
		cdTotal, _ := ReadFloat64(abEnt, "m_flCooldownLength")
		out = append(out, AbilitySnap{
			st.strings.Intern(name),
			lv,
			int32(math.Round(math.Max(0, cdRemaining) * 10)),
			int32(math.Round(math.Max(0, cdTotal) * 10)),
		})
		if len(out) >= 6 {
			break
		}
	}
	return out
}

func (st *extractorState) sampleFrame(rawT float64) error {
	// Report the match clock occasionally: crossing into JS is cheap next to a frame, but
	// not free, so keep it coarse (roughly every 6 seconds of replay at 5 Hz).
	if st.onProgress != nil {
		st.progressTicks++
		if st.progressTicks%32 == 0 {
			st.onProgress(math.Max(0, rawT-st.gameStartTime))
		}
	}
	entities := st.frames.entities[:0]
	var radNW, direNW int32

	// Deterministic entity iteration order
	ids := st.frames.ids[:0]
	for id := range st.spatial {
		ids = append(ids, id)
	}
	slices.Sort(ids)
	st.frames.ids = ids

	for _, id := range ids {
		e := st.spatial[id]
		kind, name, ok := ClassifyEntity(e)
		if !ok {
			continue
		}
		x, y, z, okPos := ReadWorldPos(e)
		if !okPos {
			continue
		}
		lifeState, _ := ReadInt32(e, "m_lifeState")
		alive := uint8(0)
		if lifeState == 0 {
			alive = 1
		}
		// Skip dead creeps/neutrals/wards to keep chunk sizes clean
		if alive == 0 && kind != KindHero && kind != KindBuilding && kind != KindCourier {
			continue
		}
		// Modern Dota pre-creates upcoming neutral/lane spawn waves as hidden units
		// (m_bIsWaitingToSpawn). They are not on the map yet and must not be rendered.
		if kind == KindNeutral || kind == KindCreep || kind == KindSummon {
			if waiting, okW := e.GetBool("m_bIsWaitingToSpawn"); okW && waiting {
				continue
			}
		}
		if len(entities) == 0 {
			if err := st.frames.begin(rawT); err != nil {
				return err
			}
		}

		team, _ := ReadInt32(e, "m_iTeamNum")
		hp, _ := ReadInt32(e, "m_iHealth")
		mhp, _ := ReadInt32(e, "m_iMaxHealth")
		mpF, _ := ReadFloat64(e, "m_flMana")
		mmpF, _ := ReadFloat64(e, "m_flMaxMana")
		lv, _ := ReadInt32(e, "m_iCurrentLevel")
		vis64, okVis := ReadUint64(e, "m_iTaggedAsVisibleByTeam")
		if okVis && vis64 != 0 {
			st.hasVisionMask = true
		}
		state64, _ := ReadUint64(e, "m_nUnitState64")
		flying, _ := e.GetBool("m_bFlying")
		flags := DecodeUnitStateFlags(state64, flying)
		yaw := ReadYaw(e)

		// Compute activity hint for 3D skeletal animations
		act := ActivityIdle
		netActMapped := false
		if alive == 0 {
			act = ActivityDead
		} else {
			if rawNetAct, okNet := ReadInt32(e, "m_NetworkActivity"); okNet && rawNetAct > 0 {
				if mapped, okMap := ActivityFromNetworkActivity(rawNetAct); okMap && mapped != ActivityDead {
					act = mapped
					netActMapped = true
				}
			}
			if !netActMapped || act == ActivityIdle {
				if prev, hasPrev := st.prevPos[id]; hasPrev {
					moved := math.Hypot(x-prev.x, y-prev.y)
					if moved > 12.0 && moved < 900.0 {
						act = ActivityMove
					}
				}
			}
			if kind == KindHero || kind == KindIllusion || kind == KindCreep || kind == KindNeutral || kind == KindSummon {
				if act != ActivityCast && act != ActivityAttack {
					if kind == KindHero {
						nk := normHeroKey(name)
						if ct, okC := st.lastCastAt[nk]; okC && rawT-ct >= 0 && rawT-ct < 0.50 {
							act = ActivityCast
						} else if at, okA := st.lastAttackAt[nk]; okA && rawT-at >= 0 && ((act != ActivityMove && rawT-at < 0.55) || rawT-at < 0.25) {
							act = ActivityAttack
						}
					}
					if act != ActivityCast && act != ActivityAttack {
						if at, okA := st.lastAttackAtByID[id]; okA && rawT-at >= 0 && ((act != ActivityMove && rawT-at < 0.55) || rawT-at < 0.25) {
							act = ActivityAttack
						}
					}
				}
			}
		}
		st.prevPos[id] = trackedPos{x: x, y: y, z: z}
		st.updateBounds(x, y, z)

		entName := name
		if kind == KindHero || kind == KindIllusion {
			if resolved := st.lookupEntityName(e); strings.HasPrefix(resolved, "npc_dota_hero_") {
				entName = resolved
			}
		} else if kind == KindBuilding {
			if resolved := st.lookupEntityName(e); resolved != "" {
				entName = resolved
			} else if unitName := st.lookupUnitName(e); unitName != "" {
				entName = unitName
			}
		} else if kind == KindNeutral || kind == KindCreep || kind == KindSummon {
			if unitName := st.lookupUnitName(e); unitName != "" {
				entName = unitName
			} else if resolved := st.lookupEntityName(e); resolved != "" {
				entName = resolved
			}
		}

		ef := EntityFrame{
			ID:  id,
			K:   kind,
			N:   st.strings.Intern(entName),
			Tm:  team,
			X:   float32(x),
			Y:   float32(y),
			Z:   float32(z),
			Yaw: float32(yaw),
			HP:  hp,
			MHP: mhp,
			MP:  int32(math.Round(mpF)),
			MMP: int32(math.Round(mmpF)),
			Lv:  lv,
			Al:  alive,
			Vis: uint32(vis64),
			St:  flags,
			Act: act,
		}

		if kind == KindHero {
			pid, _ := ReadInt32(e, "m_iPlayerID", "m_nPlayerOwnerID")
			nw, lh, dn, kl, dt, as := st.readHeroTelemetry(id, pid, team)
			ef.NW, ef.LH, ef.DN, ef.KL, ef.DT, ef.AS = nw, lh, dn, kl, dt, as
			ef.It = st.frames.inventoryDelta(id, st.readHeroItems(e))
			ef.Ab = st.readHeroAbilities(e)
			ef.Icd = st.readHeroItemCooldowns(e)
			if team == 2 {
				radNW += nw
			} else if team == 3 {
				direNW += nw
			}
		}

		entities = append(entities, ef)
	}

	if len(entities) == 0 {
		return nil
	}

	if radNW > 0 || direNW > 0 {
		minIdx := int(math.Floor((rawT - st.gameStartTime) / 60.0))
		if st.hasGameStart && minIdx >= 0 {
			st.goldByMinute[minIdx] = [2]int32{radNW, direNW}
		}
	}

	err := st.frames.append(rawT, framePayload{
		Day:      st.isDaytime(),
		TOD:      round1(st.timeOfDay),
		RScore:   st.radiantScore,
		DScore:   st.direScore,
		Entities: entities,
	})
	clear(entities)
	st.frames.entities = entities[:0]
	return err
}

func (st *extractorState) finalizeAndWrite() (*Manifest, error) {
	// Flush any projectiles that never received an explicit Destroy message
	for _, ap := range st.linearProjs {
		st.allProjectiles = append(st.allProjectiles, ap.ev)
	}
	for _, ap := range st.trackingProjs {
		st.allProjectiles = append(st.allProjectiles, ap.ev)
	}

	// Particles must be labeled against raw-time ability events before the time shift.
	particles := st.finalizeParticles(st.frames.lastRawT)
	shift := st.gameStartTime
	if !st.hasGameStart {
		shift = st.frames.firstRawT
	}
	var startT, endT float64
	if st.frames.total > 0 {
		startT = round1(st.frames.firstRawT - shift)
		endT = round1(st.frames.lastRawT - shift)
	} else {
		st.frames.firstRawT = shift // event-only replay: index relative to t=0
	}
	for i := range st.timeline {
		st.timeline[i].T = round1(st.timeline[i].T - shift)
	}
	sort.Slice(st.timeline, func(i, j int) bool { return st.timeline[i].T < st.timeline[j].T })

	chunkEntries, err := st.writeChunks(particles, startT, shift)
	if err != nil {
		return nil, err
	}

	// Build hero list sorted by team then slot
	heroList := make([]HeroDescriptor, 0, len(st.heroes))
	for _, h := range st.heroes {
		if pn, ok := st.playerNamesByHero[strings.ToLower(h.NpcName)]; ok {
			h.PlayerName = pn
		} else if pn, ok := st.playerNamesByHero[normHeroKey(h.NpcName)]; ok {
			h.PlayerName = pn
		}
		heroList = append(heroList, h)
	}
	sort.Slice(heroList, func(i, j int) bool {
		if heroList[i].Team != heroList[j].Team {
			return heroList[i].Team < heroList[j].Team
		}
		return heroList[i].PlayerSlot < heroList[j].PlayerSlot
	})

	buildingList := make([]BuildingDescriptor, 0, len(st.buildings))
	for _, b := range st.buildings {
		buildingList = append(buildingList, b)
	}
	sort.Slice(buildingList, func(i, j int) bool { return buildingList[i].EntityID < buildingList[j].EntityID })

	goldGraph := make([]GoldPoint, 0, len(st.goldByMinute))
	goldMins := make([]int, 0, len(st.goldByMinute))
	for m := range st.goldByMinute {
		goldMins = append(goldMins, m)
	}
	sort.Ints(goldMins)
	for _, m := range goldMins {
		pair := st.goldByMinute[m]
		goldGraph = append(goldGraph, GoldPoint{
			Minute:  m,
			Radiant: pair[0],
			Dire:    pair[1],
			Lead:    pair[0] - pair[1],
		})
	}

	matchID := st.matchID
	if st.matchIDOverride > 0 {
		matchID = st.matchIDOverride
	}
	if !st.hasBounds {
		st.worldBounds = WorldBounds{MinX: -8200, MaxX: 8200, MinY: -8200, MaxY: 8200, MinZ: 0, MaxZ: 512}
	}

	manifest := &Manifest{
		Schema:           SchemaVersion,
		MatchID:          matchID,
		MapName:          st.mapName,
		GameMode:         st.gameMode,
		GameWinner:       st.gameWinner,
		StartTime:        startT,
		EndTime:          endT,
		Duration:         round1(endT - startT),
		GameStartRaw:     round1(st.gameStartTime),
		TickInterval:     st.tickInterval,
		SampleHz:         st.effectiveSampleHz(round1(endT - startT)),
		RequestedHz:      st.sampleHz,
		ChunkDurationSec: st.chunkDurationSec,
		HasFull3D:        st.hasNonZeroZ,
		HasVisionMask:    st.hasVisionMask,
		WorldBounds:      st.worldBounds,
		Heroes:           heroList,
		Buildings:        buildingList,
		StringTable:      st.strings.list,
		Chunks:           chunkEntries,
		Timeline:         st.timeline,
		GoldGraph:        goldGraph,
		Stats: ReplayStats{
			TotalFrames:          st.frames.total,
			TotalEntitiesTracked: len(st.seenEnts),
			ProjectileCount:      len(st.allProjectiles),
			ParticleCount:        len(particles),
			CombatEventCount:     len(st.allEvents),
			PingCount:            len(st.allPings),
			TreeEventCount:       len(st.allTrees),
			SourceFormat:         st.sourceFormat,
			DemFile:              st.demFile,
			DemBytes:             st.demBytes,
			ExtractedAt:          time.Now().UTC().Format(time.RFC3339),
		},
	}

	manifestBytes, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		return nil, err
	}
	staged := joinSlash(st.frames.dir, "manifest.json")
	if err := writeAllTo(st.store, staged, manifestBytes); err != nil {
		return nil, err
	}
	if err := st.store.Rename(staged, joinSlash(st.outDir, "manifest.json")); err != nil {
		return nil, err
	}
	return manifest, nil
}

// openReplayStream inspects magic bytes on disk and returns a streaming raw .dem reader.
func openReplayStream(path string) (io.Reader, func(), string, int64, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, nil, "", 0, err
	}
	info, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return nil, nil, "", 0, err
	}
	br := bufio.NewReaderSize(f, 256*1024)
	reader, cleanup, format, size, err := sniffReplayStream(br, info.Size())
	if err != nil {
		_ = f.Close()
		return nil, nil, "", 0, err
	}
	return reader, func() { cleanup(); _ = f.Close() }, format, size, nil
}

// sniffReplayStream detects the container format from the first bytes and wraps the reader
// accordingly. Shared by the on-disk CLI path and the in-memory WebAssembly path.
func sniffReplayStream(br *bufio.Reader, size int64) (io.Reader, func(), string, int64, error) {
	head, err := br.Peek(8)
	if err != nil && err != io.EOF {
		return nil, nil, "", 0, err
	}

	// Raw Source 2 demo: "PBDEMS2\x00"
	if len(head) >= 8 && string(head[:8]) == "PBDEMS2\x00" {
		return br, func() {}, "raw", size, nil
	}
	// Zstd magic: 28 B5 2F FD (Valve serves zstd even under .dem.bz2 URLs)
	if len(head) >= 4 && head[0] == 0x28 && head[1] == 0xb5 && head[2] == 0x2f && head[3] == 0xfd {
		zr, err := zstd.NewReader(br, zstd.WithDecoderConcurrency(1), zstd.WithDecoderMaxMemory(128<<20))
		if err != nil {
			return nil, nil, "", 0, err
		}
		return zr, func() { zr.Close() }, "zstd", size, nil
	}
	// Bzip2 magic: "BZh[1-9]"
	if len(head) >= 4 && head[0] == 'B' && head[1] == 'Z' && head[2] == 'h' && head[3] >= '1' && head[3] <= '9' {
		return bzip2.NewReader(br), func() {}, "bz2", size, nil
	}
	return nil, nil, "", 0, fmt.Errorf("unrecognized replay format (expected PBDEMS2 .dem, zstd, or bzip2)")
}

func shortUnit(s string) string {
	s = strings.TrimPrefix(s, "npc_dota_hero_")
	s = strings.TrimPrefix(s, "npc_dota_")
	return s
}

func ternary[T any](cond bool, a, b T) T {
	if cond {
		return a
	}
	return b
}

// runCLI parses command-line arguments and runs one extraction.
//
// It returns a process exit code instead of calling os.Exit so the WebAssembly build can
// reuse the same flag surface without a process to exit.
func runCLI(args []string) int {
	fs := flag.NewFlagSet("dota3d-extract", flag.ContinueOnError)
	fs.SetOutput(os.Stderr)
	hz := fs.Int("hz", 15, "spatial sampling rate in Hz (1..60, capped by the replay tick rate)")
	chunkSec := fs.Int("chunk-sec", 30, "duration per compressed chunk in seconds")
	matchID := fs.Uint64("match-id", 0, "optional match id override")
	demName := fs.String("dem-name", "", "original preserved replay filename recorded in manifest")
	if err := fs.Parse(args); err != nil {
		return 2
	}

	if fs.NArg() < 2 {
		fmt.Fprintf(os.Stderr, "Usage: dota3d-extract [--hz 15] [--chunk-sec 30] [--match-id ID] <input.dem|.dem.bz2|.dem.zst> <output-dir>\n")
		return 2
	}
	inputPath := fs.Arg(0)
	outDir := fs.Arg(1)

	started := time.Now()
	manifest, err := extractReplay(inputPath, outDir, *hz, *chunkSec, *matchID, *demName)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}

	b, _ := json.Marshal(summarize(manifest, time.Since(started)))
	fmt.Println(string(b))
	return 0
}

// summarize builds the one-line JSON the CLI prints and the wasm host receives.
func summarize(manifest *Manifest, elapsed time.Duration) map[string]any {
	return map[string]any{
		"ok":          true,
		"match_id":    manifest.MatchID,
		"map_name":    manifest.MapName,
		"duration":    manifest.Duration,
		"frames":      manifest.Stats.TotalFrames,
		"chunks":      len(manifest.Chunks),
		"entities":    manifest.Stats.TotalEntitiesTracked,
		"projectiles": manifest.Stats.ProjectileCount,
		"particles":   manifest.Stats.ParticleCount,
		"events":      manifest.Stats.CombatEventCount,
		"pings":       manifest.Stats.PingCount,
		"trees":       manifest.Stats.TreeEventCount,
		"has_full_3d": manifest.HasFull3D,
		"has_vision":  manifest.HasVisionMask,
		"elapsed_ms":  elapsed.Milliseconds(),
	}
}

func extractReplay(inputPath, outDir string, hz, chunkSec int, matchID uint64, demName string) (*Manifest, error) {
	reader, cleanup, format, size, err := openReplayStream(inputPath)
	if err != nil {
		return nil, fmt.Errorf("open replay: %w", err)
	}
	defer cleanup()
	if demName == "" {
		demName = filepath.Base(inputPath)
	}
	return extractStream(reader, format, size, outDir, osStore{}, hz, chunkSec, matchID, demName, nil)
}

// extractStream runs a full extraction against an already-opened replay stream, writing all
// output through `store`.
//
// The CLI passes an osStore over a real directory; the WebAssembly build passes a memStore,
// so the same code path runs inside a browser tab with no filesystem at all.
func extractStream(
	reader io.Reader,
	format string,
	size int64,
	outDir string,
	store outputStore,
	hz, chunkSec int,
	matchID uint64,
	demName string,
	onProgress func(gameSeconds float64),
) (*Manifest, error) {
	if err := store.MkdirAll(outDir); err != nil {
		return nil, fmt.Errorf("create output dir: %w", err)
	}
	p, err := manta.NewStreamParser(reader)
	if err != nil {
		return nil, fmt.Errorf("create manta parser: %w", err)
	}
	st := newExtractorState(p, store, outDir, hz, chunkSec, matchID)
	st.onProgress = onProgress
	st.frames, err = newFrameSpool(store, outDir, st.chunkDurationSec)
	if err != nil {
		return nil, fmt.Errorf("create frame spool: %w", err)
	}
	defer st.frames.close()
	st.sourceFormat, st.demBytes = format, size
	st.demFile = demName
	st.registerCallbacks()

	parseErr := p.Start()
	if st.frames.err != nil {
		// A disk/encoding failure is not a truncated input demo.
		return nil, fmt.Errorf("spool replay frames: %w", st.frames.err)
	}
	if parseErr != nil && parseErr != io.EOF {
		if st.frames.total == 0 {
			return nil, fmt.Errorf("parse replay: %w", parseErr)
		}
		fmt.Fprintf(os.Stderr, "warning: parser stopped early (%v); writing %d extracted frames\n", parseErr, st.frames.total)
	}
	manifest, err := st.finalizeAndWrite()
	if err != nil {
		return nil, fmt.Errorf("write 3D replay output: %w", err)
	}
	return manifest, nil
}
