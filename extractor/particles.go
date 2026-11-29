package main

import (
	"fmt"
	"math"
	"sort"

	"github.com/dotabuff/manta"
	"github.com/dotabuff/manta/dota"
	"google.golang.org/protobuf/proto"
)

// Source 2 embedded message ids carrying CUserMsg_ParticleManager payloads.
const (
	msgBaseParticleManager = 145 // EBaseUserMessages_UM_ParticleManager
	msgDotaParticleManager = 489 // EDotaUserMessages_DOTA_UM_ParticleManager
)

const (
	particleDefaultLife = 1.2  // seconds shown for fire-and-forget particles (create + release)
	particleReleaseLife = 3.0  // a released system without a Destroy message keeps playing this long
	particleMinLife     = 0.05 // one-frame create+destroy hits still get a visible flash
	particleMaxLife     = 60.0 // long ground fields, auras and channels are gameplay, not ambient
	particleMaxCPs      = 16   // complex systems drive up to 16 control points
)

// packetBitReader decodes the bit-packed inner message stream of a CDemoPacket
// ({ubitvar type, varuint size, bytes}...). manta does not expose callbacks for
// particle messages, so we walk the same stream ourselves.
type packetBitReader struct {
	buf []byte
	pos uint
}

func (r *packetBitReader) remBits() int { return len(r.buf)*8 - int(r.pos) }

func (r *packetBitReader) readBits(n uint) uint64 {
	var v uint64
	for i := uint(0); i < n; i++ {
		b := r.buf[r.pos>>3]
		v |= uint64((b>>(r.pos&7))&1) << i
		r.pos++
	}
	return v
}

func (r *packetBitReader) readUBitVar() uint32 {
	ret := uint32(r.readBits(6))
	switch ret & 0x30 {
	case 16:
		ret = (ret & 15) | uint32(r.readBits(4))<<4
	case 32:
		ret = (ret & 15) | uint32(r.readBits(8))<<4
	case 48:
		ret = (ret & 15) | uint32(r.readBits(28))<<4
	}
	return ret
}

func (r *packetBitReader) readVarUint32() uint32 {
	var x uint32
	for s := uint(0); s < 35; s += 7 {
		b := uint32(r.readBits(8))
		x |= (b & 0x7f) << s
		if b&0x80 == 0 {
			break
		}
	}
	return x
}

func (r *packetBitReader) readBytes(n int) []byte {
	out := make([]byte, n)
	if r.pos&7 == 0 {
		start := int(r.pos >> 3)
		copy(out, r.buf[start:start+n])
		r.pos += uint(n) * 8
		return out
	}
	for i := range out {
		out[i] = byte(r.readBits(8))
	}
	return out
}

type activeParticle struct {
	ev        ParticleEvent
	hash      uint64
	ownerKind EntityKind
	cps       map[int32][3]float64
	cpEnts    map[int32]int32
	cpOrder   []int32
}

func (ap *activeParticle) touchCP(cp int32) {
	for _, c := range ap.cpOrder {
		if c == cp {
			return
		}
	}
	if len(ap.cpOrder) < particleMaxCPs {
		ap.cpOrder = append(ap.cpOrder, cp)
	}
}

// onDemoPacketParticles extracts particle create/update/destroy messages.
func (st *extractorState) onDemoPacketParticles(m *dota.CDemoPacket) error {
	data := m.GetData()
	if len(data) == 0 {
		return nil
	}
	r := &packetBitReader{buf: data}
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
		body := r.readBytes(size)
		pm := &dota.CUserMsg_ParticleManager{}
		if err := proto.Unmarshal(body, pm); err != nil {
			continue
		}
		st.handleParticleMessage(pm)
	}
	return nil
}

