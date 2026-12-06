/**
 * @name        GitTune
 * @id          phantompixel-0418.gittune
 * @version     1.0.0
 * @description 把当前播放状态同步到 GitHub 自定义状态（GraphQL API）
 * @author      PhantomPixel-0418
 * @homepage    https://github.com/PhantomPixel-0418/GitTune
 * @apiLevel    2
 * @grant       network
 * @updateUrl   https://github.com/PhantomPixel-0418/GitTune/releases/latest/download/GitTune.js
 */

// ── GitHub 自定义状态同步 ────────────────────────────────────────────────
// 订阅播放事件，把「正在听什么」推送到 GitHub 用户自定义状态。
// 状态文本支持模板占位符（{title} {artist} {album} {state} {by}），
// 用户可自定义持续多久；切歌时重置 expiresAt，到期由 GitHub 自动过期。

const GITHUB_GRAPHQL = "https://api.github.com/graphql";
const MAX_STATUS_LEN = 120; // 插件侧截断上限，不代表 GitHub 官方字段限制
const DEFAULT_DURATION_MIN = 5;
const MIN_DURATION_MIN = 0;
const MAX_DURATION_MIN = 90;

// 默认模板：图标由独立的「状态图标」设置项控制。
const DEFAULT_TEMPLATE = "Listening {title} - {artist}";

// ── 设置项声明 ───────────────────────────────────────────────────────────
splayer.register({
  events: ["trackChange", "playStateChange"],
  settings: [
    {
      key: "enabled",
      type: "switch",
      label: "启用同步",
      description: "关闭后停止同步，并尝试清除本进程已知 Token 对应账号的状态",
      default: true,
    },
    {
      key: "githubToken",
      type: "text",
      label: "GitHub Token",
      description:
        "粘贴 Personal Access Token；所需权限以 GitHub mutation/响应为准",
      placeholder: "github_pat_... 或 gho_...",
      default: "",
    },
    {
      key: "template",
      type: "text",
      label: "状态内容模板",
      description: "支持 {title} {artist} {album} {state} {by}，留空用默认",
      placeholder: DEFAULT_TEMPLATE,
      default: DEFAULT_TEMPLATE,
    },
    {
      key: "statusEmoji",
      type: "text",
      label: "状态图标（emoji）",
      description: "显示在文字前的图标，留空不显示",
      placeholder: "🎵 或 :music_note:",
      default: "",
    },
    {
      key: "duration",
      type: "number",
      label: "状态持续时间（分钟）",
      description:
        "切歌重置 expiresAt；到期由 GitHub 自动过期。0 表示不设置 expiresAt",
      min: MIN_DURATION_MIN,
      max: MAX_DURATION_MIN,
      default: DEFAULT_DURATION_MIN,
    },
    {
      key: "showPaused",
      type: "switch",
      label: "暂停时保持状态",
      description: "关闭后暂停即清除，播放时恢复",
      default: false,
    },
  ],
});

// ── 内部状态 ─────────────────────────────────────────────────────────────
let currentTrack = null;
let currentAlbum = "";
let currentArtist = "";
let playbackState = "stopped";
let playing = false;
let playStateInitialized = false; // 首轮 playStateChange 快照到达前不按默认状态推送
let lastPushedKey = ""; // 去重：相同内容不重复上报
let syncGeneration = 0;
let syncQueue = Promise.resolve();

function invalidateSync() {
  syncGeneration += 1;
  lastPushedKey = "";
}

function enqueueSync(operation) {
  // 保持队列可继续使用，并避免事件回调产生未处理的 rejection。
  syncQueue = syncQueue.then(operation, operation).catch((err) => {
    splayer.log.error("GitTune 同步队列错误：", err && err.message);
  });
  return syncQueue;
}

// ── 工具：读取设置 ───────────────────────────────────────────────────────
function asTrimmedString(value) {
  return typeof value === "string" ? value.trim() : "";
}

function parseDuration(value) {
  // 空值、非数值和非有限值使用默认值；字符串 "0" 仍是合法的 0。
  if (value === undefined || value === null || value === "") {
    return DEFAULT_DURATION_MIN;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return DEFAULT_DURATION_MIN;
  }
  return Math.min(MAX_DURATION_MIN, Math.max(MIN_DURATION_MIN, parsed));
}

