/*!
 * assets-loader.js — Dota 2 3D Replay 资源加载器
 *
 * 目标（不修改压缩后的应用代码，全部通过 fetch 拦截 + DOM 观察实现）：
 *   1. CDN 资源持久缓存（Cache API）。应用给每个 GLB 加了 ?v=时间戳，导致浏览器缓存
 *      失效、每次访问重复下载 ~550MB；这里按去掉查询串的 URL 做键，第一次下载后，
 *      之后秒开。
 *   2. 首次打开：优先下载地图资源（map.glb / 树木 / 小地图 / 特效索引），顶部面板
 *      显示实时进度；载入游戏后不再弹大面板挡视野，改为顶部土黄色圆环转圈，
 *      鼠标悬停圆环时才展开详情 tooltip。
 *   3. 打开回放后：识别本场英雄，只下载这些英雄的模型（改写 /api/assets/manifest
 *      响应，英雄列表按需过滤），加载完成前禁用播放按钮与空格键。
 *
 * 说明：
 *   - 如果更新了 CDN 上的模型文件，请把下面的 CACHE_NAME 版本号 +1（v1 -> v2），
 *     客户端会自动重新下载全部资源。
 *   - 模型由应用在 setManifest 时按清单预载；当新一场比赛出现清单外的英雄时，
 *     本脚本会自动触发应用的「重新扫描」（打开 3D 资产抽屉并点击一次），模型
 *     就绪后应用会自动重建实体，无需用户操作。
 */