func (st *extractorState) handleParticleMessage(pm *dota.CUserMsg_ParticleManager) {
	rawT := st.currentRawTime()
	if rawT <= 0 {
		return
	}
	idx := pm.GetIndex()
	switch pm.GetType() {
	case dota.PARTICLE_MESSAGE_GAME_PARTICLE_MANAGER_EVENT_CREATE:
		cp := pm.GetCreateParticle()
		if cp == nil {
			return
		}
		if prev, ok := st.activeParticles[idx]; ok {
			st.finishParticle(prev, rawT, 0)
		}
		owner := HandleToEntityIndex(uint64(cp.GetEntityHandle()))
		if owner <= 0 {
			owner = HandleToEntityIndex(uint64(cp.GetEntityHandleForModifiers()))
		}
		ap := &activeParticle{
			ev: ParticleEvent{
				Idx:    idx,
				T0:     rawT,
				T1:     -1,
				Attach: cp.GetAttachType(),
				Label:  -1,
			},
			hash:   cp.GetParticleNameIndex(),
			cps:    make(map[int32][3]float64, 2),
			cpEnts: make(map[int32]int32, 1),
		}
		if owner > 0 {
			ap.ev.Owner = owner
			if ownerEnt := st.parser.FindEntity(owner); ownerEnt != nil {
				ap.ev.Team, _ = ReadInt32(ownerEnt, "m_iTeamNum")
				if kind, _, ok := ClassifyEntity(ownerEnt); ok {
					ap.ownerKind = kind
				}
				if x, y, z, ok := ReadWorldPos(ownerEnt); ok {
					ap.ev.OX, ap.ev.OY, ap.ev.OZ = x, y, z
				}
			}
		}
		st.activeParticles[idx] = ap

	case dota.PARTICLE_MESSAGE_GAME_PARTICLE_MANAGER_EVENT_UPDATE_TRANSFORM:
		ap, ok := st.activeParticles[idx]
		u := pm.GetUpdateParticleTransform()
		if !ok || u == nil || u.GetPosition() == nil {
			return
		}
		p := u.GetPosition()
		ap.cps[u.GetControlPoint()] = [3]float64{round1(float64(p.GetX())), round1(float64(p.GetY())), round1(float64(p.GetZ()))}
		ap.touchCP(u.GetControlPoint())

	case dota.PARTICLE_MESSAGE_GAME_PARTICLE_MANAGER_EVENT_UPDATE_FALLBACK:
		ap, ok := st.activeParticles[idx]
		u := pm.GetUpdateParticleFallback()
		if !ok || u == nil || u.GetPosition() == nil {
			return
		}
		if _, exists := ap.cps[u.GetControlPoint()]; !exists {
			p := u.GetPosition()
			ap.cps[u.GetControlPoint()] = [3]float64{round1(float64(p.GetX())), round1(float64(p.GetY())), round1(float64(p.GetZ()))}
			ap.touchCP(u.GetControlPoint())
		}

	case dota.PARTICLE_MESSAGE_GAME_PARTICLE_MANAGER_EVENT_UPDATE_ENT:
		ap, ok := st.activeParticles[idx]
		u := pm.GetUpdateParticleEnt()
		if !ok || u == nil {
			return
		}
		if ent := HandleToEntityIndex(uint64(u.GetEntityHandle())); ent > 0 {
			ap.cpEnts[u.GetControlPoint()] = ent
			ap.touchCP(u.GetControlPoint())
		} else if fp := u.GetFallbackPosition(); fp != nil {
			ap.cps[u.GetControlPoint()] = [3]float64{round1(float64(fp.GetX())), round1(float64(fp.GetY())), round1(float64(fp.GetZ()))}
			ap.touchCP(u.GetControlPoint())
		}

	case dota.PARTICLE_MESSAGE_GAME_PARTICLE_MANAGER_EVENT_DESTROY:
		if ap, ok := st.activeParticles[idx]; ok {
			linger := 0.35
			if d := pm.GetDestroyParticle(); d != nil && d.GetDestroyImmediately() {
				linger = 0
			}
			st.finishParticle(ap, rawT, linger)
		}

	case dota.PARTICLE_MESSAGE_GAME_PARTICLE_MANAGER_EVENT_RELEASE:
		// Server dropped its handle: the effect plays out its natural lifetime.
		if ap, ok := st.activeParticles[idx]; ok {
			end := math.Max(rawT+0.4, ap.ev.T0+particleReleaseLife)
			st.finishParticle(ap, end, 0)
		}

	case dota.PARTICLE_MESSAGE_GAME_PARTICLE_MANAGER_EVENT_DESTROY_INVOLVING:
		d := pm.GetDestroyParticleInvolving()
		if d == nil {
			return
		}
		ent := HandleToEntityIndex(uint64(d.GetEntityHandle()))
		if ent <= 0 {
			return
		}
		for _, ap := range st.activeParticles {
			if ap.ev.Owner == ent {
				st.finishParticle(ap, rawT, 0.2)
			}
		}
	}
}

func (st *extractorState) finishParticle(ap *activeParticle, endT, linger float64) {
	delete(st.activeParticles, ap.ev.Idx)
	ap.ev.T1 = round1(endT + linger)
	for _, cp := range ap.cpOrder {
		if ent, ok := ap.cpEnts[cp]; ok {
			ap.ev.CpEnts = append(ap.ev.CpEnts, [2]int32{cp, ent})
		} else if pos, ok := ap.cps[cp]; ok {
			ap.ev.Cps = append(ap.ev.Cps, [4]float64{float64(cp), pos[0], pos[1], pos[2]})
		}
	}
	ap.ev.T0 = round1(ap.ev.T0)
	st.finishedParticles = append(st.finishedParticles, finishedParticle{ev: ap.ev, hash: ap.hash, ownerKind: ap.ownerKind})
}

