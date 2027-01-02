//! 自研设备适配器：HTTP 轮询状态、upsert 设备影子、下发命令。
//!
//! - 每台已配对设备保存 `(config, token)`；token 只在这里用于 `Authorization: Bearer`。
//! - [`DiyAdapter::run`] 周期性轮询每台设备的 `/api/v1/info`（首次/元数据缺失时）与
//!   `/api/v1/state`，把元数据与属性变化以 [`AdapterEvent`] 推给 Hub。
//! - [`DiyAdapter::command`] 把中枢能力键（`power` / `brightness` / …）原样 POST 到
//!   `/api/v1/cmd`，并解析 ack 的 `ok/code/message`。
//! - 配对前用 [`DiyAdapter::probe`] 探测 `GET /api/v1/info`（带 token），失败不会保存任何配置。

use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use dwell_core::adapter::{Adapter, AdapterHealth, AdapterResult};
use dwell_core::model::{
    AdapterEvent, Device, DeviceCommand, DeviceType, Eco, PropertyPatch,
};
use serde_json::{Map, Value};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::config::{
    normalize_host, normalize_token, validate_port, DiyDeviceConfig, DiyDeviceView,
};
use crate::error::DiyError;
use crate::protocol::{
    ack_error, derive_capabilities, device_type_str, model_id, native_id, parse_ack,
    parse_device_type, parse_meta, parse_state, AckMsg, CmdMsg, DeviceMeta, StateMsg,
    PATH_CMD, PATH_INFO, PATH_STATE, PROTO_HTTP, SCHEMA_VERSION,
};

/// 默认轮询间隔。
pub const DEFAULT_POLL_INTERVAL: Duration = Duration::from_secs(5);
/// 默认单次请求超时。
pub const DEFAULT_REQUEST_TIMEOUT: Duration = Duration::from_secs(4);

/// 当前 Unix 毫秒。
pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 单台设备的运行时状态（不持久化）。
#[derive(Debug, Clone, Default)]
pub struct DiyRuntime {
    /// 最近一次拿到的设备元数据。
    pub meta: Option<DeviceMeta>,
    /// 最近一次成功轮询的属性快照。
    pub last_props: Option<Map<String, Value>>,
    /// 最近一次轮询是否在线。
    pub online: bool,
    /// 最近一次成功轮询时间（Unix 毫秒）。
    pub last_seen_at: Option<i64>,
    /// 最近一次失败原因；成功后清空。
    pub last_error: Option<DiyError>,
    /// 最近一次向 Hub 推送过的在线状态（用于去重）。
    pub last_online_emitted: Option<bool>,
    /// 成功轮询次数。
    pub poll_count: u64,
    /// 连续失败次数。
    pub fail_count: u64,
}

/// 一台已配对设备的完整条目。
#[derive(Debug, Clone)]
pub struct DiyEntry {
    /// 持久化配置。
    pub cfg: DiyDeviceConfig,
    /// 配对 token（明文只存在于本进程与 store secrets）。
    pub token: String,
    /// 运行时状态。
    pub runtime: DiyRuntime,
}

struct DiyState {
    entries: Vec<DiyEntry>,
    /// `run` 启动后持有的事件发送端，供命令/测试触发的即时轮询复用。
    events: Option<mpsc::Sender<AdapterEvent>>,
}

/// ESP32 / ESP8266 自研设备适配器（`Eco::Esp32`）。
pub struct DiyAdapter {
    poll_interval: Duration,
    request_timeout: Duration,
    client: reqwest::Client,
    state: Mutex<DiyState>,
}

impl std::fmt::Debug for DiyAdapter {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DiyAdapter")
            .field("poll_interval", &self.poll_interval)
            .field("request_timeout", &self.request_timeout)
            .field("devices", &self.device_ids())
            .finish()
    }
}

impl Default for DiyAdapter {
    fn default() -> Self {
        Self::new()
    }
}

impl DiyAdapter {
    /// 默认时序（轮询 5s，请求超时 4s）。
    pub fn new() -> Self {
        Self::with_timings(DEFAULT_POLL_INTERVAL, DEFAULT_REQUEST_TIMEOUT)
    }

