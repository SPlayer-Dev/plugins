/**
 * @name 无限歌词 WuxianLyric 提词直连
 * @id limbus.lyric.bridge
 * @version 1.2.1
 * @description 与开源跨平台悬浮歌词「无限歌词 WuxianLyric（原巴士提词器）」联动：实时显示连接状态，切歌/换词零延迟推送逐字与双语歌词，导入歌曲选词自动上屏。
 * @author 325pro (WuxianLyric)
 * @homepage https://github.com/325pro/LimbusLyric-Plus
 * @apiLevel 2
 * @grant network control ui
 */

"use strict";

const PLUGIN_LABEL = "LimbusLyric 巴士提词器直连";
const DEFAULT_PORT = 14568;
const DEFAULT_POLL_INTERVAL_SEC = 5;
const MIN_PORT = 1024;
const MAX_PORT = 65535;
const MIN_POLL_INTERVAL_SEC = 2;
const MAX_POLL_INTERVAL_SEC = 60;
const STATUS_TIMEOUT_MS = 1500;
const NOTIFY_TIMEOUT_MS = 1000;
const PUSH_TIMEOUT_MS = 2500;
const TRACK_READY_RETRY_MS = [140, 350, 700];
const BRIDGE_PROTOCOL = "limbus-splayer-v2";
// This ID correlates requests from one plugin instance. The server issues the token.
const CLIENT_ID = Array.from({ length: 32 }, () =>
  Math.floor(Math.random() * 16).toString(16),
).join("");

const state = {
  port: DEFAULT_PORT,
  pollIntervalSec: DEFAULT_POLL_INTERVAL_SEC,
  notifyOnChange: true,
  connected: false,
  lastInfo: null,
  timer: null,
  checking: false,
  pendingCheck: false,
  endpointGeneration: 0,
  pairing: null,
  sequence: 0,
  trackGeneration: 0,
  track: null,
  pendingTrack: null,
  trackSending: null,
  pendingLyric: null,
  flushing: false,
  flushAgain: false,
};

// --------------------------------------------------------------------------------------
// helpers
// --------------------------------------------------------------------------------------
function log(level, ...args) {
  try {
    const logger = splayer.log;
    if (logger && typeof logger[level] === "function") {
      logger[level](...args);
    }
  } catch (err) {
    // Logging must never break the bridge.
  }
}

function logInfo(...args) {
  log("info", ...args);
}

function logWarn(...args) {
  log("warn", ...args);
}

function notifyUser(message) {
  try {
    if (typeof splayer.notify !== "function") return;
    const result = splayer.notify(message);
    if (result && typeof result.catch === "function") {
      result.catch(() => {});
    }
  } catch (err) {
    // Notifications are optional (older hosts may not expose them).
  }
}

