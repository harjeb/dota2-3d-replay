package main

// Schema version for the 3D spatial replay output.
const SchemaVersion = "dota2-3d-replay/v1"

// Status bitmask flags stored per entity frame.
const (
	StatusStunned     uint32 = 1 << 0
	StatusSilenced    uint32 = 1 << 1
	StatusMagicImmune uint32 = 1 << 2
	StatusInvisible   uint32 = 1 << 3
	StatusRooted      uint32 = 1 << 4
	StatusDisarmed    uint32 = 1 << 5
	StatusSmoked      uint32 = 1 << 6
	StatusFlying      uint32 = 1 << 7
)

// Activity hint codes for 3D skeletal animation blending.
const (
	ActivityIdle   uint8 = 0
	ActivityMove   uint8 = 1
	ActivityAttack uint8 = 2
	ActivityCast   uint8 = 3
	ActivityDead   uint8 = 4
)

type WorldBounds struct {
	MinX float64 `json:"minX"`
	MaxX float64 `json:"maxX"`
	MinY float64 `json:"minY"`
	MaxY float64 `json:"maxY"`
	MinZ float64 `json:"minZ"`
	MaxZ float64 `json:"maxZ"`
}

type HeroDescriptor struct {
	EntityID   int32  `json:"entityId"`
	Key        string `json:"key"`
	NpcName    string `json:"npcName"`
	PlayerID   int32  `json:"playerId"`
	PlayerSlot int32  `json:"playerSlot"`
	PlayerName string `json:"playerName"`
	Team       int32  `json:"team"`
	HeroID     int32  `json:"heroId"`
}

type BuildingDescriptor struct {
	EntityID int32   `json:"entityId"`
	Name     string  `json:"name"`
	Kind     string  `json:"kind"` // tower | barracks | ancient | fountain | outpost | watcher | filler
	Team     int32   `json:"team"`
	X        float64 `json:"x"`
	Y        float64 `json:"y"`
	Z        float64 `json:"z"`
	Yaw      float64 `json:"yaw"`
	MaxHP    int32   `json:"maxHp"`
}

type ChunkIndexEntry struct {
	Index  int     `json:"index"`
	From   float64 `json:"from"`
	To     float64 `json:"to"`
	Frames int     `json:"frames"`
	File   string  `json:"file"`
}

type TimelineMarker struct {
	T      float64 `json:"t"`
	Kind   string  `json:"kind"` // kill | building | roshan | tormentor | buyback | first_blood | aegis
	Team   int32   `json:"team"`
	Label  string  `json:"label"`
	X      float64 `json:"x,omitempty"`
	Y      float64 `json:"y,omitempty"`
	Z      float64 `json:"z,omitempty"`
	Actor  string  `json:"actor,omitempty"`
	Target string  `json:"target,omitempty"`
}

type GoldPoint struct {
	Minute  int   `json:"minute"`
	Radiant int32 `json:"radiant"`
	Dire    int32 `json:"dire"`
	Lead    int32 `json:"lead"`
}

type ReplayStats struct {
	TotalFrames          int    `json:"totalFrames"`
	TotalEntitiesTracked int    `json:"totalEntitiesTracked"`
	ProjectileCount      int    `json:"projectileCount"`
	ParticleCount        int    `json:"particleCount"`
	CombatEventCount     int    `json:"combatEventCount"`
	PingCount            int    `json:"pingCount"`
	TreeEventCount       int    `json:"treeEventCount"`
	SourceFormat         string `json:"sourceFormat"`
	DemFile              string `json:"demFile,omitempty"`
	DemBytes             int64  `json:"demBytes,omitempty"`
	ExtractedAt          string `json:"extractedAt"`
}

type Manifest struct {
	Schema           string               `json:"schema"`
	MatchID          uint64               `json:"matchId"`
	MapName          string               `json:"mapName"`
	GameMode         int32                `json:"gameMode"`
	GameWinner       int32                `json:"gameWinner"` // 2=Radiant, 3=Dire, 0=Unknown
	StartTime        float64              `json:"startTime"`  // first sampled match-clock second
	EndTime          float64              `json:"endTime"`    // last sampled match-clock second
	Duration         float64              `json:"duration"`
	GameStartRaw     float64              `json:"gameStartRaw"`
	TickInterval     float64              `json:"tickInterval"`
	SampleHz         int                  `json:"sampleHz"`
	ChunkDurationSec int                  `json:"chunkDurationSec"`
	HasFull3D        bool                 `json:"hasFull3D"`
	HasVisionMask    bool                 `json:"hasVisionMask"`
	WorldBounds      WorldBounds          `json:"worldBounds"`
	Heroes           []HeroDescriptor     `json:"heroes"`
	Buildings        []BuildingDescriptor `json:"buildings"`
	StringTable      []string             `json:"stringTable"`
	Chunks           []ChunkIndexEntry    `json:"chunks"`
	Timeline         []TimelineMarker     `json:"timeline"`
	GoldGraph        []GoldPoint          `json:"goldGraph"`
	Stats            ReplayStats          `json:"stats"`
}

// AbilitySnap encodes [nameStringIdx, level, cooldownRemainingTenths]
type AbilitySnap [3]int32

