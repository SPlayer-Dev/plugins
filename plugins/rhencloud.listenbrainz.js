/**
 * @name        ListenBrainz 集成
 * @id          rhencloud.listenbrainz
 * @version     1.1.0
 * @author      rhencloud
 * @type        control
 * @grant       network control ui
 * @apiLevel    4
 * @description 将正在播放的曲目上报到 ListenBrainz：切歌时推送 Playing Now，实际收听过半或满 4 分钟（取较小值）时提交 Listen。失败自动缓存重试。
 * @homepage    https://github.com/SPlayer-Dev/plugins
 * @updateUrl   https://raw.githubusercontent.com/SPlayer-Dev/plugins/main/plugins/rhencloud.listenbrainz.js
 * @changelog   修复审核问题：离线队列按账号隔离，换号不再串传；上报改为仅按实际收听时长判定，快进不再产生 Listen。
 */

const API_BASE = "https://api.listenbrainz.org/1";
const POLL_MS = 2000;
/** 采样位移与按墙钟推算位置的偏差超过该值视为 seek（毫秒） */
const SEEK_TOLERANCE_MS = 2500;
/** ListenBrainz 官方规则：播放过半或满 4 分钟（取较小值）视为一次收听 */
const MAX_SCROBBLE_MS = 4 * 60 * 1000;
/** 离线队列按已验证的用户名隔离，防止换号后旧账号记录补交到新账号 */
const QUEUE_PREFIX = "pendingListens:";
const QUEUE_LIMIT = 100;

splayer.register({
  events: ["trackChange", "playStateChange"],
  controls: true,
  settings: [
    {
      key: "token",
      type: "text",
      label: "User Token",
      description: "在 https://listenbrainz.org/settings/ 获取",
      placeholder: "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
      default: "",
    },
    {
      key: "enabled",
      type: "switch",
      label: "上报收听记录（Listen）",
      description: "播放过半或满 4 分钟（取较小值）后提交",
      default: true,
    },
    {
      key: "nowPlaying",
      type: "switch",
      label: "上报正在播放（Playing Now）",
      default: true,
    },
    {
      key: "skipShort",
      type: "number",
      label: "跳过短于该时长的曲目（秒）",
      description: "过短的曲目不上报，填 0 表示不过滤",
      default: 30,
      min: 0,
      max: 600,
    },
  ],
  menus: [
    { id: "scrobbleNow", label: "ListenBrainz：立即上报当前歌曲" },
    { id: "openProfile", label: "ListenBrainz：打开我的主页" },
  ],
});

/** 当前播放会话；null 表示无曲目 */
let session = null;
/** 令牌校验状态：null 未校验 / true 有效 / false 无效（已通知过） */
let tokenValid = null;
let pollBusy = false;
/** 当前已验证令牌对应的 ListenBrainz 用户名；未验证时为 null，不入队 */
let currentUser = null;

const getToken = () => String(splayer.getSetting("token") || "").trim();
const artistsOf = (track) =>
  (track.artists || []).map((a) => (typeof a === "string" ? a : a && a.name)).filter(Boolean).join(" / ");
const albumOf = (track) =>
  track.album ? (typeof track.album === "string" ? track.album : track.album.name || "") : "";
const durationMsOf = (track) => {
  const d = Number(track.duration) || 0;
  // duration 单位为毫秒；异常小值视为未知
  return d > 1000 && d < 1000 * 60 * 60 * 24 ? d : 0;
};

/** 内置在线平台映射为 ListenBrainz 的 music_service 域名 */
const SERVICE_DOMAINS = {
  netease: "music.163.com",
  qqmusic: "y.qq.com",
  kugou: "kugou.com",
};

/** 由 Track 构造 ListenBrainz track_metadata */
const buildMetadata = (track) => {
  const metadata = {
    artist_name: artistsOf(track) || "Unknown Artist",
    track_name: track.title || "Unknown Title",
  };
  const album = albumOf(track);
  if (album) metadata.release_name = album;

  const additional = {
    media_player: "SPlayer",
    media_player_version: splayer.appVersion || "",
    submission_client: "SPlayer ListenBrainz Plugin",
    submission_client_version: "1.1.0",
  };
  const durationMs = durationMsOf(track);
  if (durationMs) additional.duration_ms = durationMs;
  if (typeof track.track === "number" && track.track > 0) additional.tracknumber = String(track.track);
  const service = SERVICE_DOMAINS[track.source];
  if (service) additional.music_service = service;
  if (!additional.media_player_version) delete additional.media_player_version;

  metadata.additional_info = additional;
  return metadata;
};

