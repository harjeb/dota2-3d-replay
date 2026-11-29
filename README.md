# Dota 2 3D Spatial Replay Engine (`dota2-3d-replay`)

独立的 Dota 2 录像下载、全量 3D 空间数据提取与网页端 Three.js 3D 回放引擎。

- **录像下载层（参考 `dota2.ai`）**：OpenDota / 可选 Steam GC 查址 → 官方 Valve / 完美世界域名白名单校验 → 多 DNS 候选公网 IPv4 边缘节点 3 路竞速 → 断流自动 `Range` 断点续传 → 魔数识别 `raw / zstd / bz2`。
- **不删除原始录像与 3D 空间数据**：下载或上传的原始 `.dem` / `.dem.bz2` / `.dem.zst` 永久保存在 `data/replays/<id>/`，同时由 Go + `manta` 提取完整 3D 空间状态（`x, y, z, yaw`、5–30 Hz 可调采样率、英雄/幻象/防御塔/兵营/遗迹/兵线小兵/野怪/肉山/魔方/信使/真假眼/神符、线性与追踪弹道、砍树事件、小地图 Ping、战争迷雾可见性掩码 `m_iTaggedAsVisibleByTeam`、装备与技能冷却），按 30 秒分片 gzip 存储流式下发。
- **即插即用 3D 模型与地图接入**：内置程序化 3D 高低坡地形和英雄/建筑/单位占位模型；只需将你准备好的 `.glb` / `.gltf` 地图与模型放入 `assets/` 对应目录，点击界面右上角 **「3D 模型 / 地图 → 重新扫描」** 即可自动加载并实时校准坐标！

## 快速启动

```bash
# 1. 构建 Go 3D 提取器与前端
npm run build

# 2. 启动服务端（默认端口 3456，同时提供 API、3D 资产与网页端）
npm start
```

开发模式（前端热更新）：

```bash
npm run dev:server   # 端口 3456
npm run dev:web      # 端口 5173，自动代理 /api 和 /assets
```

## 提取内存与回放格式

- 提取器每次只保留一帧并复用缓冲区，默认每 30 秒封存一个临时分片；解析结束后，逐片补上比赛时钟和迟到事件，再写成 gzip。临时文件保存在对局输出目录的 `.extract-frames-*` 下，进程正常退出时清理。提取期间请预留未压缩帧数据的磁盘空间；强制终止后，确认任务已停止再手动删除残留临时目录。
- 新提取结果的 `manifest.schema` 为 `dota2-3d-replay/v2`：`x/y/z/yaw` 以 `float32` 精度写入 JSON；`k` 的 `1–9` 对应 `H/I/B/C/N/W/K/S/R`（`0` 保留）；英雄在每片首次出现和背包变化时才写 `it`。缺省 `it` 沿用本片该英雄的上一份背包，11 个 `-1` 表示清空。每片可以独立读取，现有 v1 录像无需迁移。
- 同一个 Node 服务进程中，上传与下载共用一个 FIFO 提取槽位。每次只启动一个 Go 提取器，设置 `GOMEMLIMIT=1GiB` 给 Node 和其他开销留余量。这个值是 Go 的**软目标**，不等同于总进程内存的硬上限；多个服务实例也不共用槽位。

如果部署需要整个服务（包括所有 Go 子进程）严格限制在 **1.5 GB**，可在 Linux cgroup v2 上为运行 `npm start` 的 systemd 服务添加如下 drop-in，然后执行 `systemctl daemon-reload` 并重启服务：

```ini
[Service]
MemoryMax=1500000000
MemorySwapMax=0
```

超过操作系统的上限时，任务可能被终止，而不是继续占用内存。

## 放入你自己的 3D 地图与模型

将 `.glb` / `.gltf` 放入以下目录（无需改代码，自动按文件名匹配，也可在 `assets/manifest.json` 中手动覆盖缩放、朝向偏移和动画片段名）：

| 目录 | 文件命名规则 | 说明 |
|---|---|---|
| `assets/map/` | `map.glb`（任意 `.glb`/`.gltf`）、`minimap.png` | 完整 3D Dota 地图网格与可选小地图贴图 |
| `assets/heroes/` | `<hero_key>.glb`（如 `axe.glb`、`juggernaut.glb`、`lina.glb`） | 支持骨骼动画，自动绑定 `idle`/`run`/`attack`/`cast`/`death` |
| `assets/buildings/` | `tower_radiant.glb`、`tower_dire.glb`、`barracks_radiant.glb`、`ancient_radiant.glb` 等 | 建筑模型 |
| `assets/units/` | `creep_melee_radiant.glb`、`creep_ranged_radiant.glb`、`roshan.glb`、`tormentor.glb`、`courier.glb` | 兵线、野怪、肉山、信使 |
| `assets/wards/` | `observer.glb`、`sentry.glb` | 真假眼模型 |

在界面右上角点击 **「3D 模型 / 地图」** 可实时拖动滑块调整 `World Scale`、`Height Scale`、`Map GLB Scale`、`Rotate Y`、`Offset X/Y/Z` 和 `Flip Z`，校准对齐后直接点击 **「保存配置」** 写回 `assets/manifest.json`。

## 环境变量（可选）

- `PORT`: 服务端口（默认 `3456`）
- `OPENDOTA_API_KEY`: 提高 OpenDota 查址速率限制
- `STEAM_RETRIEVER_URL` / `STEAM_RETRIEVER_SECRET`: 可选，对接自托管 Steam GC 服务以获取刚打完对局的 `cluster + replay_salt`
- `REPLAY_DATA_DIR` / `ASSETS_DIR`: 自定义录像数据目录与 3D 模型资产目录