    /// 自定义轮询间隔与请求超时（测试用短间隔）。
    pub fn with_timings(poll_interval: Duration, request_timeout: Duration) -> Self {
        let request_timeout = request_timeout.max(Duration::from_millis(20));
        let client = reqwest::Client::builder()
            .timeout(request_timeout)
            .connect_timeout(request_timeout.min(Duration::from_secs(3)))
            .user_agent("dwell-diy/1")
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            poll_interval: poll_interval.max(Duration::from_millis(20)),
            request_timeout,
            client,
            state: Mutex::new(DiyState {
                entries: Vec::new(),
                events: None,
            }),
        }
    }

    /// 当前请求超时。
    pub fn request_timeout(&self) -> Duration {
        self.request_timeout
    }

    fn lock(&self) -> MutexGuard<'_, DiyState> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// 新增或替换一台设备配置。endpoint 或 token 变化时重置运行时状态。
    pub fn set_device(&self, cfg: DiyDeviceConfig, token: String) {
        let mut st = self.lock();
        if let Some(entry) = st.entries.iter_mut().find(|e| e.cfg.device_id == cfg.device_id) {
            let changed = entry.cfg.host != cfg.host || entry.cfg.port != cfg.port || entry.token != token;
            entry.cfg = cfg;
            entry.token = token;
            if changed {
                entry.runtime = DiyRuntime::default();
            }
        } else {
            st.entries.push(DiyEntry {
                cfg,
                token,
                runtime: DiyRuntime::default(),
            });
        }
    }

    /// 删除一台设备；返回是否存在。
    pub fn remove_device(&self, device_id: &str) -> bool {
        let mut st = self.lock();
        let before = st.entries.len();
        st.entries.retain(|e| e.cfg.device_id != device_id);
        st.entries.len() != before
    }

    /// 是否已配对某台设备。
    pub fn contains(&self, device_id: &str) -> bool {
        self.lock().entries.iter().any(|e| e.cfg.device_id == device_id)
    }

    /// 已配对设备原生 ID 列表。
    pub fn device_ids(&self) -> Vec<String> {
        self.lock().entries.iter().map(|e| e.cfg.device_id.clone()).collect()
    }

    /// 已配对数量。
    pub fn len(&self) -> usize {
        self.lock().entries.len()
    }

    /// 是否没有配对任何设备。
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// 持久化配置快照（供 Hub 写入 settings `diy.devices`）。
    pub fn configs(&self) -> Vec<DiyDeviceConfig> {
        self.lock().entries.iter().map(|e| e.cfg.clone()).collect()
    }

    fn entry_snapshot(&self, device_id: &str) -> Option<(DiyDeviceConfig, String, DiyRuntime)> {
        self.lock()
            .entries
            .iter()
            .find(|e| e.cfg.device_id == device_id)
            .map(|e| (e.cfg.clone(), e.token.clone(), e.runtime.clone()))
    }

    /// 单台设备的对外视图。
    pub fn view(&self, device_id: &str) -> Option<DiyDeviceView> {
        let st = self.lock();
        st.entries
            .iter()
            .find(|e| e.cfg.device_id == device_id)
            .map(view_from_entry)
    }

    /// 全部已配对设备的对外视图（按配对时间、ID 排序）。
    pub fn views(&self) -> Vec<DiyDeviceView> {
        let st = self.lock();
        let mut out: Vec<DiyDeviceView> = st.entries.iter().map(view_from_entry).collect();
        out.sort_by(|a, b| a.added_at.cmp(&b.added_at).then_with(|| a.device_id.cmp(&b.device_id)));
        out
    }

    /// 基于运行时状态构造影子设备（元数据尚未取到时返回 None）。
    pub fn current_device(&self, device_id: &str) -> Option<Device> {
        let st = self.lock();
        let entry = st.entries.iter().find(|e| e.cfg.device_id == device_id)?;
        let meta = entry.runtime.meta.as_ref()?;
        let props = entry.runtime.last_props.clone().unwrap_or_default();
        let ts = entry.runtime.last_seen_at.unwrap_or_else(now_ms);
        Some(build_device(&entry.cfg, meta, props, entry.runtime.online, ts))
    }

    /// 适配器健康状态（仅在有配对设备时有意义，由 Hub 决定是否展示）。
    pub fn health(&self) -> AdapterHealth {
        let st = self.lock();
        let total = st.entries.len();
        let online = st.entries.iter().filter(|e| e.runtime.online).count();
        let last_seen = st
            .entries
            .iter()
            .filter_map(|e| e.runtime.last_seen_at)
            .max()
            .unwrap_or(0);
        let mut h = AdapterHealth::new(Eco::Esp32, online > 0);
        h.detail = Some(if total == 0 {
            "尚未配对自研设备".to_string()
        } else {
            format!("已配对 {total} 台，在线 {online} 台")
        });
        h.last_seen_at = last_seen;
        h
    }

    /// 探测一台尚未配对的设备：`GET /api/v1/info` 并校验元数据。
    pub async fn probe(host: &str, port: u16, token: &str) -> Result<DeviceMeta, DiyError> {
        let client = reqwest::Client::builder()
            .timeout(DEFAULT_REQUEST_TIMEOUT)
            .connect_timeout(Duration::from_secs(3))
            .user_agent("dwell-diy/1")
            .build()
            .map_err(|e| DiyError::Internal(format!("初始化 HTTP 客户端失败：{e}")))?;
        Self::probe_with(&client, host, port, token).await
    }

    /// 用指定 client 探测（测试可注入）。
    pub async fn probe_with(
        client: &reqwest::Client,
        host: &str,
        port: u16,
        token: &str,
    ) -> Result<DeviceMeta, DiyError> {
        let host = normalize_host(host)?;
        validate_port(port)?;
        let token = normalize_token(token)?;
        let url = format!("{}{}", base_url(&host, port), PATH_INFO);
        let text = get_text(client, &url, &token, "GET /api/v1/info").await?;
        parse_meta(&text)
    }

    async fn fetch_info(&self, cfg: &DiyDeviceConfig, token: &str) -> Result<DeviceMeta, DiyError> {
        let url = format!("{}{}", base_url(&cfg.host, cfg.port), PATH_INFO);
        let text = get_text(&self.client, &url, token, "GET /api/v1/info").await?;
        let meta = parse_meta(&text)?;
        if meta.device_id != cfg.device_id {
            return Err(DiyError::Protocol(format!(
                "设备自报 device_id「{}」与配对记录「{}」不一致（设备可能已更换固件或 IP 被其它设备占用）",
                meta.device_id, cfg.device_id
            )));
        }
        Ok(meta)
    }

    async fn fetch_state(&self, cfg: &DiyDeviceConfig, token: &str) -> Result<StateMsg, DiyError> {
        let url = format!("{}{}", base_url(&cfg.host, cfg.port), PATH_STATE);
        let text = get_text(&self.client, &url, token, "GET /api/v1/state").await?;
        parse_state(&text)
    }

    /// 立即轮询一台设备并返回最新视图（结果无论成功失败都写入运行时状态）。
    pub async fn poll_now(&self, device_id: &str) -> Option<DiyDeviceView> {
        let _ = self.poll_one(device_id, None).await;
        self.view(device_id)
    }

    /// 测试连接：立即轮询一次，成功返回视图，失败返回具体原因。
    pub async fn test_device(&self, device_id: &str) -> Result<DiyDeviceView, DiyError> {
        if !self.contains(device_id) {
            return Err(DiyError::NotFound(device_id.to_string()));
        }
        self.poll_one(device_id, None).await?;
        self.view(device_id)
            .ok_or_else(|| DiyError::NotFound(device_id.to_string()))
    }

    async fn poll_one(
        &self,
        device_id: &str,
        events: Option<&mpsc::Sender<AdapterEvent>>,
    ) -> Result<(), DiyError> {
        let Some((cfg, token, runtime)) = self.entry_snapshot(device_id) else {
            return Err(DiyError::NotFound(device_id.to_string()));
        };
        let result = self.poll_inner(&cfg, &token, runtime, events).await;
        if let Err(e) = &result {
            let (need_online, tx) = {
                let mut st = self.lock();
                let stored_tx = st.events.clone();
                let mut need = false;
                if let Some(entry) = st.entries.iter_mut().find(|x| x.cfg.device_id == device_id) {
                    entry.runtime.online = false;
                    entry.runtime.fail_count += 1;
                    entry.runtime.last_error = Some(e.clone());
                    if entry.runtime.last_online_emitted != Some(false) {
                        entry.runtime.last_online_emitted = Some(false);
                        need = true;
                    }
                }
                (need, events.cloned().or(stored_tx))
            };
            if need_online {
                if let Some(tx) = tx {
                    let _ = tx
                        .send(AdapterEvent::Online {
                            device_id: model_id(device_id),
                            online: false,
                            ts: now_ms(),
                        })
                        .await;
                }
            }
        }
        result
    }

    async fn poll_inner(
        &self,
        cfg: &DiyDeviceConfig,
        token: &str,
        runtime: DiyRuntime,
        events: Option<&mpsc::Sender<AdapterEvent>>,
    ) -> Result<(), DiyError> {
        let meta = match runtime.meta.clone() {
            Some(m) => m,
            None => self.fetch_info(cfg, token).await?,
        };
        let state = self.fetch_state(cfg, token).await?;
        let now = now_ms();
        let ts = if state.ts > 0 { state.ts } else { now };
        let online = state.online;
        let props = state.props;
        let meta_changed = runtime.meta.as_ref() != Some(&meta);
        let device = build_device(cfg, &meta, props.clone(), online, ts);

        let mut to_emit: Vec<AdapterEvent> = Vec::new();
        if meta_changed {
            to_emit.push(AdapterEvent::DeviceUpsert {
                device: device.clone(),
            });
        }
        if runtime.last_online_emitted != Some(online) {
            to_emit.push(AdapterEvent::Online {
                device_id: device.id.clone(),
                online,
                ts,
            });
        }
        let patch_props: Map<String, Value> = match &runtime.last_props {
            None => props.clone(),
            Some(old) => diff_props(old, &props),
        };
        if !patch_props.is_empty() {
            let mut patch = PropertyPatch::new(device.id.clone(), ts);
            patch.properties = patch_props;
            patch.source = Some(PROTO_HTTP.to_string());
            to_emit.push(AdapterEvent::State(patch));
        }

        let tx = {
            let mut st = self.lock();
            let stored_tx = st.events.clone();
            if let Some(entry) = st.entries.iter_mut().find(|x| x.cfg.device_id == cfg.device_id) {
                entry.runtime.meta = Some(meta);
                entry.runtime.last_props = Some(props);
                entry.runtime.online = online;
                entry.runtime.last_seen_at = Some(now);
                entry.runtime.last_error = None;
                entry.runtime.last_online_emitted = Some(online);
                entry.runtime.poll_count += 1;
                entry.runtime.fail_count = 0;
            }
            events.cloned().or(stored_tx)
        };
        if let Some(tx) = tx {
            for ev in to_emit {
                let _ = tx.send(ev).await;
            }
        }
        Ok(())
    }

    /// 下发命令并等待设备 ack（成功后立刻回读一次 state）。
    async fn send_command(&self, cmd: DeviceCommand) -> Result<(), DiyError> {
        let device_id = native_id(&cmd.device_id).to_string();
        let Some((cfg, token, _)) = self.entry_snapshot(&device_id) else {
            return Err(DiyError::NotFound(format!("未配对的自研设备：{}", cmd.device_id)));
        };
        let url = format!("{}{}", base_url(&cfg.host, cfg.port), PATH_CMD);
        let body = CmdMsg {
            schema: SCHEMA_VERSION,
            msg_id: cmd.msg_id.clone(),
            capability: cmd.capability.clone(),
            value: cmd.value.clone(),
            ts: cmd.ts,
        };
        let resp = self
            .client
            .post(&url)
            .bearer_auth(&token)
            .header(reqwest::header::ACCEPT, "application/json")
            .json(&body)
            .send()
            .await
            .map_err(|e| transport_error(e, "POST /api/v1/cmd", &url))?;
        let status = resp.status().as_u16();
        let text = resp
            .text()
            .await
            .map_err(|e| transport_error(e, "POST /api/v1/cmd", &url))?;
        let result: Result<(), DiyError> = match status {
            200..=299 => match parse_ack(&text) {
                Ok(ack) => check_ack(&ack, &cmd.msg_id),
                Err(e) => Err(e),
            },
            401 | 403 => Err(DiyError::Auth(format!(
                "设备拒绝访问（HTTP {status}），配对 token 不匹配"
            ))),
            404 => Err(DiyError::Protocol(
                "设备固件未实现命令接口 POST /api/v1/cmd".to_string(),
            )),
            400 | 422 => match parse_ack(&text) {
                Ok(ack) if !ack.ok => Err(ack_error(&ack)),
                _ => Err(DiyError::Invalid(format!(
                    "设备认为参数无效（HTTP {status}）：{}",
                    truncate(&text, 160)
                ))),
            },
            503 => Err(DiyError::Offline("设备暂时不可用（HTTP 503）".to_string())),
            other => Err(DiyError::Protocol(format!("命令接口返回 HTTP {other}"))),
        };
        match result {
            Ok(()) => {
                let _ = self.poll_one(&device_id, None).await;
                Ok(())
            }
            Err(e) => Err(e),
        }
    }
}

