# Dota 2 3D Replay Engine — 部署指南

本目录是可直接部署的完整运行包。**目标机器只需要 Node.js**：提取器同时编译为原生二进制（服务端解析）和 WebAssembly（浏览器解析），不需要装 Go / Python。

## 0. 两种运行模式

| 模式 | 回放解析在哪 | 服务端职责 | 适用场景 |
|---|---|---|---|
| **服务端解析**（默认） | 服务器上的 Go 二进制 | 下载 + 解析 + 存储 3D 分片 | 固定团队、想统一管理回放库 |
| **客户端解析** | 用户浏览器的 WebAssembly | 只做下载转发 | 公网站点、想压服务器成本 |

客户端模式下服务端只剩两个端点，CPU、内存、磁盘占用都趋近于零：

- `GET /api/replay/resolve?matchId=X` — 查官方回放地址（OpenDota / 可选 Steam GC）
- `GET /api/replay/proxy?url=X` — 流式转发回放字节

之所以必须转发：Valve 回放边缘**只支持 HTTP 且不发送 CORS 头**，HTTPS 页面直接 fetch 会被混合内容策略拦截（实测 `replay121.valve.net` 明文 HTTP 返回 403 且无 `Access-Control-Allow-Origin`，HTTPS 则 TLS 握手失败）。解析、3D 提取、渲染、结果缓存全部在浏览器内完成。

WASM 产物在 `web/dist/wasm/`：`dota3d-extract.wasm`（32.7 MB，gzip 后约 4.8 MB）+ `wasm_exec.js`（Go 运行时 shim，必须与构建它的工具链版本一致）。32.7 MB 的文件由 Web 服务器 gzip 传输后实际只有约 4.8 MB，请确认 Nginx 对 `.wasm` 启用了压缩。

## 1. 两个包

| 包 | 内容 | 体积 |
|---|---|---|
| `dota2-3d-replay-1.1.0-app.tar.gz` | 服务端代码、前端构建产物（含 WASM 提取器）、Go 二进制、依赖、部署配置 | 约 15 MB（解压后 69 MB） |
| `dota2-3d-replay-1.1.0-assets.tar.gz` | `assets/`：地图、英雄模型、粒子特效库（34,688 个 vpcf 系统） | 约 1.4 GB（压缩）/ 2.4 GB（解压） |

`assets/` 与代码分开打包，因为它体积大、几乎不变，适合一次性上传到 OSS/CDN。

## 2. 环境要求

| 项 | 要求 |
|---|---|
| 操作系统 | Linux x86_64（`bin/dota3d-extract` 为 ELF）或 Windows（`bin/dota3d-extract.exe`） |
| Node.js | **>= 20.10**（实测 v22.23） |
| 内存 | >= 2 GB（单次提取峰值约 137 MB，串行排队） |
| 磁盘 | `assets` 2.4 GB + `data/`（每场约 58 MB：原始 dem 35 MB + 3D 分片 23 MB） |
| 带宽 | 首次观赛单客户端约 100–200 MB（模型+贴图），建议挂 CDN |

## 3. 安装

```bash
# 1) 解压代码包
tar xzf dota2-3d-replay-1.1.0-app.tar.gz
cd dota2-3d-replay-1.1.0

# 2) 解压资产包到同一个目录（会生成 ./assets）
tar xzf ../dota2-3d-replay-1.1.0-assets.tar.gz -C .

# 3) 赋予可执行权限
chmod +x bin/dota3d-extract deploy/start.sh

# 4) 启动（前台，便于先验证）
PORT=3456 ./deploy/start.sh

# 5) 健康检查
curl -s http://127.0.0.1:3456/api/health
# {"ok":true,"extractorReady":true,...}
```

网页产物 `web/dist/` 除 Vite 构建物外还带了几个直接由 `index.html` 注入的补丁文件：`assets-loader.js`（CDN 模型用 Cache API 持久缓存 + 地图/英雄加载进度 + 播放门控）、`hud-fix.css`（桌面顶栏防重叠）、`mobile-ui.css` / `mobile-ui.js`（移动端 HUD、多指触控）。它们不改动压缩后的应用代码，细节见 `deploy/ASSETS-LOADER.md`。

打开 `http://<机器IP>:3456` 即为 3D 回放界面。**首次启动录像库是空的** —— 用比赛 ID 下载，或把本地 `.dem` 拖进「录像库」。需要一份离线演示数据时执行 `npm run demo:generate`（服务器不会在启动时自动生成）。

