/**
 * @name        ListenBrainz 集成
 * @id          rhencloud.listenbrainz
 * @version     1.2.0
 * @author      rhencloud
 * @type        control
 * @grant       network control ui
 * @apiLevel    4
 * @description 将正在播放的曲目上报到 ListenBrainz：切歌时推送 Playing Now，实际收听过半或满 4 分钟（取较小值）时提交 Listen。单曲循环每完整听完一轮追加一条。失败自动缓存重试。限制：宿主无法区分回拖与循环重播，回拖重听时间会计入累计。
 * @homepage    https://github.com/SPlayer-Dev/plugins
 * @updateUrl   https://raw.githubusercontent.com/SPlayer-Dev/plugins/main/plugins/rhencloud.listenbrainz.js
 * @changelog   修复审核问题：认证上下文与令牌快照绑定，换号后迟到的验证/补交/入队结果不再串号；关闭上报后不再后台补交；适配单曲循环不触发 trackChange 的宿主行为，连续循环播放每轮上报一条。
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
let pollBusy = false;
/**
 * 认证上下文：{ token, user, gen }。
 * 令牌验证通过后生成，与当时的令牌快照绑定；所有 API 请求、入队和补交
 * 都使用发起时捕获的上下文，换号后迟到的异步结果会被丢弃，不会串号。
 */
let currentAuth = null;
/** 令牌变更代数：每次修改 token 递增，用于作废进行中的验证 */
let authGen = 0;
/** 是否已因令牌无效通知过用户（避免重复弹通知） */
let authWarned = false;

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
    submission_client_version: "1.2.0",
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

/**
 * 调用 ListenBrainz API。凭据使用调用方传入的 auth 上下文（或显式 token），
 * 不会在请求中途重新读取设置——即使期间用户换了号，请求归属也不会变。
 * result: "ok" | "auth" | "bad" | "retry"
 */
const callApi = async (path, body, method, auth) => {
  const token = auth ? auth.token : getToken();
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
  if (!authWarned) {
    authWarned = true;
    splayer.notify("ListenBrainz 令牌无效或未填写，请检查插件设置").catch(() => {});
    splayer.log.error("ListenBrainz 令牌无效或未填写");
  }
};

/**
 * 确保当前令牌已验证，返回认证上下文；不可用时返回 null。
 * 验证请求与令牌快照、变更加数绑定：如果验证飞行期间用户换了号，
 * 迟到的结果被丢弃（gen 不匹配），不会把新令牌误标为已验证。
 */
const ensureAuth = async () => {
  const token = getToken();
  if (!token) {
    warnBadToken();
    return null;
  }
  // 已有上下文且令牌未变：直接复用
  if (currentAuth && currentAuth.token === token) return currentAuth;

  const gen = authGen;
  const snapshot = { token, user: null, gen };
  const res = await callApi("/validate-token", null, "GET", snapshot);

  // 换号后迟到的验证结果：丢弃
  if (gen !== authGen || getToken() !== token) return null;

  if (res.result === "ok" && res.body && res.body.valid) {
    snapshot.user = String(res.body.user_name || "");
    currentAuth = snapshot;
    authWarned = false;
    await splayer.storage.set("userName", snapshot.user);
    splayer.log.info("ListenBrainz 令牌有效，用户：" + snapshot.user);
    return snapshot;
  }
  if (res.result === "auth" || (res.result === "ok" && res.body && res.body.valid === false)) {
    warnBadToken();
    return null;
  }
  // 网络等问题：本次放弃，下次重试
  return null;
};

