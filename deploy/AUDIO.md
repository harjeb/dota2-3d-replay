# 回放音效（音频提取与播放）

## 先说结论：回放里没有音轨

`.dem` 是**纯状态快照**，不携带任何音频。你在 Dota 2 里看录像时听到的所有声音，都是本地客户端在收到游戏事件后**自己去 VPK 里找声音文件播放**的。所以「给 3D 回放加音效」不是从录像里解出音轨，而是：

1. 从 VPK 抽出游戏自己的声音库（`soundevents` 脚本 + `.vsnd` 音频）；
2. 把回放事件（技能/物品/攻击/死亡）映射到声音事件名；
3. 在浏览器里用 WebAudio 按事件位置播放。

好消息是第 2 步需要的事件数据**已经在分片里了**：`extractor/` 早就把 `SpatialEvent`（`ability` / `item` / `smoke` / `death` / `building` / `roshan` / ... 带施法者、技能名、世界坐标）和 `ProjectileEvent`（普攻弹道）写进了录像分片，之前只是没人消费它们。

## 1. 提取

```bash
python scripts/extract_vpk_audio.py                     # 默认：128 个英雄 + gameplay/items/creeps
python scripts/extract_vpk_audio.py --dry-run           # 只报计划，不写盘
python scripts/extract_vpk_audio.py --heroes lina,axe   # 试跑两三个英雄
python scripts/extract_vpk_audio.py --codec m4a         # Safari 兼容备选（Opus 需 iOS/macOS 17+）
```

依赖：本机装好的 Dota 2、`Source2Viewer-CLI`（`S2V_CLI` 或 PATH）、`ffmpeg`（`--codec wav` 时可省）。默认读取
`…\dota 2 beta\game\dota\pak01_dir.vpk`，可用 `--vpk` 指定。

流程：

1. `Source2Viewer-CLI -d` 把 `soundevents/*.vsndevts_c` 反编译成 KV3 文本（946 个文件，约 20 s）；
2. 解析出 `事件名 -> { vsnd_files, volume, pitch, soundlevel, distance_max, type }`，默认丢掉 `sounds/vo/`（96k 条语音）与 `sounds/music/`（20+ 个音乐包）；
3. 把引用到的 `.vsnd_c` 批量反编译成 WAV（VPK 里是 PCM，所以 `vsnd` 和 `wav` 几乎一样大）；
4. 逐个 `ffmpeg -c:a libopus` 编码，默认 48 kHz / 64 kbps / VBR；
5. 写 `audio_manifest.json` + 每 shard 一个 JSON。

实测（128 英雄 + 4 个共享 shard）：

| | 原始 | Opus |
|---|---|---|
| 文件数 | 7,854（去掉 VO/音乐后） | 4,935 |
| 体积 | 约 2.1 GB PCM | **54 MB** |
| 耗时 | 约 100 s（6 并发，含反编译） | |

压缩比约 18×（`sounds/weapons/hero/lina`：3.48 MB → 192 KB）。整轮提取约 100 s，重复执行会跳过已编码的 clip。

## 2. 产物

```
assets/audio/
  audio_manifest.json          # 索引：shard 列表、codec、事件/clip 数、字节数
  sfx/<shard>.json             # 一个 soundevents 文件一个 shard：事件 -> clip + 混音参数
  clips/sounds/**.ogg          # Opus clip，保留 VPK 原路径（多个 shard 共享同一份字节）
```

shard 划分：每个英雄一个（`lina`、`axe`…取英雄 NPC key 的紧凑形式，`crystal_maiden` → `crystalmaiden`），
另有 `gameplay`（`game_sounds.vsndevts`，号角/建筑/传送/幻象等）、`items`、`creeps`（含 Roshan、折磨者、野怪技能）。

客户端只加载**本场 10 个英雄 + 3 个共享 shard**：

| shard | 事件 | clip | 体积 |
|---|---|---|---|
| `gameplay` | 177 | 234 | 4.4 MB |
| `items` | 210 | 184 | 3.5 MB |
| `creeps` | 172 | 297 | 2.3 MB |
| 单个英雄（中位） | ~18 | ~17 | 0.37 MB |