fn check_ack(ack: &AckMsg, msg_id: &str) -> Result<(), DiyError> {
    if ack.ok {
        if !ack.msg_id.is_empty() && ack.msg_id != msg_id {
            return Err(DiyError::Protocol(format!(
                "ack 的 msg_id「{}」与下发指令「{msg_id}」不一致",
                ack.msg_id
            )));
        }
        Ok(())
    } else {
        Err(ack_error(ack))
    }
}

#[async_trait::async_trait]
impl Adapter for DiyAdapter {
    fn eco(&self) -> Eco {
        Eco::Esp32
    }

    async fn run(
        &self,
        events: mpsc::Sender<AdapterEvent>,
        shutdown: CancellationToken,
    ) -> AdapterResult<()> {
        self.lock().events = Some(events.clone());
        let mut ticker = tokio::time::interval(self.poll_interval);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                _ = shutdown.cancelled() => break,
                _ = ticker.tick() => {}
            }
            for id in self.device_ids() {
                if shutdown.is_cancelled() {
                    break;
                }
                let _ = self.poll_one(&id, Some(&events)).await;
            }
        }
        self.lock().events = None;
        Ok(())
    }

    async fn command(&self, cmd: DeviceCommand) -> AdapterResult<()> {
        self.send_command(cmd)
            .await
            .map_err(DiyError::into_adapter_error)
    }
}