function toNumber(value, fallback) {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function normalizePort(value) {
  const port = toNumber(value, DEFAULT_PORT);
  return Number.isInteger(port) && port >= MIN_PORT && port <= MAX_PORT ? port : DEFAULT_PORT;
}

function normalizeInterval(value) {
  const seconds = Math.round(toNumber(value, DEFAULT_POLL_INTERVAL_SEC));
  return Math.min(MAX_POLL_INTERVAL_SEC, Math.max(MIN_POLL_INTERVAL_SEC, seconds));
}

function normalizeSwitch(value) {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  const text = String(value == null ? "" : value).trim().toLowerCase();
  if (["1", "true", "on", "yes", "enabled"].includes(text)) return true;
  if (["0", "false", "off", "no", "disabled", ""].includes(text)) return false;
  return true;
}

function readSetting(key, fallback) {
  try {
    if (typeof splayer.getSetting === "function") {
      const value = splayer.getSetting(key);
      if (value !== undefined && value !== null) return value;
    }
  } catch (err) {
    // Fall through to the declared default.
  }
  return fallback;
}

function parseBody(body) {
  if (body == null) return null;
  if (typeof body === "string") {
    try {
      return JSON.parse(body);
    } catch (err) {
      return null;
    }
  }
  return body;
}

function isBridgeResponse(data) {
  return data && data.ok === true && data.app === "LimbusLyric" &&
    data.protocol === BRIDGE_PROTOCOL && data.client === CLIENT_ID;
}

function endpointIsCurrent(endpoint) {
  return endpoint.port === state.port && endpoint.generation === state.endpointGeneration;
}

function pairingIsCurrent(pairing) {
  return pairing && pairing === state.pairing && endpointIsCurrent(pairing);
}

async function bridgeRequest(endpoint, path, options = {}) {
  const { token, payload, timeout = STATUS_TIMEOUT_MS } = options;
  const headers = {
    "X-Limbus-Bridge": BRIDGE_PROTOCOL,
    "X-Limbus-Client": CLIENT_ID,
  };
  if (token) headers["X-Limbus-Token"] = token;
  if (payload) headers["Content-Type"] = "application/json";
  const response = await splayer.request(
    `http://127.0.0.1:${endpoint.port}${path}`,
    {
      method: payload ? "POST" : "GET",
      headers,
      ...(payload ? { body: JSON.stringify(payload) } : {}),
      responseType: "json",
      timeout,
    },
  );
  return { status: response && response.status, body: parseBody(response && response.body) };
}

async function requestStatus(endpoint) {
  let pairing = state.pairing;
  if (pairingIsCurrent(pairing)) {
    const response = await bridgeRequest(endpoint, "/status", { token: pairing.token });
    if (pairingIsCurrent(pairing)) {
      if (response.status === 200 && isBridgeResponse(response.body)) {
        return { info: response.body, pairing };
      }
      if (response.status !== 401) return null;
      state.pairing = null;
    }
  }
  if (!endpointIsCurrent(endpoint)) return null;
  const pair = await bridgeRequest(endpoint, "/pair");
  if (!endpointIsCurrent(endpoint) || pair.status !== 200 ||
      !isBridgeResponse(pair.body) || typeof pair.body.token !== "string" ||
      !/^[A-Za-z0-9_-]{43}$/.test(pair.body.token)) {
    return null;
  }
  pairing = { ...endpoint, token: pair.body.token };
  const response = await bridgeRequest(endpoint, "/status", { token: pairing.token });
  return endpointIsCurrent(endpoint) && response.status === 200 && isBridgeResponse(response.body)
    ? { info: response.body, pairing }
    : null;
}

function describeSong(info) {
  const title = String(info.title || "").trim();
  const artist = String(info.artist || "").trim();
  if (!title) return "暂无同步歌曲";
  return artist ? `《${title}》 - ${artist}` : `《${title}》`;
}

function handleConnected(info) {
  const first = !state.connected;
  state.connected = true;
  state.lastInfo = info;
  if (!first) return;

  const version = String(info.ext_version || "未知版本");
  const wordState = info.word_timed ? "逐字歌词就绪" : "逐行歌词";
  const cacheState = info.lyric_cached
    ? "歌词缓存就绪（双语随音源）"
    : "歌词未缓存";
  logInfo(
    `已连接 LimbusLyric ${version}（端口 ${state.port}）；` +
      `当前歌曲：${describeSong(info)}；${wordState}；${cacheState}`,
  );

  if (state.notifyOnChange) {
    const ready = info.word_timed ? "逐字歌词直连就绪" : "歌词直连就绪";
    notifyUser(`已连接 LimbusLyric ${version}（${ready}）`);
  }
}

function handleDisconnected(reason) {
  if (!state.connected) return;
  state.connected = false;
  state.lastInfo = null;
  const suffix = reason ? `，${reason}` : "";
  logWarn(
    `LimbusLyric 提词器已断开（端口 ${state.port}${suffix}），` +
      `将在提词器恢复后自动重连`,
  );
  if (state.notifyOnChange) {
    notifyUser("LimbusLyric 提词器已断开");
  }
}

async function checkStatus() {
  if (state.checking) {
    // A port/interval change may arrive while a request is in flight; coalesce
    // that into one immediate follow-up instead of overlapping requests.
    state.pendingCheck = true;
    return;
  }
  state.checking = true;
  const endpoint = { port: state.port, generation: state.endpointGeneration };
  try {
    let result = null;
    try {
      result = await requestStatus(endpoint);
    } catch (err) {
      // A disconnected listener is retried on the next status poll.
    }
    if (!endpointIsCurrent(endpoint)) return;
    if (result) {
      state.pairing = result.pairing;
      handleConnected(result.info);
      void flushPending();
    } else {
      state.pairing = null;
      handleDisconnected("桥接身份校验失败或服务未启动");
    }
  } finally {
    state.checking = false;
    if (state.pendingCheck) {
      state.pendingCheck = false;
      setTimeout(() => {
        void checkStatus();
      }, 0);
    }
  }
}

function schedulePolling() {
  if (state.timer !== null) {
    clearInterval(state.timer);
    state.timer = null;
  }
  state.timer = setInterval(() => {
    void checkStatus();
  }, state.pollIntervalSec * 1000);
}

// --------------------------------------------------------------------------------------
// Ordered playback notifications and lyric delivery
// --------------------------------------------------------------------------------------
function trackKey(track) {
  if (!track || typeof track !== "object") return "";
  const id = String(track.id || "").trim();
  if (id) return "id:" + id;
  for (const key of ["path", "filePath", "file_path", "localPath"]) {
    if (typeof track[key] === "string" && track[key].trim()) {
      return "path:" + track[key].trim().split(String.fromCharCode(92)).join("/");
    }
  }
  return "";
}

function snapshot(value) {
  return JSON.parse(JSON.stringify(value));
}

async function readNowPlaying() {
  try {
    if (splayer.player && typeof splayer.player.getNowPlaying === "function") {
      return await splayer.player.getNowPlaying();
    }
  } catch (err) {
    // API level 2 can still bind lyrics using its trackChange snapshots.
  }
  return null;
}

async function postEvent(pairing, payload, push = false) {
  if (!pairingIsCurrent(pairing) || !state.connected) return "retry";
  try {
    const response = await bridgeRequest(pairing, push ? "/push-lyrics" : "/notify", {
      token: pairing.token,
      payload,
      timeout: push ? PUSH_TIMEOUT_MS : NOTIFY_TIMEOUT_MS,
    });
    if (!pairingIsCurrent(pairing)) return "retry";
    if (response.status === 401 || response.status === 404 || response.status === 503) {
      state.pairing = null;
      handleDisconnected("桥接会话已失效");
      return "retry";
    }
    if (response.status >= 200 && response.status < 300 &&
        response.body && response.body.ok === true && response.body.sequence === payload.sequence) {
      return "accepted";
    }
    if (response.status === 409 && response.body) {
      if (response.body.error === "stale-event") return "stale";
      if (response.body.error === "track-not-current") return "track-pending";
    }
  } catch (err) {
    // Keep the current request pending for the next successful status check.
  }
  return "retry";
}

function sendTrackNotice(pairing, notice) {
  if (!pairingIsCurrent(pairing)) return Promise.resolve("retry");
  const current = state.trackSending;
  if (current && current.notice === notice && current.pairing === pairing) {
    return current.promise;
  }
  const sending = { notice, pairing, promise: null };
  state.trackSending = sending;
  sending.promise = postEvent(pairing, notice).then((result) => {
    if (state.trackSending === sending) state.trackSending = null;
    if (pairingIsCurrent(pairing) && state.pendingTrack === notice && result !== "retry") {
      state.pendingTrack = null;
    }
    return result;
  });
  return sending.promise;
}

async function flushPending() {
  if (state.flushing) {
    state.flushAgain = true;
    return;
  }
  const pairing = state.pairing;
  if (!state.connected || !pairingIsCurrent(pairing)) return;
  state.flushing = true;
  try {
    const notice = state.pendingTrack;
    if (notice) {
      const result = await sendTrackNotice(pairing, notice);
      if (!pairingIsCurrent(pairing) || result === "retry") return;
      if (state.pendingTrack) return;
    }
    const item = state.pendingLyric;
    if (!item) return;
    const stillCurrent = () => item === state.pendingLyric && pairingIsCurrent(pairing) &&
      item.generation === state.trackGeneration && item.payload.trackKey === trackKey(state.track);
    if (!stillCurrent()) return;
    const payload = { ...item.payload };
    const push = Boolean(payload.lines && payload.lines.length && payload.trackKey);
    if (push) {
      const playing = await readNowPlaying();
      if (!stillCurrent()) return;
      if (playing && trackKey(playing.track) !== payload.trackKey) {
        state.pendingLyric = null;
        return;
      }
      if (playing && Number.isFinite(playing.lyricOffsetMs)) {
        payload.lyricOffsetMs = playing.lyricOffsetMs;
      }
    } else {
      delete payload.track;
      delete payload.lines;
    }
    const result = await postEvent(pairing, payload, push);
    if (!stillCurrent()) return;
    if (result === "accepted" || result === "stale") {
      state.pendingLyric = null;
    } else if (result === "track-pending" && !item.retryScheduled) {
      const retry = item.readyRetries || 0;
      if (retry < TRACK_READY_RETRY_MS.length) {
        item.readyRetries = retry + 1;
        item.retryScheduled = true;
        setTimeout(() => {
          item.retryScheduled = false;
          if (stillCurrent()) void flushPending();
        }, TRACK_READY_RETRY_MS[retry]);
      }
    }
  } finally {
    state.flushing = false;
    if (state.flushAgain) {
      state.flushAgain = false;
      setTimeout(() => void flushPending(), 0);
    }
  }
}

function handlePlayerEvent(event, payload) {
  const sequence = ++state.sequence;
  if (event === "trackChange") {
    state.track = payload && payload.track ? snapshot(payload.track) : null;
    state.trackGeneration += 1;
    const current = state.pendingLyric;
    if (current && current.payload.trackKey !== trackKey(state.track)) {
      state.pendingLyric = null;
    } else if (current) {
      // A replay of the same track snapshot must not invalidate its queued lyric.
      state.pendingLyric = {
        generation: state.trackGeneration,
        payload: { ...current.payload, sequence: ++state.sequence },
      };
    }
    state.pendingTrack = { event, sequence, trackKey: trackKey(state.track) };
    // Send the new track fence even while a previous track's lyric is in flight.
    void sendTrackNotice(state.pairing, state.pendingTrack);
    void flushPending();
    return;
  }
  const key = trackKey(state.track);
  if (event === "lyricChange") {
    const rows = payload && Array.isArray(payload.lines) ? payload.lines : [];
    const eventKey = trackKey(payload && payload.track) ||
      (payload && payload.trackId ? "id:" + String(payload.trackId).trim() : "");
    if (eventKey && eventKey !== key) return;
    state.pendingLyric = {
      generation: state.trackGeneration,
      payload: {
        event,
        sequence,
        trackKey: key,
        track: state.track,
        lines: key && rows.length ? snapshot(rows) : null,
      },
    };
    void flushPending();
    return;
  }
  void postEvent(state.pairing, { event, sequence, trackKey: key });
}

function bindPlayerEvents() {
  try {
    if (!splayer.player || typeof splayer.player.on !== "function") return;
    ["trackChange", "lyricChange", "playStateChange"].forEach((event) => {
      splayer.player.on(event, (payload) => {
        handlePlayerEvent(event, payload);
      });
    });
  } catch (err) {
    logWarn(`播放事件监听失败：${String(err && err.message ? err.message : err)}`);
  }
}

// --------------------------------------------------------------------------------------
// settings
// --------------------------------------------------------------------------------------
function applyPort(value) {
  const next = normalizePort(value);
  if (next === state.port) return;
  const previous = state.port;
  state.port = next;
  state.endpointGeneration += 1;
  state.pairing = null;
  // Do not report a disconnect for an intentional endpoint change; the next
  // probe will log the real state of the new port.
  state.connected = false;
  state.lastInfo = null;
  logInfo(`提词器状态端口已切换：${previous} -> ${next}`);
  void checkStatus();
}

function applyPollInterval(value) {
  const next = normalizeInterval(value);
  if (next === state.pollIntervalSec) return;
  state.pollIntervalSec = next;
  logInfo(`状态检测间隔已更新为 ${next} 秒`);
  schedulePolling();
}

function applyNotifyOnChange(value) {
  state.notifyOnChange = normalizeSwitch(value);
}

function bindSettingEvents() {
  const bind = (key, handler) => {
    try {
      if (typeof splayer.onSettingChange === "function") {
        splayer.onSettingChange(key, handler);
      }
    } catch (err) {
      logWarn(`设置监听注册失败：${key}`);
    }
  };
  bind("limbusPort", (value) => applyPort(value));
  bind("pollIntervalSec", (value) => applyPollInterval(value));
  bind("notifyOnChange", (value) => applyNotifyOnChange(value));
}

// --------------------------------------------------------------------------------------
// bootstrap
// --------------------------------------------------------------------------------------
splayer.register({
  events: ["trackChange", "lyricChange", "playStateChange"],
  settings: [
    {
      key: "limbusPort",
      type: "number",
      label: "提词器状态端口",
      default: DEFAULT_PORT,
      min: MIN_PORT,
      max: MAX_PORT,
    },
    {
      key: "pollIntervalSec",
      type: "number",
      label: "状态检测间隔（秒）",
      default: DEFAULT_POLL_INTERVAL_SEC,
      min: MIN_POLL_INTERVAL_SEC,
      max: MAX_POLL_INTERVAL_SEC,
    },
    {
      key: "notifyOnChange",
      type: "switch",
      label: "连接状态变化时弹窗提醒",
      default: true,
    },
  ],
});

state.port = normalizePort(readSetting("limbusPort", DEFAULT_PORT));
state.pollIntervalSec = normalizeInterval(
  readSetting("pollIntervalSec", DEFAULT_POLL_INTERVAL_SEC),
);
state.notifyOnChange = normalizeSwitch(readSetting("notifyOnChange", true));

bindSettingEvents();
bindPlayerEvents();
logInfo(
  `${PLUGIN_LABEL} 已启动：端口 ${state.port}，每 ${state.pollIntervalSec} 秒检测一次`,
);
void checkStatus();
schedulePolling();