function cfg() {
  const enabledValue = splayer.getSetting("enabled");
  const templateValue = splayer.getSetting("template");
  return {
    // 旧配置没有 enabled 时按默认值 true 处理。
    enabled: enabledValue !== false,
    token: asTrimmedString(splayer.getSetting("githubToken")),
    template:
      typeof templateValue === "string" && templateValue.trim()
        ? templateValue
        : DEFAULT_TEMPLATE,
    duration: parseDuration(splayer.getSetting("duration")),
    showPaused: splayer.getSetting("showPaused") === true,
    emoji: asTrimmedString(splayer.getSetting("statusEmoji")),
  };
}

// 仅在当前插件进程内跟踪可能承载 GitTune 状态的 Token。
// 初始化为当前配置，以便停用或更换 Token 时尝试清理此前留下的状态。
const statusTokens = new Set();
const initialToken = cfg().token;
if (initialToken) statusTokens.add(initialToken);

// ── 工具：把模板里的占位符替换成真实值 ───────────────────────────────────
function buildStatusText(template) {
  const title =
    currentTrack && typeof currentTrack.title === "string"
      ? currentTrack.title
      : "";
  const state = playbackState;
  const by = "using SPlayer-Next";
  const values = {
    title,
    artist: currentArtist,
    album: currentAlbum,
    state,
    by,
  };
  const text = template.replace(
    /\{(title|artist|album|state|by)\}/g,
    (placeholder) => {
      const key = placeholder.slice(1, -1);
      return values[key];
    },
  );
  // 去掉占位符替换后可能产生的多余空格/空段
  const cleaned = text
    .replace(/[·\-–—]\s*$/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();
  return cleaned.slice(0, MAX_STATUS_LEN);
}

// ── GitHub GraphQL 调用封装 ──────────────────────────────────────────────
async function githubCall(token, payload) {
  const resp = await splayer.request(GITHUB_GRAPHQL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
    responseType: "json",
  });
  const body = resp && resp.body;
  const graphqlError =
    body && Array.isArray(body.errors) && body.errors.length > 0
      ? body.errors[0]
      : null;

  if (resp.status === 401 || resp.status === 403) {
    const detail =
      (body && typeof body.message === "string" && body.message) ||
      (graphqlError && graphqlError.message) ||
      "token 无效或权限不足，请根据 GitHub 返回的 scope/permission 要求调整 token";
    throw new Error(`GitHub 鉴权失败（HTTP ${resp.status}）：${detail}`);
  }
  if (graphqlError) {
    throw new Error(`GitHub GraphQL 错误：${graphqlError.message}`);
  }
  if (resp.status !== 200) {
    throw new Error(`GitHub HTTP ${resp.status}`);
  }
  const mutationResult = body && body.data && body.data.changeUserStatus;
  if (
    !mutationResult ||
    !Object.prototype.hasOwnProperty.call(mutationResult, "status")
  ) {
    throw new Error("GitHub GraphQL 响应缺少 changeUserStatus.status");
  }
  return body;
}

// 设置/清除自定义状态。
// 传入 expiresAt（ISO8601）让 GitHub 端自动过期，客户端无需定时器；
// message 传 null 表示清除。
function setUserStatus(token, content, durationMin, emoji) {
  const expiresAt =
    durationMin && durationMin > 0
      ? new Date(Date.now() + durationMin * 60 * 1000).toISOString()
      : null;
  const query = `
    mutation SetStatus($message: String, $expiresAt: DateTime, $emoji: String) {
      changeUserStatus(input: { message: $message, expiresAt: $expiresAt, emoji: $emoji }) {
        status { message expiresAt emoji }
      }
    }
  `;
  return githubCall(token, {
    query,
    variables: { message: content || null, expiresAt, emoji: emoji || null },
  });
}

// ── 核心：上报一次 ───────────────────────────────────────────────────────
function push() {
  const requestedGeneration = syncGeneration;
  return enqueueSync(async () => {
    const c = cfg();
    if (requestedGeneration !== syncGeneration || !c.enabled) return;
    if (!c.token) {
      splayer.log.warn("GitTune: 未配置 GitHub Token，跳过同步");
      return;
    }

    // 停止播放时清除；暂停时按「暂停保持」设置决定是否保留。
    if (playbackState === "stopped" || (!playing && !c.showPaused)) {
      await clearStatusNow(c.token, requestedGeneration);
      return;
    }

    const text = buildStatusText(c.template);
    if (!text) {
      await clearStatusNow(c.token, requestedGeneration);
      return;
    }

    // 去重：内容、播放态、图标三者任一变化都需重新上报
    const key = text + "|" + playing + "|" + c.emoji;
    if (key === lastPushedKey) return;

    try {
      await setUserStatus(c.token, text, c.duration, c.emoji);
      // 即使写入期间配置改变，该账号状态也已写入，需保留其归属以便后续清理。
      statusTokens.add(c.token);
      // 只有仍是最新事件的成功请求才更新去重 key。
      if (requestedGeneration === syncGeneration) lastPushedKey = key;
      splayer.log.debug(
        "GitTune: 已同步 →",
        text,
        c.duration ? `(持续 ${c.duration} 分钟)` : "(由 GitHub 处理过期)",
      );
    } catch (err) {
      splayer.log.error("GitTune 同步失败：", err && err.message);
    }
  });
}

