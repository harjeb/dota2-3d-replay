package main

import (
	"bufio"
	"compress/bzip2"
	"compress/gzip"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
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

	// Buffered records before chunk writing
	allFrames      []Frame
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
	sourceFormat   string
	demFile        string
	demBytes       int64
}

func newExtractorState(p *manta.Parser, outDir string, sampleHz, chunkSec int, matchID uint64) *extractorState {
	if sampleHz < 1 {
		sampleHz = 5
	}
	if sampleHz > 30 {
		sampleHz = 30
	}
	if chunkSec < 10 {
		chunkSec = 30
	}
	return &extractorState{
		parser:            p,
		strings:           newStringInterner(),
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
			return nil
		}

		kind, name, ok := ClassifyEntity(e)
		if !ok {
			return nil
		}

		st.spatial[idx] = e
		st.seenEnts[idx] = true

		if kind == "B" {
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
		} else if kind == "H" {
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
					X: ex, Y: ey, Z: ez, Actor: shortUnit(attacker), Target: shortUnit(target),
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
					X: ex, Y: ey, Z: ez, Actor: shortUnit(attacker),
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
					X: ex, Y: ey, Z: ez, Actor: shortUnit(attacker),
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
				Label:  "Destroyed " + shortUnit(target),
				X:      ex, Y: ey, Z: ez,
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
				X: ex, Y: ey, Z: ez,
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
		tick := p.Tick
		if st.lastSampleTick != 0 && tick < st.lastSampleTick+st.sampleStepTick {
			return nil
		}
		rawT := st.currentRawTime()
		if rawT <= 0 || st.isPaused {
			return nil
		}
		// Wait until at least one hero exists before sampling
		if len(st.heroes) == 0 {
			return nil
		}
		st.lastSampleTick = tick
		st.sampleFrame(rawT)
		return nil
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

func (st *extractorState) readHeroItems(e *manta.Entity) []int32 {
	slots := []int{0, 1, 2, 3, 4, 5, 6, 7, 8, 15, 16}
	out := make([]int32, len(slots))
	hasAny := false
	for i, slot := range slots {
		out[i] = -1
		key := fmt.Sprintf("m_hItems.%04d", slot)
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
			hasAny = true
		}
	}
	if !hasAny {
		return nil
	}
	return out
}

func (st *extractorState) readHeroAbilities(e *manta.Entity, rawT float64) []AbilitySnap {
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
		cdEnd, _ := ReadFloat64(abEnt, "m_fCooldown")
		cdRem := 0.0
		if cdEnd > rawT {
			cdRem = cdEnd - rawT
		}
		out = append(out, AbilitySnap{st.strings.Intern(name), lv, int32(math.Round(cdRem * 10))})
		if len(out) >= 6 {
			break
		}
	}
	return out
}

