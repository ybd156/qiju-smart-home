/* 栖居 Dwell-Hub — 应用层：路由 / 状态渲染 / 事件委托 / 手势 / 弹层 */
(function () {
  'use strict';
  var QJ = window.QJ, QJV = window.QJV, QJS = window.QJS;
  /* 图标雪碧图：icons.js 只提供符号字符串，这里注入到 DOM 供 <use href="#i-xxx"> 引用 */
  (function mountSprite() {
    var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('id', 'icon-sprite');
    svg.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden';
    svg.innerHTML = window.QJ_ICONS || '';
    document.body.insertBefore(svg, document.body.firstChild);
  })();

  var app = document.getElementById('app'), view = document.getElementById('view'), tabbar = document.getElementById('tabbar'), sidebar = document.getElementById('sidebar');
  var sheetRoot = document.getElementById('sheet-root'), toastRoot = document.getElementById('toast-root');

  /* 路由与导航全部来自模块注册表；app.js 不再硬编码任何页面名 */
  var ROUTES = QJ.moduleRouteNames();

  var current = { name: '', param: '', hash: '' };
  var stack = [], pending = 'push';
  var scrollMem = {};
  var scanTimer = null, pairTimer = null;

  /* ---------------- 状态栏 ---------------- */
  function tick() {
    var el = document.getElementById('sb-time');
    if (el) el.textContent = QJ.nowParts().time;
  }
  tick();
  setInterval(tick, 10000);

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (m) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m];
    });
  }

  /* ---------------- 轻提示 ---------------- */
  var toastTimer = null;
  function toast(msg, warn) {
    clearTimeout(toastTimer);
    toastRoot.innerHTML = '<div class="toast' + (warn ? ' warn' : '') + '">' + QJ.ic(warn ? 'alert-triangle' : 'circle-check') + '<span>' + msg + '</span></div>';
    var el = toastRoot.firstChild;
    toastTimer = setTimeout(function () {
      el.classList.add('out');
      setTimeout(function () { if (el.parentNode === toastRoot) toastRoot.removeChild(el); }, 250);
    }, 2300);
  }

  /* 小米 OAuth 自动回调：保持本页打开时轮询绑定状态，成功后自动刷新，无需复制粘贴。 */
  function stopOAuthPoll(b) {
    if (b && b.oauthTimer) { clearInterval(b.oauthTimer); b.oauthTimer = null; }
  }
  function xiaomiBindSig(list) {
    return JSON.stringify((list || []).filter(function (a) { return a.ecosystem === 'xiaomi'; }).map(function (a) { return [a.account, a.bound_at, a.status, a.connected_devices]; }));
  }
  function watchOAuth(b) {
    stopOAuthPoll(b);
    b.oauthBaseline = xiaomiBindSig(QJ.live.accounts);
    var changedAt = 0;
    b.oauthTimer = setInterval(function () {
      if (QJS.bind !== b || !b.oauthUrl || !b.oauthAuto) { stopOAuthPoll(b); return; }
      QJ.live.peekAccounts().then(function (list) {
        if (QJS.bind !== b || !b.oauthUrl) return;
        if (xiaomiBindSig(list) === b.oauthBaseline) return;
        var xb = list.filter(function (a) { return a.ecosystem === 'xiaomi'; }).sort(function (a, c) { return (c.bound_at || 0) - (a.bound_at || 0); })[0];
        if (!xb) return;
        if (xb.status !== 'active') {
          // 授权已经写入，但适配器可能还在连接（云端模式通常几百毫秒内连上）。先等它变成 active，再决定是否补 IP。
          if (!changedAt) { changedAt = Date.now(); toast('授权完成 · 正在连接家庭中枢…'); }
          if (Date.now() - changedAt < 20000) return;
        }
        stopOAuthPoll(b);
        b.oauthUrl = ''; b.oauthCode = ''; b.oauthState = ''; b.oauthFlow = ''; b.oauthAuto = false;
        b.account = xb.account || '米家账号';
        if (xb.status === 'active') {
          b.pending = [];
          b.result = { binding: xb, added_devices: xb.connected_devices || 0, pending_devices: [], warnings: [] };
          toast('米家绑定成功 · 已接入 ' + (xb.connected_devices || 0) + ' 台设备');
        } else {
          b.pending = [{ device_id: 'xiaomi:hub', name: '家庭中枢网关', kind: 'hub', reason: '未发现可连接的小米中枢网关，请填写中枢局域网 IP' }];
          b.result = { binding: xb, added_devices: 0, pending_devices: b.pending, warnings: [] };
          toast('授权完成 · 还需补全中枢网关 IP', true);
        }
        QJ.live.refreshAccounts().then(function () { if (current.name === 'accounts') paint(true); });
      });
    }, 2000);
  }

  /* ---------------- 底部弹层 ---------------- */
  var sheetTimer = null, sheetKind = '';
  function openSheet(html, kind) {
    clearTimeout(sheetTimer);
    sheetKind = kind || '';
    sheetRoot.innerHTML = '<div class="sheet-backdrop" data-act="close-sheet"></div><div class="sheet" role="dialog" aria-modal="true"><div class="sheet-grab"></div>' + html + '</div>';
    void sheetRoot.offsetWidth;
    sheetRoot.classList.add('open');
  }
  var confirmAction = null;
  function closeSheet() {
    confirmAction = null;
    sheetRoot.classList.remove('open');
    clearTimeout(sheetTimer);
    sheetTimer = setTimeout(function () { sheetRoot.innerHTML = ''; sheetKind = ''; }, 380);
  }
  /* 应用内确认框：飞牛桌面端 WebView 里 window.confirm 会被拦截，不能用原生弹窗。 */
  function askConfirm(title, sub, label, onOk, danger) {
    var dangerStyle = 'flex:1;background:#B3261E;color:#fff;border-color:#B3261E';
    openSheet('<h3>' + esc(title) + '</h3><p class="sheet-sub">' + esc(sub || '') + '</p>'
      + '<div style="display:flex;gap:8px;margin-top:16px">'
      + '<button class="btn soft" style="flex:1" data-act="close-sheet">取消</button>'
      + '<button class="btn" style="' + (danger ? dangerStyle : 'flex:1') + '" data-act="confirm-ok">' + esc(label || '确定') + '</button>'
      + '</div>', 'confirm');
    confirmAction = onOk || null;
  }
  function tile(t, icon) { return '<div class="icon-tile" style="--tb:' + t.bg + ';--tc:' + t.color + '">' + QJ.ic(icon) + '</div>'; }

  function autoSheet() {
    return '<h3>新建自动化</h3><p class="sheet-sub">选一个模板，创建后立即启用，并在家庭中枢本地运行。</p>'
      + QJ.AUTO_TPL.filter(function (t) { return !(QJ.live && QJ.live.mode === 'live') || (QJ.live.supportsTemplate && QJ.live.supportsTemplate(t.key)); }).map(function (t) {
        return '<button class="sheet-opt" data-act="auto-pick" data-tpl="' + t.key + '">' + tile(t, t.icon) + '<div><b>' + t.name + '</b><span>' + t.desc + '</span></div>' + QJ.ic('plus', 'chev') + '</button>';
      }).join('');
  }
  function ecoSheet() {
    if (liveNow()) {
      var liveDefs = [
        { key: 'xiaomi', name: '小米米家', short: '米', color: '#FF6A1A', sub: '小米账号 OAuth 授权 · 真实设备同步' },
        { key: 'gree', name: '格力+', short: '格', color: '#1E88C7', sub: '格力+ 账号登录 · 局域网控制' },
        { key: 'midea', name: '美的美居', short: '美', color: '#2E7BF6', sub: '美的美居账号登录 · 局域网控制' }
      ];
      return '<h3>绑定生态账号</h3><p class="sheet-sub">实时模式只列出已接入的真实生态，绑定后由家庭中枢同步设备。</p>'
        + liveDefs.map(function (d) {
          return '<button class="sheet-opt" data-act="eco-pick" data-eco="' + d.key + '"><div class="eco-logo" style="--ec:' + d.color + '">' + d.short + '</div><div><b>' + d.name + '</b><span>' + d.sub + '</span></div>' + QJ.ic('chev') + '</button>';
        }).join('');
    }
    return '<h3>添加生态平台</h3><p class="sheet-sub">通过官方 OAuth 授权后，该平台下的设备会自动同步到栖居，并映射为统一的物模型。</p>'
      + QJ.ECO_ORDER.map(function (k) {
        var e = QJ.eco(k);
        return '<button class="sheet-opt" data-act="eco-pick" data-eco="' + k + '"><div class="eco-logo" style="--ec:' + e.color + '">' + e.short + '</div><div><b>' + e.name + '</b><span>' + e.mode + ' · ' + e.detail + '</span></div>' + QJ.ic('plus', 'chev') + '</button>';
      }).join('');
  }
  function liveNow() { return !!(QJ.live && QJ.live.mode === 'live'); }
  function connectedEcos() { return QJ.ECO_ORDER.filter(function (k) { return QJ.store.ecos[k] && QJ.store.ecos[k].connected; }).length; }
  function settingsSheet() {
    var st = QJS.settings;
    function row(label, key) {
      return '<div class="sheet-row"><span>' + label + '</span><button class="sw ' + (st[key] ? 'on' : '') + '" data-act="toggle-setting" data-key="' + key + '" aria-label="' + label + '" aria-pressed="' + (!!st[key]) + '"></button></div>';
    }
    var val = 'color:var(--muted);font-weight:500;font-size:12.5px';
    return '<h3>通用设置</h3><p class="sheet-sub">偏好设置仅保存在这台手机上，不会上传云端。</p>'
      + row('消息推送', 'notify') + row('夜间免打扰（22:00–07:00）', 'dnd')
      + '<div class="sheet-row"><span>数据同步</span><span style="' + val + '">' + (QJ.live && QJ.live.mode === 'live' ? 'WebSocket 实时推送' : '每 5 秒 · 已开启') + '</span></div>'
      + '<div class="sheet-row"><span>外观</span><span style="' + val + '">暖白 · 跟随系统</span></div>'
      + '<div class="sheet-row"><span>版本</span><span style="' + val + '">' + (liveNow() ? '栖居 v' + (QJ.live.version || '0.1.0') : '栖居 v2.4.0 (2412) · 演示模式') + '</span></div>'
      + '<button class="btn soft" style="margin-top:14px" data-act="close-sheet">完成</button>';
  }
  function inviteSheet() {
    if (liveNow()) {
      var a = QJ.live && QJ.live.auth;
      var text = a && a.source === 'fnos'
        ? '家庭中枢已接入飞牛 OS 统一账号：家人用自己的飞牛账号登录飞牛 NAS，从桌面应用入口打开栖居即可，无需邀请码。普通成员能否查看或控制由管理员在「家庭管理」中设置。'
        : '当前为独立运行模式，尚未接入多成员账户与邀请码功能。接入飞牛 OS 统一网关后，家人可直接使用各自的飞牛账号访问。';
      return '<h3>家人如何加入</h3><p class="sheet-sub">' + text + '</p>'
        + '<button class="btn soft" data-act="close-sheet">知道了</button>';
    }
    return '<h3>邀请家人加入</h3><p class="sheet-sub">把邀请码发给家人，在「我的 → 家庭管理」中输入即可加入当前家庭。邀请码 24 小时内有效。</p>'
      + '<div class="code-box"><span>家庭邀请码</span><b>QJ-7K2M-9F3A</b></div>'
      + '<button class="btn" data-act="copy-code">' + QJ.ic('copy') + '复制邀请码</button>'
      + '<button class="btn ghost" data-act="close-sheet">关闭</button>';
  }

  /* ---------------- 路由与渲染 ---------------- */
  function parse() {
    var h = location.hash || '#/home';
    var m = h.match(/^#\/([a-z]+)(?:\/([^?]+))?/);
    var name = m ? m[1] : 'home', param = m && m[2] ? decodeURIComponent(m[2]) : '';
    if (ROUTES.indexOf(name) < 0) { name = 'home'; param = ''; }
    return { name: name, param: param, hash: '#/' + name + (param ? '/' + param : '') };
  }
  function updateTabs() {
    Array.prototype.forEach.call(document.querySelectorAll('[data-tab]'), function (b) {
      var on = b.getAttribute('data-tab') === current.name;
      b.classList.toggle('active', on);
      if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
    });
  }
  function clearTimers() { clearTimeout(scanTimer); scanTimer = null; if (pairTimer) { clearInterval(pairTimer); pairTimer = null; } }

  function policyLabel(p) { return ({ denied: '禁止访问', readonly: '只读', control: '可控制设备' })[p] || '只读'; }
  function authName() { return (QJ.live && QJ.live.auth && QJ.live.auth.username) || '本机管理员'; }

  function paint(keep, resetScroll) {
    var r = current, mod = QJ.module(r.name) || QJ.module('home');
    /* 未连接家庭中枢：不渲染任何本地演示数据，只显示连接引导；中枢恢复后由 bridge 触发重绘 */
    if (!liveNow()) {
      if (QJ.camLive) QJ.camLive.stop();
      var L0 = QJ.live && QJ.live.status ? QJ.live.status() : { label: '正在连接家庭中枢…', hubSub: '请稍候' };
      view.innerHTML = '<div class="page no-anim"><div class="empty gate-offline" style="min-height:60vh;justify-content:center">'
        + QJ.ic('server-2') + '<b>' + QJ.esc(L0.label || '未连接家庭中枢') + '</b>'
        + '<span>' + QJ.esc(L0.hubSub || '') + '</span>'
        + '<span>请先启动家庭中枢 dwelld，再通过 http://localhost:8787/ 打开本页面。页面每 10 秒自动重试连接，不显示任何本地演示数据。</span>'
        + '</div></div>';
      tabbar.style.display = 'none';
      app.classList.remove('has-tabs');
      return;
    }
    /* 已登录但管理员把普通飞牛成员设为「禁止访问」：只显示无权限说明 */
    if (QJ.live.auth && QJ.live.auth.can_view === false) {
      if (QJ.camLive) QJ.camLive.stop();
      view.innerHTML = '<div class="page no-anim"><div class="empty gate-offline" style="min-height:60vh;justify-content:center">'
        + QJ.ic('shield-lock') + '<b>当前飞牛账号无权访问家庭中枢</b>'
        + '<span>' + QJ.esc(QJ.live.auth.username || '飞牛成员') + ' · 访问策略：禁止访问</span>'
        + '<span>请联系飞牛管理员在「家庭管理 → 飞牛成员权限」中调整你的访问策略（只读 / 可控制设备）。</span>'
        + '</div></div>';
      tabbar.style.display = 'none';
      app.classList.remove('has-tabs');
      return;
    }
    /* 模块可声明 keepAlive(param)：实时视频播放期间，中枢推送触发的重绘不重建 DOM */
    if (QJ.camLive) {
      if (keep && mod.keepAlive && mod.keepAlive(r.param)) return;
      QJ.camLive.stop();
    }
    var html = mod.view(r.param);
    var st = keep ? view.scrollTop : (scrollMem[r.hash] || 0);
    view.innerHTML = '<div class="page' + (keep ? ' no-anim' : '') + '">' + html + '</div>';
    /* 三端适配钩子：当前路由 / 设备类型挂到 #app 上，responsive.css 据此切换布局 */
    Array.prototype.slice.call(app.classList).forEach(function (c) {
      if (c.indexOf('route-') === 0 || c.indexOf('type-') === 0) app.classList.remove(c);
    });
    app.classList.add('route-' + r.name);
    if (r.name === 'device') {
      var dev = QJ.getDevice(r.param);
      if (dev) app.classList.add('type-' + dev.type);
    }
    if (r.name === 'camera') app.classList.add('type-camera');
    var isTab = !!QJ.tabRoutes()[r.name];
    tabbar.style.display = isTab ? 'flex' : 'none';
    app.classList.toggle('has-tabs', isTab);
    updateTabs();
    view.scrollTop = (keep && !resetScroll) ? st : 0;
    afterRender();
  }
  function renderRoute() {
    var r = parse();
    if (current.hash && current.hash !== r.hash) {
      scrollMem[current.hash] = view.scrollTop;
      if (pending === 'push') stack.push(current.hash);
    }
    pending = 'push';
    var changed = current.hash !== r.hash;
    current = r;
    clearTimers();
    paint(false);
    if (changed) view.scrollTop = scrollMem[r.hash] || 0;
    if (r.name === 'add' && QJS.addFlow) {
      if (QJS.addFlow.step === 'found' && !QJS.addFlow.scanned) scheduleScan();
      if (QJS.addFlow.step === 'pair') runPair();
    }
  }
  function go(hash) {
    if (location.hash === hash) { scrollMem[hash] = 0; renderRoute(); return; }
    pending = 'push';
    location.hash = hash;
  }
  function goBack() {
    if (stack.length) {
      var prev = stack.pop();
      if (location.hash === prev) { renderRoute(); return; }
      pending = 'back';
      location.hash = prev;
    } else {
      go('#/home');
    }
  }
  window.addEventListener('hashchange', renderRoute);

  /* ---------------- 渲染后绑定 ---------------- */
  function afterRender() {
    var r = current;
    if (r.name === 'camera') { if (QJ.camLive) QJ.camLive.open(r.param); return; }
    if (r.name !== 'device') return;
    var d = QJ.getDevice(r.param);
    if (!d) return;
    if (d.type === 'light') { bindDial(d); bindCt(d); }
    if (d.type === 'curtain') bindCurtain(d);
    if (d.type === 'water_heater') bindHeater(d);
  }

  function bindHeater(d) {
    var r = document.getElementById('wh-range');
    if (!r) return;
    var C = 2 * Math.PI * 104, lo = 30, hi = 75;
    var hero = document.querySelector('.route-device .ac-hero');
    function sync(v) {
      v = Math.max(lo, Math.min(hi, Math.round(+v || lo)));
      d.target = v;
      var numEl = hero && hero.querySelector('.ac-temp .num'); if (numEl) numEl.textContent = v;
      var ring = hero && hero.querySelector('.ac-ring svg circle:last-child'); if (ring) ring.setAttribute('stroke-dashoffset', (C * (1 - (v - lo) / (hi - lo))).toFixed(1));
      var foot = hero && hero.querySelector('.ac-foot');
      if (foot) {
        var on = !!d.on, heating = on && d.heating;
        foot.textContent = '目标水温 ' + v + '°C · ' + (on ? (d.remain_min != null ? '预计还需 ' + d.remain_min + ' 分钟' : (heating ? '加热中' : '已达设定水温，保温中')) : '按电源键开启加热');
      }
    }
    r.addEventListener('input', function () { sync(this.value); });
    r.addEventListener('change', function () { sync(this.value); QJ.save(); paint(true); });
  }

  function bindDial(d) {
    var dial = document.getElementById('dial');
    if (!dial) return;
    var hero = document.getElementById('light-hero'), ring = document.getElementById('ring-val'), knob = document.getElementById('ring-knob'), num = document.getElementById('bri-num'), pb = document.getElementById('light-power');
    var C = 2 * Math.PI * 100, dragging = false;
    dial.tabIndex = 0;
    function apply(v) {
      v = Math.max(1, Math.min(100, Math.round(v)));
      d.bri = v;
      if (!d.on) d.on = true;
      ring.style.strokeDashoffset = (C * (1 - v / 100)).toFixed(1);
      var ang = (-90 + v * 3.6) * Math.PI / 180;
      knob.setAttribute('cx', (120 + 100 * Math.cos(ang)).toFixed(1));
      knob.setAttribute('cy', (120 + 100 * Math.sin(ang)).toFixed(1));
      num.textContent = v;
      dial.setAttribute('aria-valuenow', v);
      if (hero) hero.classList.remove('off');
      if (pb) { pb.classList.add('on'); pb.setAttribute('aria-pressed', 'true'); }
    }
    function fromEvent(e) {
      var r = dial.getBoundingClientRect(), cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      var dx = e.clientX - cx, dy = e.clientY - cy;
      if (Math.abs(dx) < 4 && Math.abs(dy) < 4) return null;
      var deg = Math.atan2(dy, dx) * 180 / Math.PI;
      var v = ((deg + 90 + 360) % 360) / 3.6;
      if (v > 96) v = 100;
      if (v < 1) v = 1;
      return v;
    }
    dial.addEventListener('pointerdown', function (e) {
      dragging = true;
      try { dial.setPointerCapture(e.pointerId); } catch (err) { /* noop */ }
      var v = fromEvent(e);
      if (v != null) apply(v);
      e.preventDefault();
    });
    dial.addEventListener('pointermove', function (e) { if (!dragging) return; var v = fromEvent(e); if (v != null) apply(v); });
    function end() { if (!dragging) return; dragging = false; QJ.save(); }
    dial.addEventListener('pointerup', end);
    dial.addEventListener('pointercancel', end);
    dial.addEventListener('keydown', function (e) {
      var k = e.key, step = (k === 'ArrowUp' || k === 'ArrowRight') ? 5 : (k === 'ArrowDown' || k === 'ArrowLeft') ? -5 : 0;
      if (!step) return;
      e.preventDefault();
      apply(d.bri + step);
      QJ.save();
    });
  }
  function bindCt(d) {
    var ct = document.getElementById('ct-range');
    if (!ct) return;
    ct.addEventListener('input', function () {
      d.ct = +ct.value;
      if (d.rgb) d.colorMode = 'white';
      var lab = document.getElementById('ct-val');
      if (lab) lab.textContent = QJ.lightCtLabel(d);
      var hero = document.getElementById('light-hero');
      if (hero) hero.style.setProperty('--lcolor', QJ.lightAccent(d));
      var cv = document.getElementById('color-val');
      if (cv) cv.textContent = '白光模式';
      var sel = view.querySelectorAll('.swatch.sel');
      Array.prototype.forEach.call(sel, function (s) { s.classList.remove('sel'); });
      var w = view.querySelector('.swatch.white');
      if (w) w.classList.add('sel');
    });
    ct.addEventListener('change', function () { QJ.save(); });
  }
  function bindCurtain(d) {
    var cr = document.getElementById('curtain-range');
    if (!cr) return;
    cr.addEventListener('input', function () {
      var v = +cr.value;
      d.pos = v;
      cr.style.setProperty('--p', v + '%');
      var w = (50 - v * 0.38).toFixed(1) + '%';
      var l = document.getElementById('cv-left'), rr = document.getElementById('cv-right');
      if (l) l.style.width = w;
      if (rr) rr.style.width = w;
      var n = document.getElementById('curtain-num'); if (n) n.textContent = v;
      var s = document.getElementById('curtain-state');
      if (s) s.textContent = v >= 95 ? '已打开 · 窗帘完全收起' : v <= 5 ? '已关闭 · 窗帘完全合上' : '半开 · 透光通风';
    });
    cr.addEventListener('change', function () { QJ.save(); });
  }

  /* ---------------- 添加设备流程 ---------------- */
  function scheduleScan() {
    clearTimeout(scanTimer);
    scanTimer = setTimeout(function () {
      var fl = QJS.addFlow;
      if (fl && fl.step === 'found' && !fl.scanned) {
        fl.scanned = true;
        if (current.name === 'add') paint(true);
      }
    }, 1900);
  }
  function runPair() {
    if (pairTimer) clearInterval(pairTimer);
    pairTimer = setInterval(function () {
      var fl = QJS.addFlow;
      if (!fl || fl.step !== 'pair') { clearInterval(pairTimer); pairTimer = null; return; }
      fl.progress = (fl.progress || 0) + 1;
      if (fl.progress >= 4) {
        clearInterval(pairTimer); pairTimer = null;
        fl.step = 'done';
        fl.name = fl.cand.name;
        fl.room = 'living';
        paint(true);
        view.scrollTop = 0;
        return;
      }
      paint(true);
    }, 640);
  }
  function openLiveBinding(eco) {
    var map = { mijia: 'xiaomi', xiaomi: 'xiaomi', gree: 'gree', midea: 'midea' };
    var be = map[eco];
    if (!be) {
      var nm = (QJ.eco(eco) || {}).name || eco;
      toast(nm + (eco === 'scan' ? '：局域网自动发现真机尚未接入，请通过已支持的生态账号绑定设备' : ' 真机接入尚未支持，目前仅支持小米米家、格力+、美的美居'), true);
      return;
    }
    if (!QJS.bind) QJS.bind = { eco: be, account: '', password: '', region: 'cn', addresses: {}, pending: [], result: null, busy: false, error: '', oauthUrl: '', oauthState: '', oauthFlow: '', oauthCode: '', autoRenew: false };
    if (QJS.bind.eco !== be) { QJS.bind.eco = be; QJS.bind.pending = []; QJS.bind.result = null; QJS.bind.error = ''; QJS.bind.addresses = {}; QJS.bind.password = ''; QJS.bind.oauthUrl = ''; QJS.bind.oauthState = ''; QJS.bind.oauthFlow = ''; QJS.bind.oauthCode = ''; }
    go('#/accounts');
  }
  function startAdd(eco) {
    clearTimers();
    if (liveNow()) { openLiveBinding(eco); return; }
    QJS.addFlow = { eco: eco, step: 'found', scanned: false, progress: 0, cand: null, name: '', room: 'living' };
    if (location.hash === '#/add') { renderRoute(); } else { go('#/add'); }
  }

  /* ---------------- 设备所属房间 ---------------- */
  var ROOM_PRESETS = [
    { id: 'living', name: '客厅' }, { id: 'master', name: '主卧' }, { id: 'second', name: '次卧' },
    { id: 'dining', name: '餐厅' }, { id: 'kitchen', name: '厨房' }, { id: 'bath', name: '卫生间' },
    { id: 'study', name: '书房' }, { id: 'balcony', name: '阳台' }, { id: 'entrance', name: '玄关' }
  ];
  function attr(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (m) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]; }); }
  function roomChoices() {
    var out = [], seen = {};
    function add(id, name) {
      if (!name || seen[name]) return;
      seen[name] = true; out.push({ id: id || '', name: name });
    }
    if (!liveNow()) {
      QJ.ROOMS.forEach(function (r) { add(r.id, r.name); });
      return out;
    }
    ROOM_PRESETS.forEach(function (r) { add(r.id, r.name); });
    QJ.ROOMS.forEach(function (r) { if (r.name !== '未分配房间') add(r.id, r.name); });
    return out;
  }
  QJ.roomChoices = roomChoices;
  function roomSheet(d) {
    var cur = QJ.room(d.room);
    var curName = cur ? cur.name : '';
    var opts = roomChoices().map(function (r) {
      return '<button class="sheet-opt" data-act="room-pick" data-room-id="' + attr(r.id) + '" data-room-name="' + attr(r.name) + '">'
        + '<div class="icon-tile" style="--tb:var(--pine-soft);--tc:var(--pine)">' + QJ.ic(r.id === 'living' ? 'sofa' : r.id === 'master' || r.id === 'second' ? 'bed' : r.id === 'kitchen' || r.id === 'dining' ? 'chef-hat' : r.id === 'study' ? 'book' : r.id === 'balcony' ? 'plant' : 'home-2') + '</div>'
        + '<div><b>' + attr(r.name) + '</b><span>' + (r.name === curName ? '当前房间' : '设为所属房间') + '</span></div>'
        + (r.name === curName ? QJ.ic('circle-check', 'chev') : QJ.ic('chevron-right', 'chev')) + '</button>';
    }).join('');
    return '<h3>修改所属房间</h3><p class="sheet-sub">为「' + attr(d.name) + '」选择房间。实时模式下选择会保存在家庭中枢，并覆盖云端返回的房间。</p>' + opts;
  }

  /* ---------------- 交互动作 ---------------- */
  function curDevice() { return QJ.getDevice(current.param); }
  /* 添加摄像头表单：切换协议 / 搜索设备后重绘弹层时，保留已填内容 */
  var LCAM_FIELDS = ['lcam-name', 'lcam-name-custom', 'lcam-room', 'lcam-room-custom', 'lcam-host', 'lcam-port', 'lcam-user', 'lcam-pass', 'lcam-onvif-path', 'lcam-onvif-rtsp', 'lcam-onvif-snap', 'lcam-rtsp', 'lcam-snap', 'lcam-gb-id', 'lcam-gb-pass', 'lcam-gb-channel', 'lcam-gb-domain', 'lcam-gb-ip', 'lcam-gb-sip', 'lcam-gb-rtp', 'lcam-record'];
  function lcamDraft() {
    var o = {};
    LCAM_FIELDS.forEach(function (f) {
      var el = document.getElementById(f);
      if (!el) return;
      o[f] = el.type === 'checkbox' ? (el.checked ? '1' : '') : el.value;
    });
    var st = document.querySelector('input[name="lcam-stream"]:checked');
    if (st) o.__stream = st.value;
    var adv = document.querySelector('.lcam-adv');
    if (adv) o.__adv = adv.open ? '1' : '';
    return o;
  }
  function lcamSyncStreams() {
    Array.prototype.forEach.call(document.querySelectorAll('.lcam-stream-opt'), function (lb) {
      var inp = lb.querySelector('input');
      lb.classList.toggle('active', !!(inp && inp.checked));
    });
  }
  function lcamRestore(o) {
    o = o || {};
    Object.keys(o).forEach(function (f) {
      if (f.indexOf('__') === 0) return;
      var el = document.getElementById(f);
      if (!el) return;
      if (el.type === 'checkbox') el.checked = o[f] === '1';
      else el.value = o[f];
    });
    ['lcam-name', 'lcam-room'].forEach(function (id) {
      var sel = document.getElementById(id), custom = document.getElementById(id + '-custom');
      if (sel && custom) custom.hidden = sel.value !== '__custom';
    });
    if (o.__stream !== undefined) {
      Array.prototype.forEach.call(document.querySelectorAll('input[name="lcam-stream"]'), function (r) { r.checked = r.value === o.__stream; });
      lcamSyncStreams();
    }
    var adv = document.querySelector('.lcam-adv');
    if (adv && o.__adv !== undefined) adv.open = o.__adv === '1';
  }
  // 不同协议各有专属字段：切换协议时先按协议缓存草稿，切回时恢复
  function lcamMerge(base, extra) {
    var o = {};
    Object.keys(base || {}).forEach(function (k) { o[k] = base[k]; });
    Object.keys(extra || {}).forEach(function (k) { o[k] = extra[k]; });
    return o;
  }
  function lcamClearFieldError(el) {
    if (!el || !el.closest) return;
    var wrap = el.closest('.lcam-field');
    if (!wrap) return;
    el.classList.remove('lcam-invalid');
    el.removeAttribute('aria-invalid');
    var err = wrap.querySelector('.lcam-err');
    if (err && err.parentNode) err.parentNode.removeChild(err);
  }
  /* 自动/手动搜索局域网 ONVIF 设备；silent=true 用于打开表单或切到 ONVIF 时的自动探查 */
  function startLcamDiscover(silent) {
    if (!QJ.camLive || QJS.lcamDiscovering) return;
    QJS.lcamDiscovering = true;
    var draft = lcamDraft();
    QJ.camLive.setDiscovering(true);
    if (sheetKind === 'lcam') { openSheet(QJ.camLive.addSheet(), 'lcam'); lcamRestore(draft); }
    QJ.live.discoverCameras(3500).then(function (res) {
      QJS.lcamDiscovering = false;
      QJ.camLive.setFound(res && res.ok ? (res.list || []) : null);
      if (sheetKind !== 'lcam') return;
      var cur = document.querySelector('.lcam-proto-card.active');
      if (!cur || cur.getAttribute('data-proto') !== 'onvif') return;
      var d = lcamDraft();
      openSheet(QJ.camLive.addSheet(), 'lcam');
      lcamRestore(d);
      if ((!res || !res.ok) && !silent) toast('搜索失败：' + ((res && res.message) || '未知错误'), true);
    });
  }
  function handleAct(act, el) {
    var id = el.getAttribute('data-id'), d = curDevice(), c = QJS.cam, fl = QJS.addFlow;

    switch (act) {
      /* --- 通用 --- */
      case 'close-sheet': closeSheet(); break;
      case 'confirm-ok': {
        var okAct = confirmAction;
        if (!okAct) break;
        confirmAction = null;
        closeSheet();
        okAct();
        break;
      }
      case 'open-auto-sheet': openSheet(autoSheet(), 'auto'); break;
      case 'open-eco-sheet': openSheet(ecoSheet(), 'eco'); break;
      case 'edit-room': {
        if (!d) break;
        openSheet(roomSheet(d), 'room');
        break;
      }
      case 'room-pick': {
        if (!d || QJS.roomBusy) break;
        var rid = el.getAttribute('data-room-id') || '';
        var rname = el.getAttribute('data-room-name') || '';
        if (!rname) break;
        if (!liveNow()) {
          if (!QJ.room(rid)) break;
          d.room = rid; QJ.save(); closeSheet(); toast('已移至「' + rname + '」'); paint(true);
          break;
        }
        QJS.roomBusy = true;
        QJ.live.setDeviceRoom(d._parent || d.id, rid, rname).then(function (res) {
          QJS.roomBusy = false;
          if (res && res.ok) { closeSheet(); toast('已移至「' + rname + '」'); paint(true); }
          else { toast('修改房间失败：' + ((res && res.message) || '未知错误'), true); }
        });
        break;
      }
      case 'set-display': {
        var sid = el.getAttribute('data-id') || (d && d.id);
        var mode = el.getAttribute('data-mode');
        if (!sid || !mode) break;
        if (!liveNow()) { toast('演示模式不支持调整显示方式'); break; }
        if (QJS.displayBusy) break;
        QJS.displayBusy = true;
        QJ.live.setDeviceDisplay(sid, mode).then(function (res) {
          QJS.displayBusy = false;
          if (!res || !res.ok) { toast('调整显示方式失败：' + ((res && res.message) || '未知错误'), true); return; }
          if (mode === 'split') { toast('已拆分为独立设备'); go('#/home'); }
          else { toast('已合并为一个设备'); go('#/device/' + encodeURIComponent(sid)); }
        });
        break;
      }
      case 'member-policy': {
        var pol = el.getAttribute('data-policy');
        if (!pol || !liveNow()) break;
        if (QJS.policyBusy) break;
        QJS.policyBusy = true;
        QJ.live.setMemberPolicy(pol).then(function (ok) {
          QJS.policyBusy = false;
          if (ok) { toast('已保存：普通成员' + policyLabel(pol)); paint(true); }
        });
        break;
      }
      case 'open-settings': openSheet(settingsSheet(), 'settings'); break;
      case 'invite': openSheet(inviteSheet(), 'invite'); break;
      case 'copy-code': {
        if (liveNow()) { toast('实时模式尚未接入家庭成员邀请'); break; }
        var code = 'QJ-7K2M-9F3A';
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(code).then(function () { toast('邀请码已复制'); }, function () { toast('邀请码：' + code); });
        } else { toast('邀请码：' + code); }
        break;
      }
      case 'toggle-setting': {
        var key = el.getAttribute('data-key');
        if (key !== 'notify' && key !== 'dnd') break;
        QJS.settings[key] = !QJS.settings[key];
        if (QJ.saveSettings) QJ.saveSettings();
        if (current.name === 'me') paint(true);
        if (sheetRoot.classList.contains('open') && sheetKind === 'settings') openSheet(settingsSheet(), 'settings');
        if (key === 'notify') toast(QJS.settings.notify ? '已开启消息推送：新消息会弹出提醒' : '已关闭消息推送：新消息仍会进入消息中心');
        else toast(QJS.settings.dnd ? '已开启夜间免打扰：22:00–07:00 不弹出提醒' : '已关闭夜间免打扰');
        break;
      }

      /* --- 账号续期 --- */
      case 'renew-account': {
        var re = el.getAttribute('data-eco');
        if (!re || QJS.renewing) break;
        QJS.renewing = re; paint(true);
        QJ.live.renewAccount(re).then(function (res) {
          QJS.renewing = '';
          if (res && res.ok) {
            var rv = res.result || {};
            if (rv.renew_error) toast('续期未完成：' + rv.renew_error, true);
            else toast('续期完成 · 凭证已更新');
          } else {
            toast('续期失败：' + ((res && res.message) || '未知错误'), true);
          }
          if (current.name === 'accounts') paint(true);
        });
        break;
      }
      case 'refresh-account': {
        var ra = el.getAttribute('data-eco');
        if (!ra || QJS.refreshing) break;
        QJS.refreshing = ra; paint(true);
        QJ.live.syncAccount(ra).then(function (res) {
          QJS.refreshing = '';
          if (res && res.ok) {
            var rv = res.result || {};
            toast(rv.message || ('云端设备清单已刷新 · 共 ' + (rv.total || 0) + ' 台'));
          } else {
            toast('刷新失败：' + ((res && res.message) || '未知错误'), true);
          }
          if (current.name === 'accounts') paint(true);
        });
        break;
      }
      case 'attach-auto': {
        if (QJS.attachAuto && QJS.attachAuto.busy) break;
        var aaEco = el.getAttribute('data-eco') || '';
        var aaDev = el.getAttribute('data-device') || '';
        QJS.attachAuto = { eco: aaEco, deviceId: aaDev, busy: true };
        paint(true);
        QJ.live.attachAccountDevice(aaEco, { device_id: aaDev, ip: '' }).then(function (res) {
          QJS.attachAuto = null;
          if (res && res.ok) {
            toast('已自动发现并接入 · 正在连接设备');
            setTimeout(function () { if (current.name === 'accounts') paint(true); }, 1800);
          } else {
            toast((res && res.message) || '局域网暂未发现这台设备，可稍后重试或手工填写 IP', true);
            if (current.name === 'accounts') paint(true);
          }
        });
        break;
      }
      case 'attach-open': {
        QJS.attach = {
          eco: el.getAttribute('data-eco') || '',
          deviceId: el.getAttribute('data-device') || '',
          name: el.getAttribute('data-name') || '',
          ip: '', busy: false, error: ''
        };
        paint(true);
        var ai = view.querySelector('[data-attach-ip]');
        if (ai) ai.focus();
        break;
      }
      case 'attach-cancel': {
        if (QJS.attach && QJS.attach.busy) break;
        QJS.attach = null;
        paint(true);
        break;
      }
      case 'attach-submit': {
        var at = QJS.attach;
        if (!at || at.busy) break;
        var aip = String(at.ip || '').trim();
        if (!aip) { at.error = '请填写设备的局域网 IP'; paint(true); break; }
        at.busy = true; at.error = '';
        paint(true);
        QJ.live.attachAccountDevice(at.eco, { device_id: at.deviceId, ip: aip }).then(function (res) {
          at.busy = false;
          if (res && res.ok) {
            var out = res.result || {};
            QJS.attach = null;
            toast('已接入 · 正在连接设备');
            setTimeout(function () { if (current.name === 'accounts') paint(true); }, 1800);
          } else {
            at.error = (res && res.message) || '接入失败';
            toast('接入失败：' + at.error, true);
            if (current.name === 'accounts') paint(true);
          }
        });
        break;
      }
      /* --- 账号绑定（真实生态） --- */
      case 'bind-eco': {
        var be = el.getAttribute('data-eco');
        if (!QJS.bind) QJS.bind = { eco: be, account: '', password: '', region: 'cn', addresses: {}, pending: [], result: null, busy: false, error: '', oauthUrl: '', oauthState: '', oauthFlow: '', oauthCode: '', oauthAuto: false, oauthTimer: null, oauthBaseline: '' };
        if (QJS.bind.eco !== be) { stopOAuthPoll(QJS.bind); QJS.bind.eco = be; QJS.bind.pending = []; QJS.bind.result = null; QJS.bind.error = ''; QJS.bind.addresses = {}; QJS.bind.password = ''; QJS.bind.oauthUrl = ''; QJS.bind.oauthState = ''; QJS.bind.oauthFlow = ''; QJS.bind.oauthCode = ''; QJS.bind.oauthAuto = false; QJS.bind.oauthBaseline = ''; }
        paint(true); break;
      }
      case 'bind-paste': {
        var bp = QJS.bind;
        if (!bp) break;
        if (!navigator.clipboard || !navigator.clipboard.readText) {
          bp.error = '当前浏览器不允许网页读取剪贴板，请点一下输入框后按 Ctrl+V 手动粘贴';
          paint(true); break;
        }
        navigator.clipboard.readText().then(function (text) {
          text = String(text || '').trim();
          if (!text) { toast('剪贴板是空的，请先到授权标签页按 Ctrl+L、Ctrl+C 复制地址栏', true); return; }
          bp.oauthCode = text; bp.error = '';
          if (current.name === 'accounts') paint(true);
          var hasCode = /[?&]code=([^&#\s]+)/.test(text);
          toast(hasCode ? '已回填回调地址 · 点下方按钮完成授权' : '已回填剪贴板内容，请确认其中包含 code=…');
        }).catch(function () {
          bp.error = '浏览器拒绝了剪贴板读取，请点一下输入框后按 Ctrl+V 手动粘贴';
          paint(true);
        });
        break;
      }
      case 'bind-submit': {
        var b = QJS.bind;
        if (!b || b.busy) break;
        var isXm = b.eco === 'xiaomi';
        if (isXm && !b.oauthUrl && !b.pending.length) {
          // 第一步：向中枢申请米家 OAuth 授权链接。
          b.busy = true; b.error = ''; b.result = null; paint(true);
          QJ.live.startXiaomiOAuth({ region: 'cn' }).then(function (res) {
            b.busy = false;
            if (res && res.ok) {
              var o = res.result || {};
              b.oauthUrl = o.auth_url || ''; b.oauthState = o.state || ''; b.oauthFlow = o.flow_id || '';
              b.oauthAuto = !!o.auto_callback;
              if (b.oauthAuto) { watchOAuth(b); toast('授权链接已生成 · 完成授权后会自动绑定，无需复制回调地址'); }
              else toast('授权链接已生成 · 在浏览器完成米家登录后粘贴回调地址');
            } else {
              b.error = (res && res.message) || '无法生成授权链接';
              toast('无法生成授权链接：' + b.error, true);
            }
            if (current.name === 'accounts') paint(true);
          });
          break;
        }
        if (isXm && !b.pending.length) {
          var rawCode = String(b.oauthCode || '').trim();
          if (!rawCode) { b.error = '请粘贴米家授权后的回调地址或 code'; paint(true); break; }
          stopOAuthPoll(b);
          b.busy = true; b.error = ''; b.result = null; paint(true);
          QJ.live.completeXiaomiOAuth({ flow_id: b.oauthFlow || '', code: rawCode, state: b.oauthState || '' }).then(function (res) {
            b.busy = false;
            if (res && res.ok) {
              var out = res.result || {};
              b.result = out;
              b.pending = Array.isArray(out.pending_devices) ? out.pending_devices : [];
              b.oauthUrl = ''; b.oauthCode = ''; b.oauthState = ''; b.oauthFlow = ''; b.oauthAuto = false;
              b.account = (out.binding && out.binding.account) || '米家账号';
              if (b.pending.length) toast('已读取米家云凭证 · 还需补全中枢网关 IP', true);
              else toast('米家绑定成功 · 已接入 ' + (out.added_devices || 0) + ' 台设备');
            } else {
              b.error = (res && res.message) || '米家授权失败';
              toast('米家授权失败：' + b.error, true);
            }
            if (current.name === 'accounts') paint(true);
          });
          break;
        }
        var acc = String(b.account || '').trim();
        if (!isXm && !acc) { b.error = '请填写生态账号'; paint(true); break; }
        var needsPwd = !b.pending.length || b.eco === 'gree';
        if (!isXm && needsPwd && !String(b.password || '')) { b.error = '请填写账号密码'; paint(true); break; }
        if (b.pending.length) {
          var missing = b.pending.some(function (pd) { return !String(b.addresses[pd.device_id] || '').trim(); });
          if (missing) { b.error = '请为每台待接入设备填写局域网 IP'; paint(true); break; }
        }
        var addresses = b.pending.map(function (pd) { return { device_id: pd.device_id, ip: String(b.addresses[pd.device_id] || '').trim() }; }).filter(function (a) { return a.ip; });
        // 美的补 IP 时后端复用 vault 密钥，不需要也不应再带密码；格力补 IP 需要重新登录云账号；米家补的是中枢 IP，凭据在 vault 中。
        var pwd = (b.pending.length && (b.eco === 'midea' || isXm)) ? '' : String(b.password || '');
        var payload = { ecosystem: b.eco, account: acc, password: pwd, region: b.region || 'cn', addresses: addresses, auto_renew: !!b.autoRenew };
        stopOAuthPoll(b);
        b.busy = true; b.error = ''; b.result = null; paint(true);
        QJ.live.bindAccount(payload).then(function (res) {
          b.busy = false;
          if (res && res.ok) {
            var out = res.result || {};
            b.result = out;
            b.pending = Array.isArray(out.pending_devices) ? out.pending_devices : [];
            if (!b.pending.length || b.eco === 'midea') b.password = '';
            if (!b.pending.length) { b.address = {}; b.addresses = {}; }
            b.account = acc;
            if (b.pending.length) toast('已读取云端设备 · 还有 ' + b.pending.length + ' 台需要补全 IP', true);
            else toast('绑定成功 · 已新增 ' + (out.added_devices || 0) + ' 台设备');
          } else {
            b.error = (res && res.message) || '绑定失败';
            toast('绑定失败：' + b.error, true);
          }
          if (current.name === 'accounts') paint(true);
        });
        break;
      }

      /* --- 首页 / 房间 / 设备列表 --- */
      case 'run-scene': {
        if (QJ.live && QJ.live.mode === 'live') {
          QJS.lastRun = { id: id };
          paint(true);
          QJ.live.runScene(id).then(function (res) {
            if (!res) { if (QJS.lastRun && QJS.lastRun.id === id) QJS.lastRun = null; paint(true); return; }
            var parts = [res.succeeded + ' 台设备已响应'];
            if (res.failed) parts.push(res.failed + ' 项执行失败');
            if (res.skipped && res.skipped.length) parts.push(res.skipped.length + ' 项未接入或离线已跳过');
            toast('已执行「' + res.name + '」· ' + parts.join('，'), res.failed > 0);
            paint(true);
          });
          break;
        }
        var res = QJ.runScene(id);
        if (!res) break;
        QJS.lastRun = { id: id };
        toast('已执行「' + res.scene.name + '」· ' + res.count + ' 台设备联动' + (res.skipped ? '，' + res.skipped + ' 项未接入或离线已跳过' : ''));
        paint(true);
        break;
      }
      case 'dev-cat': QJS.devCat = el.getAttribute('data-cat'); paint(true); break;

      /* --- 灯光 --- */
      case 'light-power': {
        if (!d) break;
        if (d.offline) { toast((d.offlineNote || '设备离线') + '，暂时无法控制', true); break; }
        QJ.toggleDevice(d.id); paint(true); break;
      }
      case 'light-color': {
        if (!d) break;
        d.color = el.getAttribute('data-hex'); d.colorMode = 'color'; d.on = true;
        if (!d.powerW) d.powerW = d.powerW || 9;
        QJ.save(); paint(true); break;
      }
      case 'light-white': {
        if (!d) break;
        d.colorMode = 'white'; d.on = true; QJ.save(); paint(true); break;
      }

      /* --- 空调 --- */
      case 'ac-step': {
        if (!d) break;
        if (d.offline) { toast((d.offlineNote || '设备离线') + '，暂时无法控制', true); break; }
        var delta = +el.getAttribute('data-d');
        var next = d.target + delta;
        if (next < 16) { toast('已是最低温度 16°C'); break; }
        if (next > 30) { toast('已是最高温度 30°C'); break; }
        d.target = next;
        if (!d.on) { d.on = true; if (!d._live) d.powerW = d.room === 'living' ? 980 : 620; toast('已开机 · 目标温度 ' + next + '°C'); }
        QJ.save(); paint(true); break;
      }
      case 'wh-step': {
        if (!d) break;
        if (d.offline) { toast((d.offlineNote || '设备离线') + '，暂时无法控制', true); break; }
        var wd = +el.getAttribute('data-d');
        var wn = (d.target != null ? d.target : 50) + wd;
        if (wn < 30) { toast('已是最低水温 30°C'); break; }
        if (wn > 75) { toast('已是最高水温 75°C'); break; }
        d.target = wn;
        QJ.save(); paint(true); break;
      }
      case 'ac-mode': {
        if (!d) break;
        d.mode = el.getAttribute('data-mode');
        if (!d.on) { d.on = true; d.powerW = d.room === 'living' ? 980 : 620; }
        QJ.save(); paint(true); break;
      }
      case 'ac-fan': {
        if (!d) break;
        d.fan = el.getAttribute('data-fan'); QJ.save(); paint(true); break;
      }
      case 'ac-swing': {
        if (!d) break;
        d.swing = !d.swing; QJ.save(); paint(true); break;
      }

      /* --- 窗帘 --- */
      case 'curtain-preset': {
        if (!d) break;
        var pos = +el.getAttribute('data-pos');
        d.pos = pos; QJ.save(); paint(true); break;
      }
      case 'curtain-pause': {
        if (!d) break;
        toast('已暂停 · 当前开合 ' + d.pos + '%'); break;
      }

      /* --- 摄像头 --- */
      case 'cam-talk': if (!c) break; c.talk = !c.talk; toast(c.talk ? '对讲已开启，请靠近麦克风说话' : '对讲已结束'); paint(true); break;
      case 'cam-shot': toast('已截图 · 保存到「栖居监控」相册'); break;
      case 'cam-record': if (!c) break; c.record = !c.record; toast(c.record ? '已开始录像 · 写入本地 NVR' : '录像已停止并保存'); paint(true); break;
      case 'cam-playback': if (!c) break; c.playback = !c.playback; paint(true); break;
      case 'cam-quality': if (!c) break; c.quality = el.getAttribute('data-q'); toast('画质已切换为 ' + c.quality); paint(true); break;
      case 'cam-detect': if (!c) break; c.detect = !c.detect; toast(c.detect ? '移动侦测已开启' : '移动侦测已关闭'); paint(true); break;
      case 'cam-ptz': {
        var dir = el.getAttribute('data-dir');
        var names = { up: '向上', down: '向下', left: '向左', right: '向右', home: '回到中心' };
        toast('云台' + names[dir] + '转动'); break;
      }
      case 'nvr-play': toast('正在调取今天 18:02 的录像片段…'); break;

      /* --- 实时摄像头（真机） --- */
      case 'lcam-add': {
        if (!liveNow() || !QJ.camLive) { toast('演示模式不接入真实摄像头'); break; }
        QJS.lcamCache = {};
        QJ.camLive.resetForm(); QJ.camLive.proto('onvif');
        openSheet(QJ.camLive.addSheet(), 'lcam');
        QJ.camLive.loadGb();
        startLcamDiscover(true);
        break;
      }
      case 'lcam-proto': {
        var cp = el.getAttribute('data-proto');
        if (!cp || !QJ.camLive) break;
        var draft = lcamDraft();
        var curCard = document.querySelector('.lcam-proto-card.active');
        var curProto = curCard ? curCard.getAttribute('data-proto') : '';
        QJS.lcamCache = QJS.lcamCache || {};
        if (curProto) QJS.lcamCache[curProto] = draft;
        QJ.camLive.proto(cp);
        openSheet(QJ.camLive.addSheet(), 'lcam');
        lcamRestore(lcamMerge(QJS.lcamCache[cp], draft));
        if (cp === 'gb28181') QJ.camLive.loadGb();
        if (cp === 'onvif') startLcamDiscover(true);
        break;
      }
      case 'lcam-discover': {
        startLcamDiscover(false);
        break;
      }
      case 'lcam-edit': {
        if (!QJ.camLive) break;
        var ec = QJ.camLive.camById(el.getAttribute('data-id'));
        if (!ec) { toast('没有找到这个摄像头', true); break; }
        QJS.lcamCache = {};
        QJ.camLive.edit(ec);
        openSheet(QJ.camLive.addSheet(), 'lcam');
        QJ.camLive.prefill();
        if (ec.protocol === 'gb28181') QJ.camLive.loadGb();
        break;
      }
      case 'lcam-pick': {
        var pip = el.getAttribute('data-ip');
        var hin = document.getElementById('lcam-host');
        if (!pip || !hin) break;
        hin.value = pip;
        lcamClearFieldError(hin);
        var xaddr = el.getAttribute('data-xaddr') || '';
        var xm = /^https?:\/\/([^\/:]+)(?::(\d+))?(\/.*)?$/i.exec(xaddr);
        if (xm) {
          var pin = document.getElementById('lcam-port');
          if (pin && !pin.value && xm[2] && xm[2] !== '80') pin.value = xm[2];
          var oin = document.getElementById('lcam-onvif-path');
          if (oin && !oin.value && xm[3] && xm[3] !== '/onvif/device_service') oin.value = xm[3];
        }
        toast('已填入 ' + pip + '，补上账号密码后保存');
        var nin = document.getElementById('lcam-name');
        if (nin && !nin.value) nin.focus();
        break;
      }
      case 'lcam-save': {
        if (!QJ.camLive) break;
        QJ.camLive.save().then(function (res) {
          if (!res) return;
          if (!res.ok) {
            if (res.invalid) { QJ.camLive.showErrors(res.field, res.message); return; }
            toast((res.edited ? '保存失败：' : '添加失败：') + res.message, true);
            return;
          }
          closeSheet();
          var cam = res.camera || {};
          var verb = res.edited ? '已保存' : '已添加';
          toast(cam.online ? verb + '「' + cam.name + '」· 在线' : verb + '「' + cam.name + '」，但暂未连上：' + (cam.last_error || '设备无响应'), !cam.online);
          go('#/camera/' + encodeURIComponent(cam.id));
        });
        break;
      }
      case 'lcam-ptz': {
        var pid = el.getAttribute('data-id'), pdir = el.getAttribute('data-dir');
        if (!pid || !pdir) break;
        QJ.live.cameraPtz(pid, pdir).then(function (res) {
          if (!res || !res.ok) toast('云台控制失败：' + ((res && res.message) || '未知错误'), true);
        });
        break;
      }
      case 'lcam-shot': {
        var sid2 = el.getAttribute('data-id');
        toast('正在抓图…');
        QJ.camLive.shot(sid2).then(function (res) {
          if (res.ok) toast('已保存抓图到下载目录');
          else toast('抓图失败：' + res.message, true);
        });
        break;
      }
      case 'lcam-retry': {
        if (QJ.camLive) QJ.camLive.open(el.getAttribute('data-id'), true);
        break;
      }
      case 'lcam-refresh': {
        var fid = el.getAttribute('data-id');
        if (!fid || QJS.camRefreshing) break;
        QJS.camRefreshing = true;
        toast('正在重新探测设备…');
        QJ.live.refreshCamera(fid).then(function (res) {
          QJS.camRefreshing = false;
          if (!res || !res.ok) { toast('探测失败：' + ((res && res.message) || '未知错误'), true); return; }
          var cam2 = res.camera || {};
          toast(cam2.online ? '设备在线' + (cam2.resolution ? ' · ' + cam2.resolution : '') : '设备仍离线：' + (cam2.last_error || '无响应'), !cam2.online);
          if (current.name === 'camera' && current.param === fid) paint(false);
        });
        break;
      }
      case 'lcam-del': {
        var did = el.getAttribute('data-id');
        var camD = QJ.camLive && QJ.camLive.camById(did);
        if (!camD) break;
        askConfirm('移除摄像头「' + camD.name + '」？', '中枢将停止转发它的画面，已录制的本地片段不会被删除。', '移除', function () {
          QJ.live.removeCamera(did).then(function (res) {
            if (!res || !res.ok) { toast('移除失败：' + ((res && res.message) || '未知错误'), true); return; }
            toast('已移除「' + camD.name + '」');
            go('#/security');
          });
        }, true);
        break;
      }
      case 'lcam-ch': {
        var chId = el.getAttribute('data-id'), ch = el.getAttribute('data-ch');
        if (chId && QJ.camLive) QJ.camLive.switchChannel(chId, ch);
        break;
      }
      case 'lcam-rec': {
        var rid = el.getAttribute('data-id');
        var camR = QJ.camLive && QJ.camLive.camById(rid);
        if (!camR || !QJ.live.cameraSetRecording) break;
        var turnOn = !camR.recording;
        toast(turnOn ? '正在开始录像…' : '正在停止录像并保存片段…');
        QJ.live.cameraSetRecording(rid, turnOn, QJ.camLive.currentChannel()).then(function (res) {
          if (!res || !res.ok) { toast('录像操作失败：' + ((res && res.message) || '未知错误'), true); return; }
          var onNow = res.camera && res.camera.recording != null ? !!res.camera.recording : turnOn;
          QJ.camLive.markRecording(rid, onNow);
          toast(onNow ? '已开始录像 · 片段保存在中枢本地' : '已停止录像 · 片段已保存到本机');
          if (current.name === 'camera' && current.param === rid) QJ.camLive.loadRecordings(rid);
        });
        break;
      }
      case 'lcam-preset-save': {
        var sid3 = el.getAttribute('data-id');
        var pin = document.getElementById('lcam-preset-name');
        var pname = pin ? String(pin.value || '').trim() : '';
        if (!sid3 || !QJ.live.cameraSavePreset) break;
        QJ.live.cameraSavePreset(sid3, pname).then(function (res) {
          if (!res || !res.ok) { toast('保存预置位失败：' + ((res && res.message) || '未知错误'), true); return; }
          if (pin) pin.value = '';
          var saved = res.preset || {};
          toast('已把当前视角存为预置位「' + (saved.name || saved.token || pname) + '」');
          QJ.camLive.loadPresets(sid3);
        });
        break;
      }
      case 'lcam-preset-goto': {
        var gid = el.getAttribute('data-id'), gtok = el.getAttribute('data-token');
        if (!gid || !gtok || !QJ.live.cameraGotoPreset) break;
        QJ.live.cameraGotoPreset(gid, gtok).then(function (res) {
          if (!res || !res.ok) { toast('转到预置位失败：' + ((res && res.message) || '未知错误'), true); return; }
          toast('摄像头已转到该预置位');
        });
        break;
      }
      case 'lcam-preset-del': {
        var xid = el.getAttribute('data-id'), xtok = el.getAttribute('data-token');
        if (!xid || !xtok || !QJ.live.cameraDeletePreset) break;
        askConfirm('删除预置位 ' + xtok + '？', '删除后需要重新把摄像头转到该位置并保存预置位。', '删除', function () {
          QJ.live.cameraDeletePreset(xid, xtok).then(function (res) {
            if (!res || !res.ok) { toast('删除预置位失败：' + ((res && res.message) || '未知错误'), true); return; }
            toast('已删除预置位');
            QJ.camLive.loadPresets(xid);
          });
        }, true);
        break;
      }
      case 'lcam-seg': {
        var segId = el.getAttribute('data-id'), seg = el.getAttribute('data-seg');
        var camS = QJ.camLive && QJ.camLive.camById(segId);
        if (!segId || !seg || !QJ.live.cameraRecordingUrl) break;
        var segUrl = QJ.live.cameraRecordingUrl(segId, seg);
        openSheet('<h3>录像回放</h3><p class="sheet-sub">' + esc((camS && camS.name) || '摄像头') + ' · 片段 ' + esc(seg) + ' · 直接从中枢本机读取</p>'
          + '<video class="lcam-player" controls playsinline autoplay src="' + segUrl + '"></video>'
          + '<div class="lcam-player-acts"><a class="btn soft" href="' + segUrl + '" download="' + esc(seg) + '.mp4">' + QJ.ic('movie') + '下载片段</a>'
          + '<button class="btn soft" data-act="close-sheet">' + QJ.ic('x') + '关闭</button></div>', 'lcam-seg');
        break;
      }

      /* --- 智能 --- */
      case 'smart-tab': QJS.smartTab = el.getAttribute('data-tab'); paint(true, true); break;
      case 'auto-toggle': {
        if (QJ.live && QJ.live.mode === 'live') {
          QJ.live.toggleAutomation(id).then(function (a) {
            if (a) { toast('「' + a.name + '」已' + (a.enabled ? '启用' : '暂停')); paint(true); }
          });
          break;
        }
        var a = QJ.toggleAutomation(id);
        if (a) { toast('「' + a.name + '」已' + (a.enabled ? '启用' : '暂停')); paint(true); }
        break;
      }
      case 'auto-pick': {
        var key2 = el.getAttribute('data-tpl'), tpl = null;
        QJ.AUTO_TPL.forEach(function (t) { if (t.key === key2) tpl = t; });
        if (!tpl) break;
        if (QJ.live && QJ.live.mode === 'live') {
          QJ.live.createFromTemplate(tpl).then(function (a) {
            if (!a) return;
            closeSheet();
            QJS.smartTab = 'autos';
            if (current.name === 'smart') { paint(true, true); } else { go('#/smart'); }
            toast('已创建并启用「' + a.name + '」· 由家庭中枢本地执行');
          });
          break;
        }
        QJ.store.automations.push({ id: 'auto-' + Date.now(), name: tpl.name, icon: tpl.icon, color: tpl.color, bg: tpl.bg, enabled: true, whenIcon: tpl.whenIcon, when: tpl.when, cond: tpl.cond, thenIcon: tpl.thenIcon, then: tpl.then, last: '尚未执行', runs: 0 });
        QJ.save();
        closeSheet();
        QJS.smartTab = 'autos';
        if (current.name === 'smart') { paint(true, true); } else { go('#/smart'); }
        toast('已创建并启用「' + tpl.name + '」');
        break;
      }

      /* --- 安防 / 消息 --- */
      case 'sec-mode': {
        var mode = el.getAttribute('data-mode');
        var meta = QJ.SECURITY[mode];
        var secLocal = QJ.live && QJ.live.mode === 'live';
        if (secLocal) {
          QJ.live.setSecurity(mode).then(function (st) {
            if (!st) return;
            toast('安防已切换为「' + meta.label + '」' + (mode === 'away' ? ' · 传感器与摄像头已布防' : mode === 'home' ? ' · 居家守护中' : ' · 仅记录事件'));
            paint(true);
          });
          break;
        }
        QJ.setSecurity(mode);
        toast('安防已切换为「' + meta.label + '」' + (secLocal ? ' · 仅保存在本机，后端布防尚未接入' : (mode === 'away' ? ' · 传感器与摄像头已布防' : mode === 'home' ? ' · 居家守护中' : ' · 仅记录事件')));
        paint(true); break;
      }
      case 'msg-read':
        if (id) {
          if (QJ.live && QJ.live.mode === 'live') { QJ.live.markRead(id).then(function () { paint(true); }); }
          else { QJ.markRead(id); paint(true); }
        }
        break;
      case 'mark-all':
        if (QJ.live && QJ.live.mode === 'live') {
          QJ.live.markAllRead().then(function (st) { if (st) { toast('全部消息已标记为已读'); paint(true); } });
        } else { QJ.markAllRead(); toast('全部消息已标记为已读'); paint(true); }
        break;
      case 'energy-sync':
        if (QJ.live && QJ.live.mode === 'live') { toast('用电计量尚未接入后端，暂无真实数据', true); break; }
        toast('已从 5 个生态同步最新用电数据'); break;

      /* --- 生态 --- */
      case 'sync-eco': {
        var eid = el.getAttribute('data-eco');
        if (QJ.live && QJ.live.mode === 'live') { QJ.live.refresh(); toast('已请求中枢刷新「' + QJ.eco(eid).name + '」状态'); break; }
        var n = QJ.syncEco(eid);
        toast('已同步「' + QJ.eco(eid).name + '」· ' + n + ' 台设备');
        paint(true); break;
      }
      case 'connect-eco': {
        var ce = el.getAttribute('data-eco'), e2 = QJ.eco(ce);
        if (QJ.live && QJ.live.mode === 'live') { openLiveBinding(ce); break; }
        if (QJ.store.ecos[ce]) { QJ.store.ecos[ce].connected = true; QJ.store.ecos[ce].lastSync = '刚刚'; QJ.save(); }
        toast('已通过 ' + e2.name + ' 官方授权连接');
        paint(true); break;
      }
      case 'eco-pick': startAdd(el.getAttribute('data-eco')); break;

      /* --- 添加设备 --- */
      case 'add-eco': startAdd(el.getAttribute('data-eco')); break;
      case 'rescan': if (fl) { fl.scanned = false; paint(true); scheduleScan(); } break;
      case 'pick-cand': {
        if (!fl) break;
        var list = QJ.CANDIDATES[fl.eco] || [], cand = list[+el.getAttribute('data-idx')];
        if (!cand) break;
        fl.cand = cand; fl.name = cand.name; fl.step = 'pair'; fl.progress = 0;
        paint(true); view.scrollTop = 0; runPair(); break;
      }
      case 'pick-room': {
        if (!fl) break;
        var inp = document.getElementById('add-name');
        if (inp) fl.name = inp.value;
        fl.room = el.getAttribute('data-room'); paint(true); break;
      }
      case 'finish-add': {
        if (!fl || !fl.cand) break;
        if (QJ.live && QJ.live.mode === 'live') { openLiveBinding(fl.eco); break; }
        var input = document.getElementById('add-name');
        var nm = (input && input.value.trim()) || fl.name || fl.cand.name;
        var ecoId = fl.eco === 'scan' ? (fl.cand.eco || 'esp32') : fl.eco;
        var added = QJ.addDevice(ecoId, fl.cand, nm, fl.room);
        toast('「' + nm + '」已添加到' + QJ.room(fl.room).name);
        QJS.addFlow = null;
        go('#/device/' + added.id);
        break;
      }
      case 'continue-add': QJS.addFlow = null; if (location.hash === '#/add') { renderRoute(); } else { go('#/add'); } break;
      default: break;
    }
  }

  /* ---------------- 全局事件委托 ---------------- */
  document.addEventListener('click', function (e) {
    var el;
    if ((el = e.target.closest('[data-toggle]'))) {
      e.stopPropagation();
      var d = QJ.toggleDevice(el.getAttribute('data-toggle'), el.getAttribute('data-ch') || undefined);
      if (!d) toast('设备离线，暂时无法控制', true);
      else paint(true);
      return;
    }
    if ((el = e.target.closest('#search-clear'))) {
      QJS.devQuery = '';
      var inp = document.getElementById('dev-search');
      if (inp) { inp.value = ''; inp.focus(); }
      var list = document.getElementById('dev-list');
      if (list) list.innerHTML = QJ.deviceList();
      el.classList.remove('show');
      return;
    }
    if ((el = e.target.closest('[data-act]'))) { handleAct(el.getAttribute('data-act'), el, e); return; }
    if ((el = e.target.closest('[data-go]'))) { go(el.getAttribute('data-go')); return; }
    if ((el = e.target.closest('[data-back]'))) { goBack(); return; }
  });

  view.addEventListener('input', function (e) {
    var t = e.target;
    if (!t) return;
    if (t.id === 'dev-search') {
      QJS.devQuery = t.value;
      var list = document.getElementById('dev-list');
      if (list) list.innerHTML = QJ.deviceList();
      var c = document.getElementById('search-clear');
      if (c) c.classList.toggle('show', !!t.value);
    } else if (t.id === 'add-name' && QJS.addFlow) {
      QJS.addFlow.name = t.value;
    } else if (QJS.attach && t.getAttribute && t.hasAttribute('data-attach-ip')) {
      QJS.attach.ip = t.value;
    } else if (QJS.bind && t.getAttribute) {
      var bf = t.getAttribute('data-bind-field'), bi = t.getAttribute('data-bind-ip');
      if (bf) QJS.bind[bf] = t.type === 'checkbox' ? t.checked : t.value;
      else if (bi) QJS.bind.addresses[bi] = t.value;
    }
  });

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && sheetRoot.classList.contains('open')) closeSheet();
    if ((e.key === 'Enter' || e.key === ' ') && e.target && e.target.getAttribute && e.target.getAttribute('role') === 'button' && e.target.dataset && (e.target.dataset.go || e.target.dataset.act)) {
      e.preventDefault();
      e.target.click();
    }
  });
  document.addEventListener('change', function (e) {
    var t = e.target;
    if (!t) return;
    if (t.name === 'lcam-stream') { lcamSyncStreams(); return; }
    if (!t.id) return;
    lcamClearFieldError(t);
    if (t.id === 'lcam-name' || t.id === 'lcam-room') {
      var custom = document.getElementById(t.id + '-custom');
      if (!custom) return;
      custom.hidden = t.value !== '__custom';
      if (!custom.hidden) custom.focus();
    }
  });

  /* ---------------- 启动 ---------------- */
  tabbar.innerHTML = QJ.renderTabbar();
  var wide = window.matchMedia('(min-width: 768px)');
  function renderSidebar() {
    if (!sidebar) return;
    if (!wide.matches) { sidebar.innerHTML = ''; return; }
    var ic = QJ.ic;
    var L = QJ.live ? QJ.live.status() : { dot: '#C9A227', label: '正在探测家庭中枢…', hubSub: '尚未连接' };
    var live = liveNow();
    var homeTitle = live ? ((QJ.live.homeName) || '我的家') : '我的家';
    var avatarChar = homeTitle.slice(0, 1) || '家';
    var au = live ? QJ.live.auth : null;
    var userName = live ? (au ? au.username : '本机管理员') : '未连接';
    var userRole = live ? (au ? (au.is_admin ? (au.source === 'fnos' ? '飞牛管理员' : '独立模式 · 全部权限') : '飞牛成员 · ' + policyLabel(au.member_policy)) : '本机账户') : '—';
    sidebar.innerHTML = ''
      + '<div class="sb-brand">' + QJ.brandMark('sb-logo') + '<span class="sb-brand-text"><b>栖居</b><em>全屋智能</em></span></div>'
      + '<button class="sb-home" data-go="#/family" aria-label="' + QJ.esc(homeTitle) + '"><span class="sb-home-ic">' + ic('home-2') + '</span><span class="sb-home-text"><b>' + QJ.esc(homeTitle) + '</b><small><i style="background:' + L.dot + '"></i>' + L.label + '</small></span></button>'
      + ((QJ.homesLive && QJ.homesLive.sidebarSection) ? QJ.homesLive.sidebarSection() : '') + '<div class="sb-label">导航</div>'
      + '<nav class="sb-nav" aria-label="主导航">' + QJ.renderSidebarMain() + QJ.renderSidebarModules() + '</nav>'
      + '<div class="sb-foot">'
      + '<div class="sb-hub"><span class="sb-hub-dot" style="background:' + L.dot + '"></span><div><b>家庭中枢</b><small>' + L.hubSub + '</small></div></div>'
      + '<button class="sb-user" data-go="#/me" aria-label="我的账户"><span class="sb-avatar">' + QJ.esc(avatarChar) + '</span><span class="sb-user-text"><b>' + userName + '</b><small>' + userRole + '</small></span><span class="sb-user-chev">' + ic('chevron-right') + '</span></button>'
      + '</div>';
    updateTabs();
  }
  renderSidebar();
  if (wide.addEventListener) wide.addEventListener('change', renderSidebar);
  else if (wide.addListener) wide.addListener(renderSidebar);
  if (QJ.live && QJ.live.attach) QJ.live.attach({ paint: function () { paint(true); renderSidebar(); if (QJ.onboarding) QJ.onboarding.paint(); }, toast: toast });
  if (QJ.onboarding) QJ.onboarding.init(toast, function () { paint(true); renderSidebar(); });
  renderRoute();
})();