(function () {
  'use strict';

  // ---------------------------------------------------------------- 配置
  var CACHE_NAME = 'dota3d-assets-v1'; // CDN 模型更新后：v1 -> v2 强制重下
  var MAX_ACTIVE = 4;                  // 同时下载的文件数
  var BOOT_TIMEOUT_MS = 3000;          // 等待启动预取（录像列表）的超时
  var POLL_MS = 250;                   // UI / 播放门控刷新间隔
  var SKIP_AFTER_MS = 30000;           // 门控卡住多久后显示「跳过」按钮

  var P0 = 0; // 地图阶段
  var P1 = 1; // 本场英雄模型
  var P2 = 2; // 建筑 / 单位 / 守卫 / 技能特效数据
  var P3 = 3; // 其他（ui、图标 json 等，不阻塞播放）

  var DRAWER_SEL = 'aside[aria-label="Custom 3D Map and Model Assets"]';
  var HERO_ICON_RX = /\/assets\/ui\/icons\/heroes\/([a-z0-9_-]+)\.png/i;
  var REPLAY_MANIFEST_RX = /^\/api\/replays\/([^\/?]+)\/manifest$/;

  // ---------------------------------------------------------------- 状态
  // 注意：必须 bind(window)。原生 fetch 会检查 this 是否为 window，
  // bind 到函数对象上会抛 "Illegal invocation"，导致所有请求静默失败。
  var origFetch = window.fetch ? window.fetch.bind(window) : null;
  if (!origFetch) return; // 没有原生 fetch 的环境直接退出（应用自身也跑不起来）

  var cacheReady = (typeof caches !== 'undefined')
    ? caches.open(CACHE_NAME).catch(function () { return null; })
    : Promise.resolve(null);

  // 清理旧版本缓存
  if (typeof caches !== 'undefined') {
    caches.keys().then(function (keys) {
      keys.forEach(function (k) {
        if (k.indexOf('dota3d-assets-') === 0 && k !== CACHE_NAME) caches.delete(k);
      });
    }).catch(function () {});
  }

  var jobs = new Map();        // normUrl -> job
  var queue = [];              // 待执行 job（按优先级排序）
  var activeCount = 0;

  var rawManifest = null;      // 服务端原始 /api/assets/manifest
  var unionHeroes = new Set(); // 所有需要（看过）的英雄 key
  var appLoadedHeroes = new Set(); // 应用已加载成功的英雄
  var failedHeroes = new Set();    // 下载失败 / CDN 缺文件的英雄（视为已满足）
  var missingHeroes = new Set();   // CDN 清单里没有的英雄（无模型文件，不阻塞）

  var replayOpen = false;      // 应用已打开过某场回放
  var gateBypassed = false;    // 用户点了「跳过」
  var gateActiveSince = 0;
  var automationBusy = false;
  var netBytesTotal = 0;       // 本次会话通过网络下载的字节
  var cacheHits = 0;           // 缓存命中次数
  var speedEma = 0;

  var bootPlan = null;         // 启动预取 Promise
  var panel = null;            // 详细进度面板（仅进入游戏前的首次地图下载）
  var hud = null;              // 游戏内 HUD：顶部圆环 + 悬停 tooltip

  // ---------------------------------------------------------------- 工具
  function normKey(k) {
    return String(k || '').trim().toLowerCase()
      .replace(/^npc_dota_hero_/, '').replace(/^npc_dota_/, '');
  }
  function fmtBytes(n) {
    if (!n || n < 1) return '0 B';
    var u = ['B', 'KB', 'MB', 'GB'], i = 0;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return (i === 0 ? n : n.toFixed(1)) + ' ' + u[i];
  }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function byId(id) { return document.getElementById(id); }
  function nowMs() { return Date.now(); }

  function normUrl(url) {
    return url.origin + url.pathname; // 去掉 ?v=... 等查询串
  }

  // 分类：返回 {cat, heroKey, pri}
  function classify(pathname) {
    if (pathname.indexOf('/assets/map/') === 0) {
      var name = pathname.slice('/assets/map/'.length).toLowerCase();
      if (name === 'map.glb' || name === 'map.gltf') return { cat: 'map', pri: P0 };
      if (name.indexOf('tree') >= 0) return { cat: 'trees', pri: P0 };
      if (name.indexOf('minimap') >= 0) return { cat: 'minimap', pri: P0 };
      if (name.indexOf('heightmap') >= 0) return { cat: 'minimap', pri: P0 };
      return { cat: 'other', pri: P2 };
    }
    if (pathname.indexOf('/assets/heroes/') === 0) {
      var key = pathname.slice('/assets/heroes/'.length).replace(/\.(glb|gltf)$/i, '').toLowerCase();
      return { cat: 'hero', heroKey: key, pri: unionHeroes.has(key) ? P1 : P3 };
    }
    if (pathname.indexOf('/assets/buildings/') === 0) return { cat: 'building', pri: P2 };
    if (pathname.indexOf('/assets/units/') === 0) return { cat: 'unit', pri: P2 };
    if (pathname.indexOf('/assets/wards/') === 0) return { cat: 'ward', pri: P2 };
    if (pathname.indexOf('/assets/particles/vfx_manifest.json') === 0) return { cat: 'vfx', pri: P0 };
    if (pathname.indexOf('/assets/particles/') === 0) {
      if (/^\/assets\/particles\/vfx\/.+\.json$/.test(pathname)) return { cat: 'shard', pri: P2 };
      return { cat: 'particle', pri: P2 };
    }
    if (pathname.indexOf('/assets/ui/') === 0) return { cat: 'ui', pri: P3 };
    return null; // 不属于 3D 资产（Vite 产物等），直接放行
  }

  // ---------------------------------------------------------------- 下载队列
  function resort() {
    queue.sort(function (a, b) { return a.pri - b.pri || a.seq - b.seq; });
  }

  function pump() {
    while (activeCount < MAX_ACTIVE) {
      resort();
      var job = queue.shift();
      if (!job) return;
      runJob(job);
    }
  }

  function copyHeaders(src, byteLen) {
    var h = new Headers();
    ['content-type', 'etag', 'last-modified', 'cache-control',
     'access-control-allow-origin', 'access-control-expose-headers'].forEach(function (k) {
      var v = src.headers.get(k);
      if (v) h.set(k, v);
    });
    h.set('content-length', String(byteLen));
    return h;
  }

  function finishHero(job, err) {
    if (!job.heroKey) return;
    if (err) {
      failedHeroes.add(job.heroKey); // 失败视为已满足：应用回退到内置占位模型
      return;
    }
    if (job.appRequested) appLoadedHeroes.add(job.heroKey);
    // 仅由本脚本预取完成的英雄：等应用请求（缓存命中）时再计入 appLoaded
  }

  async function runJob(job) {
    activeCount++;
    job.status = 'active';
    var lastTick = nowMs(), lastBytes = 0;
    try {
      var resp = await origFetch(job.url);
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      var total = parseInt(resp.headers.get('content-length') || '0', 10) || 0;
      job.total = total;
      job.bytes = 0;
      var chunks = [], bytes = 0;
      if (resp.body && resp.body.getReader) {
        var reader = resp.body.getReader();
        for (;;) {
          var r = await reader.read();
          if (r.done) break;
          bytes += r.value.length;
          chunks.push(r.value);
          job.bytes = bytes;
          netBytesTotal += r.value.length;
          var t = nowMs();
          if (t - lastTick > 500) {
            speedEma = (bytes - lastBytes) / ((t - lastTick) / 1000);
            lastTick = t; lastBytes = bytes;
          }
        }
      } else {
        var ab = await resp.arrayBuffer();
        bytes = ab.byteLength; chunks = [ab]; job.bytes = bytes;
      }
      // 合并 buffer
      var buf;
      if (chunks.length === 1 && chunks[0] instanceof ArrayBuffer) buf = chunks[0];
      else {
        buf = new Uint8Array(bytes);
        var off = 0;
        chunks.forEach(function (c) { buf.set(c, off); off += c.length; });
        buf = buf.buffer;
      }
      var headers = copyHeaders(resp, bytes);
      job.status = 'done';
      job.bytes = bytes; job.total = bytes || total;
      job.headers = headers; // 无 Cache API / put 失败时供内存副本服务
      job.error = null;
      finishHero(job, null);
      job.resolve({ ok: true, buf: buf, headers: headers });
      // 持久缓存；成功后释放内存（后续请求走 Cache）
      var cache = await cacheReady;
      if (cache) {
        try {
          await cache.put(job.norm, new Response(buf, { headers: headers }));
          job.buf = null; // 释放大块内存
        } catch (e) { /* 配额满等：保留内存副本 */ job.buf = buf; }
      } else {
        job.buf = buf;
      }
    } catch (err) {
      if (!job.retried) { // 网络抖动重试一次
        job.retried = true;
        job.status = 'queued';
        job.bytes = 0;
        queue.push(job);
        activeCount--;
        pump();
        return;
      }
      job.status = 'failed';
      job.error = String((err && err.message) || err);
      finishHero(job, job.error);
      job.resolve({ ok: false, buf: null, headers: null });
    }
    activeCount--;
    pump();
  }

  function makeJob(url, fromApp) {
    var info = classify(url.pathname) || { cat: 'other', pri: P3 };
    var job = {
      url: url.href,
      norm: normUrl(url),
      seq: jobs.size,
      cat: info.cat,
      heroKey: info.heroKey || null,
      pri: info.pri,
      status: 'queued',
      bytes: 0,
      total: 0,
      appRequested: fromApp,
      retried: false,
      buf: null,
      error: null
    };
    jobs.set(job.norm, job);
    queue.push(job);
    job.promise = new Promise(function (resolve) { job.resolve = resolve; });
    pump();
    return job;
  }

  function serve(rec) {
    if (!rec.ok) return new Response('asset load failed: ' + rec.status, { status: 502 });
    return new Response(rec.buf, { headers: rec.headers, status: 200 });
  }

  // 资产请求入口（应用与预取共用）
  async function handleAsset(url, fromApp) {
    var norm = normUrl(url);
    var job = jobs.get(norm);
    if (job && (job.status === 'queued' || job.status === 'active')) {
      if (fromApp) job.appRequested = true;
      var rec = await job.promise;
      if (fromApp && job.heroKey && rec.ok) appLoadedHeroes.add(job.heroKey);
      return serve(rec);
    }
    // 缓存
    var cache = await cacheReady;
    if (cache) {
      var hit = null;
      try { hit = await cache.match(norm); } catch (e) {}
      if (hit) {
        cacheHits++;
        var info0 = classify(url.pathname);
        if (!job) {
          job = makeDoneJobFromCache(norm, info0);
        }
        if (fromApp && info0 && info0.heroKey) appLoadedHeroes.add(info0.heroKey);
        return hit;
      }
    }
    if (job && job.status === 'done' && job.buf) {
      // 无 Cache API 或 put 失败时，用内存副本服务
      if (fromApp && job.heroKey) appLoadedHeroes.add(job.heroKey);
      return new Response(job.buf, { headers: job.headers, status: 200 });
    }
    job = makeJob(url, fromApp);
    var rec2 = await job.promise;
    return serve(rec2);
  }

  function makeDoneJobFromCache(norm, info) {
    var job = {
      norm: norm, seq: jobs.size, cat: (info && info.cat) || 'other',
      heroKey: (info && info.heroKey) || null,
      pri: (info && info.pri) != null ? info.pri : P3,
      status: 'done', bytes: 0, total: 0, fromCache: true,
      appRequested: true, promise: Promise.resolve({ ok: true }), buf: null
    };
    jobs.set(norm, job);
    return job;
  }

  // ---------------------------------------------------------------- fetch 补丁
  window.fetch = function (input, init) {
    var url = null;
    try {
      url = new URL(input instanceof Request ? input.url : String(input), location.href);
    } catch (e) { url = null; }
    var method = 'GET';
    try {
      method = ((init && init.method) || (input instanceof Request && input.method) || 'GET').toUpperCase();
    } catch (e) {}
    try {
      if (url && method === 'GET' && url.origin === location.origin) {
        var p = url.pathname;
        if (p === '/api/assets/manifest') return handleAssetManifest();
        if (REPLAY_MANIFEST_RX.test(p)) return handleReplayManifest(url);
        if (p.indexOf('/assets/') === 0 && classify(p)) {
          return handleAsset(url, true).catch(function (err) {
            return new Response('loader error: ' + err, { status: 502 });
          });
        }
      }
    } catch (e) { /* 拦截层异常一律放行 */ }
    return origFetch(input, init);
  };

  // 应用资产清单：英雄列表按「本场/已看过英雄」过滤，避免一次下载全部 128 个
  async function handleAssetManifest() {
    var raw = rawManifest;
    if (!raw) {
      try { await Promise.race([bootPlan, sleep(BOOT_TIMEOUT_MS)]); } catch (e) {}
    }
    raw = rawManifest;
    if (!raw) {
      try {
        var r = await origFetch('/api/assets/manifest');
        if (!r.ok) return r;
        raw = await r.json();
        rawManifest = raw;
      } catch (e) {
        return origFetch('/api/assets/manifest'); // 彻底失败：原样放行
      }
    }
    var heroes = {};
    unionHeroes.forEach(function (k) {
      if (raw.heroes && raw.heroes[k] && raw.heroes[k].model) heroes[k] = raw.heroes[k];
    });
    var out = Object.assign({}, raw, { heroes: heroes });
    return new Response(JSON.stringify(out), {
      status: 200,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }
    });
  }

  // 回放清单：解析出本场英雄
  async function handleReplayManifest(url) {
    var resp = await origFetch(url.href);
    if (!resp.ok) return resp;
    var json = null;
    try { json = await resp.json(); } catch (e) { return resp; }
    try {
      var keys = (json.heroes || []).map(function (h) { return normKey(h.key); });
      replayOpen = true;
      addHeroes(keys);
    } catch (e) {}
    return new Response(JSON.stringify(json), {
      status: resp.status,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }
    });
  }

  // ---------------------------------------------------------------- 英雄集合
  function addHeroes(keys) {
    var changed = false;
    keys.forEach(function (k) {
      if (!k || unionHeroes.has(k)) return;
      unionHeroes.add(k);
      changed = true;
      if (rawManifest && !(rawManifest.heroes && rawManifest.heroes[k] && rawManifest.heroes[k].model)) {
        missingHeroes.add(k); // CDN 没有这个英雄的模型文件：不阻塞
      }
    });
    if (changed) {
      gateBypassed = false;
      schedulePrefetch();
      scheduleMaybeAutomate();
    }
  }

  // 给新英雄排一个预取任务（P1），应用请求时会自动去重复用
  var prefetchTimer = 0;
  function schedulePrefetch() {
    clearTimeout(prefetchTimer);
    prefetchTimer = setTimeout(async function () {
      try {
        if (!rawManifest) {
          try { await Promise.race([bootDone, sleep(BOOT_TIMEOUT_MS)]); } catch (e) {}
        }
        if (!rawManifest || !rawManifest.heroes) return;
        unionHeroes.forEach(function (k) {
          var spec = rawManifest.heroes[k];
          if (!spec || !spec.model || missingHeroes.has(k)) return;
          try {
            var u = new URL(spec.model, location.origin);
            handleAsset(u, false).catch(function () {});
          } catch (e) {}
        });
      } catch (e) {}
    }, 50);
  }

  // ---------------------------------------------------------------- 自动触发应用「重新扫描」
  function unionMissing() {
    var out = [];
    unionHeroes.forEach(function (k) {
      if (appLoadedHeroes.has(k) || failedHeroes.has(k) || missingHeroes.has(k)) return;
      // CDN 清单里没有该英雄的模型文件：不阻塞（标记为缺失）
      if (rawManifest && !(rawManifest.heroes && rawManifest.heroes[k] && rawManifest.heroes[k].model)) {
        missingHeroes.add(k);
        return;
      }
      var job = jobs.get(location.origin + '/assets/heroes/' + k + '.glb');
      if (job && job.appRequested && (job.status === 'queued' || job.status === 'active')) return;
      out.push(k);
    });
    return out;
  }

  var automateTimer = 0, automateTries = 0;
  function p0Pending() {
    var pending = false;
    jobs.forEach(function (job) {
      if (!pending && job.pri <= P0 && (job.status === 'queued' || job.status === 'active')) pending = true;
    });
    return pending;
  }
  function scheduleMaybeAutomate() {
    clearTimeout(automateTimer);
    automateTimer = setTimeout(async function () {
      if (automationBusy) return;
      // 应用尚未打开过任何回放（联盟英雄仅来自启动预取）：无需触发重新扫描
      if (!replayOpen) return;
      // 地图阶段仍在进行（setManifest 尚未走到模型预载）：稍后再试，不消耗次数
      if (p0Pending()) { automateTimer = setTimeout(scheduleMaybeAutomate, 1500); return; }
      if (unionMissing().length === 0) { automateTries = 0; return; }
      automationBusy = true;
      try {
        var ok = await automateOnce();
        if (ok) { automateTries = 0; return; }
        automateTries++;
        if (automateTries < 8) scheduleMaybeAutomate();
      } finally {
        automationBusy = false;
      }
    }, 800);
  }

  function closeDrawer() {
    try {
      var aside = document.querySelector(DRAWER_SEL);
      var btn = aside && aside.querySelector('button[aria-label="Close"]');
      if (btn) btn.click();
    } catch (e) {}
  }

  async function automateOnce() {
    var openBtn = byId('btn-open-assets');
    if (!openBtn) return false;
    openBtn.click(); // 打开「3D 模型 / 地图」抽屉（重新扫描按钮在抽屉里）
    var reloadBtn = null;
    for (var i = 0; i < 40 && !reloadBtn; i++) {
      await sleep(100);
      try {
        var aside = document.querySelector(DRAWER_SEL);
        if (aside) {
          var btns = aside.querySelectorAll('button.hud-btn');
          for (var j = 0; j < btns.length; j++) {
            var txt = (btns[j].textContent || '');
            if ((txt.indexOf('重新扫描') >= 0 || txt.indexOf('Reload') >= 0) && !btns[j].disabled) {
              reloadBtn = btns[j]; break;
            }
          }
        }
      } catch (e) {}
    }
    if (!reloadBtn) { closeDrawer(); return false; }
    reloadBtn.click(); // 应用会重新 fetch 清单（被我们改写）并 setManifest
    await sleep(350);
    closeDrawer();
    return true;
  }

  // ---------------------------------------------------------------- DOM 观察：从英雄头像 img 识别本场英雄
  var iconScanTimer = 0;
  function scheduleIconScan() {
    clearTimeout(iconScanTimer);
    iconScanTimer = setTimeout(function () {
      var found = [];
      try {
        var imgs = document.images;
        for (var i = 0; i < imgs.length; i++) {
          var src = imgs[i].getAttribute('src') || '';
          var m = src.match(HERO_ICON_RX);
          if (m) found.push(normKey(m[1]));
        }
      } catch (e) {}
      if (found.length) {
        replayOpen = true;
        addHeroes(found);
      }
    }, 250);
  }

  // ---------------------------------------------------------------- 启动预取
  var bootDone = null;
  bootPlan = (async function () {
    // 1. 资产清单（同步取一份原始数据）
    try {
      var r = await origFetch('/api/assets/manifest');
      if (r.ok) {
        rawManifest = await r.json();
        var m = rawManifest.map || {};
        var list = [];
        [m.model, m.treesModel, m.treesData, m.minimapTexture, m.heightmap].forEach(function (u) {
          if (u) list.push(new URL(u, location.origin));
        });
        list.push(new URL('/assets/particles/vfx_manifest.json', location.origin));
        list.forEach(function (u) { handleAsset(u, false).catch(function () {}); });
      }
    } catch (e) {}
    // 2. 录像列表 + 第一场（与应用自动加载行为一致，提前拿到英雄列表）
    try {
      var lr = await origFetch('/api/replays');
      if (lr.ok) {
        var lib = (await lr.json()).replays || [];
        if (lib.length > 0) {
          var mr = await origFetch('/api/replays/' + encodeURIComponent(lib[0].id) + '/manifest');
          if (mr.ok) {
            var mj = await mr.json();
            addHeroes((mj.heroes || []).map(function (h) { return normKey(h.key); }));
          }
        }
      }
    } catch (e) {}
  })();
  bootDone = bootPlan;

  // ---------------------------------------------------------------- 播放门控 + 面板
  function gateActive() {
    if (gateBypassed) return false;
    var pending = false;
    jobs.forEach(function (job) {
      if (!pending && job.pri <= P2 && (job.status === 'queued' || job.status === 'active')) pending = true;
    });
    if (pending) return true;
    if (replayOpen && unionMissing().length > 0) return true;
    return false;
  }

  var lastGate = false;
  function tick() {
    var gate = gateActive();
    if (gate && !lastGate) gateActiveSince = nowMs();
    lastGate = gate;

    // 禁用 / 恢复播放控件
    ['btn-play-pause', 'btn-step-back', 'btn-step-fwd'].forEach(function (id) {
      var el = byId(id);
      if (el) {
        if (gate) el.setAttribute('disabled', 'disabled');
        else el.removeAttribute('disabled');
      }
    });

    renderPanel(gate);
  }

  // 空格键门控（捕获阶段优先于应用监听）
  window.addEventListener('keydown', function (e) {
    if (lastGate && e.code === 'Space') {
      var tag = e.target && e.target.tagName;
      if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    }
  }, true);

  // ---------------------------------------------------------------- 面板 UI
  var GROUPS = [
    { id: 'mapRes', label: '地图资源', cats: ['map', 'trees', 'minimap', 'vfx'] },
    { id: 'hero', label: '本场英雄模型', cats: ['hero'] },
    { id: 'scene', label: '建筑 / 单位 / 守卫', cats: ['building', 'unit', 'ward'] },
    { id: 'fx', label: '技能特效数据', cats: ['shard', 'particle'] }
  ];

  var styleInjected = false;
  function injectStyles() {
    if (styleInjected) return;
    styleInjected = true;
    var css = [
      '.d3l-box{background:#0b0e14f5;border:1px solid #2a3242;border-radius:10px;padding:10px 14px 12px;font:12px/1.5 "JetBrains Mono",ui-monospace,monospace;color:#d7dde8;box-shadow:0 12px 40px #000a}',
      '.d3l-box .d3l-head{display:flex;justify-content:space-between;align-items:center;margin-bottom:6px}',
      '.d3l-box .d3l-title{font-weight:600;color:#f2c14e;letter-spacing:.5px}',
      '.d3l-box .d3l-speed{color:#8fa0b8;font-size:11px}',
      '.d3l-box .d3l-row{display:grid;grid-template-columns:110px 1fr 130px;gap:8px;align-items:center;margin:4px 0}',
      '.d3l-box .d3l-bar{height:6px;border-radius:3px;background:#1a2230;overflow:hidden}',
      '.d3l-box .d3l-bar i{display:block;height:100%;border-radius:3px;background:linear-gradient(90deg,#b98a2e,#f2c14e);transition:width .2s}',
      '.d3l-box .d3l-bar b{display:block;height:100%;border-radius:3px;background:repeating-linear-gradient(45deg,#2a3242 0 8px,#222b3c 8px 16px);animation:d3l-slide 1s linear infinite}',
      '@keyframes d3l-slide{to{background-position:32px 0}}',
      '.d3l-box .d3l-val{text-align:right;color:#9fb0c8;font-size:11px;white-space:nowrap}',
      '.d3l-box .d3l-ok{color:#54c98a}',
      '.d3l-box .d3l-err{color:#e06c66}',
      '.d3l-box .d3l-foot{display:flex;justify-content:space-between;align-items:center;gap:10px;margin-top:8px;padding-top:8px;border-top:1px solid #1c2534;color:#7d8ba1;font-size:11px}',
      '.d3l-box .d3l-skip{display:none;background:#1a2230;border:1px solid #3a465c;color:#c9d4e6;border-radius:6px;padding:3px 10px;cursor:pointer;font:11px ui-monospace,monospace;white-space:nowrap}',
      '.d3l-box .d3l-skip:hover{background:#232f44}',
      // 详细面板：固定顶部居中（仅进入游戏前的首次下载阶段显示）
      '#d3l-panel{position:fixed;top:56px;left:50%;transform:translateX(-50%);z-index:55;width:min(520px,calc(100vw - 24px))}',
      // 游戏内 HUD：顶部左上角土黄色圆环转圈（避开顶栏、操作提示条与居中计分板），悬停才展开详情 tooltip
      '#d3l-hud{position:fixed;top:82px;left:14px;z-index:56}',
      '#d3l-ring{position:relative;width:28px;height:28px;cursor:default}',
      '#d3l-ring i{box-sizing:border-box;position:absolute;inset:0;border-radius:50%;border:3px solid rgba(210,162,76,.28);border-top-color:#d2a24c;border-right-color:rgba(210,162,76,.5);filter:drop-shadow(0 1px 3px rgba(210,162,76,.45));animation:d3l-spin .9s linear infinite}',
      '@keyframes d3l-spin{to{transform:rotate(360deg)}}',
      '#d3l-tip{display:none;position:absolute;top:100%;left:0;width:min(480px,calc(100vw - 28px))}',
      '#d3l-tip::before{content:"";position:absolute;top:-10px;left:0;right:0;height:10px}',
      '#d3l-hud:hover #d3l-tip{display:block}'
    ].join('');
    var st = document.createElement('style');
    st.textContent = css;
    document.head.appendChild(st);
  }

  function boxHtml() {
    return '<div class="d3l-head"><span class="d3l-title">3D 资源加载中</span>' +
      '<span class="d3l-speed"></span></div>' +
      '<div class="d3l-rows"></div>' +
      '<div class="d3l-foot"><span class="d3l-note">首次访问需下载地图与模型，之后走本地缓存</span>' +
      '<button type="button" class="d3l-skip">跳过，用内置模型播放</button></div>';
  }

  function bindSkip(box) {
    box.querySelector('.d3l-skip').addEventListener('click', function () {
      gateBypassed = true;
      tick();
    });
  }

  function buildPanel() {
    if (panel) return;
    injectStyles();
    panel = document.createElement('div');
    panel.id = 'd3l-panel';
    panel.className = 'd3l-box';
    panel.innerHTML = boxHtml();
    document.body.appendChild(panel);
    bindSkip(panel);
  }

  // 游戏内 HUD：顶部圆环转圈；鼠标悬停圆环时才显示详细 tooltip
  function buildHud() {
    if (hud) return;
    injectStyles();
    hud = document.createElement('div');
    hud.id = 'd3l-hud';
    hud.innerHTML =
      '<div id="d3l-ring"><i></i></div>' +
      '<div id="d3l-tip" class="d3l-box">' + boxHtml() + '</div>';
    document.body.appendChild(hud);
    bindSkip(hud);
  }

  function buildRowsHtml() {
    var html = '';
    GROUPS.forEach(function (g) {
      var done = 0, total = 0, failed = 0, bytes = 0, sumTotal = 0, hasActive = false;
      jobs.forEach(function (job) {
        if (g.cats.indexOf(job.cat) < 0) return;
        total++;
        if (job.status === 'done') { done++; bytes += job.bytes; sumTotal += job.total; }
        else if (job.status === 'failed') { done++; failed++; }
        else if (job.status === 'active') { hasActive = true; bytes += job.bytes; sumTotal += job.total; }
        else if (job.status === 'queued') hasActive = true;
      });
      if (total === 0) return;
      var pct = sumTotal > 0 ? Math.min(100, Math.round(bytes / sumTotal * 100)) : (done >= total ? 100 : 0);
      var val;
      if (failed > 0 && done >= total) val = '<span class="d3l-err">' + done + '/' + total + '（' + failed + ' 个失败，用内置模型）</span>';
      else if (done >= total) val = '<span class="d3l-ok">✓ ' + total + ' 个就绪</span>';
      else {
        val = done + '/' + total;
        if (sumTotal > 0) val += ' · ' + fmtBytes(bytes) + '/' + fmtBytes(sumTotal) + ' · ' + pct + '%';
        else if (bytes > 0) val += ' · ' + fmtBytes(bytes);
      }
      html +=
        '<div class="d3l-row"><span>' + g.label + '</span>' +
        '<div class="d3l-bar">' + (done >= total
          ? '<i style="width:100%"></i>'
          : (pct > 0 ? '<i style="width:' + pct + '%"></i>' : '<b></b>')) + '</div>' +
        '<span class="d3l-val">' + val + '</span></div>';
    });
    if (!html) html = '<div class="d3l-row"><span>正在准备…</span></div>';
    return html;
  }

  function speedText() {
    return (speedEma > 1024 ? fmtBytes(speedEma) + '/s' : '') +
      (cacheHits > 0 ? (speedEma > 1024 ? ' · ' : '') + '缓存命中 ' + cacheHits + ' 项' : '');
  }

  function applyBox(box) {
    box.querySelector('.d3l-rows').innerHTML = buildRowsHtml();
    box.querySelector('.d3l-speed').textContent = speedText();
    box.querySelector('.d3l-skip').style.display =
      (nowMs() - gateActiveSince > SKIP_AFTER_MS) ? 'inline-block' : 'none';
  }

  function renderPanel(gate) {
    if (!document.body) return;
    if (!gate) {
      if (panel) panel.style.display = 'none';
      if (hud) hud.style.display = 'none';
      return;
    }
    // 载入游戏后（回放已打开）不再显示大面板挡视野：改用顶部圆环转圈，悬停才显示详情
    if (replayOpen) {
      if (panel) panel.style.display = 'none';
      buildHud();
      hud.style.display = 'block';
      applyBox(hud.querySelector('#d3l-tip'));
      return;
    }
    if (hud) hud.style.display = 'none';
    buildPanel();
    panel.style.display = 'block';
    applyBox(panel);
  }

  // ---------------------------------------------------------------- 初始化
  function startObservers() {
    try {
      var mo = new MutationObserver(scheduleIconScan);
      mo.observe(document.documentElement, { childList: true, subtree: true });
    } catch (e) {}
    setInterval(tick, POLL_MS);
    tick();
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startObservers);
  } else {
    startObservers();
  }
})();