// ── 清除状态 ─────────────────────────────────────────────────────────────
async function clearStatusNow(token, requestedGeneration) {
  const authToken = asTrimmedString(token);
  // enabled=false 时仍允许用传入 token 清除；没有 token 时绝不发请求。
  if (!authToken) return false;
  try {
    await setUserStatus(authToken, "", 0);
    statusTokens.delete(authToken);
    if (requestedGeneration === syncGeneration) lastPushedKey = "";
    splayer.log.debug("GitTune: 已清除状态");
    return true;
  } catch (err) {
    splayer.log.warn("GitTune 清除状态失败：", err && err.message);
    return false;
  }
}

async function clearInactiveStatusesNow() {
  const activeConfig = cfg();
  const keepToken = activeConfig.enabled ? activeConfig.token : "";
  // 在队列实际执行时读取已知 Token，涵盖此前排队请求刚完成的写入。
  const candidates = new Set(statusTokens);
  // 关闭同步时，即使进程内尚未记录过状态，也尝试清理当前设置中的 Token。
  if (!activeConfig.enabled && activeConfig.token)
    candidates.add(activeConfig.token);
  for (const token of candidates) {
    if (token !== keepToken) await clearStatusNow(token, syncGeneration);
  }
}

function clearStatus(token) {
  const requestedGeneration = syncGeneration;
  // 清除是幂等操作；即使随后发生设置变化，也要按队列顺序完成。
  // 后续的重新上报会排在清除之后，避免旧清除覆盖新状态。
  return enqueueSync(() => clearStatusNow(token, requestedGeneration));
}

function clearInactiveStatuses() {
  return enqueueSync(clearInactiveStatusesNow);
}

// ── 播放事件订阅 ─────────────────────────────────────────────────────────
splayer.player.on("trackChange", ({ track }) => {
  currentTrack = track;
  currentArtist =
    track && Array.isArray(track.artists)
      ? track.artists
        .map((artist) =>
          artist && typeof artist.name === "string" ? artist.name : "",
        )
        .filter(Boolean)
        .join(" / ")
      : "";
  currentAlbum =
    track && track.album && typeof track.album.name === "string"
      ? track.album.name
      : "";
  // 切歌时使旧请求结果失效，并重算 artist/album 与 expiresAt。
  // 首轮快照先于 playStateChange 到达时不推送，避免用默认 stopped 状态误清状态。
  invalidateSync();
  if (playStateInitialized) void push();
});

splayer.player.on("playStateChange", ({ state }) => {
  playbackState = state === "stopped" ? "stopped" : state;
  playing = state === "playing";
  playStateInitialized = true;
  invalidateSync();
  void push();
});

// ── 设置项变化监听 ───────────────────────────────────────────────────────
splayer.onSettingChange("enabled", () => {
  invalidateSync();
  void clearInactiveStatuses();
  if (cfg().enabled) void push();
});
splayer.onSettingChange("githubToken", () => {
  // 清理所有已知的旧账号状态，再按当前配置同步；清理失败不会阻塞新请求。
  invalidateSync();
  void clearInactiveStatuses();
  void push();
});
splayer.onSettingChange("template", () => {
  invalidateSync();
  void push();
});
splayer.onSettingChange("statusEmoji", () => {
  invalidateSync();
  void push();
});
splayer.onSettingChange("duration", () => {
  const c = cfg();
  // 时长变化：若正在播放立即按新时长重推一次（刷新 expiresAt），暂停则不动
  if (c.enabled && c.token && playing) {
    invalidateSync();
    void push();
  }
});
splayer.onSettingChange("showPaused", (val) => {
  const c = cfg();
  invalidateSync();
  if (!playing && val === false) {
    void clearStatus(c.token);
  } else {
    void push();
  }
});

// ── 宿主在插件就绪时会补发已订阅事件的当前状态快照，由上面的回调处理 ─────
splayer.log.info("GitTune 已加载：正在监听播放事件");