## 4. 环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `PORT` | `3456` | 服务端口 |
| `REPLAY_DATA_DIR` | `<项目>/data` | 录像与 3D 分片存储目录，建议指向大容量数据盘 |
| `ASSETS_DIR` | 设了 `ASSET_CDN_BASE` 时 `<项目>/assets-stubs`，否则 `<项目>/assets` | 3D 模型/地图/粒子资产目录 |
| `DOTA3D_EXTRACT_BIN` | `<项目>/bin/dota3d-extract` | 提取器可执行文件路径 |
| `OPENDOTA_API_KEY` | 空 | 提高 OpenDota 查址速率限制 |
| `STEAM_RETRIEVER_URL` / `STEAM_RETRIEVER_SECRET` | 空 | 自托管 Steam GC 服务，用于获取刚打完对局的 `cluster + replay_salt` |
| `REPLAY_CACHE_DIR` | `<data>/cache/replay` | 回放下载缓存目录 |
| `REPLAY_CACHE_MAX_BYTES` | `2147483648`（2 GiB）| 缓存总容量上限，超出后按最近最少使用淘汰；设为 `0` 关闭缓存 |
| `MAX_CONCURRENT_REPLAYS` | `20` | 同时进行的回放下载数，超出的请求进入队列 |
| `REPLAY_QUEUE_LIMIT` | `40` | 等待队列长度；队满时返回 `503` + `Retry-After: 30` |
| `ASSET_CDN_BASE` | `deploy/start.sh` 里默认 `https://dota2.fzhj.pro`（直接用 `node server/index.js` 启动时为空） | 设置后 `/assets/*` 与 `/wasm/*` 会 **301 重定向**到该地址。配合 `assets-stubs` 使用：本地只需占位文件，真实字节全部来自 CDN |
| `ENABLE_ONLINE_REPLAY_DOWNLOADS` | 空（关闭） | 设为 `1` 才允许源站代下回放；关闭时 `/api/replay/proxy`、`/api/replays/download` 返回 `403 online_replay_download_disabled` |

### 缓存与并发

**回放缓存**：同一场比赛被多个人打开时，服务器只从 Valve 拉一次。缓存以 URL 的文件名（`<比赛ID>_<salt>.dem.bz2`）为键，因此不同集群、不同用户命中的是同一份。命中时直接从磁盘流式下发，**不占用并发额度**；响应头 `X-Replay-Cache: HIT / MISS / BYPASS / OFF` 可以判断来源。带 `Range` 的请求（断点续传/拖动进度）不写缓存，直接透传。

缓存写入先落到 `<key>.part`，下载完整后才改名，所以**不会把半截文件当成命中**。启用缓存时请在 systemd 里扩大 `ReadWritePaths`（默认写在 `REPLAY_DATA_DIR/cache/replay`）。

**并发限流**：`MAX_CONCURRENT_REPLAYS` 限制**同时进行的回放下载数**（默认 20）。注意它管的是 `/api/replay/proxy` 这条路径 —— 静态资产走 CDN 不占额度，缓存命中也不占额度。

这个值应该跟着出口带宽调，而不是固定 20。按每并发 1–2 MB/s 估算：

| 出口带宽 | 建议值 |
|---|---|
| 5 Mbps | 2 |
| 10 Mbps | 3–4 |
| 50 Mbps | 10 |
| 100 Mbps | 20（默认）|
| 主要用「只取直链」模式 | 2–4 |

调小不是限制用户，而是避免 20 个人各分到 0.3 MB/s、全都卡 —— 排队几秒拿到全速反而更好。超出的请求会排队，队满返回 503。查看实时状态：

```bash
curl -s localhost:3456/api/health | grep -o '"replayConcurrency":{[^}]*}'
curl -s localhost:3456/api/replay/cache
```

提取任务另外是**串行排队**的（`server/pipeline.js` 里的 FIFO 槽位），同一时刻只跑一个 Go 提取器进程，因此内存占用可预测。

### 在线回放下载开关

`deploy/start.sh` 未显式设置变量时会默认 `ASSET_CDN_BASE=https://dota2.fzhj.pro`，并把 `ASSETS_DIR` 指向 `assets-stubs`（只有清单、没有真实字节）。这是公网包的工作方式。此时 `/wasm/*` 也会 301 到 `${ASSET_CDN_BASE}/wasm/*`，需要把 `web/dist/wasm/` 的两个文件上传到 CDN 同名路径，并让 CDN 允许跨域、开启 gzip/brotli。想回到「本地资产 + 源站代下」的老行为，启动时显式清空：

