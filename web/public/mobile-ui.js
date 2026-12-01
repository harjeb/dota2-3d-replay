/*!
 * mobile-ui.js — Dota 2 3D Spatial Replay 移动端交互增强与 3D 多点触控手势引擎
 *
 * 功能概览（零侵入式架构，所有附加浮层挂载在 document.body，不破坏 React 虚拟 DOM）：
 *   1. 自适应视口状态管理（竖屏窄屏 / 横屏矮屏 / 触控设备 / 动态顶栏高度测量）。
 *   2. 3D 视口多点触控手势：单指平移、双指捏合缩放、双指拖动旋转/俯仰、防跳帧与点击容差增强。
 *   3. 移动端悬浮快捷栏：按需开关战术小地图、关键事件抽屉、折叠顶部 10 英雄栏。
 *   4. 底部播放栏右侧快捷胶囊：一键循环倍速 + 展开/收起视野、视角预设与 9 个图层开关。
 *   5. 英雄 HUD 折叠迷你态切换 + 技能/物品点击居中详情浮层（替代桌面 :hover Tooltip）。
 *   6. 中英文自动同步（跟随 #btn-toggle-lang 状态）与首次触控轻引导。
 */
(function () {
  'use strict';

  var docEl = document.documentElement;
  var boundCanvases = new WeakSet();
  var topBarObserver = null;
  var observedTopBar = null;
  var hudObserver = null;
  var observedHud = null;
  var transportObserver = null;
  var observedTransport = null;
  var syncScheduled = false;
  var lastLang = null;
  var toastShown = false;
  var userToggledHud = false;

  // ------------------------------------------------------------------ SVG 图标
  var ICONS = {
    map:
      '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
      '<polygon points="3 6 9 3 15 6 21 3 21 18 15 21 9 18 3 21"></polygon>' +
      '<line x1="9" y1="3" x2="9" y2="18"></line><line x1="15" y1="6" x2="15" y2="21"></line></svg>',
    events:
      '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
      '<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"></polygon></svg>',
    chevUp:
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">' +
      '<polyline points="18 15 12 9 6 15"></polyline></svg>',
    chevDown:
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">' +
      '<polyline points="6 9 12 15 18 9"></polyline></svg>',
    sliders:
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
      '<line x1="4" y1="21" x2="4" y2="14"></line><line x1="4" y1="10" x2="4" y2="3"></line>' +
      '<line x1="12" y1="21" x2="12" y2="12"></line><line x1="12" y1="8" x2="12" y2="3"></line>' +
      '<line x1="20" y1="21" x2="20" y2="16"></line><line x1="20" y1="12" x2="20" y2="3"></line>' +
      '<line x1="1" y1="14" x2="7" y2="14"></line><line x1="9" y1="8" x2="15" y2="8"></line>' +
      '<line x1="17" y1="16" x2="23" y2="16"></line></svg>'
  };

  // ------------------------------------------------------------------ 语言与文本
  function getLang() {
    var btn = document.getElementById('btn-toggle-lang');
    if (btn) {
      var txt = (btn.textContent || '').trim();
      if (txt === '中文') return 'en';
      if (txt === 'EN') return 'zh';
    }
    return 'zh';
  }

  function t(zh, en) {
    return getLang() === 'zh' ? zh : en;
  }

  // ------------------------------------------------------------------ 视口判定
  function isTouchDevice() {
    return (
      (window.matchMedia && window.matchMedia('(pointer: coarse)').matches) ||
      'ontouchstart' in window ||
      (navigator.maxTouchPoints || 0) > 0
    );
  }

  function updateViewportMode() {
    var w = window.innerWidth;
    var h = window.innerHeight;
    var landscapeShort = h <= 520 && w > h && w <= 1024;
    var mobile = w <= 900 || landscapeShort;
    var touch = isTouchDevice();

    docEl.classList.toggle('m-ui', mobile);
    docEl.classList.toggle('m-landscape', mobile && landscapeShort);
    docEl.classList.toggle('m-touch', touch);

    // 切回桌面端时重置移动端浮层开关，避免状态残留；竖屏默认采用紧凑双行迷你 HUD
    if (!mobile) {
      userToggledHud = false;
      docEl.classList.remove(
        'm-minimap-open',
        'm-events-open',
        'm-controls-open',
        'm-heroes-collapsed',
        'm-hud-collapsed'
      );
    } else if (!userToggledHud) {
      docEl.classList.toggle('m-hud-collapsed', !landscapeShort);
    }

    updateLabels();
    measureTopBar();
    measureTransportBar();
    positionHudCollapseBtn();
    alignTransportDock();

    if (mobile && !toastShown) {
      showGestureToastOnce();
    }
  }

  function measureTopBar() {
    var topBar = document.querySelector('.top-bar');
    if (!topBar) return;
    var rect = topBar.getBoundingClientRect();
    if (rect.height > 0) {
      docEl.style.setProperty('--m-top-h', Math.ceil(rect.height) + 'px');
    }
  }

  function measureTransportBar() {
    var bar = document.querySelector('.transport-bar');
    if (!bar) return;
    var rect = bar.getBoundingClientRect();
    if (rect.height > 0) {
      docEl.style.setProperty('--m-transport-h', Math.ceil(rect.height) + 'px');
    }
  }

  // ------------------------------------------------------------------ 创建移动端独立浮层控件
  var quickBar, btnMinimap, btnEvents, btnHeroes;
  var transportDock, btnSpeed, btnMore;
  var hudCollapseBtn;
  var tooltipBackdrop, tooltipSheet;
  var gestureToast;

  function ensureControls() {
    if (quickBar || !document.body) return;

    // 1. 移动端右侧悬浮快捷控制栏
    quickBar = document.createElement('div');
    quickBar.id = 'm-quick-bar';
    quickBar.setAttribute('aria-label', 'Mobile HUD controls');

    btnMinimap = document.createElement('button');
    btnMinimap.type = 'button';
    btnMinimap.id = 'm-btn-minimap';
    btnMinimap.className = 'm-qbtn';
    btnMinimap.addEventListener('click', toggleMinimap);

    btnEvents = document.createElement('button');
    btnEvents.type = 'button';
    btnEvents.id = 'm-btn-events';
    btnEvents.className = 'm-qbtn';
    btnEvents.addEventListener('click', toggleEvents);

    btnHeroes = document.createElement('button');
    btnHeroes.type = 'button';
    btnHeroes.id = 'm-btn-heroes';
    btnHeroes.className = 'm-qbtn';
    btnHeroes.addEventListener('click', toggleHeroesBar);

    quickBar.appendChild(btnMinimap);
    quickBar.appendChild(btnEvents);
    quickBar.appendChild(btnHeroes);
    document.body.appendChild(quickBar);

    // 2. 底部播放栏右侧快捷胶囊（倍速 + 展开选项）
    transportDock = document.createElement('div');
    transportDock.id = 'm-transport-dock';

    btnSpeed = document.createElement('button');
    btnSpeed.type = 'button';
    btnSpeed.id = 'm-btn-speed';
    btnSpeed.className = 'm-tdock-btn is-speed';
    btnSpeed.textContent = '1x';
    btnSpeed.addEventListener('click', cycleSpeed);

    btnMore = document.createElement('button');
    btnMore.type = 'button';
    btnMore.id = 'm-btn-more';
    btnMore.className = 'm-tdock-btn';
    btnMore.addEventListener('click', toggleControlsPanel);

    transportDock.appendChild(btnSpeed);
    transportDock.appendChild(btnMore);
    document.body.appendChild(transportDock);

    // 3. 英雄 HUD 顶部居中折叠/展开小耳按钮
    hudCollapseBtn = document.createElement('button');
    hudCollapseBtn.type = 'button';
    hudCollapseBtn.id = 'm-hud-collapse-btn';
    hudCollapseBtn.hidden = true;
    hudCollapseBtn.addEventListener('click', function () {
      userToggledHud = true;
      docEl.classList.toggle('m-hud-collapsed');
      updateLabels();
      requestAnimationFrame(positionHudCollapseBtn);
    });
    document.body.appendChild(hudCollapseBtn);

    // 4. 技能/物品点击详情弹窗
    tooltipBackdrop = document.createElement('div');
    tooltipBackdrop.id = 'm-tooltip-backdrop';
    tooltipBackdrop.setAttribute('role', 'dialog');
    tooltipBackdrop.setAttribute('aria-modal', 'true');
    tooltipBackdrop.innerHTML =
      '<div class="m-tooltip-sheet">' +
      '<button type="button" class="m-tooltip-close" aria-label="Close">×</button>' +
      '<div class="m-tooltip-content"></div>' +
      '</div>';
    tooltipSheet = tooltipBackdrop.querySelector('.m-tooltip-content');
    tooltipBackdrop.addEventListener('click', function (e) {
      if (e.target === tooltipBackdrop || e.target.closest('.m-tooltip-close')) {
        closeTooltipSheet();
      }
    });
    document.body.appendChild(tooltipBackdrop);

    // 5. 首次触控手势轻引导提示
    gestureToast = document.createElement('div');
    gestureToast.id = 'm-gesture-toast';
    document.body.appendChild(gestureToast);

    updateLabels();
  }

  function updateLabels() {
    if (!quickBar) return;
    var minimapOpen = docEl.classList.contains('m-minimap-open');
    var eventsOpen = docEl.classList.contains('m-events-open');
    var heroesCollapsed = docEl.classList.contains('m-heroes-collapsed');
    var controlsOpen = docEl.classList.contains('m-controls-open');
    var hudCollapsed = docEl.classList.contains('m-hud-collapsed');

    btnMinimap.classList.toggle('is-active', minimapOpen);
    btnMinimap.innerHTML = ICONS.map + '<span>' + t('地图', 'Map') + '</span>';
    btnMinimap.title = t('展开/收起战术小地图', 'Toggle Tactical Minimap');

    btnEvents.classList.toggle('is-active', eventsOpen);
    btnEvents.innerHTML = ICONS.events + '<span>' + t('事件', 'Events') + '</span>';
    btnEvents.title = t('展开/收起关键事件轴', 'Toggle Key Events');

    btnHeroes.classList.toggle('is-active', !heroesCollapsed);
    btnHeroes.innerHTML =
      (heroesCollapsed ? ICONS.chevDown : ICONS.chevUp) +
      '<span>' +
      t(heroesCollapsed ? '英雄' : '收起', heroesCollapsed ? 'Heroes' : 'Hide') +
      '</span>';
    btnHeroes.title = t('折叠/展开顶部英雄条', 'Toggle Hero Bar');

    btnMore.classList.toggle('is-active', controlsOpen);
    btnMore.innerHTML =
      ICONS.sliders + '<span>' + t(controlsOpen ? '收起' : '选项', controlsOpen ? 'Less' : 'More') + '</span>';
    btnMore.title = t('视野 / 视角 / 图层控制', 'Vision / Camera / Layers');

    btnSpeed.title = t('点击切换播放倍速', 'Tap to cycle playback speed');

    if (hudCollapseBtn) {
      hudCollapseBtn.innerHTML =
        (hudCollapsed ? ICONS.chevUp : ICONS.chevDown) +
        '<span>' +
        t(hudCollapsed ? '详情' : '收起', hudCollapsed ? 'Details' : 'Fold') +
        '</span>';
      hudCollapseBtn.setAttribute(
        'aria-label',
        t(hudCollapsed ? '展开英雄详细面板（KDA/背包/大图标）' : '切回紧凑英雄栏', hudCollapsed ? 'Expand Full Hero HUD' : 'Switch to Compact Hero HUD')
      );
    }

    lastLang = getLang();
  }

  function showGestureToastOnce() {
    if (toastShown || !gestureToast) return;
    try {
      if (sessionStorage.getItem('dota3d_m_toast_seen') === '1') {
        toastShown = true;
        return;
      }
      sessionStorage.setItem('dota3d_m_toast_seen', '1');
    } catch (e) {}
    toastShown = true;
    gestureToast.textContent = t(
      '单指平移 · 双指捏合缩放 / 拖动旋转 · 点技能看详情',
      '1-finger Pan · 2-finger Pinch Zoom / Drag Orbit · Tap skills for info'
    );
    gestureToast.classList.add('is-visible');
    setTimeout(function () {
      if (gestureToast) gestureToast.classList.remove('is-visible');
    }, 4500);
  }

  // ------------------------------------------------------------------ 交互切换
  function toggleMinimap() {
    var next = !docEl.classList.contains('m-minimap-open');
    docEl.classList.toggle('m-minimap-open', next);
    if (next) {
      // 窄屏下与事件抽屉互斥
      docEl.classList.remove('m-events-open');
    }
    updateLabels();
  }

  function findNativeEventsCollapsedBtn() {
    var btns = document.querySelectorAll('.replay-shell > button.hud-btn');
    for (var i = 0; i < btns.length; i++) {
      var txt = (btns[i].textContent || '').trim();
      if (txt.indexOf('关键事件') >= 0 || txt.indexOf('Events') >= 0) {
        return btns[i];
      }
    }
    return null;
  }

  function toggleEvents() {
    var next = !docEl.classList.contains('m-events-open');
    if (next) {
      // 如果 React 侧处于收起态，先唤醒原生 event-feed
      var nativeFeed = document.querySelector('.event-feed');
      if (!nativeFeed) {
        var nativeBtn = findNativeEventsCollapsedBtn();
        if (nativeBtn) nativeBtn.click();
      }
      docEl.classList.remove('m-minimap-open', 'm-controls-open');
      docEl.classList.add('m-events-open');
    } else {
      docEl.classList.remove('m-events-open');
    }
    updateLabels();
  }

  function toggleHeroesBar() {
    docEl.classList.toggle('m-heroes-collapsed');
    updateLabels();
    requestAnimationFrame(function () {
      measureTopBar();
      positionHudCollapseBtn();
    });
  }

  function toggleControlsPanel() {
    var next = !docEl.classList.contains('m-controls-open');
    docEl.classList.toggle('m-controls-open', next);
    if (next) {
      docEl.classList.remove('m-events-open', 'm-minimap-open');
    }
    updateLabels();
    requestAnimationFrame(function () {
      positionHudCollapseBtn();
      alignTransportDock();
    });
  }

  function cycleSpeed() {
    var seg = document.querySelector('.transport-controls > .control-group:nth-child(1) .segmented');
    if (!seg) return;
    var btns = Array.prototype.slice.call(seg.querySelectorAll('button'));
    if (!btns.length) return;
    var activeIdx = btns.findIndex(function (b) {
      return b.classList.contains('is-active');
    });
    var nextIdx = (activeIdx + 1) % btns.length;
    btns[nextIdx].click();
    requestAnimationFrame(syncSpeedLabel);
  }

  function syncSpeedLabel() {
    if (!btnSpeed) return;
    var active = document.querySelector(
      '.transport-controls > .control-group:nth-child(1) .segmented button.is-active'
    );
    if (active) {
      var txt = (active.textContent || '').trim();
      if (txt && btnSpeed.textContent !== txt) btnSpeed.textContent = txt;
    }
  }

  // ------------------------------------------------------------------ 底部快捷胶囊与 HUD 折叠按钮精确定位
  function alignTransportDock() {
    if (!transportDock || !docEl.classList.contains('m-ui')) return;
    var playBtn = document.getElementById('btn-play-pause');
    var bar = document.querySelector('.transport-bar');
    if (!playBtn || !bar) return;
    var pRect = playBtn.getBoundingClientRect();
    var bRect = bar.getBoundingClientRect();
    var dRect = transportDock.getBoundingClientRect();
    if (pRect.height > 0 && bRect.width > 0 && dRect.height > 0) {
      var centerY = pRect.top + pRect.height / 2;
      var topPx = Math.round(centerY - dRect.height / 2);
      var rightPx = Math.max(8, Math.round(window.innerWidth - bRect.right + 10));
      transportDock.style.top = topPx + 'px';
      transportDock.style.bottom = 'auto';
      transportDock.style.right = rightPx + 'px';
    }
  }

  function positionHudCollapseBtn() {
    if (!hudCollapseBtn) return;
    if (!docEl.classList.contains('m-ui') || docEl.classList.contains('m-controls-open') || docEl.classList.contains('m-modal-open')) {
      hudCollapseBtn.hidden = true;
      return;
    }
    var hud = document.querySelector('.unit-inspector.dota-hud');
    if (!hud) {
      hudCollapseBtn.hidden = true;
      return;
    }
    var rect = hud.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      hudCollapseBtn.hidden = true;
      return;
    }
    var topBar = document.querySelector('.top-bar');
    var minTop = topBar ? Math.ceil(topBar.getBoundingClientRect().bottom) + 4 : 4;
    if (rect.top < minTop) {
      hudCollapseBtn.hidden = true;
      return;
    }
    hudCollapseBtn.hidden = false;
    hudCollapseBtn.style.left = Math.round(rect.left + rect.width / 2) + 'px';
    hudCollapseBtn.style.top = Math.max(minTop, Math.round(rect.top - 17)) + 'px';
  }

  // ------------------------------------------------------------------ 技能 / 物品点击弹窗
  function openTooltipSheet(html) {
    if (!tooltipBackdrop || !tooltipSheet) return;
    tooltipSheet.innerHTML = html;
    tooltipBackdrop.classList.add('is-open');
  }

  function closeTooltipSheet() {
    if (tooltipBackdrop) tooltipBackdrop.classList.remove('is-open');
  }

  document.addEventListener('click', function (e) {
    var target = e.target;
    if (!target || !target.closest) return;

    // 移动端/触控设备点击技能或有装备的物品槽 -> 弹出居中详情浮层
    if (docEl.classList.contains('m-ui') || docEl.classList.contains('m-touch')) {
      var slot = target.closest('.dota-ab-slot, .dota-innate-slot, .dota-item-slot.has-item');
      if (slot) {
        var tt = slot.querySelector('.dota-tooltip');
        if (tt && tt.innerHTML.trim()) {
          e.stopPropagation();
          openTooltipSheet(tt.innerHTML);
          return;
        }
      }
    }

    // 移动端事件抽屉内：点选事件跳转或点关闭按钮 -> 自动关闭移动端抽屉状态
    if (docEl.classList.contains('m-ui') && docEl.classList.contains('m-events-open')) {
      if (target.closest('.event-feed .event-row')) {
        docEl.classList.remove('m-events-open');
        updateLabels();
        return;
      }
      if (target.closest('.event-feed-head .icon-btn')) {
        docEl.classList.remove('m-events-open');
        updateLabels();
        return;
      }
    }

    // 语言按钮点击后立即同步移动端标签文案
    if (target.closest('#btn-toggle-lang')) {
      setTimeout(updateLabels, 30);
    }

    // 播放倍速分段按钮点击后立即同步右侧快捷倍速显示
    if (target.closest('.transport-controls > .control-group:nth-child(1) .segmented button')) {
      setTimeout(syncSpeedLabel, 20);
    }
  });

  window.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') {
      closeTooltipSheet();
    }
  });

  // ------------------------------------------------------------------ 同步原生 DOM 状态
  function syncDom() {
    syncScheduled = false;
    ensureControls();

    // 1. 检测弹窗 / 抽屉是否打开
    var hasModal = !!(document.querySelector('.modal-backdrop') || document.querySelector('.drawer-card'));
    docEl.classList.toggle('m-modal-open', hasModal);

    // 2. 标记并隐藏原生收起态事件按钮（避免硬编码 top:66px 与双行顶栏打架）
    var nativeEventsBtn = findNativeEventsCollapsedBtn();
    if (nativeEventsBtn && nativeEventsBtn.getAttribute('data-m-native-events-btn') !== '1') {
      nativeEventsBtn.setAttribute('data-m-native-events-btn', '1');
    }

    // 如果当前无 event-feed 面板，自动把 m-events-open 复位
    var eventFeed = document.querySelector('.event-feed');
    if (!eventFeed && docEl.classList.contains('m-events-open')) {
      docEl.classList.remove('m-events-open');
    }

    // 3. 控制快捷栏按钮可见性（有回放时才显示事件和英雄折叠按钮）
    var hasReplay = !!(document.querySelector('.broadcast-strip') || eventFeed || nativeEventsBtn);
    if (btnEvents) btnEvents.hidden = !hasReplay;
    if (btnHeroes) btnHeroes.hidden = !document.querySelector('.broadcast-strip');
    if (btnMinimap) btnMinimap.hidden = !document.querySelector('.minimap-wrap');

    // 4. 监听 .top-bar 尺寸变化
    var topBar = document.querySelector('.top-bar');
    if (topBar && topBar !== observedTopBar) {
      observedTopBar = topBar;
      if (topBarObserver) topBarObserver.disconnect();
      if (typeof ResizeObserver !== 'undefined') {
        topBarObserver = new ResizeObserver(function () {
          measureTopBar();
          positionHudCollapseBtn();
        });
        topBarObserver.observe(topBar);
      }
      measureTopBar();
    }

    // 5. 监听 .dota-hud 与 .transport-bar 尺寸变化以精准吸附折叠小耳与快捷胶囊
    var hud = document.querySelector('.unit-inspector.dota-hud');
    docEl.classList.toggle('m-hud-open', !!document.querySelector('.unit-inspector'));
    if (hud !== observedHud) {
      observedHud = hud;
      if (hudObserver) hudObserver.disconnect();
      if (hud && typeof ResizeObserver !== 'undefined') {
        hudObserver = new ResizeObserver(positionHudCollapseBtn);
        hudObserver.observe(hud);
      }
    }
    var transportBar = document.querySelector('.transport-bar');
    if (transportBar && transportBar !== observedTransport) {
      observedTransport = transportBar;
      if (transportObserver) transportObserver.disconnect();
      if (typeof ResizeObserver !== 'undefined') {
        transportObserver = new ResizeObserver(function () {
          measureTransportBar();
          positionHudCollapseBtn();
          alignTransportDock();
        });
        transportObserver.observe(transportBar);
      }
      measureTransportBar();
    }
    positionHudCollapseBtn();
    alignTransportDock();

    // 6. 同步语言与倍速
    syncSpeedLabel();
    if (getLang() !== lastLang) {
      updateLabels();
    } else {
      // 同步高亮态
      if (btnEvents) btnEvents.classList.toggle('is-active', docEl.classList.contains('m-events-open'));
    }

    // 7. 为 Three.js 3D 视口 canvas 绑定多点触控手势引擎
    var canvas = document.querySelector('#viewport-3d canvas');
    if (canvas && !boundCanvases.has(canvas)) {
      attach3DGestures(canvas);
    }
  }

  function scheduleSync() {
    if (syncScheduled) return;
    syncScheduled = true;
    requestAnimationFrame(syncDom);
  }

  // ------------------------------------------------------------------ 3D 视口多点触控手势引擎
  function createSyntheticPointer(type, x, y, altKey) {
    var ev;
    if (typeof PointerEvent === 'function') {
      ev = new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        pointerId: 9999,
        pointerType: 'mouse',
        isPrimary: true,
        button: 0,
        buttons: type === 'pointerup' ? 0 : 1,
        clientX: x,
        clientY: y,
        altKey: !!altKey
      });
    } else {
      ev = new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        button: 0,
        clientX: x,
        clientY: y,
        altKey: !!altKey
      });
    }
    ev.__mSynthetic = true;
    return ev;
  }

  function dispatchWheelZoom(canvas, deltaY, x, y) {
    var ev = new WheelEvent('wheel', {
      bubbles: true,
      cancelable: true,
      deltaY: deltaY,
      deltaMode: 0,
      clientX: x,
      clientY: y
    });
    ev.__mSynthetic = true;
    canvas.dispatchEvent(ev);
  }

  function attach3DGestures(canvas) {
    boundCanvases.add(canvas);

    var pointers = new Map(); // pointerId -> { x, y }
    var multiSession = false;
    var orbitActive = false;
    var pinchRefDist = 0;
    var prevDist = 0;
    var lastMidX = 0;
    var lastMidY = 0;
    var orbitVirtualX = 0;
    var orbitVirtualY = 0;

    // 单指轻点容差增强状态（原生阈值仅 5px，手机高屏易误丢点击）
    var tapTrack = null;

    function getPairMetrics() {
      var pts = [];
      pointers.forEach(function (v) {
        if (pts.length < 2) pts.push(v);
      });
      if (pts.length < 2) return null;
      var dx = pts[1].x - pts[0].x;
      var dy = pts[1].y - pts[0].y;
      return {
        dist: Math.max(10, Math.hypot(dx, dy)),
        midX: (pts[0].x + pts[1].x) * 0.5,
        midY: (pts[0].y + pts[1].y) * 0.5
      };
    }

    function startOrbit(midX, midY) {
      orbitActive = true;
      orbitVirtualX = midX;
      orbitVirtualY = midY;
      canvas.dispatchEvent(createSyntheticPointer('pointerdown', orbitVirtualX, orbitVirtualY, true));
    }

    function stopOrbit() {
      if (!orbitActive) return;
      orbitActive = false;
      window.dispatchEvent(createSyntheticPointer('pointerup', orbitVirtualX, orbitVirtualY, true));
    }

    // 阻止 iOS Safari 双指缩放整个页面（双保险）
    canvas.addEventListener(
      'touchstart',
      function (e) {
        if (e.touches && e.touches.length >= 2) {
          e.preventDefault();
        }
      },
      { passive: false }
    );
    canvas.addEventListener(
      'touchmove',
      function (e) {
        if (e.touches && e.touches.length >= 1) {
          e.preventDefault();
        }
      },
      { passive: false }
    );

    canvas.addEventListener(
      'pointerdown',
      function (e) {
        if (e.__mSynthetic || e.pointerType !== 'touch') return;

        // 触碰 3D 画布时自动收起底部高级控制与事件抽屉
        if (docEl.classList.contains('m-ui')) {
          if (docEl.classList.contains('m-controls-open') || docEl.classList.contains('m-events-open')) {
            docEl.classList.remove('m-controls-open', 'm-events-open');
            updateLabels();
            requestAnimationFrame(positionHudCollapseBtn);
          }
        }

        pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

        if (pointers.size === 1 && !multiSession) {
          tapTrack = {
            id: e.pointerId,
            startX: e.clientX,
            startY: e.clientY,
            maxDist: 0,
            startTime: Date.now()
          };
          // 放行单指原生 pan 与选单位
          return;
        }

        // 第 2 根（或更多）手指按下：切入多指会话（捏合缩放 + 双指旋转/俯仰）
        e.preventDefault();
        e.stopImmediatePropagation();
        tapTrack = null;

        if (!multiSession) {
          multiSession = true;
          // 干净终止第一根手指的原生 pan（带 altKey:true 避免误触发 raycast）
          window.dispatchEvent(createSyntheticPointer('pointerup', e.clientX, e.clientY, true));
        }

        if (pointers.size === 2) {
          var m = getPairMetrics();
          if (m) {
            pinchRefDist = m.dist;
            prevDist = m.dist;
            lastMidX = m.midX;
            lastMidY = m.midY;
            startOrbit(m.midX, m.midY);
          }
        }
      },
      true
    );

    window.addEventListener(
      'pointermove',
      function (e) {
        if (e.__mSynthetic || e.pointerType !== 'touch') return;
        if (!pointers.has(e.pointerId)) return;

        pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

        if (!multiSession && pointers.size === 1) {
          if (tapTrack && tapTrack.id === e.pointerId) {
            var d = Math.hypot(e.clientX - tapTrack.startX, e.clientY - tapTrack.startY);
            if (d > tapTrack.maxDist) tapTrack.maxDist = d;
          }
          // 放行单指平移
          return;
        }

        // 多指会话中拦截原生事件，防止双指 pointerId 互相拉扯
        e.preventDefault();
        e.stopImmediatePropagation();

        if (pointers.size >= 2) {
          var m = getPairMetrics();
          if (!m) return;

          if (!orbitActive) {
            pinchRefDist = m.dist;
            prevDist = m.dist;
            lastMidX = m.midX;
            lastMidY = m.midY;
            startOrbit(m.midX, m.midY);
            return;
          }

          // 1) 双指捏合缩放 -> 按对数比例触发原生 wheel 缩放（每步 ~9%）
          var PINCH_STEP = 1.09;
          var ratio = m.dist / pinchRefDist;
          if (ratio >= PINCH_STEP) {
            var zoomInSteps = Math.min(4, Math.floor(Math.log(ratio) / Math.log(PINCH_STEP)));
            for (var i = 0; i < zoomInSteps; i++) {
              dispatchWheelZoom(canvas, -120, m.midX, m.midY);
            }
            pinchRefDist *= Math.pow(PINCH_STEP, zoomInSteps);
          } else if (ratio <= 1 / PINCH_STEP) {
            var zoomOutSteps = Math.min(4, Math.floor(Math.log(1 / ratio) / Math.log(PINCH_STEP)));
            for (var j = 0; j < zoomOutSteps; j++) {
              dispatchWheelZoom(canvas, 120, m.midX, m.midY);
            }
            pinchRefDist /= Math.pow(PINCH_STEP, zoomOutSteps);
          }

          // 2) 双指中心点移动 -> 驱动原生 Alt+拖动 Orbit（水平旋转 + 俯仰角）
          var dx = m.midX - lastMidX;
          var dy = m.midY - lastMidY;
          var distDelta = Math.abs(m.dist - prevDist);
          var moveMag = Math.hypot(dx, dy);
          // 纯捏合时抑制轻微手抖导致的旋转漂移
          var weight = distDelta > moveMag * 2.2 ? 0.25 : 1.0;

          if (moveMag > 0.2) {
            orbitVirtualX += dx * weight;
            orbitVirtualY += dy * weight;
            window.dispatchEvent(createSyntheticPointer('pointermove', orbitVirtualX, orbitVirtualY, true));
          }

          prevDist = m.dist;
          lastMidX = m.midX;
          lastMidY = m.midY;
        }
      },
      true
    );

    function handlePointerEnd(e) {
      if (e.__mSynthetic || e.pointerType !== 'touch') return;
      if (!pointers.has(e.pointerId)) return;

      pointers.delete(e.pointerId);

      if (multiSession) {
        e.preventDefault();
        e.stopImmediatePropagation();

        if (pointers.size < 2) {
          stopOrbit();
        }
        if (pointers.size === 0) {
          multiSession = false;
        }
        return;
      }

      // 单指轻点容差增强：原生 sg 仅允许 <=5px，手机端放宽到 <=14px（短按 <260ms）
      if (tapTrack && tapTrack.id === e.pointerId && e.type === 'pointerup') {
        var elapsed = Date.now() - tapTrack.startTime;
        var endDist = Math.hypot(e.clientX - tapTrack.startX, e.clientY - tapTrack.startY);
        var track = tapTrack;
        tapTrack = null;
        if (elapsed < 260 && endDist > 5 && endDist <= 14 && track.maxDist <= 14) {
          setTimeout(function () {
            canvas.dispatchEvent(createSyntheticPointer('pointerdown', track.startX, track.startY, false));
            canvas.dispatchEvent(createSyntheticPointer('pointerup', track.startX, track.startY, false));
          }, 0);
        }
      } else if (tapTrack && tapTrack.id === e.pointerId) {
        tapTrack = null;
      }
    }

    window.addEventListener('pointerup', handlePointerEnd, true);
    window.addEventListener('pointercancel', handlePointerEnd, true);

    function resetTouchState() {
      stopOrbit();
      pointers.clear();
      multiSession = false;
      tapTrack = null;
    }

    window.addEventListener('blur', resetTouchState);
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) resetTouchState();
    });
  }

  // ------------------------------------------------------------------ 启动初始化
  function boot() {
    ensureControls();
    updateViewportMode();
    syncDom();

    window.addEventListener('resize', updateViewportMode, { passive: true });
    window.addEventListener('orientationchange', function () {
      setTimeout(updateViewportMode, 120);
      setTimeout(updateViewportMode, 360);
    });
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', updateViewportMode, { passive: true });
    }

    // 仅监听结构变化，避免播放期间高频样式/文本更新引起性能开销
    var mo = new MutationObserver(scheduleSync);
    mo.observe(document.documentElement, { childList: true, subtree: true });

    // 兜底轻量巡检（处理异步渲染或 ResizeObserver 漏报的极少数情况）
    setInterval(function () {
      if (!docEl.classList.contains('m-ui')) return;
      measureTopBar();
      measureTransportBar();
      positionHudCollapseBtn();
      alignTransportDock();
      syncSpeedLabel();
    }, 800);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();

/* ------------------------------------------------------------------ 资源加载圆环 HUD（assets-loader 注入）
   触屏设备没有 hover：点按顶部圆环展开/收起加载详情 tooltip；点其他区域收起 */
(function () {
  'use strict';
  document.addEventListener('click', function (e) {
    try {
      var hud = document.getElementById('d3l-hud');
      if (!hud) return;
      var t = e.target;
      var ring = t && t.closest ? t.closest('#d3l-ring') : null;
      if (ring) { hud.classList.toggle('d3l-tip-open'); return; }
      if (!hud.contains(t)) hud.classList.remove('d3l-tip-open');
    } catch (err) { /* 附加层异常不影响主应用 */ }
  });
})();
