/*
 * 栖居 · 实时桥接（bridge.js）
 * ------------------------------------------------------------
 * 作用：把前端原型接到 dwelld 家庭中枢（REST + WebSocket）。
 *   - 启动时探测 /api/v1/health：可用则进入 live 模式，用后端快照填充页面；
 *     不可用（或直接用 file:// 打开）则进入 offline 状态，页面提示先启动家庭中枢。
 *   - 本地操作经 QJ.save() 触发 onLocalSave()，与「上次已知的后端状态」做差异，
 *     只把真正变化的 capability 通过 POST /api/v1/devices/:id/commands 下发。
 *   - WebSocket 推送负责把其他端/模拟器的状态变化同步回页面；
 *     有命令在途时，对应 capability 以本地乐观值为准，避免回声抖动。
 *   - 命令失败：提示原因，并重新拉取快照回到后端权威状态。
 * 只做桥接，不改页面结构；页面不内置任何演示数据。
 */
(function () {
  'use strict';

  var QJ = window.QJ;
  if (!QJ) return;

  /* 飞牛统一网关把应用挂载在 /app/dwellhub/ 前缀下；独立运行（http://host:8787/）时前缀为空。
     所有接口、快照图、录像、对讲与实时推送都必须带同一前缀，否则会被网关路由到别处。 */
  var APP_BASE = (function () {
    var p = (location.pathname || '/').replace(/\/+$/, '');
    if (p.indexOf('/app/') === 0) return p;
    /* 经自托管 relay 访问时页面在 /{hub_id}/... 下：所有 API 与静态资源都要带同一前缀，
       否则根绝对路径 /api/v1/* 会被 relay 误判成 hub_id。本地直连（/ 或 /index.html）前缀为空。 */
    var path = location.pathname || '/';
    var m = /^\/([A-Za-z0-9_-]{1,64})(?:\/|$)/.exec(path);
    if (m && !/\.html?$/i.test(path)) return '/' + m[1];
    return '';
  })();
  /* 远程模式：经 relay 访问（非飞牛网关的路径前缀）。relay 不转发 WebSocket → 降级为 REST 轮询。 */
  var REMOTE_MODE = APP_BASE !== '' && APP_BASE.indexOf('/app/') !== 0;
  function apiUrl(path) {
    if (typeof path === 'string' && path.charAt(0) === '/' && path.indexOf('/api/') === 0) return APP_BASE + path;
    return path;
  }

  var live = {
    mode: 'connecting',            // connecting | live | offline
    version: null,
    simulated: false,
    auth: null,                    // /api/v1/auth/me：当前账号与权限（飞牛网关模式）
    authLoaded: false,              // 后端是否为 --sim 模拟家居（/health.simulated），true 时绝不可标成真机在线
    wsState: 'idle',               // idle | connecting | open | closed | polling（远程模式降级）
    remoteMode: false,              // 是否经自托管 relay 远程访问（实时推送降级为 REST 轮询）
    lastError: '',
    seq: 0,
    homeName: '',
    homeId: '',
    homes: { loaded: false, currentId: '', homes: [] },
    props: {},                     // 设备 id -> 后端原始 properties（权威）
    raw: {},                       // 设备 id -> 归一化视图（用于差异计算）
    roomOf: {},                    // 设备 id -> 由后端 room_id/room_name 归出的实时房间 key
    pending: {},                   // 设备 id -> { capability: true }
    chains: {},                    // 设备 id -> Promise 链
    ws: null,
    adapters: [],
    accounts: [],                   // 已绑定生态账号（/api/v1/accounts）
    accountsLoaded: false,
    cameras: [],                    // 已接入中枢的摄像头（/api/v1/cameras，独立于设备快照）
    camerasLoaded: false,
    camerasError: '',
    displayPrefs: {},               // 设备 id -> 'split' | 'merged'（中枢持久化；仅多路开关有意义）
    rawDevices: [],                 // 后端原始设备快照（用于房间归属重建；与展示列表分开）
    realDevices: null,              // 后端真实设备列表（合并视角）；QJ.store.devices 可能是拆分后的展示列表
    splitCache: {},                 // 拆分出的虚拟设备 id -> 设备对象（保持引用稳定）
    // 中枢持久化的应用状态（场景/自动化/安防/消息）；连接前保持为空
    app: { loaded: false, scenes: [], automations: [], security: 'home', messages: [] },
    // 中枢场景动作里的设备 id 与前端展示 id 的对应关系（按生态与房间映射）
    alias: {
      'l-light-main': 'mijia:100000000001',
      'l-light-strip': 'mijia:100000000001',
      'l-light-master': 'mijia:100000000001',
      'l-light-bed': 'mijia:100000000001',
      'l-light-second': 'mijia:100000000001',
      'l-light-kitchen': 'mijia:100000000001',
      'l-light-study': 'mijia:100000000001',
      'sw-living': 'mijia:100000000002',
      'sw-kitchen': 'mijia:100000000002',
      'plug-tv': 'mijia:100000000002',
      'ac-living': 'midea:151234567890123',
      'ac-master': 'gree:00005e005301',
      'ac-study': 'gree:00005e005301'
    }
  };

  // 后端设备没有房间归属（模拟器 room_id 为 null），在此按真实 id 补全展示位置。
  var PROFILES = {
    'mijia:100000000001': { room: 'study', icon: 'lamp' },
    'mijia:100000000002': { room: 'living', icon: 'switch' },
    'mijia:100000000003': { room: 'balcony', icon: 'door' },
    'midea:151234567890123': { room: 'living', icon: 'air-conditioning' },
    'midea:151234567890124': { room: 'balcony', icon: 'flame' },
    'gree:00005e005301': { room: 'master', icon: 'air-conditioning' }
  };

  var ICON_BY_TYPE = { light: 'bulb', switch: 'switch', plug: 'plug', ac: 'air-conditioning', water_heater: 'flame', sensor: 'door', curtain: 'blind', camera: 'device-cctv', nvr: 'server-2' };

  /* ---------------- 房间：静态预设仅提供图标与配色，房间列表以云端真实房间为准 ---------------- */
  var ROOM_PRESETS = QJ.ROOMS.slice();
  var ROOM_PALETTE = [
    { tint: '#E6EFE9', color: '#1F5A43' }, { tint: '#F9EDE1', color: '#A9612B' },
    { tint: '#ECEEF9', color: '#5661A8' }, { tint: '#F9F0D2', color: '#8F6E12' },
    { tint: '#E6EFF5', color: '#396A8A' }, { tint: '#EAF3DE', color: '#557F34' },
    { tint: '#F6E9EE', color: '#9A4664' }, { tint: '#E8F2F0', color: '#2C7A70' }
  ];
  function roomIcon(name) {
    if (/客厅|起居|堂屋|living/i.test(name)) return 'sofa';
    if (/卧|儿童|老人|男孩|女孩|bed/i.test(name)) return 'bed';
    if (/厨|餐|kitchen|dining/i.test(name)) return 'chef-hat';
    if (/书|办公|工作|study|office/i.test(name)) return 'book';
    if (/阳台|花园|露台|庭院|balcony|garden/i.test(name)) return 'plant';
    return 'home-2';
  }
  function roomRank(name) {
    if (/^(未分配|未知房间)/.test(name)) return 99;
    if (/客厅|起居/.test(name)) return 1;
    if (/主卧/.test(name)) return 2;
    if (/次卧/.test(name)) return 3;
    if (/儿童|老人|男孩|女孩/.test(name)) return 4;
    if (/书房|办公/.test(name)) return 5;
    if (/餐厅|厨房/.test(name)) return 6;
    if (/阳台|花园/.test(name)) return 7;
    if (/卫生间|浴室|厕所/.test(name)) return 8;
    return 20;
  }
  // 房间名归一化：NFKC 统一全/半角（如 ＡＢＣ→ABC、全角空格→半角），去零宽字符，折叠空白并去首尾。
  function normalizeRoomName(name) {
    var s = name == null ? '' : String(name);
    if (typeof s.normalize === 'function') s = s.normalize('NFKC');
    return s.replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\s+/g, ' ').trim();
  }
  // 合并比较用的名称 key：忽略大小写与全部空白（"客 厅" 与 "客厅" 视为同名）。
  function roomNameKey(name) {
    return normalizeRoomName(name).replace(/\s+/g, '').toLowerCase();
  }
  function hexKey(str) {
    var out = '';
    for (var i = 0; i < str.length; i++) out += ('0000' + str.charCodeAt(i).toString(16)).slice(-4);
    return out;
  }
  function presetById(id) {
    for (var i = 0; i < ROOM_PRESETS.length; i++) if (ROOM_PRESETS[i].id === id) return ROOM_PRESETS[i];
    return null;
  }
  function presetByName(name) {
    var k = roomNameKey(name);
    if (!k) return null;
    for (var i = 0; i < ROOM_PRESETS.length; i++) if (roomNameKey(ROOM_PRESETS[i].name) === k) return ROOM_PRESETS[i];
    return null;
  }
  // 按后端快照里的 room_id / room_name 重建 QJ.ROOMS（原地替换，保持其他模块持有的数组引用）。
  // 多个生态可能各自返回同名房间（不同 room_id，例如米家与美的都有「客厅」）：
  // 这里统一按规范化房间名合并成同一个 key —— 与预设同名的沿用预设 id（客厅→living），
  // 其余用基于名称的稳定 key（live-name-<hex>），保证 QJ.ROOMS 不重复、每台设备都能映射回唯一房间。
  function syncLiveRooms(devices) {
    var byKey = {}, order = [];
    live.roomOf = {};
    (devices || []).forEach(function (b) {
      if (!b || !b.id) return;
      var rid = b.room_id == null ? '' : String(b.room_id).trim();
      var rname = normalizeRoomName(b.room_name);
      var key, name;
      if (rname) {
        var preset = presetByName(rname);
        if (preset) { key = preset.id; name = preset.name; }
        else if (/^(未分配房间|未知房间)$/.test(rname)) { key = 'unassigned'; name = '未分配房间'; }
        else { key = 'live-name-' + hexKey(roomNameKey(rname)); name = rname; }
      } else if (rid && presetById(rid)) {
        // 只有 room_id 没有名称时，若正好是预设房间 id，仍归入该预设房间
        var pr = presetById(rid);
        key = pr.id; name = pr.name;
      } else {
        // 模拟中枢没有房间字段：沿用 PROFILES 为模拟设备指定的房间；真机无房间归属则如实归入「未分配房间」。
        var profRoom = PROFILES[b.id] && PROFILES[b.id].room;
        if (profRoom) {
          var d = presetById(profRoom);
          key = profRoom; name = d ? d.name : profRoom;
        } else { key = 'unassigned'; name = '未分配房间'; }
      }
      live.roomOf[b.id] = key;
      if (!byKey[key]) { byKey[key] = { key: key, name: name }; order.push(byKey[key]); }
    });
    order.sort(function (a, b) { return roomRank(a.name) - roomRank(b.name) || a.name.localeCompare(b.name, 'zh'); });
    var rooms = order.map(function (r, i) {
      var preset = presetById(r.key);
      if (preset) return { id: preset.id, name: preset.name, icon: preset.icon, tint: preset.tint, color: preset.color };
      var pal = r.key === 'unassigned' ? { tint: '#ECEAE3', color: '#6B746E' } : ROOM_PALETTE[i % ROOM_PALETTE.length];
      return { id: r.key, name: r.name, icon: r.key === 'unassigned' ? 'home-2' : roomIcon(r.name), tint: pal.tint, color: pal.color };
    });
    QJ.ROOMS.splice.apply(QJ.ROOMS, [0, QJ.ROOMS.length].concat(rooms));
  }

  var ECO_DEFS = {
    gree: { name: '格力+', short: '格', color: '#1E88C7', bg: '#E3F2FB', mode: '局域网直连', detail: '格力云 · UDP 局域网', icon: 'router' }
  };

  var hooks = { paint: null, toast: null };
  var resyncTimer = null, retryTimer = null, reconnectTimer = null, reconnectAttempts = 0;

  /* ---------------- 基础工具 ---------------- */

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function notify() { if (hooks.paint) { try { hooks.paint(); } catch (e) { if (window.console) console.error('[bridge] paint', e); } } }
  function uid() {
    try { if (window.crypto && crypto.randomUUID) return crypto.randomUUID(); } catch (e) { /* noop */ }
    return 'web-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }
  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
  function num(v, dflt) { var n = Number(v); return (v === null || v === undefined || v === '' || isNaN(n)) ? dflt : n; }

  function fetchJSON(url, opts, timeout) {
    opts = opts || {};
    url = apiUrl(url);
    var ctrl = null, timer = null;
    try { if (typeof AbortController !== 'undefined') { ctrl = new AbortController(); opts.signal = ctrl.signal; } } catch (e) { ctrl = null; }
    if (ctrl) timer = setTimeout(function () { try { ctrl.abort(); } catch (e) { /* noop */ } }, timeout || 5000);
    return fetch(url, opts).then(function (res) {
      return res.text().then(function (t) {
        var body = null;
        try { body = t ? JSON.parse(t) : null; } catch (e) { body = null; }
        if (timer) clearTimeout(timer);
        return { ok: res.ok, status: res.status, body: body };
      });
    }, function (err) {
      if (timer) clearTimeout(timer);
      throw err;
    });
  }

  /* ---------------- 归一化：后端属性 -> 前端字段 ---------------- */

  function normMode(v) {
    var m = String(v == null ? '' : v).toLowerCase();
    if (m === 'fan_only') m = 'fan';
    return ({ auto: 1, cool: 1, dry: 1, heat: 1, fan: 1 })[m] ? m : 'auto';
  }
  function normFan(v) {
    var m = String(v == null ? '' : v).toLowerCase();
    return ({ auto: 'auto', low: 'low', silent: 'low', mid: 'mid', medium: 'mid', high: 'high', full: 'high' })[m] || 'auto';
  }
  function normSwing(v) {
    if (typeof v === 'string') return !!(v && v !== 'off' && v !== 'none' && v !== 'false');
    return !!v;
  }

  // 后端 properties -> 前端归一化视图
  function viewOf(type, p) {
    p = p || {};
    switch (type) {
      case 'light':
        return { on: !!p.on, bri: clamp(Math.round(num(p.bri, 100)), 1, 100), ct: Math.round(num(p.ct, 4000)) };
      case 'switch': case 'plug':
        // 多路开关：on/on2/on3 对应第 1/2/3 路（单路设备没有 on2/on3，恒为 false）
        return { on: !!p.on, on2: !!p.on2, on3: !!p.on3, power: p.power_w != null ? num(p.power_w, null) : null };
      case 'ac':
        return {
          on: !!p.on, mode: normMode(p.mode), target: num(p.target, 26), fan: normFan(p.fan), swing: normSwing(p.swing),
          indoor: p.indoor != null ? num(p.indoor, null) : null, outdoor: p.outdoor != null ? num(p.outdoor, null) : null,
          powerW: p.power_w != null ? num(p.power_w, null) : null
        };
      case 'water_heater':
        return {
          on: !!p.on, target: Math.round(num(p.target, 50)),
          water_temp: p.water_temp != null ? num(p.water_temp, null) : null,
          heating: !!p.heating,
          remain_min: p.remain_min != null ? num(p.remain_min, null) : null,
          power_w: p.power_w != null ? num(p.power_w, null) : null
        };
      case 'sensor':
        return { open: !!p.open, battery: p.battery != null ? num(p.battery, null) : null };
      default:
        return {};
    }
  }

  // 把归一化视图写入前端设备对象（保留对象引用，供拖拽等闭包使用）
  function assignView(d, nv) {
    switch (d.type) {
      case 'light':
        d.on = nv.on; d.bri = nv.bri; d.ct = nv.ct;
        if (d.rgb === undefined) d.rgb = false;
        if (!d.colorMode) d.colorMode = 'white';
        if (!d.color) d.color = '#FFB067';
        break;
      case 'switch': case 'plug':
        d.on = nv.on; d.on2 = !!nv.on2; d.on3 = !!nv.on3; d.power = nv.power; break;
      case 'ac':
        d.on = nv.on; d.mode = nv.mode; d.target = nv.target; d.fan = nv.fan; d.swing = nv.swing;
        d.indoor = nv.indoor; d.outdoor = nv.outdoor; d.powerW = nv.powerW;
        if (d.rgb === undefined) d.rgb = false;
        break;
      case 'water_heater':
        d.on = nv.on; d.target = nv.target; d.water_temp = nv.water_temp; d.heating = nv.heating;
        d.remain_min = nv.remain_min; d.power_w = nv.power_w; break;
      case 'sensor':
        d.state = nv.open ? 'open' : 'closed'; d.battery = nv.battery; break;
    }
  }

  function mapBackend(b) {
    var prof = PROFILES[b.id] || {};
    var type = b.type;
    var room = prof.room;
    if (live.roomOf[b.id]) {
      // 真实后端快照：以云端返回的房间为准（room_name 来自米家 gethome 的 roomlist），
      // 已按规范化房间名合并，不同生态的同名房间会落到同一个房间 id。
      room = live.roomOf[b.id];
    } else if (!room) {
      room = 'living';
      var rk = roomNameKey(b.room_name);
      for (var i = 0; i < QJ.ROOMS.length; i++) { if (QJ.ROOMS[i].id === b.room_id) { room = b.room_id; break; } }
      if (room === 'living' && rk) {
        for (var k = 0; k < QJ.ROOMS.length; k++) { if (roomNameKey(QJ.ROOMS[k].name) === rk) { room = QJ.ROOMS[k].id; break; } }
      }
    }
    var icon = prof.icon || ICON_BY_TYPE[type] || 'cpu';
    var d = {
      id: b.id,
      name: b.name || b.id,
      room: room,
      type: type,
      eco: b.eco,
      proto: (b.proto || '—') + ' · ' + (b.model || '—'),
      model: b.model || '—',
      firmware: b.firmware || '',
      ip: b.ip || '',
      gatewayIp: b.gateway_ip || '',
      offline: b.online === false,
      caps: (b.capabilities || []).slice(),
      icon: icon,
      updated_at: b.updated_at || null,
      _live: true
    };
    if (type === 'sensor') {
      d.sensor = (b.subtype === 'door' || !b.subtype) ? 'contact' : b.subtype;
      if (b.subtype === 'door') icon = 'door';
      d.icon = icon;
    }
    // 在线但中枢尚未读到任何状态属性（如 specV2Access=false 的旧款空调伴侣、未适配型号）：
    // 不要用默认值伪装成“已关闭”，列表里如实显示状态未知。
    var props = b.properties || {};
    var stateKey = type === 'sensor' ? 'open' : 'on';
    d.stateUnknown = d._live && !d.offline && !Object.prototype.hasOwnProperty.call(props, stateKey);
    if (prof.sub) d.sub = prof.sub;
    assignView(d, viewOf(type, b.properties || {}));
    return d;
  }

  /* ---------------- 生态元数据 ---------------- */

  function ensureEco(id) {
    if (!QJ.ECOS[id]) {
      QJ.ECOS[id] = ECO_DEFS[id] || { name: id, short: String(id).slice(0, 1).toUpperCase(), color: '#5E6A62', bg: '#ECEAE3', mode: '已接入', detail: id, icon: 'plug' };
    }
    if (QJ.ECO_ORDER.indexOf(id) < 0) QJ.ECO_ORDER.push(id);
  }

  /* ---------------- 快照 / 适配器 ---------------- */

  function applySnapshot(snap) {
    if (!snap || !snap.devices) return;
    if (snap.home && snap.home.id) live.homeId = snap.home.id;
    live.homeName = (snap.home && snap.home.name) || live.homeName || '';
    if (snap.seq != null) live.seq = Math.max(live.seq, snap.seq);
    live.displayPrefs = snap.display_prefs || {};
    live.rawDevices = snap.devices.filter(function (b) { return b && b.id; });
    syncLiveRooms(live.rawDevices);
    var next = [];
    var seen = {};
    snap.devices.forEach(function (b) {
      if (!b || !b.id) return;
      var props = b.properties || {};
      live.props[b.id] = props;
      live.raw[b.id] = viewOf(b.type, props);
      seen[b.id] = true;
      var d = QJ.getDevice(b.id);
      if (d) {
        // 原地更新，保留引用
        var fresh = mapBackend(b);
        Object.keys(fresh).forEach(function (k) { d[k] = fresh[k]; });
      } else {
        d = mapBackend(b);
      }
      next.push(d);
    });
    Object.keys(live.props).forEach(function (id) {
      if (!seen[id]) { delete live.props[id]; delete live.raw[id]; delete live.pending[id]; }
    });
    live.realDevices = next;
    rebuildDisplay();
    notify();
  }

  // 米家多路开关在云端把每一路单列为 `<did>.s2/.s3/.s4`（名称是用户在米家里给每路起的名字）。
  // 映射到本地设备：第 1/2/3 路 = power/on、power2/on2、power3/on3 ↔ siid 2/3/4。
  function applyChannelNames() {
    var accounts = live.accounts || [];
    var names = {};
    accounts.forEach(function (a) {
      (a.cloud_devices || []).forEach(function (cd) {
        var m = /^(.+)\.s([2-4])$/.exec(cd.device_id || '');
        if (!m || !cd.name) return;
        (names[m[1]] = names[m[1]] || {})[m[2]] = String(cd.name).trim();
      });
    });
    (live.realDevices || QJ.store.devices || []).forEach(function (d) {
      var did = String(d.id || '').replace(/^[a-z0-9_]+:/i, '');
      var n = names[did];
      d.channelNames = n ? [n['2'] || '', n['3'] || '', n['4'] || ''] : null;
    });
  }
  live.applyChannelNames = applyChannelNames;

  // 多路开关：合并显示时就是一个带多路开关的设备；拆分显示时每一路是一个独立的虚拟设备（id 为 `<真实id>~1/~2/~3`）。
  function isMultiGang(d) {
    return !!d && (d.type === 'switch' || d.type === 'plug') && Array.isArray(d.caps) &&
      (d.caps.indexOf('power2') >= 0 || d.caps.indexOf('power3') >= 0);
  }
  var GANG_DEFS = [['1', 'on', 'power', 0, '第一路'], ['2', 'on2', 'power2', 1, '第二路'], ['3', 'on3', 'power3', 2, '第三路']];

  function splitChild(d, g) {
    var id = d.id + '~' + g[0];
    var c = live.splitCache[id];
    if (!c) c = live.splitCache[id] = { id: id, _live: true };
    var nm = (d.channelNames && d.channelNames[g[3]]) || '';
    c._parent = d.id;
    c._channel = g[0];
    c._parentName = d.name;
    c.name = nm || (d.name + ' · ' + g[4]);
    c.room = d.room;
    c.type = 'switch';
    c.eco = d.eco;
    c.proto = d.proto;
    c.model = d.model;
    c.firmware = d.firmware;
    c.ip = d.ip;
    c.gatewayIp = d.gatewayIp;
    c.offline = d.offline;
    c.icon = d.icon;
    c.caps = ['power'];
    c.stateUnknown = d.stateUnknown;
    c.on = !!d[g[1]];
    c.updated_at = d.updated_at || null;
    return c;
  }

  function rebuildDisplay() {
    var real = live.realDevices || [];
    var prefs = live.displayPrefs || {};
    applyChannelNames();
    var out = [];
    real.forEach(function (d) {
      if (!isMultiGang(d) || prefs[d.id] !== 'split') { out.push(d); return; }
      GANG_DEFS.forEach(function (g) {
        if ((d.caps || []).indexOf(g[2]) >= 0) out.push(splitChild(d, g));
      });
    });
    QJ.store.devices.length = 0;
    out.forEach(function (d) { QJ.store.devices.push(d); });
  }
  live.isMultiGang = isMultiGang;
  live.gangDefs = GANG_DEFS;
  live.setDeviceDisplay = function (id, mode) {
    if (live.mode !== 'live') return Promise.resolve({ ok: false, message: '未连接家庭中枢' });
    return sendJSON('PUT', '/api/v1/devices/' + encodeURIComponent(id) + '/display', { mode: mode }, 8000).then(function (r) {
      if (r.ok) {
        live.displayPrefs = r.body || {};
        rebuildDisplay();
        notify();
        return { ok: true };
      }
      return { ok: false, message: apiMessage(r) };
    }).catch(function (err) { return { ok: false, message: String((err && err.message) || err) }; });
  };

  function applyAdapters(list) {
    live.adapters = list || [];
    var seen = {};
    live.adapters.forEach(function (a) {
      if (!a || !a.eco) return;
      seen[a.eco] = true;
      ensureEco(a.eco);
      QJ.store.ecos[a.eco] = { connected: !!a.connected, lastSync: a.connected ? '实时' : '未连接' };
    });
    QJ.ECO_ORDER.forEach(function (id) {
      if (!seen[id] && QJ.store.ecos[id]) { QJ.store.ecos[id].connected = false; QJ.store.ecos[id].lastSync = '未连接'; }
    });
    notify();
  }

  function refreshSnapshot() {
    if (live.mode !== 'live') return Promise.resolve();
    return fetchJSON('/api/v1/snapshot', {}, 5000).then(function (r) {
      if (r.ok && r.body) applySnapshot(r.body);
    }).catch(function () { /* 网络抖动：交给 WS 重连后的快照兜底 */ });
  }
  function scheduleResync() {
    if (resyncTimer) clearTimeout(resyncTimer);
    resyncTimer = setTimeout(function () { resyncTimer = null; refreshSnapshot(); }, 200);
  }

  /* ---------------- 应用状态：场景 / 自动化 / 安防 / 消息（后端持久化） ---------------- */

  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  // 后端时间戳（Unix 毫秒）-> 消息分组用的 day 与行内 time
  function fmtMessageTime(ts) {
    var d = new Date(Number(ts));
    if (!isFinite(d.getTime())) return { day: '', time: '' };
    var now = new Date();
    var hm = pad2(d.getHours()) + ':' + pad2(d.getMinutes());
    var today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    var that = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    var diff = Math.round((today - that) / 86400000);
    if (diff === 0) return { day: '今天', time: hm };
    if (diff === 1) return { day: '昨天', time: hm };
    return { day: (d.getMonth() + 1) + '月' + d.getDate() + '日', time: hm };
  }

  function fmtLast(ts) {
    if (ts === null || ts === undefined) return '从未触发';
    var d = new Date(Number(ts));
    if (!isFinite(d.getTime())) return '从未触发';
    var now = new Date();
    var hm = pad2(d.getHours()) + ':' + pad2(d.getMinutes());
    var today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    var that = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    var diff = Math.round((today - that) / 86400000);
    if (diff === 0) return '今天 ' + hm;
    if (diff === 1) return '昨天 ' + hm;
    return pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + hm;
  }

  var MSG_STYLE = {
    security: { icon: 'shield-check', color: '#1F5A43', bg: '#E4EFE8' },
    automation: { icon: 'sparkles', color: '#C98A16', bg: '#FCF1D5' },
    device: { icon: 'alert-triangle', color: '#C2683A', bg: '#FBEBDF' }
  };

  function mapScene(s) {
    return {
      id: s.id, name: s.name, desc: s.desc || '', icon: s.icon || 'sparkles',
      color: s.color || '#1F5A43', bg: s.bg || '#E4EFE8',
      actions: Array.isArray(s.actions) ? s.actions.slice() : [],
      security: s.security || undefined
    };
  }

  function mapAutomation(a) {
    return {
      id: a.id, name: a.name, icon: a.icon || 'sparkles', color: a.color || '#1F5A43', bg: a.bg || '#E4EFE8',
      enabled: !!a.enabled,
      whenIcon: a.whenIcon || 'clock', when: a.when || '', cond: a.cond || '',
      thenIcon: a.thenIcon || 'sparkles', then: a.then || '',
      last: fmtLast(a.lastTs), runs: Number(a.runs) || 0
    };
  }

  function mapMessage(m) {
    var style = MSG_STYLE[m.kind] || { icon: 'bell', color: '#5E6A62', bg: '#ECEAE3' };
    var t = fmtMessageTime(m.ts);
    return {
      id: m.id, kind: m.kind, title: m.title, body: m.body,
      time: t.time, day: t.day, read: !!m.read,
      icon: m.icon || style.icon, color: m.color || style.color, bg: m.bg || style.bg
    };
  }

  // 用中枢返回的全量应用状态替换前端数据；QJ.SCENES 保持同一数组引用原地更新
  function applyAppState(state) {
    if (!state || !Array.isArray(state.scenes) || !Array.isArray(state.automations) || !Array.isArray(state.messages)) return;
    /* 新消息提醒：按消息 id 判断增量，首次快照只建基线；受「消息推送 / 夜间免打扰」偏好控制。 */
    var firstState = !live._msgBaseline;
    if (!live._msgSeen) live._msgSeen = Object.create(null);
    var freshMsgs = [];
    state.messages.forEach(function (m) {
      if (!m || !m.id) return;
      if (!live._msgSeen[m.id]) {
        live._msgSeen[m.id] = 1;
        if (!m.read) freshMsgs.push(m);
      }
    });
    live._msgBaseline = true;
    if (Object.keys(live._msgSeen).length > 800) {
      live._msgSeen = Object.create(null);
      state.messages.forEach(function (m) { if (m && m.id) live._msgSeen[m.id] = 1; });
    }
    if (!firstState && freshMsgs.length && hooks.toast) {
      var st = window.QJS && window.QJS.settings;
      var dnd = QJ.dndActive ? QJ.dndActive() : false;
      if ((!st || st.notify !== false) && !dnd) {
        freshMsgs.sort(function (a, b) { return (Number(b.ts) || 0) - (Number(a.ts) || 0); });
        var newest = freshMsgs[0];
        hooks.toast('新消息：' + esc(newest.title || '设备通知') + (freshMsgs.length > 1 ? ' 等 ' + freshMsgs.length + ' 条' : ''), false);
      }
    }
    var scenes = state.scenes.map(mapScene);
    if (Array.isArray(QJ.SCENES)) {
      QJ.SCENES.length = 0;
      scenes.forEach(function (s) { QJ.SCENES.push(s); });
    }
    QJ.store.automations = state.automations.map(mapAutomation);
    QJ.store.security = QJ.SECURITY[state.security] ? state.security : 'home';
    QJ.store.messages = state.messages.map(mapMessage);
    live.app.loaded = true;
    live.app.scenes = scenes;
    live.app.automations = state.automations;
    live.app.security = QJ.store.security;
    live.app.messages = state.messages;
    notify();
  }

  function refreshApp() {
    if (live.mode !== 'live') return Promise.resolve(null);
    return fetchJSON('/api/v1/app', {}, 5000).then(function (r) {
      if (r.ok && r.body) { applyAppState(r.body); return r.body; }
      return null;
    }).catch(function () { return null; });
  }
  var appTimer = null;
  function scheduleAppRefresh() {
    if (live.mode !== 'live') return;
    if (appTimer) clearTimeout(appTimer);
    // 稍等片刻：传感器事件后的自动化执行/消息写入紧随状态广播完成
    appTimer = setTimeout(function () { appTimer = null; refreshApp(); }, 350);
  }

  function sendJSON(method, url, body, timeout) {
    return fetchJSON(url, { method: method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) }, timeout || 8000);
  }
  function apiMessage(r) { return (r && r.body && r.body.message) || ('HTTP ' + (r ? r.status : '?')); }
  function toastError(prefix, msg) { if (hooks.toast) hooks.toast(prefix + '：' + esc(msg), true); }

  function findLiveDevice(pred) {
    for (var i = 0; i < QJ.store.devices.length; i++) {
      var d = QJ.store.devices[i];
      if (d && d._live && pred(d)) return d;
    }
    return null;
  }

  // 模板 -> 中枢可执行的规则；只列出当前接入设备真的能完成的模板
  var LIVE_TPL = {
    geofence: function (t) {
      var lamp = findLiveDevice(function (d) { return d.type === 'light' && !d.offline; });
      var door = findLiveDevice(function (d) { return d.type === 'sensor' && !d.offline && live.props[d.id] && typeof live.props[d.id].open === 'boolean'; });
      if (!lamp || !door) return null;
      return {
        name: t.name, icon: t.icon, color: t.color, bg: t.bg, enabled: true,
        trigger: { kind: 'sensor', deviceId: door.id, field: 'open', op: 'eq', value: true },
        actions: [{ kind: 'device', id: lamp.id, on: true, bri: 60 }],
        window: { start: '18:00', end: '23:00' },
        whenIcon: t.whenIcon, when: t.when, cond: t.cond, thenIcon: t.thenIcon, then: t.then
      };
    },
    'ac-off': function (t) {
      var ac = findLiveDevice(function (d) { return d.type === 'ac' && d.room === 'master' && !d.offline; })
        || findLiveDevice(function (d) { return d.type === 'ac' && !d.offline; });
      if (!ac) return null;
      return {
        name: t.name, icon: t.icon, color: t.color, bg: t.bg, enabled: true,
        trigger: { kind: 'time', at: '23:30' },
        actions: [{ kind: 'device', id: ac.id, on: false }],
        whenIcon: t.whenIcon, when: t.when, cond: '', thenIcon: t.thenIcon, then: t.then
      };
    }
  };

  live.supportsTemplate = function (key) {
    var build = LIVE_TPL[key];
    if (!build) return false;
    // 预检一次但不提交：缺少可用设备时模板不可选
    return !!build({ name: '', icon: 'sparkles', color: '#1F5A43', bg: '#E4EFE8', whenIcon: 'clock', when: '', cond: '', thenIcon: 'sparkles', then: '' });
  };

  live.refreshApp = refreshApp;
  function refreshAdapters() {
    if (live.mode !== 'live') return Promise.resolve([]);
    return fetchJSON('/api/v1/adapters', {}, 4000).then(function (a) {
      if (a.ok && Array.isArray(a.body)) { applyAdapters(a.body); return a.body; }
      return [];
    }).catch(function () { return []; });
  }
  function refreshAccounts() {
    if (live.mode !== 'live') return Promise.resolve([]);
    return fetchJSON('/api/v1/accounts', {}, 5000).then(function (r) {
      if (r.ok && Array.isArray(r.body)) { live.accounts = r.body; live.accountsLoaded = true; applyChannelNames(); notify(); return r.body; }
      return [];
    }).catch(function () { return []; });
  }
  live.refreshAdapters = refreshAdapters;
  live.refreshAccounts = refreshAccounts;
  // 只读查询账号列表，不触发全局重绘（用于 OAuth 自动回调轮询，避免打断用户输入）。
  live.peekAccounts = function () {
    if (live.mode !== 'live') return Promise.resolve([]);
    return fetchJSON('/api/v1/accounts', {}, 5000).then(function (r) {
      return (r.ok && Array.isArray(r.body)) ? r.body : [];
    }).catch(function () { return []; });
  };
  live.setDeviceRoom = function (id, roomId, roomName) {
    if (live.mode !== 'live') return Promise.resolve({ ok: false, message: '未连接家庭中枢' });
    return sendJSON('PUT', '/api/v1/devices/' + encodeURIComponent(id) + '/room', { room_id: roomId || null, room_name: roomName || '' }, 8000).then(function (r) {
      if (r.ok) return refreshSnapshot().then(function () { return { ok: true, device: r.body }; });
      return { ok: false, message: apiMessage(r) };
    }).catch(function (err) { return { ok: false, message: String((err && err.message) || err) }; });
  };
  live.bindAccount = function (payload) {
    if (live.mode !== 'live') return Promise.resolve({ ok: false, message: '未连接家庭中枢' });
    return sendJSON('POST', '/api/v1/accounts/bind', payload || {}, 45000).then(function (r) {
      if (r.ok && r.body) {
        refreshAccounts();
        refreshAdapters().then(function () { refreshSnapshot(); });
        return { ok: true, result: r.body };
      }
      return { ok: false, message: apiMessage(r) };
    }).catch(function (err) { return { ok: false, message: String((err && err.message) || err) }; });
  };
  live.startXiaomiOAuth = function (payload) {
    if (live.mode !== 'live') return Promise.resolve({ ok: false, message: '未连接家庭中枢' });
    return sendJSON('POST', '/api/v1/accounts/xiaomi/oauth/start', payload || {}, 30000).then(function (r) {
      if (r.ok && r.body) return { ok: true, result: r.body };
      return { ok: false, message: apiMessage(r) };
    }).catch(function (err) { return { ok: false, message: String((err && err.message) || err) }; });
  };
  live.completeXiaomiOAuth = function (payload) {
    if (live.mode !== 'live') return Promise.resolve({ ok: false, message: '未连接家庭中枢' });
    return sendJSON('POST', '/api/v1/accounts/xiaomi/oauth/complete', payload || {}, 180000).then(function (r) {
      if (r.ok && r.body) {
        refreshAccounts();
        refreshAdapters().then(function () { refreshSnapshot(); });
        return { ok: true, result: r.body };
      }
      return { ok: false, message: apiMessage(r) };
    }).catch(function (err) { return { ok: false, message: String((err && err.message) || err) }; });
  };
  live.renewAccount = function (eco) {
    if (live.mode !== 'live') return Promise.resolve({ ok: false, message: '未连接家庭中枢' });
    return sendJSON('POST', '/api/v1/accounts/' + encodeURIComponent(eco) + '/renew', {}, 45000).then(function (r) {
      if (r.ok && r.body) { refreshAccounts(); return { ok: true, result: r.body }; }
      return { ok: false, message: apiMessage(r) };
    }).catch(function (err) { return { ok: false, message: String((err && err.message) || err) }; });
  };
  live.syncAccount = function (eco) {
    if (live.mode !== 'live') return Promise.resolve({ ok: false, message: '未连接家庭中枢' });
    return sendJSON('POST', '/api/v1/accounts/' + encodeURIComponent(eco) + '/sync', {}, 60000).then(function (r) {
      if (r.ok && r.body) { refreshAccounts(); return { ok: true, result: r.body }; }
      return { ok: false, message: apiMessage(r) };
    }).catch(function (err) { return { ok: false, message: String((err && err.message) || err) }; });
  };
  live.attachAccountDevice = function (eco, payload) {
    if (live.mode !== 'live') return Promise.resolve({ ok: false, message: '未连接家庭中枢' });
    return sendJSON('POST', '/api/v1/accounts/' + encodeURIComponent(eco) + '/attach', payload || {}, 45000).then(function (r) {
      if (r.ok && r.body) {
        refreshAccounts();
        refreshAdapters().then(function () { setTimeout(refreshSnapshot, 800); });
        return { ok: true, result: r.body };
      }
      return { ok: false, message: apiMessage(r) };
    }).catch(function (err) { return { ok: false, message: String((err && err.message) || err) }; });
  };
  /* ---------------- 摄像头（ONVIF / RTSP / GB28181） ---------------- */
  function refreshCameras() {
    if (live.auth && live.auth.can_admin === false) return Promise.resolve();
    return fetchJSON('/api/v1/cameras', {}, 6000).then(function (r) {
      if (r.ok && Array.isArray(r.body)) { live.cameras = r.body; live.camerasLoaded = true; live.camerasError = ''; }
      else { live.camerasError = apiMessage(r); }
      notify();
      return live.cameras;
    }).catch(function (err) {
      live.camerasError = String((err && err.message) || err);
      notify();
      return live.cameras;
    });
  }
  function cameraFail(err) { return { ok: false, message: String((err && err.message) || err) }; }
  live.refreshCameras = refreshCameras;
  live.addCamera = function (cfg) {
    return sendJSON('POST', '/api/v1/cameras', cfg, 30000).then(function (r) {
      if (!r.ok) return { ok: false, message: apiMessage(r) };
      return refreshCameras().then(function () { return { ok: true, camera: r.body }; });
    }).catch(cameraFail);
  };
  live.removeCamera = function (id) {
    return sendJSON('DELETE', '/api/v1/cameras/' + encodeURIComponent(id), null, 8000).then(function (r) {
      if (!r.ok) return { ok: false, message: apiMessage(r) };
      return refreshCameras().then(function () { return { ok: true }; });
    }).catch(cameraFail);
  };
  live.refreshCamera = function (id) {
    return sendJSON('POST', '/api/v1/cameras/' + encodeURIComponent(id) + '/refresh', null, 20000).then(function (r) {
      if (!r.ok) return { ok: false, message: apiMessage(r) };
      return refreshCameras().then(function () { return { ok: true, camera: r.body }; });
    }).catch(cameraFail);
  };
  live.discoverCameras = function (timeoutMs) {
    return fetchJSON('/api/v1/cameras/discover?timeout_ms=' + (timeoutMs || 2500), {}, (timeoutMs || 2500) + 3000).then(function (r) {
      if (r.ok && Array.isArray(r.body)) return { ok: true, list: r.body };
      return { ok: false, message: apiMessage(r), list: [] };
    }).catch(cameraFail);
  };
  live.gbInfo = function () {
    return fetchJSON('/api/v1/cameras/gb', {}, 4000).then(function (r) {
      return { ok: r.ok, info: r.ok ? r.body : null, message: r.ok ? '' : apiMessage(r) };
    }).catch(cameraFail);
  };
  live.cameraPtz = function (id, cmd) {
    return sendJSON('POST', '/api/v1/cameras/' + encodeURIComponent(id) + '/ptz', { cmd: cmd }, 6000).then(function (r) {
      return r.ok ? { ok: true } : { ok: false, message: apiMessage(r) };
    }).catch(cameraFail);
  };
  live.cameraPresets = function (id) {
    return fetchJSON('/api/v1/cameras/' + encodeURIComponent(id) + '/presets', {}, 8000).then(function (r) {
      if (r.ok && Array.isArray(r.body && r.body.presets)) return { ok: true, list: r.body.presets };
      return { ok: false, message: apiMessage(r), list: [] };
    }).catch(function (err) { return { ok: false, message: String((err && err.message) || err), list: [] }; });
  };
  live.cameraSavePreset = function (id, name) {
    return sendJSON('POST', '/api/v1/cameras/' + encodeURIComponent(id) + '/presets', { name: name }, 10000).then(function (r) {
      return r.ok ? { ok: true, preset: r.body } : { ok: false, message: apiMessage(r) };
    }).catch(cameraFail);
  };
  live.cameraGotoPreset = function (id, token) {
    return sendJSON('POST', '/api/v1/cameras/' + encodeURIComponent(id) + '/presets/' + encodeURIComponent(token) + '/goto', null, 10000).then(function (r) {
      return r.ok ? { ok: true } : { ok: false, message: apiMessage(r) };
    }).catch(cameraFail);
  };
  live.cameraDeletePreset = function (id, token) {
    return sendJSON('DELETE', '/api/v1/cameras/' + encodeURIComponent(id) + '/presets/' + encodeURIComponent(token), null, 10000).then(function (r) {
      return r.ok ? { ok: true } : { ok: false, message: apiMessage(r) };
    }).catch(cameraFail);
  };
  live.cameraSetRecording = function (id, on, channel) {
    var body = { on: !!on };
    if (channel) body.channel = channel;
    return sendJSON('POST', '/api/v1/cameras/' + encodeURIComponent(id) + '/recording', body, 10000).then(function (r) {
      if (!r.ok) return { ok: false, message: apiMessage(r) };
      return refreshCameras().then(function () { return { ok: true, camera: r.body }; });
    }).catch(cameraFail);
  };
  live.cameraSettings = function (id, patch) {
    return sendJSON('PATCH', '/api/v1/cameras/' + encodeURIComponent(id) + '/settings', patch || {}, 15000).then(function (r) {
      if (!r.ok) return { ok: false, message: apiMessage(r) };
      return refreshCameras().then(function () { return { ok: true, camera: r.body }; });
    }).catch(cameraFail);
  };
  live.cameraRecordings = function (id) {
    return fetchJSON('/api/v1/cameras/' + encodeURIComponent(id) + '/recordings', {}, 8000).then(function (r) {
      if (r.ok && Array.isArray(r.body && r.body.recordings)) return { ok: true, list: r.body.recordings };
      return { ok: false, message: apiMessage(r), list: [] };
    }).catch(function (err) { return { ok: false, message: String((err && err.message) || err), list: [] }; });
  };
  live.cameraRecordingUrl = function (id, segId) {
    return apiUrl('/api/v1/cameras/' + encodeURIComponent(id) + '/recordings/' + encodeURIComponent(segId) + '/file');
  };
  /* ---------------- 事件中心 / NVR ---------------- */
  function qs(params) {
    var parts = [];
    for (var k in params || {}) {
      var v = params[k];
      if (v === undefined || v === null || v === '') continue;
      parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(v));
    }
    return parts.length ? '?' + parts.join('&') : '';
  }
  live.cameraEvents = function (id, params) {
    var p = {};
    if (id) p.camera_id = id;
    for (var k in params || {}) if (params[k] !== undefined && params[k] !== null && params[k] !== '') p[k] = params[k];
    return fetchJSON('/api/v1/events' + qs(p), {}, 8000).then(function (r) {
      if (r.ok && Array.isArray(r.body && r.body.events)) return { ok: true, list: r.body.events };
      return { ok: false, message: apiMessage(r), list: [] };
    }).catch(function (err) { return { ok: false, message: String((err && err.message) || err), list: [] }; });
  };
  live.cameraEventThumbnailUrl = function (eventId) {
    return apiUrl('/api/v1/events/' + encodeURIComponent(eventId) + '/thumbnail');
  };
  live.nvrOverview = function () {
    return fetchJSON('/api/v1/nvr', {}, 8000).then(function (r) {
      if (r.ok && r.body) return { ok: true, data: r.body };
      return { ok: false, message: apiMessage(r), data: null };
    }).catch(function (err) { return { ok: false, message: String((err && err.message) || err), data: null }; });
  };
  live.nvrRecordings = function (params) {
    return fetchJSON('/api/v1/nvr/recordings' + qs(params), {}, 8000).then(function (r) {
      if (r.ok && Array.isArray(r.body && r.body.recordings)) return { ok: true, list: r.body.recordings, total: r.body.total };
      return { ok: false, message: apiMessage(r), list: [] };
    }).catch(function (err) { return { ok: false, message: String((err && err.message) || err), list: [] }; });
  };
  live.nvrCleanup = function () {
    return sendJSON('POST', '/api/v1/nvr/cleanup', {}, 15000).then(function (r) {
      return r.ok ? { ok: true, removed: r.body.removed || [], freed_bytes: r.body.freed_bytes || 0 } : { ok: false, message: apiMessage(r) };
    }).catch(cameraFail);
  };

  live.runScene = function (id) {
    if (live.mode !== 'live') return Promise.resolve(null);
    if (!canControl()) { denyControl(); return Promise.resolve(null); }
    return fetchJSON('/api/v1/app/scenes/' + encodeURIComponent(id) + '/run', { method: 'POST' }, 15000).then(function (r) {
      if (r.ok && r.body) { refreshSnapshot(); refreshApp(); return r.body; }
      toastError('执行失败', apiMessage(r)); return null;
    }).catch(function (err) { toastError('执行失败', String((err && err.message) || err)); return null; });
  };
  live.setSecurity = function (mode) {
    if (live.mode !== 'live') return Promise.resolve(null);
    if (!canControl()) { denyControl(); return Promise.resolve(null); }
    return sendJSON('PUT', '/api/v1/app/security', { mode: mode }).then(function (r) {
      if (r.ok && r.body) { applyAppState(r.body); return r.body; }
      toastError('切换失败', apiMessage(r)); refreshApp(); return null;
    }).catch(function (err) { toastError('切换失败', String((err && err.message) || err)); return null; });
  };
  live.toggleAutomation = function (id) {
    if (live.mode !== 'live') return Promise.resolve(null);
    var cur = QJ.store.automations.filter(function (a) { return a.id === id; })[0];
    if (!cur) return Promise.resolve(null);
    return sendJSON('PUT', '/api/v1/app/automations/' + encodeURIComponent(id) + '/enabled', { enabled: !cur.enabled }).then(function (r) {
      if (r.ok && r.body) {
        applyAppState(r.body);
        return QJ.store.automations.filter(function (a) { return a.id === id; })[0] || null;
      }
      toastError('操作失败', apiMessage(r)); refreshApp(); return null;
    }).catch(function (err) { toastError('操作失败', String((err && err.message) || err)); return null; });
  };
  live.markRead = function (id) {
    if (live.mode !== 'live') return Promise.resolve(null);
    if (!canControl()) { denyControl(); return Promise.resolve(null); }
    return sendJSON('POST', '/api/v1/app/messages/read', id ? { id: id } : {}).then(function (r) {
      if (r.ok && r.body) { applyAppState(r.body); return r.body; }
      toastError('操作失败', apiMessage(r)); return null;
    }).catch(function (err) { toastError('操作失败', String((err && err.message) || err)); return null; });
  };
  live.markAllRead = function () { return live.markRead(null); };
  live.refreshAuth = function () {
    if (live.mode !== 'live') return Promise.resolve(null);
    return fetchJSON('/api/v1/auth/me', {}, 5000).then(function (r) {
      if (r.ok && r.body) { live.auth = r.body; live.authLoaded = true; notify(); return r.body; }
      return live.auth;
    }).catch(function () { return live.auth; });
  };
  // 管理员设置普通飞牛成员的访问策略：denied | readonly | control
  live.setMemberPolicy = function (policy) {
    if (live.mode !== 'live') return Promise.resolve(false);
    return sendJSON('PUT', '/api/v1/access', { member_policy: policy }).then(function (r) {
      if (r.ok && r.body) {
        if (live.auth) live.auth.member_policy = r.body.member_policy;
        notify();
        return true;
      }
      toastError('保存失败', apiMessage(r)); return false;
    }).catch(function (err) { toastError('保存失败', String((err && err.message) || err)); return false; });
  };

  live.createFromTemplate = function (tpl) {
    if (live.mode !== 'live') return Promise.resolve(null);
    var build = tpl && LIVE_TPL[tpl.key];
    if (!build) { toastError('无法创建', '当前中枢暂不支持该模板'); return Promise.resolve(null); }
    var payload = build(tpl);
    if (!payload) { toastError('无法创建', '缺少可用的执行设备（需先接入在线设备）'); return Promise.resolve(null); }
    var id = 'auto-' + Date.now().toString(36) + Math.floor(Math.random() * 1000).toString(36);
    payload.id = id;
    return sendJSON('PUT', '/api/v1/app/automations/' + encodeURIComponent(id), payload).then(function (r) {
      if (r.ok && r.body) {
        applyAppState(r.body);
        return QJ.store.automations.filter(function (a) { return a.id === id; })[0] || null;
      }
      toastError('创建失败', apiMessage(r)); return null;
    }).catch(function (err) { toastError('创建失败', String((err && err.message) || err)); return null; });
  };

  /* ---------------- 命令下发 ---------------- */

  function desiredView(d) {
    switch (d.type) {
      case 'light': return { on: !!d.on, bri: clamp(Math.round(num(d.bri, 100)), 1, 100), ct: Math.round(num(d.ct, 4000)) };
      case 'switch': case 'plug': return { on: !!d.on, on2: !!d.on2, on3: !!d.on3 };
      case 'ac': return { on: !!d.on, mode: normMode(d.mode), target: num(d.target, 26), fan: normFan(d.fan), swing: !!d.swing };
      case 'water_heater': return { on: !!d.on, target: Math.round(num(d.target, 50)) };
      default: return {};
    }
  }

  function diffCommands(d) {
    var raw = live.raw[d.id] || {};
    var want = desiredView(d);
    var caps = d.caps || [];
    var has = function (c) { return caps.indexOf(c) >= 0; };
    var out = [];
    var eco = d.eco;
    if (d.type === 'light') {
      if (has('power') && raw.on !== want.on) out.push({ capability: 'power', value: want.on });
      if (has('brightness') && raw.bri !== want.bri) out.push({ capability: 'brightness', value: want.bri });
      if (has('color_temp') && raw.ct !== want.ct) out.push({ capability: 'color_temp', value: want.ct });
    } else if (d.type === 'switch' || d.type === 'plug') {
      if (has('power') && raw.on !== want.on) out.push({ capability: 'power', value: want.on });
      if (has('power2') && raw.on2 !== want.on2) out.push({ capability: 'power2', value: want.on2 });
      if (has('power3') && raw.on3 !== want.on3) out.push({ capability: 'power3', value: want.on3 });
    } else if (d.type === 'ac') {
      if (has('power') && raw.on !== want.on) out.push({ capability: 'power', value: want.on });
      if (has('mode') && raw.mode !== want.mode) out.push({ capability: 'mode', value: want.mode });
      if (has('target_temp')) {
        // 格力只接受整数；美居支持 0.5 步进
        var t = eco === 'gree' ? Math.round(want.target) : Math.round(want.target * 2) / 2;
        if (raw.target !== t) out.push({ capability: 'target_temp', value: t });
      }
      if (has('fan_speed') && raw.fan !== want.fan) out.push({ capability: 'fan_speed', value: eco === 'midea' ? ({ mid: 'medium' }[want.fan] || want.fan) : want.fan });
      if (has('swing') && raw.swing !== want.swing) out.push({ capability: 'swing', value: eco === 'midea' ? (want.swing ? 'vertical' : 'off') : want.swing });
    } else if (d.type === 'water_heater') {
      if (has('power') && raw.on !== want.on) out.push({ capability: 'power', value: want.on });
      if (has('target_temp')) {
        var wt = clamp(Math.round(want.target), 30, 75);
        if (raw.target !== wt) out.push({ capability: 'target_temp', value: wt });
      }
    }
    return out;
  }

  function reasonText(r) {
    var code = r && r.code;
    var map = { offline: '设备离线', not_connected: '适配器未连接', timeout: '设备响应超时', unsupported: '设备不支持该操作', invalid: '参数无效', adapter_error: '适配器返回错误', not_found: '设备不存在', network: '网络异常，未送达中枢', bad_request: '请求格式错误' };
    if (map[code]) return map[code];
    if (typeof code === 'string' && code) return code;
    return '中枢拒绝了该操作';
  }

  function sendCommand(id, cmd) {
    var payload = { capability: cmd.capability, value: cmd.value, msg_id: uid() };
    return fetchJSON('/api/v1/devices/' + encodeURIComponent(id) + '/commands', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
    }, 7000).then(function (r) {
      var body = r.body || {};
      return { ok: !!(r.ok && body.ok), code: body.code || body.message || (r.ok ? '' : 'http_' + r.status) };
    }).catch(function (err) {
      return { ok: false, code: 'network', detail: String((err && err.message) || err) };
    });
  }

  // 同一设备的命令串行执行；失败即停并回滚到后端权威状态
  function enqueue(id, cmds) {
    var prev = live.chains[id] || Promise.resolve();
    var next = prev.then(function () { return runBatch(id, cmds); }, function () { return runBatch(id, cmds); });
    live.chains[id] = next;
    return next;
  }

  function runBatch(id, cmds) {
    var i = 0;
    function step() {
      if (i >= cmds.length) return Promise.resolve();
      var c = cmds[i++];
      return sendCommand(id, c).then(function (r) {
        var pend = live.pending[id];
        if (pend) delete pend[c.capability];
        if (r.ok) return step();
        if (live.pending[id]) live.pending[id] = {};
        var d = QJ.getDevice(id);
        if (hooks.toast) hooks.toast('控制失败：' + esc(d ? d.name : id) + ' · ' + esc(reasonText(r)), true);
        scheduleResync();
      });
    }
    return step();
  }

  function canControl() { return !live.auth || live.auth.can_control !== false; }
  function denyControl() {
    if (hooks.toast) hooks.toast('当前账号为只读成员，无权控制设备', true);
  }

  // 由 data.js 的 save() 在每次本地变更后调用
  function onLocalSave() {
    if (live.mode !== 'live') return;
    if (!canControl()) { denyControl(); scheduleResync(); return; }
    QJ.store.devices.forEach(function (d) {
      if (!d || !d._live) return;
      // 拆分显示的虚拟通道：把这一路的开关状态映射成父设备的 power / power2 / power3 指令
      if (d._parent) {
        var parentId = d._parent;
        var g = d._channel === '2' ? { cap: 'power2', raw: 'on2' } : d._channel === '3' ? { cap: 'power3', raw: 'on3' } : { cap: 'power', raw: 'on' };
        var pRaw = live.raw[parentId] || (live.raw[parentId] = {});
        if (pRaw[g.raw] === !!d.on) return;
        pRaw[g.raw] = !!d.on;
        var pPend = live.pending[parentId] || (live.pending[parentId] = {});
        pPend[g.cap] = true;
        enqueue(parentId, [{ capability: g.cap, value: !!d.on }]);
        return;
      }
      var cmds = diffCommands(d);
      if (!cmds.length) return;
      var pend = live.pending[d.id] || (live.pending[d.id] = {});
      var raw = live.raw[d.id] || (live.raw[d.id] = {});
      cmds.forEach(function (c) {
        pend[c.capability] = true;
        // 乐观更新「上次已知后端状态」，避免重复下发同一差异
        if (c.capability === 'power') raw.on = c.value;
        else if (c.capability === 'power2') raw.on2 = c.value;
        else if (c.capability === 'power3') raw.on3 = c.value;
        else if (c.capability === 'brightness') raw.bri = c.value;
        else if (c.capability === 'color_temp') raw.ct = c.value;
        else if (c.capability === 'target_temp') raw.target = c.value;
        else if (c.capability === 'mode') raw.mode = c.value;
        else if (c.capability === 'fan_speed') raw.fan = d.fan;
        else if (c.capability === 'swing') raw.swing = !!d.swing;
      });
      enqueue(d.id, cmds);
    });
  }

  /* ---------------- WebSocket 推送 ---------------- */

  var CAP_OF_FIELD = { on: 'power', on2: 'power2', on3: 'power3', bri: 'brightness', ct: 'color_temp', target: 'target_temp', mode: 'mode', fan: 'fan_speed', swing: 'swing' };

  function propToField(type, k) {
    switch (type) {
      case 'light': return ({ on: 'on', bri: 'bri', ct: 'ct' })[k] || null;
      case 'switch': case 'plug': return ({ on: 'on', on2: 'on2', on3: 'on3', power_w: 'power' })[k] || null;
      case 'ac':
        return ({ on: 'on', mode: 'mode', target: 'target', fan: 'fan', swing: 'swing', indoor: 'indoor', outdoor: 'outdoor', power_w: 'powerW' })[k] || null;
      case 'water_heater':
        return ({ on: 'on', target: 'target', water_temp: 'water_temp', heating: 'heating', remain_min: 'remain_min', power_w: 'power_w' })[k] || null;
      default: return null;
    }
  }

  function assignField(d, field, nv) {
    switch (field) {
      case 'on': d.on = nv.on; break;
      case 'on2': d.on2 = nv.on2; break;
      case 'on3': d.on3 = nv.on3; break;
      case 'bri': d.bri = nv.bri; break;
      case 'ct': d.ct = nv.ct; break;
      case 'mode': d.mode = nv.mode; break;
      case 'target': d.target = nv.target; break;
      case 'fan': d.fan = nv.fan; break;
      case 'swing': d.swing = nv.swing; break;
      case 'indoor': d.indoor = nv.indoor; break;
      case 'outdoor': d.outdoor = nv.outdoor; break;
      case 'powerW': d.powerW = nv.powerW; break;
      case 'power': d.power = nv.power; break;
      case 'water_temp': d.water_temp = nv.water_temp; break;
      case 'heating': d.heating = nv.heating; break;
      case 'remain_min': d.remain_min = nv.remain_min; break;
      case 'power_w': d.power_w = nv.power_w; break;
    }
  }

  function onPatch(msg) {
    var p = msg.patch || msg;
    var id = p.device_id || msg.device_id;
    var d = QJ.getDevice(id);
    if (!d) return;
    var changed = p.properties || msg.properties || {};
    var props = live.props[id] || (live.props[id] = {});
    Object.keys(changed).forEach(function (k) { props[k] = changed[k]; });
    var nv = viewOf(d.type, props);
    live.raw[id] = nv;
    var pend = live.pending[id] || {};
    if (d.type === 'sensor') {
      if ('open' in changed) d.state = props.open ? 'open' : 'closed';
      if ('battery' in changed) d.battery = props.battery;
    } else {
      Object.keys(changed).forEach(function (k) {
        var field = propToField(d.type, k);
        if (!field) return;
        var cap = CAP_OF_FIELD[field];
        if (cap && pend[cap]) return; // 命令在途：保留本地乐观值
        assignField(d, field, nv);
      });
    }
    if (p.ts || msg.ts) d.updated_at = p.ts || msg.ts;
    notify();
  }

  function handleFrame(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.seq != null && msg.type !== 'snapshot') live.seq = Math.max(live.seq, msg.seq);
    switch (msg.type) {
      case 'snapshot': applySnapshot(msg.snapshot || msg.data); scheduleAppRefresh(); break;
      case 'resync': refreshSnapshot(); scheduleAppRefresh(); break;
      case 'state_changed': onPatch(msg); scheduleAppRefresh(); break;
      case 'app_changed': scheduleAppRefresh(); break;
      case 'homes_changed':
        if (live.refreshHomes) live.refreshHomes();
        refreshSnapshot();
        scheduleAppRefresh();
        break;
      case 'online_changed': {
        var id = msg.device_id || (msg.patch && msg.patch.device_id);
        var on = msg.online != null ? msg.online : (msg.patch && msg.patch.online);
        var baseId = String(id || '').split('~')[0];
        var d = QJ.getDevice(id) || QJ.getDevice(baseId);
        if (d) { d.offline = !on; if (msg.ts) d.updated_at = msg.ts; notify(); }
        (live.realDevices || []).forEach(function (x) {
          if (x.id === id || x.id === baseId) { x.offline = !on; if (msg.ts) x.updated_at = msg.ts; }
        });
        if (String(id || '').indexOf('~') >= 0) { rebuildDisplay(); notify(); }
        scheduleAppRefresh();
        break;
      }
      case 'device_upserted': {
        var dev = msg.device || (msg.patch && msg.patch.device);
        if (dev && dev.id) {
          live.props[dev.id] = dev.properties || {};
          live.raw[dev.id] = viewOf(dev.type, dev.properties || {});
          // 同步原始设备列表并按真实房间重建房间；否则首帧快照为空时后续增量设备会落到不存在的房间。
          var ri = live.rawDevices.findIndex(function (x) { return x.id === dev.id; });
          if (ri >= 0) live.rawDevices[ri] = dev; else live.rawDevices.push(dev);
          syncLiveRooms(live.rawDevices);
          if (!live.realDevices) live.realDevices = [];
          var ex = live.realDevices.find(function (x) { return x.id === dev.id; });
          if (ex) { var fresh = mapBackend(dev); Object.keys(fresh).forEach(function (k) { ex[k] = fresh[k]; }); }
          else { live.realDevices.push(mapBackend(dev)); }
          rebuildDisplay();
          notify();
        }
        break;
      }
      case 'device_removed': {
        var rid = msg.device_id || (msg.patch && msg.patch.device_id);
        live.rawDevices = (live.rawDevices || []).filter(function (x) { return x.id !== rid; });
        live.realDevices = (live.realDevices || []).filter(function (x) { return x.id !== rid; });
        syncLiveRooms(live.rawDevices);
        rebuildDisplay();
        delete live.props[rid]; delete live.raw[rid]; delete live.pending[rid];
        notify();
        break;
      }
      default: break; // command_ack / pong 等无需处理
    }
  }

  function scheduleReconnect() {
    if (live.mode !== 'live') return;
    if (reconnectTimer) return;
    var delay = Math.min(8000, 500 * Math.pow(2, reconnectAttempts++));
    reconnectTimer = setTimeout(function () { reconnectTimer = null; connectWS(); }, delay);
  }

  var pollTimer = null;
  /* 远程模式：relay 暂不转发 WebSocket，用 REST 轮询补拉快照与应用状态（远程访问设置页不打扰用户输入）。 */
  function startRestPolling() {
    if (pollTimer) return;
    pollTimer = setInterval(function () {
      if (live.mode !== 'live' || document.hidden) return;
      if ((location.hash || '').indexOf('#/remote') === 0) return;
      refreshSnapshot();
      refreshApp();
    }, 3000);
  }

  function connectWS() {
    if (live.mode !== 'live' || !window.WebSocket) return;
    if (REMOTE_MODE) {
      live.remoteMode = true;
      live.wsState = 'polling';
      notify();
      startRestPolling();
      return;
    }
    try { if (live.ws && live.ws.readyState <= 1) live.ws.close(); } catch (e) { /* noop */ }
    var proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    var ws;
    try { ws = new WebSocket(proto + '//' + location.host + apiUrl('/api/v1/ws')); } catch (e) { live.wsState = 'closed'; scheduleReconnect(); return; }
    live.ws = ws;
    live.wsState = 'connecting';
    ws.onopen = function () {
      if (live.ws !== ws) return;
      live.wsState = 'open'; reconnectAttempts = 0; notify();
      // 断线期间可能错过事件：重连后补拉一次家庭与应用状态
      if (live.refreshHomes) live.refreshHomes();
      refreshSnapshot();
      refreshApp();
    };
    ws.onmessage = function (e) {
      if (live.ws !== ws) return;
      var msg = null;
      try { msg = JSON.parse(e.data); } catch (err) { return; }
      try { handleFrame(msg); } catch (err) { if (window.console) console.error('[bridge] frame', err); }
    };
    ws.onerror = function () { if (live.ws === ws) { try { ws.close(); } catch (e) { /* noop */ } } };
    ws.onclose = function () {
      if (live.ws !== ws) return;
      live.ws = null; live.wsState = 'closed'; notify();
      scheduleReconnect();
    };
  }

  /* ---------------- 启动：探测后端 ---------------- */

  function enterLive(health) {
    if (live.mode === 'live') return;
    live.mode = 'live';
    live.version = health && health.version || live.version;
    live.simulated = !!(health && health.simulated);
    live.lastError = '';
    if (retryTimer) { clearInterval(retryTimer); retryTimer = null; }
    // 先确认当前账号与权限（飞牛网关模式由 X-Trim-* 身份头决定），再拉业务数据
    fetchJSON('/api/v1/auth/me', {}, 5000).then(function (a) {
      if (a.ok && a.body) { live.auth = a.body; live.authLoaded = true; }
      if (live.auth && live.auth.can_view === false) {
        // 账号被管理员设为「禁止访问」：停在无权限页，不请求任何业务数据
        notify();
        return null;
      }
      return fetchJSON('/api/v1/snapshot', {}, 5000).then(function (r) {
        if (!r.ok || !r.body) throw new Error('snapshot ' + r.status);
        applySnapshot(r.body);
        return (live.refreshHomes ? live.refreshHomes() : Promise.resolve(null)).then(function () {
          return fetchJSON('/api/v1/adapters', {}, 4000).then(function (a) {
          if (a.ok && Array.isArray(a.body)) applyAdapters(a.body);
        }).catch(function () { /* 只读成员无权读适配器时忽略 */ });
        });
      }).then(function () {
        if (live.auth && live.auth.can_admin === false) return;
        return fetchJSON('/api/v1/accounts', {}, 4000).then(function (a) {
          if (a.ok && Array.isArray(a.body)) { live.accounts = a.body; live.accountsLoaded = true; applyChannelNames(); }
        }).catch(function () { /* 只读成员无权读账号时忽略 */ });
      }).then(function () {
        return fetchJSON('/api/v1/app', {}, 5000).then(function (r) {
          if (r.ok && r.body) applyAppState(r.body);
        }).catch(function () { /* 应用状态稍后由 WS 事件触发重取 */ });
      }).then(function () {
        return refreshCameras();
      }).then(function () {
        connectWS();
      });
    }).catch(function (err) {
      // 健康检查通过但快照失败：视为未连接，继续重试
      live.mode = 'offline'; live.lastError = String((err && err.message) || err);
      scheduleHealthRetry(); notify();
    });
  }

  function enterOffline(err) {
    if (live.mode === 'live') return;
    live.mode = 'offline';
    live.lastError = err ? String((err && err.message) || err) : '';
    scheduleHealthRetry();
    notify();
  }

  function scheduleHealthRetry() {
    if (retryTimer) return;
    retryTimer = setInterval(function () {
      if (live.mode !== 'offline') { clearInterval(retryTimer); retryTimer = null; return; }
      probe();
    }, 10000);
  }

  function probe() {
    // file:// 直接打开时没有同源后端：提示先启动家庭中枢，不提供本地演示数据。
    if (location.protocol === 'file:') { if (live.mode === 'connecting') enterOffline(new Error('file:// 无法访问中枢')); return; }
    if (!window.fetch) { enterOffline(new Error('浏览器不支持 fetch')); return; }
    fetchJSON('/api/v1/health', {}, 2500).then(function (r) {
      if (r.ok && r.body && r.body.status === 'ok') enterLive(r.body);
      else if (live.mode === 'connecting') enterOffline(new Error('health ' + r.status));
    }).catch(function (err) {
      if (live.mode === 'connecting') enterOffline(err);
    });
  }

  /* ---------------- 对外接口 ---------------- */

  /* ---------------- 自研设备（ESP32 / ESP8266）与能源模块 ---------------- */

  function apiFail(err) { return { ok: false, message: String((err && err.message) || err) }; }

  live.diyList = function () {
    return fetchJSON('/api/v1/diy/devices', {}, 8000).then(function (r) {
      if (r.ok && Array.isArray(r.body)) return { ok: true, list: r.body };
      return { ok: false, message: apiMessage(r), list: [] };
    }).catch(function (err) { var f = apiFail(err); f.list = []; return f; });
  };
  live.diyPair = function (cfg) {
    return sendJSON('POST', '/api/v1/diy/devices', cfg, 15000).then(function (r) {
      return r.ok ? { ok: true, device: r.body } : { ok: false, message: apiMessage(r) };
    }).catch(apiFail);
  };
  live.diyRemove = function (id) {
    return fetchJSON('/api/v1/diy/devices/' + encodeURIComponent(id), { method: 'DELETE' }, 8000).then(function (r) {
      return r.ok ? { ok: true } : { ok: false, message: apiMessage(r) };
    }).catch(apiFail);
  };
  live.diyTest = function (id) {
    return fetchJSON('/api/v1/diy/devices/' + encodeURIComponent(id) + '/test', { method: 'POST' }, 15000).then(function (r) {
      return r.ok ? { ok: true, device: r.body } : { ok: false, message: apiMessage(r) };
    }).catch(apiFail);
  };
  live.energySummary = function () {
    return fetchJSON('/api/v1/energy', {}, 8000).then(function (r) {
      if (r.ok && r.body && typeof r.body.has_data === 'boolean') return { ok: true, summary: r.body };
      return { ok: false, message: apiMessage(r) };
    }).catch(apiFail);
  };
  live.energyImport = function (text) {
    return fetchJSON('/api/v1/energy/readings', {
      method: 'POST', headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: String(text == null ? '' : text)
    }, 20000).then(function (r) {
      return r.ok ? { ok: true, result: r.body } : { ok: false, message: apiMessage(r) };
    }).catch(apiFail);
  };
  live.energyClear = function () {
    return fetchJSON('/api/v1/energy', { method: 'DELETE' }, 8000).then(function (r) {
      return r.ok ? { ok: true } : { ok: false, message: apiMessage(r) };
    }).catch(apiFail);
  };
  /* ---------------- 多家庭 ---------------- */
  function applyHomesState(body) {
    if (!body || !Array.isArray(body.homes) || !body.homes.length) return null;
    live.homes = { loaded: true, currentId: body.current_home_id, homes: body.homes };
    live.homeId = body.current_home_id;
    var cur = body.homes.filter(function (h) { return h.id === body.current_home_id; })[0];
    if (cur) live.homeName = cur.name;
    return body;
  }
  live.refreshHomes = function () {
    if (live.mode !== 'live') return Promise.resolve(null);
    return fetchJSON('/api/v1/homes', {}, 5000).then(function (r) {
      if (!r.ok || !r.body) return null;
      var body = applyHomesState(r.body);
      if (body) notify();
      return body;
    }).catch(function () { return null; });
  };
  live.refreshAccounts = function () {
    if (live.mode !== 'live') return Promise.resolve();
    if (live.auth && live.auth.can_admin === false) return Promise.resolve();
    return fetchJSON('/api/v1/accounts', {}, 4000).then(function (a) {
      if (a.ok && Array.isArray(a.body)) { live.accounts = a.body; live.accountsLoaded = true; applyChannelNames(); }
    }).catch(function () { /* 只读成员无权读账号时忽略 */ });
  };
  live.homesApi = function (method, path, body) {
    if (live.mode !== 'live') return Promise.resolve({ ok: false, message: '未连接家庭中枢' });
    return sendJSON(method, '/api/v1' + path, body, 8000).then(function (r) {
      if (r.ok && r.body) return { ok: true, data: r.body };
      return { ok: false, message: apiMessage(r) };
    }).catch(apiFail);
  };
  // 家庭切换 / 删除 / 设备移动后：刷新家庭、快照、应用状态与账号
  live.refreshAll = function () {
    return live.refreshHomes().then(function () {
      return refreshSnapshot();
    }).then(function () {
      return refreshApp();
    }).then(function () {
      return live.refreshAccounts();
    }).then(function () { notify(); });
  };
  live.applyHomesState = applyHomesState;
  /* ---------------- 远程访问（自托管反向中继） ---------------- */
  live.remoteAccessGet = function () {
    return fetchJSON('/api/v1/remote-access', {}, 8000).then(function (r) {
      if (r.ok && r.body && typeof r.body.enabled === 'boolean') return { ok: true, view: r.body };
      return { ok: false, message: apiMessage(r) };
    }).catch(apiFail);
  };
  live.remoteAccessPut = function (patch) {
    return sendJSON('PUT', '/api/v1/remote-access', patch || {}, 12000).then(function (r) {
      if (r.ok && r.body && typeof r.body.enabled === 'boolean') return { ok: true, view: r.body };
      return { ok: false, message: apiMessage(r) };
    }).catch(apiFail);
  };

  // 供扩展模块（platform-live.js / cameras-live.js）主动触发整页重绘与提示
  live.repaint = notify;
  live.toast = function (msg, warn) { if (hooks.toast) hooks.toast(msg, !!warn); };

  live.attach = function (h) {
    hooks.paint = h && h.paint || null;
    hooks.toast = h && h.toast || null;
    if (live.mode !== 'connecting') notify();
  };
  live.onLocalSave = onLocalSave;
  live.refresh = refreshSnapshot;
  live.status = function () {
    var n = QJ.store.devices.length;
    if (live.mode === 'live') {
      var open = live.wsState === 'open';
      var polling = live.wsState === 'polling';
      if (live.simulated) {
        return {
          mode: 'live', simulated: true, dot: '#F2C572',
          label: open ? '模拟中枢已连接' : (polling ? '模拟中枢已连接（远程轮询）' : '模拟中枢重连中…'),
          detail: (open ? '模拟设备 · ' : (polling ? '远程轮询 · ' : '推送断开 · ')) + n + ' 台 · 非真机',
          hub: '模拟中枢 · 非真机',
          hubSub: '模拟设备 ' + n + ' 台 · 仅用于联调演示'
        };
      }
      return {
        mode: 'live', simulated: false, dot: '#7FE0A8',
        label: open ? '家庭中枢已连接' : (polling ? '家庭中枢已连接（远程中继）' : '家庭中枢重连中…'),
        detail: open ? '实时同步 · ' + n + ' 台设备' : (polling ? '远程模式 · 实时推送降级为轮询 · ' + n + ' 台' : '推送断开 · 正在重连'),
        hub: (live.homeName || '我的家') + ' · 中枢在线',
        hubSub: '固件 v' + (live.version || '—') + ' · ' + n + ' 台设备' + (polling ? ' · 经 relay' : '')
      };
    }
    if (live.mode === 'offline') {
      return {
        mode: 'offline', dot: '#C9403F',
        label: '未连接家庭中枢',
        detail: '请先启动 dwelld 并通过 http://localhost:8787/ 打开本页面',
        hub: '家庭中枢未连接',
        hubSub: '未连接 · 每 10 秒重试'
      };
    }
    return { mode: 'connecting', dot: '#F2C572', label: '正在连接家庭中枢…', detail: '探测本机中枢服务', hub: '正在连接中枢…', hubSub: '请稍候' };
  };

  QJ.live = live;
  // 供自测（tools/verify-room-merge.mjs）与排查使用的只读辅助入口
  live.normalizeRoomName = normalizeRoomName;
  live.roomNameKey = roomNameKey;
  live.syncLiveRooms = syncLiveRooms;
  live.mapBackend = mapBackend;
  QJ.apiUrl = apiUrl;
  QJ.appBase = APP_BASE;
  probe();
})();