```bash
ASSET_CDN_BASE= ASSETS_DIR=/path/to/assets ENABLE_ONLINE_REPLAY_DOWNLOADS=1 ./deploy/start.sh
```

`ENABLE_ONLINE_REPLAY_DOWNLOADS` 关闭时，访客只能「取官方直链 → 下载到本机 → 导入文件」，回放字节不经过源站（见第 8 节）；打开后才恢复 `/api/replay/proxy` 流式转发与 `/api/replays/download`。

## 5. systemd 托管（推荐）

```bash
sudo cp deploy/dota2-3d-replay.service /etc/systemd/system/
sudo vi /etc/systemd/system/dota2-3d-replay.service   # 改 WorkingDirectory / User
sudo systemctl daemon-reload
sudo systemctl enable --now dota2-3d-replay
sudo journalctl -u dota2-3d-replay -f
```

## 6. Nginx 反向代理

`deploy/nginx-dota2-3d-replay.conf` 已包含关键配置，直接 include 或复制到 `sites-enabled`：

- `/assets/` 由 Nginx 直接读盘并长缓存（`expires 30d`），不经过 Node
- SSE 进度流关闭缓冲（`proxy_buffering off`），否则下载进度不刷新
- 上传接口放宽体积并关闭请求缓冲（`client_max_body_size 300m`）
- 大文件下发开启 `sendfile` / `tcp_nopush`
- `/api/replay/proxy` 关闭响应缓冲：回放单场 35–100 MB，缓冲会吃内存并拖慢首字节
- `.wasm` 必须启用 gzip（32.7 MB → 约 4.8 MB），否则客户端解析模式首访要拉 33 MB

```bash
sudo cp deploy/nginx-dota2-3d-replay.conf /etc/nginx/conf.d/
sudo nginx -t && sudo systemctl reload nginx
```

不想用 Nginx 时，`deploy/Caddyfile` 是一份最小反代模板（把 `replay.example.com` 换成自己的域名即可，Caddy 会自动签发证书）。挂上反代后建议把应用的 `HOST` 设为 `127.0.0.1`，让 3456 端口不直接暴露。

## 7. 把 assets 放到 Cloudflare R2（推荐）

`assets/` 是首访流量的大头，公网站点建议整体交给 CDN。

**要传的是整个 `assets/`（约 2.4 GB / 7,382 个文件）**，不是只传粒子那 1.8 GB：

| 目录 | 体积 | 什么时候被拉 |
|---|---|---|
| `map/map.glb` | 69 MB | **每场必拉**（3D 地图） |
| `heroes/*.glb` | 452 MB | 本场 10 个英雄，中位 1.9 MB/个 → 约 19–35 MB/场 |
| `particles/` | 1.8 GB | 按需：索引 3.2 MB + 分片 1–2 MB，长尾模型随用到才拉 |
| `ui/` | 53 MB | HUD 图标，2,227 个小文件 |
| `units/ buildings/ wards/` | 30 MB | 兵线/建筑/眼位模型 |

单场首访合计约 95–120 MB，其中地图和英雄模型占了绝大部分。粒子虽然总量最大，却是按需加载的。

### 为什么选 R2

| | Cloudflare R2 | 阿里云 OSS + CDN |
|---|---|---|
| 出站流量 | **免费，无上限** | ¥0.2/GB |
| 存储 | $0.015/GB/月，**10 GB 以内免费** | ¥0.12/GB/月 |
| 2.4 GB 资产的实际月费 | **¥0** | ¥0.29 + 流量费 |
| 国内延迟 | 100–300 ms | 低 |

2.4 GB 落在 R2 的 10 GB 免费额度内，上传 7,382 次的 Class A 操作、以及每月 1,000 万次 Class B 读取额度也远用不到 —— 这套资产放 R2 **基本零成本，且流量与用户数完全脱钩**。

代价是国内访问延迟明显高于国内 CDN。如果用户主要在国内且在意首屏，用阿里云 OSS + CDN；也可以同一份 assets 传两家按地域分流（前端只认一个域名，分流要放在 DNS 层）。

### 步骤

**1) 建 bucket 并上传**