一场比赛首访约 **14 MB** 音频（与一个英雄的模型量级相当），之后走 HTTP/CDN 缓存。

## 3. 事件名怎么对上

Dota 的 `vsndevts` 是手写的，命名并不严格对齐技能 key，所以匹配用的是「紧凑 token」而不是查表：

```
回放里的技能           lina_dragon_slave          -> 紧凑 linadragonslave（去掉英雄前缀后 dragonslave）
soundevents 事件名     Hero_Lina.DragonSlave      -> 主体 token dragonslave        ✅ 精确命中
物品                   item_black_king_bar        -> blackkingbar  vs DOTA_Item.BlackKingBar.Activate ✅
手写变体               doom_bringer_scorched_earth -> scorchedearth vs Hero_DoomBringer.ScorchedEarthAura ✅（前缀命中）
```

规则：主体 token 相等 > 前缀包含（任一方向）> 子串包含（≥5 字符）；同一 token 下优先 `Cast` / `Activate`，其次无动作后缀的基础事件；
`volume = 0.0` 的条目是游戏内部叠层，会被跳过。查找顺序是本场英雄 shard → `gameplay` → `items` → `creeps`。

覆盖率（按 `scripts/npc/heroes/*.txt` 里的 899 个英雄技能统计）：**约 63% 能直接命中可听的声音事件**。
剩下的大多本来就没有施法音效（被动、天赋、召唤物小技能，声音在 `creeps` 里或压根没有）。这比"零音频"已经是质变，但不等于 100% 还原客户端。

## 4. 运行时

`web/src/engine/ReplayAudio.ts`：

- **只在用户交互后启动**（浏览器自动播放策略）：任意 pointerdown/keydown 即可，无需额外按钮；
- **位置化**：`PannerNode`（HRTF，`inverse` 距离模型，`refDistance` ≈ 250 世界单位），听者跟随相机；`distance_max`（来自脚本，或由 `soundlevel` 推算）之外直接不播；
- **事件触发**：`activeEvents` 里 `age <= max(0.06s, 3×dt)` 的新事件、`ProjectileEvent.isAttack` 的普攻；同一个事件只播一次；
- **防糊**：同一 clip 45 ms 内不重复、全局最多 24 个并发 voice、拖动进度条（检测时间跳变）时清空待播；
- **UI**：底部控制条多了 `音效 / Sound` 开关（`SceneLayers.audio`），默认开启；音量接口 `setVolume()` 已就绪（默认 0.8）。

可调参数都在文件顶部：`MAX_VOICES`、`MIN_REPLAY_INTERVAL_MS`、`REF_DISTANCE`、`SCENE_SCALE`。

## 5. 传到 CDN

音频和其它 3D 资产同一个树、同一套缓存策略，`scripts/upload-assets.mjs` 已支持 `.ogg`：

```bash
node scripts/upload-assets.mjs --root assets --bucket dota2-assets
```

CDN 侧要求：允许跨域（`Access-Control-Allow-Origin: *`）、`Content-Type: audio/ogg`（脚本已设置）、
长缓存（`public, max-age=604800`）。`assets/audio/audio_manifest.json` 属于生成物，改音频后随 `v`/新文件名自然失效，不必手动清缓存。

本地不接 CDN 时（`ASSET_CDN_BASE=` 空），`express.static(ASSETS_DIR)` 直接服务 `assets/audio/`，无需额外配置。

## 6. 已知限制

- **没有语音、播报、音乐、脚步声**：VO 96k 条、音乐包 20+ 个，体积不可接受，默认不抽（`--with-vo` / `--with-music` 可选）。
- **不是 100% 事件还原**：客户端在渲染层会做的混音（混响区、限幅、随 FOV 衰减、音乐动态切换）都没有复刻，只做了音量/音高/距离。
- **Opus 兼容性**：Chrome/Edge/Firefox/Android 全支持，Safari 需 iOS/macOS 17+；老 Safari 用 `--codec m4a` 重新抽一份（约 1.3× 体积）。
- **物品命名靠模糊匹配**：`item_*` 与 `DOTA_Item.*` / `Item.*` 命名差异较大，主动物品基本都能命中，冷门新物品可能静音。