func (st *extractorState) sampleFrame(rawT float64) {
	entities := make([]EntityFrame, 0, len(st.spatial))
	var radNW, direNW int32

	// Deterministic entity iteration order
	ids := make([]int32, 0, len(st.spatial))
	for id := range st.spatial {
		ids = append(ids, id)
	}
	sort.Slice(ids, func(i, j int) bool { return ids[i] < ids[j] })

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
		if alive == 0 && kind != "H" && kind != "B" && kind != "K" {
			continue
		}
		// Modern Dota pre-creates upcoming neutral/lane spawn waves as hidden units
		// (m_bIsWaitingToSpawn). They are not on the map yet and must not be rendered.
		if kind == "N" || kind == "C" || kind == "S" {
			if waiting, okW := e.GetBool("m_bIsWaitingToSpawn"); okW && waiting {
				continue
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
			if kind == "H" || kind == "I" || kind == "C" || kind == "N" || kind == "S" {
				if act != ActivityCast && act != ActivityAttack {
					if kind == "H" {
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
		if kind == "H" || kind == "I" {
			if resolved := st.lookupEntityName(e); strings.HasPrefix(resolved, "npc_dota_hero_") {
				entName = resolved
			}
		} else if kind == "B" {
			if resolved := st.lookupEntityName(e); resolved != "" {
				entName = resolved
			} else if unitName := st.lookupUnitName(e); unitName != "" {
				entName = unitName
			}
		} else if kind == "N" || kind == "C" || kind == "S" {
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
			X:   x,
			Y:   y,
			Z:   z,
			Yaw: yaw,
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

		if kind == "H" {
			pid, _ := ReadInt32(e, "m_iPlayerID", "m_nPlayerOwnerID")
			nw, lh, dn, kl, dt, as := st.readHeroTelemetry(id, pid, team)
			ef.NW, ef.LH, ef.DN, ef.KL, ef.DT, ef.AS = nw, lh, dn, kl, dt, as
			ef.It = st.readHeroItems(e)
			ef.Ab = st.readHeroAbilities(e, rawT)
			if team == 2 {
				radNW += nw
			} else if team == 3 {
				direNW += nw
			}
		}

		entities = append(entities, ef)
	}

	if len(entities) == 0 {
		return
	}

	if radNW > 0 || direNW > 0 {
		minIdx := int(math.Floor((rawT - st.gameStartTime) / 60.0))
		if st.hasGameStart && minIdx >= 0 {
			st.goldByMinute[minIdx] = [2]int32{radNW, direNW}
		}
	}

	st.allFrames = append(st.allFrames, Frame{
		T:        rawT,
		Day:      st.isDaytime(),
		TOD:      round1(st.timeOfDay),
		RScore:   st.radiantScore,
		DScore:   st.direScore,
		Entities: entities,
	})
}

func (st *extractorState) finalizeAndWrite() (*Manifest, error) {
	// Flush any projectiles that never received an explicit Destroy message
	for _, ap := range st.linearProjs {
		st.allProjectiles = append(st.allProjectiles, ap.ev)
	}
	for _, ap := range st.trackingProjs {
		st.allProjectiles = append(st.allProjectiles, ap.ev)
	}

	// Particles must be labeled against raw-time ability events before the time shift
	lastRawT := 0.0
	if len(st.allFrames) > 0 {
		lastRawT = st.allFrames[len(st.allFrames)-1].T
	}
	particles := st.finalizeParticles(lastRawT)

	// Shift all timestamps to horn-relative match clock (t = rawT - gameStartTime)
	shift := st.gameStartTime
	if !st.hasGameStart && len(st.allFrames) > 0 {
		shift = st.allFrames[0].T
	}
	for i := range particles {
		particles[i].T0 = round1(particles[i].T0 - shift)
		particles[i].T1 = round1(particles[i].T1 - shift)
	}
	for i := range st.allFrames {
		st.allFrames[i].T = round1(st.allFrames[i].T - shift)
	}
	for i := range st.allProjectiles {
		st.allProjectiles[i].TStart = round1(st.allProjectiles[i].TStart - shift)
		st.allProjectiles[i].TEnd = round1(st.allProjectiles[i].TEnd - shift)
	}
	for i := range st.allEvents {
		st.allEvents[i].T = round1(st.allEvents[i].T - shift)
	}
	for i := range st.allPings {
		st.allPings[i].T = round1(st.allPings[i].T - shift)
	}
	for i := range st.allTrees {
		st.allTrees[i].T = round1(st.allTrees[i].T - shift)
	}
	for i := range st.timeline {
		st.timeline[i].T = round1(st.timeline[i].T - shift)
	}

	// Sort timeline markers
	sort.Slice(st.timeline, func(i, j int) bool { return st.timeline[i].T < st.timeline[j].T })

	// Determine start/end time
	var startT, endT float64
	if len(st.allFrames) > 0 {
		startT = st.allFrames[0].T
		endT = st.allFrames[len(st.allFrames)-1].T
	}

	// Partition into fixed-duration chunks (e.g. 30 seconds each)
	chunkSec := float64(st.chunkDurationSec)
	chunksDir := filepath.Join(st.outDir, "chunks")
	if err := os.MkdirAll(chunksDir, 0o755); err != nil {
		return nil, err
	}

	chunkIdxOf := func(t float64) int {
		idx := int(math.Floor((t - startT) / chunkSec))
		if idx < 0 {
			return 0
		}
		return idx
	}

	chunkMap := make(map[int]*Chunk)
	getChunk := func(idx int) *Chunk {
		c, ok := chunkMap[idx]
		if !ok {
			from := round1(startT + float64(idx)*chunkSec)
			to := round1(from + chunkSec)
			c = &Chunk{
				Index:       idx,
				From:        from,
				To:          to,
				Frames:      make([]Frame, 0, st.chunkDurationSec*st.sampleHz),
				Projectiles: make([]ProjectileEvent, 0),
				Events:      make([]SpatialEvent, 0),
				Pings:       make([]PingEvent, 0),
				Trees:       make([]TreeEvent, 0),
				Particles:   make([]ParticleEvent, 0),
			}
			chunkMap[idx] = c
		}
		return c
	}

	for _, f := range st.allFrames {
		c := getChunk(chunkIdxOf(f.T))
		c.Frames = append(c.Frames, f)
	}
	for _, pr := range st.allProjectiles {
		c := getChunk(chunkIdxOf(pr.TStart))
		c.Projectiles = append(c.Projectiles, pr)
	}
	for _, ev := range st.allEvents {
		c := getChunk(chunkIdxOf(ev.T))
		c.Events = append(c.Events, ev)
	}
	for _, pg := range st.allPings {
		c := getChunk(chunkIdxOf(pg.T))
		c.Pings = append(c.Pings, pg)
	}
	for _, tr := range st.allTrees {
		c := getChunk(chunkIdxOf(tr.T))
		c.Trees = append(c.Trees, tr)
	}
	for _, pe := range particles {
		if pe.T1 < startT {
			continue
		}
		c := getChunk(chunkIdxOf(pe.T0))
		c.Particles = append(c.Particles, pe)
	}

	indices := make([]int, 0, len(chunkMap))
	for idx := range chunkMap {
		indices = append(indices, idx)
	}
	sort.Ints(indices)

	chunkEntries := make([]ChunkIndexEntry, 0, len(indices))
	for _, idx := range indices {
		c := chunkMap[idx]
		if len(c.Frames) > 0 {
			c.From = c.Frames[0].T
			c.To = c.Frames[len(c.Frames)-1].T
		}
		fileName := fmt.Sprintf("chunks/chunk_%03d.json.gz", idx)
		if err := writeGzipJSON(filepath.Join(st.outDir, fileName), c); err != nil {
			return nil, err
		}
		chunkEntries = append(chunkEntries, ChunkIndexEntry{
			Index:  idx,
			From:   c.From,
			To:     c.To,
			Frames: len(c.Frames),
			File:   fileName,
		})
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
		SampleHz:         st.sampleHz,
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
			TotalFrames:          len(st.allFrames),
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
	if err := os.WriteFile(filepath.Join(st.outDir, "manifest.json"), manifestBytes, 0o644); err != nil {
		return nil, err
	}
	return manifest, nil
}

func writeGzipJSON(path string, v any) error {
	f, err := os.Create(path)
	if err != nil {
		return err
	}
	defer f.Close()
	gw, err := gzip.NewWriterLevel(f, gzip.BestSpeed)
	if err != nil {
		return err
	}
	enc := json.NewEncoder(gw)
	if err := enc.Encode(v); err != nil {
		_ = gw.Close()
		return err
	}
	return gw.Close()
}

// openReplayStream inspects magic bytes and returns a streaming raw .dem reader.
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
	head, err := br.Peek(8)
	if err != nil && err != io.EOF {
		_ = f.Close()
		return nil, nil, "", 0, err
	}

	// Raw Source 2 demo: "PBDEMS2\x00"
	if len(head) >= 8 && string(head[:8]) == "PBDEMS2\x00" {
		return br, func() { _ = f.Close() }, "raw", info.Size(), nil
	}
	// Zstd magic: 28 B5 2F FD (Valve serves zstd even under .dem.bz2 URLs)
	if len(head) >= 4 && head[0] == 0x28 && head[1] == 0xb5 && head[2] == 0x2f && head[3] == 0xfd {
		zr, err := zstd.NewReader(br)
		if err != nil {
			_ = f.Close()
			return nil, nil, "", 0, err
		}
		return zr, func() { zr.Close(); _ = f.Close() }, "zstd", info.Size(), nil
	}
	// Bzip2 magic: "BZh[1-9]"
	if len(head) >= 4 && head[0] == 'B' && head[1] == 'Z' && head[2] == 'h' && head[3] >= '1' && head[3] <= '9' {
		return bzip2.NewReader(br), func() { _ = f.Close() }, "bz2", info.Size(), nil
	}
	_ = f.Close()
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

func main() {
	hz := flag.Int("hz", 5, "spatial sampling rate in Hz (1..30)")
	chunkSec := flag.Int("chunk-sec", 30, "duration per compressed chunk in seconds")
	matchID := flag.Uint64("match-id", 0, "optional match id override")
	demName := flag.String("dem-name", "", "original preserved replay filename recorded in manifest")
	flag.Parse()

	if flag.NArg() < 2 {
		fmt.Fprintf(os.Stderr, "Usage: dota3d-extract [--hz 5] [--chunk-sec 30] [--match-id ID] <input.dem|.dem.bz2|.dem.zst> <output-dir>\n")
		os.Exit(2)
	}
	inputPath := flag.Arg(0)
	outDir := flag.Arg(1)

	started := time.Now()
	if err := os.MkdirAll(outDir, 0o755); err != nil {
		fmt.Fprintf(os.Stderr, "error creating output dir: %v\n", err)
		os.Exit(1)
	}

	reader, cleanup, format, size, err := openReplayStream(inputPath)
	if err != nil {
		fmt.Fprintf(os.Stderr, "error opening replay: %v\n", err)
		os.Exit(1)
	}
	defer cleanup()

	p, err := manta.NewStreamParser(reader)
	if err != nil {
		fmt.Fprintf(os.Stderr, "error creating manta parser: %v\n", err)
		os.Exit(1)
	}

	st := newExtractorState(p, outDir, *hz, *chunkSec, *matchID)
	st.sourceFormat = format
	st.demBytes = size
	if *demName != "" {
		st.demFile = *demName
	} else {
		st.demFile = filepath.Base(inputPath)
	}
	st.registerCallbacks()

	if err := p.Start(); err != nil && err != io.EOF {
		// Some truncated replays still yield valid partial frames; log warning if frames exist.
		if len(st.allFrames) == 0 {
			fmt.Fprintf(os.Stderr, "error parsing replay: %v\n", err)
			os.Exit(1)
		}
		fmt.Fprintf(os.Stderr, "warning: parser stopped early (%v); writing %d extracted frames\n", err, len(st.allFrames))
	}

	manifest, err := st.finalizeAndWrite()
	if err != nil {
		fmt.Fprintf(os.Stderr, "error writing 3D replay output: %v\n", err)
		os.Exit(1)
	}

	summary := map[string]any{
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
		"elapsed_ms":  time.Since(started).Milliseconds(),
	}
	b, _ := json.Marshal(summary)
	fmt.Println(string(b))
}