// EntityFrame stores the complete 3D spatial and combat state of a single entity at one frame.
type EntityFrame struct {
	ID  int32   `json:"id"`
	K   string  `json:"k"` // H=hero, I=illusion, B=building, C=creep, N=neutral/roshan, W=ward, K=courier, S=summon, R=rune
	N   int32   `json:"n"` // index into manifest.stringTable
	Tm  int32   `json:"tm"`
	X   float64 `json:"x"`
	Y   float64 `json:"y"`
	Z   float64 `json:"z"`
	Yaw float64 `json:"yaw"`
	HP  int32   `json:"hp"`
	MHP int32   `json:"mhp"`
	MP  int32   `json:"mp,omitempty"`
	MMP int32   `json:"mmp,omitempty"`
	Lv  int32   `json:"lv,omitempty"`
	Al  uint8   `json:"al"`
	Vis uint32  `json:"vis,omitempty"` // m_iTaggedAsVisibleByTeam bitmask
	St  uint32  `json:"st,omitempty"`  // Status bitmask
	Act uint8   `json:"act,omitempty"` // Activity hint

	// Hero-specific telemetry (present for K == "H")
	NW int32         `json:"nw,omitempty"`
	LH int32         `json:"lh,omitempty"`
	DN int32         `json:"dn,omitempty"`
	KL int32         `json:"kl,omitempty"`
	DT int32         `json:"dt,omitempty"`
	AS int32         `json:"as,omitempty"`
	It []int32       `json:"it,omitempty"` // inventory/backpack/tp/neutral item string indices
	Ab []AbilitySnap `json:"ab,omitempty"` // [abilityNameIdx, level, cdTenths]
}

type Frame struct {
	T        float64       `json:"t"`
	Day      bool          `json:"day"`
	TOD      float64       `json:"tod"`
	RScore   int32         `json:"rScore"`
	DScore   int32         `json:"dScore"`
	Entities []EntityFrame `json:"entities"`
}

type ProjectileEvent struct {
	Handle   int32   `json:"handle"`
	Type     string  `json:"type"` // linear | tracking
	TStart   float64 `json:"tStart"`
	TEnd     float64 `json:"tEnd"`
	SrcID    int32   `json:"srcId,omitempty"`
	TgtID    int32   `json:"tgtId,omitempty"`
	SX       float64 `json:"sx"`
	SY       float64 `json:"sy"`
	SZ       float64 `json:"sz"`
	VX       float64 `json:"vx,omitempty"`
	VY       float64 `json:"vy,omitempty"`
	TX       float64 `json:"tx,omitempty"`
	TY       float64 `json:"ty,omitempty"`
	TZ       float64 `json:"tz,omitempty"`
	Speed    float64 `json:"speed,omitempty"`
	Radius   float64 `json:"radius,omitempty"`
	Distance float64 `json:"distance,omitempty"`
	IsAttack bool    `json:"isAttack,omitempty"`
	Team     int32   `json:"team,omitempty"`
	NameIdx  int32   `json:"nameIdx,omitempty"`
	// VpcfIdx is the stringTable index of the projectile's real Source 2 particle system
	// (resolved from CreateLinearProjectile.particle_index / TE_Projectile.particle_system_handle).
	VpcfIdx int32 `json:"vpcf,omitempty"`
}

type SpatialEvent struct {
	T          float64 `json:"t"`
	Type       string  `json:"type"` // death | ability | item | building | roshan | tormentor | buyback | rune | aegis | teleport | smoke
	ActorIdx   int32   `json:"actorIdx"`
	TargetIdx  int32   `json:"targetIdx"`
	AbilityIdx int32   `json:"abilityIdx"`
	X          float64 `json:"x"`
	Y          float64 `json:"y"`
	Z          float64 `json:"z"`
	Team       int32   `json:"team,omitempty"`
	Value      int32   `json:"value,omitempty"`
}

type PingEvent struct {
	T        float64 `json:"t"`
	PlayerID int32   `json:"playerId"`
	Team     int32   `json:"team"`
	X        float64 `json:"x"`
	Y        float64 `json:"y"`
	Z        float64 `json:"z"`
	PingType uint32  `json:"pingType"`
	Direct   bool    `json:"direct"`
}

type TreeEvent struct {
	T      float64 `json:"t"`
	Action string  `json:"action"` // cut | spawn | remove
	ID     int32   `json:"id,omitempty"`
	X      float64 `json:"x"`
	Y      float64 `json:"y"`
	Z      float64 `json:"z"`
}

// ParticleEvent is one Source 2 particle effect instance (spell/item VFX) with its
// owner, control points and lifetime. Hash is a stringTable index of "fx_<hash>";
// Label is the stringTable index of the correlated ability/item name (or -1).
type ParticleEvent struct {
	Idx    uint32       `json:"idx"`
	T0     float64      `json:"t0"`
	T1     float64      `json:"t1"`
	Hash   int32        `json:"h"`
	Label  int32        `json:"ab"`
	Owner  int32        `json:"own,omitempty"`
	Team   int32        `json:"tm,omitempty"`
	Attach int32        `json:"at"`
	OX     float64      `json:"ox,omitempty"`
	OY     float64      `json:"oy,omitempty"`
	OZ     float64      `json:"oz,omitempty"`
	Cps    [][4]float64 `json:"cp,omitempty"` // [controlPoint, x, y, z]
	CpEnts [][2]int32   `json:"ce,omitempty"` // [controlPoint, entityId]
}

type Chunk struct {
	Index       int               `json:"index"`
	From        float64           `json:"from"`
	To          float64           `json:"to"`
	Frames      []Frame           `json:"frames"`
	Projectiles []ProjectileEvent `json:"projectiles"`
	Events      []SpatialEvent    `json:"events"`
	Pings       []PingEvent       `json:"pings"`
	Trees       []TreeEvent       `json:"trees"`
	Particles   []ParticleEvent   `json:"particles"`
}