/// 设备 HTTP 基地址：`http://host:port`（IPv6 自动加方括号）。
pub fn base_url(host: &str, port: u16) -> String {
    let h = host.trim().trim_end_matches('/');
    let authority = if h.contains(':') && !h.starts_with('[') {
        format!("[{h}]")
    } else {
        h.to_string()
    };
    format!("http://{authority}:{port}")
}

fn truncate(s: &str, max: usize) -> String {
    let t = s.trim();
    if t.chars().count() <= max {
        t.to_string()
    } else {
        let cut: String = t.chars().take(max).collect();
        format!("{cut}…")
    }
}

async fn get_text(
    client: &reqwest::Client,
    url: &str,
    token: &str,
    label: &str,
) -> Result<String, DiyError> {
    let resp = client
        .get(url)
        .bearer_auth(token)
        .header(reqwest::header::ACCEPT, "application/json")
        .send()
        .await
        .map_err(|e| transport_error(e, label, url))?;
    let status = resp.status().as_u16();
    let text = resp
        .text()
        .await
        .map_err(|e| transport_error(e, label, url))?;
    match status {
        200..=299 => Ok(text),
        401 | 403 => Err(DiyError::Auth(format!(
            "{label} 返回 HTTP {status}，配对 token 不匹配"
        ))),
        404 => Err(DiyError::Protocol(format!(
            "{label} 返回 HTTP 404，设备固件可能未实现统一 JSON 协议"
        ))),
        503 => Err(DiyError::Offline(format!(
            "{label} 返回 HTTP 503，设备暂时不可用"
        ))),
        other => Err(DiyError::Protocol(format!("{label} 返回 HTTP {other}"))),
    }
}