```bash
# rclone 配置一次（R2 的 S3 兼容端点）
rclone config create r2 s3 \
  provider Cloudflare \
  access_key_id <R2_ACCESS_KEY> \
  secret_access_key <R2_SECRET> \
  endpoint https://<ACCOUNT_ID>.r2.cloudflarestorage.com

# 上传整个 assets（2.4 GB / 7,382 个文件）
rclone copy assets/ r2:dota2-assets/ --transfers 16 --checkers 32 --progress

# 补上长缓存头（模型和贴片是不可变的；只有 manifest.json 需要重新验证）
rclone copy assets/ r2:dota2-assets/ \
  --header-upload "Cache-Control: public, max-age=604800" \
  --exclude "manifest.json" --transfers 16
rclone copyto assets/manifest.json r2:dota2-assets/manifest.json \
  --header-upload "Cache-Control: no-cache"
```

**2) 配置 CORS（最容易漏、后果最严重的一步）**

R2 bucket → Settings → CORS Policy，粘贴：

```json
[
  {
    "AllowedOrigins": ["*"],
    "AllowedMethods": ["GET", "HEAD"],
    "AllowedHeaders": ["*"],
    "ExposeHeaders": ["Content-Length", "Content-Range", "Accept-Ranges"],
    "MaxAgeSeconds": 86400
  }
]
```

**3) 绑定自定义域名**

R2 bucket → **Settings → Public access → Custom Domains → Connect Domain**，填一个子域名（如 `cdn.example.com`），Continue → 确认它要添加的 DNS 记录 → Connect Domain。Cloudflare 会自动建好 CNAME 并签发证书。

前提是**该域名已经托管在同一个 Cloudflare 账号下**（NS 指向 Cloudflare）—— 它要往你的 DNS 区里写记录。域名不在 Cloudflare 的话，要么把 NS 转过去（会影响现有解析），要么单独买一个便宜域名专用于 CDN。

**这一步不是可选项，`r2.dev` 只是开发地址**：官方文档明确说它**不支持缓存**、不支持 WAF 和 bot 管理。也就是说走 r2.dev 的每个请求都直接回源 R2，Cloudflare 的边缘缓存完全用不上。我们的实测（22 MB/s 直接读 R2）就是无缓存的表现，换成 Custom Domain 之后会更快。

**绑定后建议配一条 Cache Everything 规则**，否则 `.glb` 和 `.json` 不会进 Cloudflare 边缘缓存 —— 默认只缓存特定扩展名，`.glb` 不在其中。用 `cf-cache-status` 响应头可以确认：`DYNAMIC` 表示直接回源，`HIT` 才是命中缓存。

Cloudflare Dashboard → **Caching → Cache Rules → Create rule**

- 匹配：`Hostname equals cdn.example.com`
- 设置：**Cache eligibility → Eligible for cache**（即 Cache Everything）
- 建议同时开 **Smart Tiered Cache**，让边缘节点少回源 R2

> 实测（2026-11）：R2 的自定义域名直接回源也能到 **37 MB/s**（69 MB 地图 1.9 秒），缓存规则对单次下载的提升有限。它的价值主要在减少 R2 读取次数（Class B 操作）和极高并发下更稳，因此**可以后补**，不必阻塞上线。

**4) 上线前验证**

```bash
node scripts/check-cdn.mjs https://cdn.example.com
```

它会检查状态码、`Access-Control-Allow-Origin`、`Cache-Control`（注意 `max-age=0` 会被判失败），并对地图和英雄模型做一次实测测速。**先跑通再切** —— 缺 CORS 头时 Three.js 的表现是模型静默不加载，控制台报的是 CORS 而不是 404，很容易误判成路径问题。

**5) 切流量：两种方式，任选其一**

**方式 A：应用内重定向（推荐，不需要装 nginx）**

启动时设置 `ASSET_CDN_BASE`，服务端会把 `/assets/*` 301 到 CDN：

```bash
ASSETS_DIR=./assets-stubs \
ASSET_CDN_BASE=https://dota2.fzhj.pro \
PORT=3456 node server/index.js
```

这样本地只要占位镜像，真实字节全部由浏览器直接从 CDN 取。实测：

| | 结果 |
|---|---|
| 不带 `ASSET_CDN_BASE` | `/assets/heroes/lina.glb` → 200 但 **0 字节**（模型静默失败）|
| 带 `ASSET_CDN_BASE` | → **301** → 拿到 **1,495,224 字节** 的真实模型 |

**方式 B：nginx**（如果本来就在用 nginx 做 TLS/反代）

```nginx
# 正确：浏览器直接去 CDN，流量不过源站
# 注意去掉 /assets 前缀——对象键是 map/map.glb，没有 assets/ 这一段
location /assets/ {
    rewrite ^/assets/(.*)$ https://cdn.example.com/$1 permanent;
}
```