/** 调用 ListenBrainz API；result: "ok" | "auth" | "bad" | "retry" */
const callApi = async (path, body, method) => {
  const token = getToken();
  if (!token) return { result: "auth" };
  try {
    const res = await splayer.request(API_BASE + path, {
      method: method || "POST",
      headers: {
        Authorization: "Token " + token,
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
      responseType: "json",
      timeout: 15000,
    });
    if (res.status === 200) return { result: "ok", body: res.body };
    if (res.status === 401) return { result: "auth" };
    if (res.status === 400) return { result: "bad", body: res.body };
    return { result: "retry", status: res.status };
  } catch (err) {
    splayer.log.warn("ListenBrainz 请求失败：" + (err && err.message));
    return { result: "retry" };
  }
};

const warnBadToken = () => {
  currentUser = null;
  if (tokenValid !== false) {
    tokenValid = false;
    splayer.notify("ListenBrainz 令牌无效或未填写，请检查插件设置").catch(() => {});
    splayer.log.error("ListenBrainz 令牌无效或未填写");
  }
};

/** 确保令牌可用（带缓存）；不可用时返回 false */
const ensureToken = async () => {
  if (!getToken()) {
    warnBadToken();
    return false;
  }
  if (tokenValid === true) return true;
  const res = await callApi("/validate-token", null, "GET");
  if (res.result === "ok" && res.body && res.body.valid) {
    tokenValid = true;
    currentUser = String(res.body.user_name || "");
    await splayer.storage.set("userName", currentUser);
    splayer.log.info("ListenBrainz 令牌有效，用户：" + currentUser);
    return true;
  }
  if (res.result === "auth" || (res.result === "ok" && res.body && res.body.valid === false)) {
    warnBadToken();
    return false;
  }
  // 网络等问题：本次放弃，下次重试
  return false;
};

splayer.onSettingChange("token", () => {
  // 换号后重新验证；验证成功前 currentUser 为 null，不上报也不入队
  tokenValid = null;
  currentUser = null;
});

/* ---------- 离线缓存队列（按账号隔离） ---------- */

const queueKey = (user) => QUEUE_PREFIX + user;

const readQueue = async (user) => {
  const list = await splayer.storage.get(queueKey(user));
  return Array.isArray(list) ? list : [];
};

const writeQueue = async (user, list) => {
  await splayer.storage.set(queueKey(user), list.slice(-QUEUE_LIMIT));
};

/** 提交当前账号缓存队列中的 Listen（合并为 import 批量提交） */
const flushQueue = async () => {
  if (!currentUser) return;
  const user = currentUser;
  const queue = await readQueue(user);
  if (!queue.length) return;
  const res = await callApi("/submit-listens", { listen_type: "import", payload: queue });
  if (res.result === "ok") {
    // 成功后才清空；期间若换号，清空的仍是发起时的账号队列
    await writeQueue(user, []);
    splayer.log.info("ListenBrainz 补交成功：" + queue.length + " 条");
  } else if (res.result === "auth") {
    warnBadToken();
  } else if (res.result === "bad") {
    // 服务端拒绝该批数据，丢弃避免死循环
    splayer.log.error("ListenBrainz 拒绝缓存数据，已清空队列");
    await writeQueue(user, []);
  }
  // retry：保留队列，等待下次
};

const enqueueListen = async (listen) => {
  // 仅在令牌已验证入号时缓存：未验证状态无法确定归属账号，宁可丢弃也不串号
  if (!currentUser) {
    splayer.log.warn("令牌未验证，放弃缓存：" + listen.track_metadata.track_name);
    return;
  }
  const queue = await readQueue(currentUser);
  queue.push(listen);
  await writeQueue(currentUser, queue);
  splayer.log.info("ListenBrainz 已缓存待补交：" + listen.track_metadata.track_name);
};

/* ---------- 上报 ---------- */

/** 切歌时上报 Playing Now */
const submitPlayingNow = async (track) => {
  if (!splayer.getSetting("nowPlaying")) return;
  const res = await callApi("/submit-listens", {
    listen_type: "playing_now",
    payload: [{ track_metadata: buildMetadata(track) }],
  });
  if (res.result === "ok") {
    splayer.log.info("Playing Now 已上报：" + track.title);
  } else if (res.result === "auth") {
    warnBadToken();
  }
};

/** 提交一次完整收听；失败时缓存 */
const submitListen = async (sessionObj) => {
  const track = sessionObj.track;
  const listen = {
    listened_at: Math.floor(sessionObj.startedAt / 1000),
    track_metadata: buildMetadata(track),
  };
  if (sessionObj.accumulatedMs > 0) {
    listen.track_metadata.additional_info.duration_played_ms = Math.round(sessionObj.accumulatedMs);
  }
  const res = await callApi("/submit-listens", { listen_type: "single", payload: [listen] });
  if (res.result === "ok") {
    splayer.log.info("Listen 已上报：" + track.title);
    flushQueue().catch(() => {});
  } else if (res.result === "auth") {
    warnBadToken();
  } else if (res.result === "bad") {
    splayer.log.error("Listen 被拒绝（数据问题）：" + track.title);
  } else {
    await enqueueListen(listen);
  }
};

/* ---------- 播放进度追踪 ---------- */

const durationThreshold = (durationMs) =>
  durationMs > 0 ? Math.min(durationMs / 2, MAX_SCROBBLE_MS) : MAX_SCROBBLE_MS;

const shouldSkip = (track) => {
  const skipSec = Number(splayer.getSetting("skipShort")) || 0;
  const durationMs = durationMsOf(track);
  return skipSec > 0 && durationMs > 0 && durationMs < skipSec * 1000;
};

/** 达到上报条件则提交（每首歌每次播放只提交一次） */
const maybeScrobble = () => {
  if (!session || session.submitted) return;
  if (!splayer.getSetting("enabled")) return;
  const durationMs = durationMsOf(session.track);
  const threshold = durationThreshold(durationMs);
  // 仅按实际收听时长判断，播放位置不作为依据（快进不产生 Listen）
  if (session.accumulatedMs >= threshold) {
    session.submitted = true;
    submitListen(session).catch((err) => splayer.log.warn("上报失败：" + (err && err.message)));
  }
};

/**
 * 用一次采样更新会话进度。
 *
 * 只累计「连续播放」的墙钟时长：位置与按墙钟推算一致才计入；
 * seek（含快进与回拖）的采样段不计入。回拖重听属于真实收听，
 * 不清零累计；单曲循环重播会触发 trackChange，由会话重建处理。
 */
const sample = (positionMs, playing) => {
  if (!session) return;
  const now = Date.now();
  const prevPosition = session.positionMs;
  const elapsed = now - session.sampledAt;

  if (session.playing && playing && elapsed > 0) {
    const expected = prevPosition + elapsed;
    if (Math.abs(positionMs - expected) <= SEEK_TOLERANCE_MS) {
      session.accumulatedMs += elapsed;
    }
  }

  session.positionMs = positionMs;
  session.playing = playing;
  session.sampledAt = now;
  maybeScrobble();
};

/** 结束当前会话：已达到上报条件但未提交的，在切歌/停止时补报 */
const finalizeSession = () => {
  const current = session;
  session = null;
  if (!current) return;
  maybeScrobbleFor(current);
};

const maybeScrobbleFor = (sessionObj) => {
  if (sessionObj.submitted) return;
  if (!splayer.getSetting("enabled")) return;
  const durationMs = durationMsOf(sessionObj.track);
  if (shouldSkip(sessionObj.track)) return;
  const threshold = durationThreshold(durationMs);
  // 仅按实际收听时长判断，播放位置不作为依据（快进不产生 Listen）
  if (sessionObj.accumulatedMs >= threshold) {
    sessionObj.submitted = true;
    submitListen(sessionObj).catch((err) => splayer.log.warn("上报失败：" + (err && err.message)));
  }
};

/* ---------- 事件与轮询 ---------- */

splayer.player.on("trackChange", async ({ track }) => {
  finalizeSession();
  if (!track) return;
  if (!(await ensureToken())) return;
  if (shouldSkip(track)) {
    splayer.log.info("曲目过短，跳过 ListenBrainz 上报：" + track.title);
    return;
  }
  session = {
    track,
    startedAt: Date.now(),
    accumulatedMs: 0,
    positionMs: 0,
    playing: true,
    sampledAt: Date.now(),
    submitted: false,
  };
  submitPlayingNow(track).catch(() => {});
  flushQueue().catch(() => {});
});

splayer.player.on("playStateChange", ({ state, position }) => {
  if (!session) return;
  if (state === "stopped") {
    finalizeSession();
    return;
  }
  sample(Number(position) || 0, state === "playing");
});

/** 启动时的状态快照可能先于 trackChange 到达，无需额外处理 */

/** 播放中无持续事件，轮询进度以检测 seek 与累计收听时长 */
const poll = async () => {
  if (pollBusy || !session) return;
  pollBusy = true;
  try {
    const now = await splayer.player.getNowPlaying();
    // 轮询间隙内切歌则丢弃本次采样
    if (!session || (now.track && now.track.id !== session.track.id)) return;
    sample(Number(now.position) || 0, !!now.playing);
  } catch (err) {
    // 权限被关闭或宿主异常：静默跳过，下个周期重试
    splayer.log.debug("轮询进度失败：" + (err && err.message));
  } finally {
    pollBusy = false;
  }
};

// 定时器随插件上下文释放，无需手动清理
setInterval(() => {
  poll().catch(() => {});
}, POLL_MS);

/* ---------- 歌曲菜单 ---------- */

splayer.on("menuClick", async ({ menuId, track }) => {
  if (menuId === "scrobbleNow") {
    if (!getToken()) return { toast: "请先在插件设置中填写 User Token" };
    if (!track) return { toast: "没有可上报的曲目" };
    const listen = {
      listened_at: Math.floor(Date.now() / 1000),
      track_metadata: buildMetadata(track),
    };
    const res = await callApi("/submit-listens", { listen_type: "single", payload: [listen] });
    if (res.result === "ok") return { toast: "已上报：" + track.title };
    if (res.result === "auth") return { toast: "令牌无效，请检查插件设置" };
    if (res.result === "retry") {
      await enqueueListen(listen);
      return { toast: "网络异常，已缓存稍后补交" };
    }
    return { toast: "上报被拒绝，请查看日志" };
  }
  if (menuId === "openProfile") {
    const userName = await splayer.storage.get("userName");
    if (!userName) return { toast: "尚未验证令牌，无法确定用户名" };
    return { openUrl: "https://listenbrainz.org/user/" + encodeURIComponent(userName) + "/" };
  }
  return {};
});

splayer.log.info("ListenBrainz 插件已加载");