splayer.onSettingChange("token", () => {
  // 换号：作废当前上下文与进行中的验证；重新验证前不上报也不入队
  authGen++;
  currentAuth = null;
  authWarned = false;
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

/**
 * 补交指定账号缓存队列中的 Listen（合并为 import 批量提交）。
 * auth 与 user 在发起时绑定，整个流程不再读取当前设置：
 * 即使中途换号，补交请求仍属于原账号，清空也只清原账号队列。
 */
const flushQueue = async (auth) => {
  if (!auth || !auth.user) return;
  const queue = await readQueue(auth.user);
  if (!queue.length) return;
  const res = await callApi("/submit-listens", { listen_type: "import", payload: queue }, "POST", auth);
  if (res.result === "ok") {
    await writeQueue(auth.user, []);
    splayer.log.info("ListenBrainz 补交成功：" + queue.length + " 条");
  } else if (res.result === "auth") {
    warnBadToken();
  } else if (res.result === "bad") {
    // 服务端拒绝该批数据，丢弃避免死循环
    splayer.log.error("ListenBrainz 拒绝缓存数据，已清空队列");
    await writeQueue(auth.user, []);
  }
  // retry：保留队列，等待下次
};

/** 入队到指定 auth 上下文的账号队列；无有效上下文时丢弃，不串号 */
const enqueueListen = async (listen, auth) => {
  if (!auth || !auth.user) {
    splayer.log.warn("无有效认证上下文，放弃缓存：" + listen.track_metadata.track_name);
    return;
  }
  const queue = await readQueue(auth.user);
  queue.push(listen);
  await writeQueue(auth.user, queue);
  splayer.log.info("ListenBrainz 已缓存待补交：" + listen.track_metadata.track_name);
};

/* ---------- 上报 ---------- */

/** 切歌时上报 Playing Now（使用创建会话时绑定的 auth） */
const submitPlayingNow = async (track, auth) => {
  if (!splayer.getSetting("nowPlaying")) return;
  const res = await callApi(
    "/submit-listens",
    {
      listen_type: "playing_now",
      payload: [{ track_metadata: buildMetadata(track) }],
    },
    "POST",
    auth
  );
  if (res.result === "ok") {
    splayer.log.info("Playing Now 已上报：" + track.title);
  } else if (res.result === "auth") {
    warnBadToken();
  }
};

/**
 * 提交一次完整收听；失败时缓存到该收听所属账号的队列。
 * 全程使用会话绑定的 auth，不受中途换号影响。
 */
const submitListen = async (sessionObj) => {
  const track = sessionObj.track;
  const auth = sessionObj.auth;
  const listen = {
    listened_at: Math.floor(sessionObj.startedAt / 1000),
    track_metadata: buildMetadata(track),
  };
  if (sessionObj.accumulatedMs > 0) {
    listen.track_metadata.additional_info.duration_played_ms = Math.round(sessionObj.accumulatedMs);
  }
  const res = await callApi("/submit-listens", { listen_type: "single", payload: [listen] }, "POST", auth);
  if (res.result === "ok") {
    splayer.log.info("Listen 已上报：" + track.title);
  } else if (res.result === "auth") {
    warnBadToken();
  } else if (res.result === "bad") {
    splayer.log.error("Listen 被拒绝（数据问题）：" + track.title);
  } else {
    await enqueueListen(listen, auth);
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

/**
 * 评估是否达到上报条件并提交。
 *
 * 首次上报要求累计达到阈值（过半或 4 分钟取小）；之后每次上报会重置累计
 * 窗口，再听满「一个完整曲目时长」（与阈值取大）产生下一条 Listen。
 * 这样单曲循环/重复播放同一首歌时，每完整听完一轮都会有一条记录，
 * 不会漏报；而同一个播放会话内不会重复提交。
 *
 * 已知限制：宿主的 trackChange 仅在曲目 ID 变化时触发，无法可靠区分
 * 「回拖重听」与「单曲循环重播」。本插件保守处理：位置回退不当成新一轮，
 * 回拖重听的时间会计入累计。这意味着手动回拖后重听可能提前达到阈值，
 * 属于为兼容循环播放而接受的误差。
 */
const evaluateScrobble = (sessionObj) => {
  if (!splayer.getSetting("enabled")) return;
  const durationMs = durationMsOf(sessionObj.track);
  const threshold = durationThreshold(durationMs);
  // 首次按阈值；后续每轮按完整时长（时长未知时退回阈值）
  const required = sessionObj.scrobbledOnce
    ? Math.max(durationMs, threshold)
    : threshold;
  // 仅按实际收听时长判断，播放位置不作为依据（快进不产生 Listen）
  if (sessionObj.accumulatedMs >= required) {
    // 复制快照提交，随后开启新的累计窗口
    const snapshot = { ...sessionObj };
    sessionObj.accumulatedMs = 0;
    sessionObj.startedAt = Date.now();
    sessionObj.scrobbledOnce = true;
    submitListen(snapshot).catch((err) => splayer.log.warn("上报失败：" + (err && err.message)));
  }
};

const maybeScrobble = () => {
  if (!session) return;
  evaluateScrobble(session);
};

/**
 * 用一次采样更新会话进度。
 *
 * 只累计「连续播放」的墙钟时长：位置与按墙钟推算一致才计入；
 * seek（含快进与回拖）的采样段不计入。单曲循环重播时宿主不会触发
 * trackChange（曲目 ID 未变），由 evaluateScrobble 的滚动窗口逐轮上报。
 */
const sample = (positionMs, playing) => {
  if (!session) return;
  const now = Date.now();
  const prevPosition = session.positionMs;
  const elapsed = now - session.sampledAt;

  // 只累计「连续播放」的墙钟时长：位置与按墙钟推算一致才计入。
  // seek（快进/回拖）与循环重播的绕回都会产生位置跳变，该采样段不计入。
  // 注意：跳变后从新位置继续的连续播放仍会正常累计（见 evaluateScrobble 的限制说明）。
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
  if (!splayer.getSetting("enabled")) return;
  if (shouldSkip(sessionObj.track)) return;
  // 会话结束时补报：仅首次窗口可能未提交（后续窗口在播放中已即时评估）
  evaluateScrobble(sessionObj);
};

/* ---------- 事件与轮询 ---------- */

splayer.player.on("trackChange", async ({ track }) => {
  finalizeSession();
  if (!track) return;
  const auth = await ensureAuth();
  if (!auth) return;
  if (shouldSkip(track)) {
    splayer.log.info("曲目过短，跳过 ListenBrainz 上报：" + track.title);
    return;
  }
  // 认证上下文绑定进会话：之后该曲目的上报与缓存都归属此账号
  session = {
    track,
    auth,
    startedAt: Date.now(),
    accumulatedMs: 0,
    positionMs: 0,
    playing: true,
    sampledAt: Date.now(),
    scrobbledOnce: false,
  };
  submitPlayingNow(track, auth).catch(() => {});
  // 仅在开启上报时补交历史缓存；用户关闭「上报收听记录」后不再后台补交
  if (splayer.getSetting("enabled")) flushQueue(auth).catch(() => {});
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
    const auth = await ensureAuth();
    if (!auth) return { toast: "令牌无效或网络异常，请检查插件设置" };
    const listen = {
      listened_at: Math.floor(Date.now() / 1000),
      track_metadata: buildMetadata(track),
    };
    const res = await callApi("/submit-listens", { listen_type: "single", payload: [listen] }, "POST", auth);
    if (res.result === "ok") return { toast: "已上报：" + track.title };
    if (res.result === "auth") return { toast: "令牌无效，请检查插件设置" };
    if (res.result === "retry") {
      await enqueueListen(listen, auth);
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
