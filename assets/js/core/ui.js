/* 栖居 Dwell-Hub — 核心 UI 工具：转义 / 图标 / 富设备行 / 事件委托 / 通用消息行 */
(function () {
  'use strict';
  var QJ = window.QJ;
  var QJV = window.QJV = window.QJV || {};
  var QJS = window.QJS = window.QJS || {
    devCat: 'all', devQuery: '', smartTab: 'scenes',
    addFlow: null, cam: {}, lastRun: null,
    settings: { notify: true, dnd: false }
  };

  /* 通用设置是「仅保存在本机」的偏好：从 localStorage 恢复，刷新/重开应用不丢失。 */
  var SETTINGS_KEY = 'dwell.settings.v1';
  (function loadSettings() {
    try {
      var raw = window.localStorage && localStorage.getItem(SETTINGS_KEY);
      if (!raw) return;
      var saved = JSON.parse(raw);
      if (!saved || typeof saved !== 'object') return;
      if (typeof saved.notify === 'boolean') QJS.settings.notify = saved.notify;
      if (typeof saved.dnd === 'boolean') QJS.settings.dnd = saved.dnd;
    } catch (e) { /* 隐私模式或损坏数据：退回默认值 */ }
  })();
  QJ.saveSettings = function () {
    try {
      if (!window.localStorage) return;
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({ notify: !!QJS.settings.notify, dnd: !!QJS.settings.dnd }));
    } catch (e) { /* 忽略写入失败 */ }
  };
  QJ.dndActive = function () {
    if (!QJS.settings || !QJS.settings.dnd) return false;
    var h = new Date().getHours();
    return h >= 22 || h < 7;
  };

  function ic(n, c) { return QJ.ic(n, c); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (m) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]; }); }
  QJ.esc = esc;
  function f(n) { return Number(n).toFixed(1); }
  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  function ecoTag(id) {
    var e = QJ.eco(id);
    return '<span class="eco-tag"><i class="eb" style="--eb:' + e.color + '">' + e.short + '</i>' + e.name + '</span>';
  }
  function tile(tm, icon, style) {
    return '<div class="icon-tile" style="--tb:' + tm.bg + ';--tc:' + tm.color + ';' + (style || '') + '">' + ic(icon) + '</div>';
  }
  function sw(d, sm, field) {
    field = field || 'on';
    var ch = field === 'on2' ? '2' : field === 'on3' ? '3' : '';
    var on = (d.type === 'curtain' && field === 'on') ? (+d.pos >= 50) : !!d[field];
    var cls = 'sw ' + (sm ? 'sm ' : '') + (on ? 'on' : '');
    return '<button class="' + cls + '" data-toggle="' + d.id + '"' + (ch ? ' data-ch="' + ch + '"' : '') + (d.offline ? ' disabled' : '') + ' aria-label="开关 ' + esc(d.name) + (ch ? ' 第' + ch + '路' : '') + '" aria-pressed="' + on + '"></button>';
  }
  function isToggleType(t) { return t === 'light' || t === 'ac' || t === 'plug' || t === 'switch' || t === 'water_heater'; }
  function liveMode() { return !!(QJ.live && QJ.live.mode === 'live'); }
  function hhmm(ts) { var t = new Date(ts); return pad2(t.getHours()) + ':' + pad2(t.getMinutes()); }

  /* 设备行：类型/品牌/房间标签 + 在线状态 + 状态摘要 + 按类型区分的次级指标与快捷控制。
     仍保持列表节奏（单行图标 + 三行紧凑信息 + 右侧开关/箭头），普通 .drow（如房间列表行）不受影响。 */
  function devOnline(d) { return !d.offline && d.online !== false; }
  function devRoomName(d) { var r = QJ.room(d.room); return r ? r.name : (d.room || '未分配房间'); }
  function devChip(icon, text, cls) {
    return '<span class="drow-chip' + (cls ? ' ' + cls : '') + '">' + (icon ? ic(icon) : '') + '<span>' + esc(text) + '</span></span>';
  }
  function batteryIcon(pct) {
    var n = +pct || 0;
    return n >= 80 ? 'battery-4' : n >= 45 ? 'battery-3' : 'battery';
  }
  function deviceRow(d) {
    var tm = QJ.typeMeta(d), icon = d.icon || tm.icon;
    var online = devOnline(d);
    var rname = devRoomName(d);
    var summary = QJ.summaryOf(d);
    var chips = '', quick = '', meter = '';

    if (d.type === 'sensor') {
      // 传感器：无开关，补充电量等次级指标
      if (d.battery != null) chips += devChip(batteryIcon(d.battery), d.battery + '%', (+d.battery <= 20) ? 'warn' : '');
    } else if (d.type === 'plug' || d.type === 'switch') {
      // 插座/开关：功率已在摘要里（summaryOf），这里只给多路开关补分路快捷开关
      var gangs = [];
      if (d.caps && d.caps.indexOf('power2') >= 0) gangs.push(['2', 'on2']);
      if (d.caps && d.caps.indexOf('power3') >= 0) gangs.push(['3', 'on3']);
      if (gangs.length && online) {
        quick = '<div class="drow-quick drow-gangs">'
          + '<button type="button" class="gang-btn' + (d.on ? ' on' : '') + '" data-toggle="' + esc(d.id) + '" data-ch="1" aria-label="开关 ' + esc(d.name) + ' 第1路" aria-pressed="' + !!d.on + '">1 路</button>'
          + gangs.map(function (g) {
            return '<button type="button" class="gang-btn' + (d[g[1]] ? ' on' : '') + '" data-toggle="' + esc(d.id) + '" data-ch="' + g[0] + '" aria-label="开关 ' + esc(d.name) + ' 第' + g[0] + '路" aria-pressed="' + !!d[g[1]] + '">' + g[0] + ' 路</button>';
          }).join('')
          + '</div>';
      }
    } else if (d.type === 'ac') {
      // 空调：开机时摘要里没有室温，单独补一个室温 chip；关机时摘要已含「室温 x°C」，不重复展示
      if (d.indoor != null && d.on && !d.stateUnknown) chips += devChip('temperature', d.indoor + '°C');
      quick = '<div class="drow-quick drow-step-wrap">'
        + '<button type="button" class="step-btn" data-quick="ac-dec" data-id="' + esc(d.id) + '" aria-label="调低 ' + esc(d.name) + ' 温度"' + (online ? '' : ' disabled') + '>' + ic('minus') + '</button>'
        + '<span class="drow-step-val" aria-live="polite">' + d.target + '°C</span>'
        + '<button type="button" class="step-btn" data-quick="ac-inc" data-id="' + esc(d.id) + '" aria-label="调高 ' + esc(d.name) + ' 温度"' + (online ? '' : ' disabled') + '>' + ic('plus') + '</button>'
        + '</div>';
    } else if (d.type === 'light') {
      // 灯：点亮时给出亮度滑块；不支持亮度调节的灯退化为静态亮度条
      var bri = Math.max(0, Math.min(100, Number(d.bri) || 0));
      var canBri = online && d.on && !d.stateUnknown && (!d.caps || !d.caps.length || d.caps.indexOf('brightness') >= 0);
      if (canBri) {
        quick = '<div class="drow-quick drow-bri-wrap">' + ic('sun', 'q-ic')
          + '<input type="range" class="drow-range" data-bri="' + esc(d.id) + '" min="1" max="100" step="1" value="' + bri + '" style="--val:' + bri + '%" aria-label="' + esc(d.name) + ' 亮度">'
          + '<span class="drow-range-val">' + bri + '%</span></div>';
      } else if (online && d.on && !d.stateUnknown) {
        meter = '<div class="drow-meter" aria-hidden="true"><i style="width:' + bri + '%"></i></div>';
      }
    } else if (d.type === 'curtain') {
      // 窗帘：开合进度条 + 右侧开关（全开/全关）
      if (online) meter = '<div class="drow-meter is-curtain" aria-hidden="true"><i style="width:' + Math.max(0, Math.min(100, Number(d.pos) || 0)) + '%"></i></div>';
    }

    var end;
    if (isToggleType(d.type) || d.type === 'curtain') end = sw(d, false) + ic('chevron-right', 'chev');
    else if (d.type === 'camera') end = (online ? '<span class="live-pill"><i></i>直播</span>' : '<span class="offline-tag">离线</span>') + ic('chevron-right', 'chev');
    else end = ic('chevron-right', 'chev');

    return '<div class="drow drow-rich" data-go="#/device/' + esc(d.id) + '" role="button" tabindex="0"' + (online ? '' : ' data-offline="1"') + '>'
      + tile(tm, icon)
      + '<div class="drow-main">'
      + '<div class="drow-name"><span class="drow-title">' + esc(d.name) + '</span>' + (d.sub ? '<span class="sub">' + esc(d.sub) + '</span>' : '')
      + '<span class="drow-status ' + (online ? 'on' : 'off') + '"><i></i>' + (online ? '在线' : '离线') + '</span></div>'
      + '<div class="drow-tags"><span class="drow-type" style="--tc:' + tm.color + ';--tb:' + tm.bg + '">' + esc(tm.label) + '</span>' + ecoTag(d.eco)
      + '<span class="drow-room">' + ic('home-2') + '<span>' + esc(rname) + '</span></span></div>'
      + '<div class="drow-sub"><span class="drow-sum">' + esc(summary) + '</span>' + chips + '</div>'
      + quick + meter
      + '</div>'
      + '<div class="drow-end">' + end + '</div></div>';
  }

  /* 设备行快捷控制（亮度滑块 / 空调温度步进）：
     事件在 #view 层截住并 stopPropagation，避免冒泡到 app.js 的 [data-go] 委托触发详情跳转；
     开关仍走原有的 [data-toggle] 委托，分路开关复用 data-toggle + data-ch。 */
  function setRangeFill(el) { if (el && el.style) el.style.setProperty('--val', el.value + '%'); }
  function stepAcTarget(id, delta, btn) {
    var d = QJ.getDevice(id);
    if (!d || d.type !== 'ac' || d.offline) return;
    var cur = Number(d.target);
    if (!isFinite(cur)) cur = 26;
    var next = Math.max(16, Math.min(30, Math.round(cur) + delta));
    if (next === cur) return;
    d.target = next;
    QJ.save();
    var val = btn && btn.parentNode && btn.parentNode.querySelector('.drow-step-val');
    if (val) val.textContent = next + '°C';
  }
  var drowView = document.getElementById('view');
  if (drowView) {
    drowView.addEventListener('click', function (e) {
      var t = e.target;
      if (!t || !t.closest) return;
      if (t.closest('.drow-range[data-bri]')) { e.stopPropagation(); return; }
      var q = t.closest('[data-quick]');
      if (!q) return;
      e.preventDefault();
      e.stopPropagation();
      var act = q.getAttribute('data-quick');
      if (act === 'ac-dec' || act === 'ac-inc') stepAcTarget(q.getAttribute('data-id'), act === 'ac-inc' ? 1 : -1, q);
    });
    drowView.addEventListener('input', function (e) {
      var t = e.target;
      if (!t || !t.classList || !t.classList.contains('drow-range')) return;
      setRangeFill(t);
      var val = t.parentNode && t.parentNode.querySelector('.drow-range-val');
      if (val) val.textContent = t.value + '%';
    });
    drowView.addEventListener('change', function (e) {
      var t = e.target;
      if (!t || !t.classList || !t.classList.contains('drow-range')) return;
      var d = QJ.getDevice(t.getAttribute('data-bri'));
      if (!d || d.type !== 'light' || d.offline) return;
      var v = Math.max(1, Math.min(100, Math.round(Number(t.value) || 1)));
      t.value = v;
      setRangeFill(t);
      var val = t.parentNode && t.parentNode.querySelector('.drow-range-val');
      if (val) val.textContent = v + '%';
      if (d.bri === v) return;
      d.bri = v;
      QJ.save();
    });
  }

  function notFound(what) {
    return '<div class="nav"><button class="nav-btn" data-back aria-label="返回">' + ic('arrow-left') + '</button><span class="nav-title">' + what + '</span><span class="nav-right"></span></div>'
      + '<div class="empty">' + ic('alert-triangle') + '<b>没有找到这个' + what + '</b><span>它可能已被移除</span></div>';
  }

  /* 通用消息行：安防页与消息中心共用 */
  function messageRow(m) {
    return '<div class="msg-item ' + (m.read ? '' : 'unread') + '" data-act="msg-read" data-id="' + m.id + '" role="button" tabindex="0">'
      + tile({ bg: m.bg, color: m.color }, m.icon)
      + '<div class="msg-main"><div class="msg-title">' + (m.read ? '' : '<i class="msg-dot"></i>') + esc(m.title) + '</div><div class="msg-body">' + esc(m.body) + '</div></div>'
      + '<span class="msg-time">' + esc(m.time) + '</span></div>';
  }

  QJ.ui = {
    ic: ic, esc: esc, f: f, pad2: pad2, ecoTag: ecoTag, tile: tile, sw: sw,
    isToggleType: isToggleType, liveMode: liveMode, hhmm: hhmm,
    devOnline: devOnline, devRoomName: devRoomName, devChip: devChip, batteryIcon: batteryIcon,
    deviceRow: deviceRow, setRangeFill: setRangeFill, stepAcTarget: stepAcTarget,
    notFound: notFound, messageRow: messageRow
  };
  QJV._ = { ic: ic, esc: esc, ecoTag: ecoTag, tile: tile, sw: sw, deviceRow: deviceRow, pad2: pad2 };
})();