```nginx
# 错误：字节要先回到源站再发给用户，带宽费一分钱都省不掉
location /assets/ {
    proxy_pass https://cdn.example.com/;
}
```

```nginx
# 也错：对象键没有 assets/ 前缀，这样会请求 /assets/map/map.glb 并全部 404
location /assets/ {
    return 301 https://cdn.example.com$request_uri;
}
```

两种 URL 形式不要混淆：

| 用途 | 形式 |
|---|---|
| 上传/管理（需 SigV4 签名）| `https://<ACCOUNT_ID>.r2.cloudflarestorage.com/<bucket>/<key>` |
| 浏览器访问（公开，无签名）| `https://<公开域名>/<key>`，**不含 bucket 名** |

S3 端点直接给浏览器用会返回 `400 Bad Request`，因为它要求每个请求带签名。

301 会被浏览器缓存，同一个资源下次连这一跳都省了。

粒子系统库按目录切成 365 个分片（索引 3.19 MB），前端**按需拉取**当前回放真正用到的分片，单场通常只需 1–2 MB 的 systems JSON。

### 上 CDN 之后，源站不需要保留完整的 assets

`assetsScanner` 是靠**列目录**决定前端该加载哪些模型的，所以把 `assets/` 整个删掉会让 `/api/assets/manifest` 返回空 —— 地图和英雄全部退回程序化占位模型。但它只读文件名和扩展名，**从不读内容**，因此用占位文件就够了。

**应用包已经自带 `assets-stubs/`**，直接指过去就能跑：

```bash
ASSETS_DIR=/opt/dota2-3d-replay/assets-stubs ./deploy/start.sh
```

只有在你**替换了资产**（换了模型、加了自定义贴图）之后才需要重新生成：

```bash
node scripts/make-asset-stubs.mjs --root /path/to/your/assets --out assets-stubs
```

实测对比（同一份代码，只换目录）：

| | 完整目录（2.4 GB） | 占位镜像（0.7 KB） |
|---|---|---|
| `map.model` | ✅ | ✅ |
| minimap | yes | yes |
| heroes | 128 | **128** |
| units / buildings / wards | 55 / 11 / 2 | **55 / 11 / 2** |

占位镜像把 7,381 个文件替换成 0 字节（只占 inode，不占数据块），但**保留真实的 `assets/manifest.json`** —— 那是地图校准配置（缩放/偏移/旋转），用户在界面上调完会写回它。用 `--keep` 可以保留更多文件，例如 `--keep 'vfx_manifest\.json$'`（如果 CDN 没有接管 `/assets`，粒子索引就需要真实内容）。

这样源站的磁盘占用从 2.4 GB 降到几百 KB，而清单完全正确。

## 8. 让用户自己下载回放（最省带宽）

服务器代理回放是唯一还占用源站带宽的大头（每场 35–100 MB，双向）。如果带宽紧张，可以改成**只给用户直链、让用户自己下载**：

界面上「只取直链」按钮背后的端点就是它：

```bash
curl -s "localhost:3456/api/replay/resolve?matchId=9103756331"
# {"ok":true,"matchId":"9103756331","url":"http://replay413.dota2.com.cn/570/9103756331_53267123.dem.bz2","source":"opendota"}
```

拿到 URL 后用户用下载工具取文件，再拖进页面 —— 解析在浏览器里完成，**服务器只消耗一次查询（几百字节）**。

实测这条链路是通的：

| | 结果 |
|---|---|
| `replay413.dota2.com.cn`（完美世界中国节点）| **200 / 33.0 MB** ✅ |
| `replay154.valve.net`（集群不对）| 404 |

**为什么不能做得更自动**：浏览器无法直接 fetch 这些回放（Valve 回放边缘只支持 HTTP、且不发 CORS 头，HTTPS 页面会被混合内容拦掉），所以"全自动"就必须经过服务器代理。要么省带宽、要么省事，二选一。

建议**两个入口都留着**：默认走代理（方便），带宽吃紧时引导用户用直链 + 本地上传。

## 9. 验证清单
```bash
curl -s localhost:3456/api/health            # ok=true, extractorReady=true
curl -s localhost:3456/api/replays           # 首次为空 {"replays":[]}，下载一场后才有内容
curl -sI localhost:3456/assets/particles/vfx_manifest.json                    # 200, ~3.2 MB
curl -sI localhost:3456/assets/particles/vfx/particles__units__heroes__hero_lina.json   # 200
curl -s "localhost:3456/api/replays/<已下载的比赛ID>/chunks/0" -o /dev/null -w '%{http_code} %{size_download}\n'
```