fn transport_error(e: reqwest::Error, label: &str, url: &str) -> DiyError {
    if e.is_timeout() {
        DiyError::Timeout(format!("{label} 超时（{url}）"))
    } else if e.is_connect() {
        DiyError::Unreachable(format!(
            "{label} 连接失败（{url}）：请确认设备已上电、与中枢在同一局域网且 IP/端口正确"
        ))
    } else {
        DiyError::Unreachable(format!("{label} 请求失败（{url}）：{e}"))
    }
}

fn effective_type(cfg: &DiyDeviceConfig, meta_type: Option<DeviceType>) -> DeviceType {
    cfg.kind
        .as_deref()
        .and_then(parse_device_type)
        .or(meta_type)
        .unwrap_or(DeviceType::Switch)
}

/// 把配置 + 元数据 + 属性构造成中枢影子设备（`id = esp32:<device_id>`）。
pub fn build_device(
    cfg: &DiyDeviceConfig,
    meta: &DeviceMeta,
    props: Map<String, Value>,
    online: bool,
    ts: i64,
) -> Device {
    let eff = effective_type(cfg, Some(meta.device_type));
    let capabilities = derive_capabilities(meta, eff);
    let name = if cfg.name.trim().is_empty() {
        meta.name.clone().unwrap_or_else(|| "自研设备".to_string())
    } else {
        cfg.name.trim().to_string()
    };
    Device {
        id: model_id(&cfg.device_id),
        home_id: String::new(),
        room_id: cfg.room_id.clone(),
        room_name: cfg.room_name.clone(),
        name,
        device_type: eff,
        subtype: meta.subtype.clone(),
        eco: Eco::Esp32,
        proto: cfg.proto.clone(),
        model: meta.model.clone().or_else(|| cfg.chip.clone()),
        firmware: meta.firmware.clone(),
        ip: Some(cfg.host.clone()),
        gateway_ip: None,
        online,
        capabilities,
        properties: props,
        updated_at: ts,
    }
}