type finishedParticle struct {
	ev        ParticleEvent
	hash      uint64
	ownerKind EntityKind
}

// finalizeParticles flushes still-active particles, filters out ambient/non-gameplay
// effects, and labels every particle type (name hash) with the hero ability or item
// that is cast at the same moment most often.
func (st *extractorState) finalizeParticles(lastRawT float64) []ParticleEvent {
	for _, ap := range st.activeParticles {
		st.finishParticle(ap, math.Min(lastRawT, ap.ev.T0+particleDefaultLife), 0)
	}

	isRelevantOwner := func(kind EntityKind) bool {
		// Every classified gameplay unit may own a visible system: creeps, towers,
		// Roshan, couriers and runes all drive real particle effects in Dota 2.
		// Only unclassified/background owners are dropped here; the client applies
		// its own importance-based budget when rendering.
		return kind != KindUnknown
	}

	// Ability/item cast times per hero npc name.
	type cast struct {
		t   float64
		idx int32
	}
	castsByHero := make(map[string][]cast, 16)
	for _, ev := range st.allEvents {
		if (ev.Type == "ability" || ev.Type == "item" || ev.Type == "smoke") && ev.ActorIdx >= 0 && ev.AbilityIdx >= 0 {
			name := st.strings.list[ev.ActorIdx]
			castsByHero[name] = append(castsByHero[name], cast{ev.T, ev.AbilityIdx})
		}
	}
	for k := range castsByHero {
		cs := castsByHero[k]
		sort.Slice(cs, func(i, j int) bool { return cs[i].t < cs[j].t })
	}

	votes := make(map[uint64]map[int32]int, 128)
	totals := make(map[uint64]int, 128)
	for _, fp := range st.finishedParticles {
		if fp.ownerKind != KindHero {
			continue
		}
		hero, ok := st.heroes[fp.ev.Owner]
		if !ok {
			continue
		}
		totals[fp.hash]++
		cs := castsByHero[hero.NpcName]
		i := sort.Search(len(cs), func(i int) bool { return cs[i].t >= fp.ev.T0-0.4 })
		best, bestD := int32(-1), 1e9
		for ; i < len(cs) && cs[i].t <= fp.ev.T0+0.5; i++ {
			if d := math.Abs(cs[i].t - fp.ev.T0); d < bestD {
				best, bestD = cs[i].idx, d
			}
		}
		if best >= 0 {
			if votes[fp.hash] == nil {
				votes[fp.hash] = make(map[int32]int, 2)
			}
			votes[fp.hash][best]++
		}
	}
	labelOf := make(map[uint64]int32, len(votes))
	for h, vm := range votes {
		bestIdx, bestN := int32(-1), 0
		for idx, n := range vm {
			if n > bestN {
				bestIdx, bestN = idx, n
			}
		}
		if bestN >= 2 && float64(bestN) >= 0.3*float64(totals[h]) || bestN >= 1 && totals[h] == 1 {
			labelOf[h] = bestIdx
		}
	}

	out := make([]ParticleEvent, 0, len(st.finishedParticles))
	for _, fp := range st.finishedParticles {
		ev := fp.ev
		dur := ev.T1 - ev.T0
		if dur < 0 {
			continue
		}
		// Fire-and-forget hits (create + immediate destroy) still read as a flash.
		if dur < particleMinLife {
			ev.T1 = round1(ev.T0 + particleMinLife)
		}
		if ev.T1-ev.T0 > particleMaxLife {
			continue
		}
		relevant := isRelevantOwner(fp.ownerKind)
		if !relevant && ev.Owner <= 0 {
			for _, ce := range ev.CpEnts {
				if h, ok := st.heroes[ce[1]]; ok && h.EntityID > 0 {
					relevant = true
					break
				}
			}
		}
		if !relevant {
			continue
		}
		if ev.Owner <= 0 && len(ev.Cps) == 0 && len(ev.CpEnts) == 0 {
			continue
		}
		if lbl, ok := labelOf[fp.hash]; ok {
			ev.Label = lbl
		}
		if path, ok := LookupParticleName(fp.hash); ok {
			ev.Hash = st.strings.Intern(path)
		} else {
			ev.Hash = st.strings.Intern(fmt.Sprintf("fx_%016x", fp.hash))
		}
		out = append(out, ev)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].T0 < out[j].T0 })
	return out
}

// registerParticleCallbacks hooks the raw packet stream for particle messages.
func (st *extractorState) registerParticleCallbacks(p *manta.Parser) {
	p.Callbacks.OnCDemoPacket(st.onDemoPacketParticles)
}