客户端解析模式额外检查：

```bash
# wasm 产物是否就位（health 里的 clientExtraction.wasm 应为 true）
curl -s localhost:3456/api/health | grep -o '"wasm":[a-z]*'
curl -sI localhost:3456/wasm/dota3d-extract.wasm        # 200, Content-Type: application/wasm
# 代理只接受官方回放域名
curl -s "localhost:3456/api/replay/proxy?url=http://127.0.0.1/x"   # 400 invalid_replay_url
curl -s "localhost:3456/api/replay/resolve?matchId=abc"            # 400 invalid_match_id
```

浏览器打开后：3D 地图加载 → 选择一场已下载的回放 → 拖动时间轴应看到英雄、小兵、技能特效（粒子），以及英雄技能与物品的冷却扫描。

## 10. 容量规划

| 项 | 单场（35 分钟，15 Hz 推荐值） |
|---|---|
| 原始 `.dem.bz2` | 约 35 MB（永久保留，不自动删除） |
| 3D 分片 `chunks/` | 约 79 MB |
| 合计 | **约 114 MB** |

采样率是体积的主要变量：5 Hz 时 3D 分片约 28 MB，15 Hz 约 79 MB（帧数 3 倍）。15 Hz 是 Dota 2 录像的空间状态上限（每秒 15 次快照），30 Hz 会产出与 15 Hz 完全相同的分片。

长期归档建议定期把 `data/replays/<id>/chunks/` 转移到对象存储，本地只保留最近 N 天；`data/replays/` 会随场次线性增长。

## 11. 常见问题

**`extractorReady: false`**
`bin/dota3d-extract` 不存在或无执行权限：`chmod +x bin/dota3d-extract`。

**下载回放失败（`despatch`/超时）**
服务端需要访问 Valve 官方回放边缘（境外）。国内节点请确认国际出口可用，或改用香港/新加坡地域部署下载层。

**技能特效只有一部分**
确认 `assets/particles/vfx/` 下的分片齐全（本包已含 365 个），且 `vfx_manifest.json` 的 `systemCount` 为 `34688`。

**上传大录像失败**
Nginx 需放开 `client_max_body_size`；直连 Node 则无此限制。

**客户端解析模式下进度条不动**
浏览器解析一场 35 分钟的对局约需 40–60 秒（同一场在服务器上约 8 秒），必须有进度反馈。若卡在 0%，检查浏览器控制台是否加载失败：`wasm_exec.js` 与 `.wasm` 必须来自**同一次** `npm run build:wasm`，版本不匹配会直接加载失败。

**只想跑纯静态站（零后端）**
客户端解析模式本身不依赖后端解析，但浏览器无法直接下载 Valve 回放。如果让用户自己提供 `.dem`（Dota 2 客户端 `replays/` 目录，或第三方工具下载），就完全不需要 `/api/replay/proxy`，把 `web/dist/` 与 `assets/` 丢到任意静态托管即可。

**重新生成 WASM（升级 Go 之后）**
```bash
npm run build:wasm   # 需要 Go 1.25+，会一并复制匹配版本的工具链 wasm_exec.js
npm run build:web
```

## 12. 回放音效

`.dem` 里没有音轨：客户端听的声音是本地游戏自己按事件播放的，所以音效也走「抽 VPK 声音库 + 回放事件映射」这条路，不占录像分片。完整说明见 `deploy/AUDIO.md`。

```bash
python scripts/extract_vpk_audio.py          # 约 100 s，产出 assets/audio/（54 MB Opus + 930 KB shard 索引）
node scripts/upload-assets.mjs --root assets --bucket dota2-assets
```

- 产物在 `assets/audio/`（`audio_manifest.json` + `sfx/<shard>.json` + `clips/**/*.ogg`），和其它资产一起走 `ASSET_CDN_BASE`，不需要改服务端。
- 客户端只拉本场 10 个英雄 shard 加 `gameplay`/`items`/`creeps`，首访约 14 MB；控制条上的 `音效` 开关负责开关，`ReplayAudio.setVolume()` 可接音量滑杆。
- 语音、播报、音乐、脚步声默认不抽（`--with-vo` / `--with-music` 可选，体积很大）。
- Safari 16 及更早不支持 Opus，需要兼容时用 `--codec m4a` 重新抽一份。