fn view_from_entry(entry: &DiyEntry) -> DiyDeviceView {
    let meta = entry.runtime.meta.as_ref();
    let eff = effective_type(&entry.cfg, meta.map(|m| m.device_type));
    let capabilities = meta.map(|m| derive_capabilities(m, eff)).unwrap_or_default();
    let props = match meta {
        Some(m) => m.props.clone(),
        None => entry
            .runtime
            .last_props
            .as_ref()
            .map(|p| p.keys().cloned().collect())
            .unwrap_or_default(),
    };
    DiyDeviceView {
        id: model_id(&entry.cfg.device_id),
        device_id: entry.cfg.device_id.clone(),
        name: if entry.cfg.name.trim().is_empty() {
            meta.and_then(|m| m.name.clone())
                .unwrap_or_else(|| "自研设备".to_string())
        } else {
            entry.cfg.name.trim().to_string()
        },
        host: entry.cfg.host.clone(),
        port: entry.cfg.port,
        device_type: eff,
        kind: device_type_str(eff).to_string(),
        model: meta.and_then(|m| m.model.clone()).or_else(|| entry.cfg.chip.clone()),
        firmware: meta.and_then(|m| m.firmware.clone()),
        chip: entry.cfg.chip.clone(),
        proto: entry.cfg.proto.clone(),
        mqtt_topic: entry.cfg.mqtt_topic.clone(),
        room_id: entry.cfg.room_id.clone(),
        room_name: entry.cfg.room_name.clone(),
        capabilities,
        props,
        online: entry.runtime.online,
        last_seen_at: entry.runtime.last_seen_at,
        last_error: entry.runtime.last_error.as_ref().map(|e| e.to_string()),
        added_at: entry.cfg.added_at,
        has_token: !entry.token.is_empty(),
    }
}

fn diff_props(old: &Map<String, Value>, new: &Map<String, Value>) -> Map<String, Value> {
    let mut out = Map::new();
    for (k, v) in new {
        if old.get(k) != Some(v) {
            out.insert(k.clone(), v.clone());
        }
    }
    out
}

/// 供 Hub 复用：把任意 `Arc<DiyAdapter>` 当作 `Adapter` 调用。
pub type SharedDiy = Arc<DiyAdapter>;
