/**
 * @name        GitTune
 * @id          phantompixel-0418.gittune
 * @version     1.0.3
 * @description 把当前播放状态同步到 GitHub 自定义状态（GraphQL API）
 * @author      PhantomPixel-0418
 * @license     MIT
 * @homepage    https://github.com/PhantomPixel-0418/GitTune
 * @apiLevel    2
 * @grant       network
 * @updateUrl   https://github.com/PhantomPixel-0418/GitTune/releases/latest/download/GitTune.js
 * @changelog   在每次真正发送状态前复检同步启用状态、账号与代次，停用或换号后不再用旧 Token 发送歌曲信息，并补充隐私回归用例
 */

// ── GitHub 自定义状态同步 ────────────────────────────────────────────────
// 订阅播放事件，把「正在听什么」推送到 GitHub 用户自定义状态。
// 状态文本支持模板占位符（{title} {artist} {album} {state} {by}），
// 用户可自定义持续多久；切歌时重置 expiresAt，播放期间在到期前自动续期，
// 到期由 GitHub 自动过期。

const GITHUB_GRAPHQL = "https://api.github.com/graphql";
const MAX_STATUS_LEN = 80; // GitHub 自定义状态 message 上限为 80 字符
const DEFAULT_DURATION_MIN = 5;
const MIN_DURATION_MIN = 0;
const MAX_DURATION_MIN = 90;

const REQUEST_TIMEOUT_MS = 15000; // 单次 GitHub 请求超时
const MAX_RETRIES = 3; // 瞬时失败最多重试次数
const RETRY_BASE_MS = 1000; // 指数退避基准
const RETRY_MAX_DELAY_MS = 15000; // 单次退避上限
const REFRESH_RATIO = 0.8; // 播放中在到期前约 80% 处续期
const MAX_TRACKED_TOKENS = 20; // statusTokens / appliedStatuses / 可见性快照 / 限流期限上限
const STATUS_RETRY_BASE_MS = 30000; // 状态同步失败后的首次重试间隔
const SECONDARY_RATE_LIMIT_MIN_WAIT_MS = 60 * 1000; // 无等待头的二级限流最少等待
// 两级的上限分开：内层 githubCall 的短退避只等 15s 以内；状态层退避（本文件
// 30s–5min）只约束「非服务端指明的等待」，服务端 retryAfter 不再被 5min 上限截断——
// 否则长时间二级限流时每 5min 撞墙一次，持续烧配额（REVIEW-2.md #4）。
const STATUS_RETRY_MAX_MS = 300000; // 状态同步退避上限（不适用于 retryAfter）
const STATUS_RETRY_AFTER_MAX_MS = 3600000; // retryAfter 超过 1h 视为异常值丢弃
// duration=0（不设置 expiresAt）时已写入状态的宽松存活上限（30 分钟）：
// 超过该时间后 appliedFor 视为已失效，不再因暂停/停止去清除——避免隔数小时
// 后误清掉用户手动设置的新状态。
const APPLIED_NO_EXPIRY_LIFETIME_MS = 30 * 60 * 1000;
// 清除查询暂时读到无状态时，若存在结果不确定的挂起写入，它仍可能在客户端
// 超时后才被服务端提交；自该记录挂起起在确认窗口内保留记录、稍后重新查询，
// 而不是立刻丢弃（否则服务端随后提交的状态将无人补偿清除）。
const PENDING_CONFIRM_WINDOW_MS = 60 * 1000;
// 宿主层面确定性失败（插件级权限拒绝、URL 不在白名单、宿主未就绪、被取消）：
// 这类错误不会因 30s 后重试而自愈，必须停止外层无界重试循环。
const HOST_PERMANENT_ERROR_RE =
  /\bPLUGIN_(?:PERMISSION_DENIED|URL_NOT_ALLOWED|CANCELLED|NOT_READY)\b/;

// 默认模板：图标由独立的「状态图标」设置项控制。
const DEFAULT_TEMPLATE = "Listening {title} - {artist}";

// 模板占位符；只识别这些键。
const PLACEHOLDER_RE = /\{(title|artist|album|state|by)\}/g;
// 合法播放状态；其余（buffering/loading/未知）保留上一状态。
const KNOWN_STATES = new Set(["playing", "paused", "stopped"]);

// ── 宿主 API 存在性检查 ──────────────────────────────────────────────────
if (
  typeof splayer === "undefined" ||
  !splayer ||
  typeof splayer.register !== "function" ||
  typeof splayer.getSetting !== "function" ||
  typeof splayer.request !== "function" ||
  !splayer.player ||
  typeof splayer.player.on !== "function" ||
  typeof splayer.onSettingChange !== "function" ||
  !splayer.log ||
  typeof splayer.log.info !== "function"
) {
  throw new Error(
    "GitTune: 宿主未提供所需的 splayer API（register/getSetting/request/player.on/onSettingChange/log）",
  );
}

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
      description: "显示在文字前的图标；支持单个 emoji 或 :shortcode:，留空不显示",
      placeholder: "🎵 或 :music_note:",
      default: "",
    },
    {
      key: "duration",
      type: "number",
      label: "状态持续时间（分钟）",
      description:
        "切歌重置 expiresAt；播放期间在到期前自动续期，到期由 GitHub 自动过期。0 表示不设置 expiresAt",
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
let syncGeneration = 0;
let syncQueue = Promise.resolve();
let refreshTimer = null; // 播放期间用于续期 expiresAt 或失败重试的定时器
let noTokenWarned = false; // 未配置 Token 时只提示一次，避免刷屏
let writeFailureCount = 0; // 连续写入失败次数，用于退避（仅写入通道）
// 每个 Token 最近一次读到的「非空」可见性快照（容量受 MAX_TRACKED_TOKENS 限制）：
// 清除自身状态后 GitHub 侧状态为空，直接读到的将是 null/false，
// 回退到该快照可避免把「仅组织可见」的下一首写入静默改成公开。
// 写入前始终重新读取当前状态，不使用 TTL 缓存，避免历史公开范围覆盖用户刚设置的组织限制。
const lastKnownVisibility = new Map(); // tokenHash -> { organizationId, limitedAvailability }
// 超时/网络/5xx 等不确定是否已被 GitHub 提交的写入尝试：每次实际发出且
// 结果不确定的尝试各保存一条（不同尝试的 expiresAt 可能不同），清除前与
// 已确认写入一起做归属校验，避免 duration=0 的请求在客户端超时后才被服务端
// 提交而永久残留。
const pendingWrites = new Map(); // tokenHash -> [{ message, emoji, expiresAt, organizationId, limitedAvailability, atMs }]
// 每个 Token 的限流等待截止时间（毫秒时间戳）：所有请求入口在发送前统一检查，
// 播放/设置事件只能更新待同步内容，不能提前发请求或缩短等待。
const rateLimitUntilByToken = new Map(); // tokenHash -> untilMs
let hostPermWarned = false; // 宿主级永久失败只警告一次，避免刷屏
let staleClearTimer = null; // 旧账号清除失败的独立退避定时器（不随 invalidateSync 清除）
let staleClearTokens = new Set(); // 待重试清除的旧 Token
let staleClearFailures = 0; // 旧账号清除连续失败次数，用于退避
// 主清除通道失败计数（写入通道不共享此项，避免 Token A 的清除失败把 B 的写入退避撑大）：
let clearStatusFailureCount = 0;
// 最近一次成功写入的 Token（明文，仅内存，不落盘）：LRU 淘汰时保护该 Token 的
// 去重/清除记录，防止其记录被挤出后 push() 清除守卫误判「没写过」而跳过清除。
let activeToken = "";

// 每个 Token 最近一次成功写入的内容与时间；用于去重、续期与「是否写过」判断。
// 与 statusTokens 同步维护，避免把「是否写过」与「写的是什么」混在单一状态里。
const appliedStatuses = new Map(); // tokenHash -> { key, writtenAtMs, expiresAtMs }

// 仅在当前插件进程内跟踪「实际写入过状态」的 Token，用于清理。
// 模块加载时不预置配置 Token：只有真正写入过，才可能承载本插件设置的状态。
const statusTokens = new Set();

// ── 错误类型 ─────────────────────────────────────────────────────────────
class GitTuneHttpError extends Error {
  constructor(message, options) {
    super(message);
    this.name = "GitTuneHttpError";
    const opts = options || {};
    this.status = opts.status;
    this.retryable = opts.retryable === true;
    this.rateLimited = opts.rateLimited === true;
    this.retryAfterMs = opts.retryAfterMs;
  }
}

// ── 工具：通用 ───────────────────────────────────────────────────────────
function asTrimmedString(value) {
  return typeof value === "string" ? value.trim() : "";
}

function errText(err) {
  if (err === undefined || err === null) return "未知错误";
  if (typeof err === "string") return redactSecrets(err);
  if (typeof err.message === "string" && err.message) {
    return redactSecrets(err.message);
  }
  try {
    const s = JSON.stringify(err);
    return redactSecrets(s && s !== "{}" ? s : String(err));
  } catch (_) {
    return redactSecrets(String(err));
  }
}

// 避免错误对象携带的 Authorization/Bearer 等敏感信息进入日志
function redactSecrets(text) {
  return String(text)
    .replace(/Bearer\s+[^\s"',}]+/gi, "Bearer ***")
    .replace(/(["']?Authorization["']?\s*[:=]\s*["']?)[^"',}\s]+/gi, "$1***");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout(promise, ms, label) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(
        new GitTuneHttpError(`${label} 超时（${ms}ms）`, { retryable: true }),
      );
    }, ms);
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function headerValue(headers, name) {
  if (!headers || typeof headers !== "object") return undefined;
  if (typeof headers.get === "function") {
    const v = headers.get(name);
    if (v !== undefined && v !== null) return v;
  }
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) return headers[key];
  }
  return undefined;
}

function parseRetryAfter(value) {
  if (value === undefined || value === null || value === "") return undefined;
  const s = String(value).trim();
  if (/^\d+$/.test(s)) return Number(s) * 1000;
  const ts = Date.parse(s);
  if (Number.isFinite(ts)) {
    const delta = ts - Date.now();
    return delta > 0 ? delta : 0;
  }
  return undefined;
}

function hashToken(token) {
  let h = 5381;
  for (let i = 0; i < token.length; i += 1) {
    h = ((h << 5) + h + token.charCodeAt(i)) >>> 0;
  }
  return h.toString(16);
}

// 记录某 Token 的限流等待截止时间；多个请求入口共享，只延长不缩短。
function noteRateLimitDeadline(token, retryAfterMs) {
  if (!token || !Number.isFinite(retryAfterMs) || retryAfterMs <= 0) return;
  const tokenHash = hashToken(token);
  const untilMs = Date.now() + retryAfterMs;
  const prev = rateLimitUntilByToken.get(tokenHash) || 0;
  rateLimitUntilByToken.delete(tokenHash);
  rateLimitUntilByToken.set(tokenHash, Math.max(prev, untilMs));
  while (rateLimitUntilByToken.size > MAX_TRACKED_TOKENS) {
    const oldest = rateLimitUntilByToken.keys().next().value;
    rateLimitUntilByToken.delete(oldest);
  }
}

function rateLimitRemainingMs(token) {
  if (!token) return 0;
  const tokenHash = hashToken(token);
  const untilMs = rateLimitUntilByToken.get(tokenHash);
  if (!untilMs) return 0;
  const remaining = untilMs - Date.now();
  if (remaining <= 0) {
    rateLimitUntilByToken.delete(tokenHash);
    return 0;
  }
  return remaining;
}

function trackToken(token) {
  if (!token) return;
  statusTokens.delete(token);
  statusTokens.add(token);
  while (statusTokens.size > MAX_TRACKED_TOKENS) {
    const oldest = statusTokens.values().next().value;
    // 保护最近一次成功写入的 Token：其去重/清除记录被淘汰后，pause/stop
    // 清除会被 `if (!appliedFor(c.token)) return;` 守卫静默跳过，duration=0
    // 时 GitHub 状态永久泄漏。改为淘汰最旧的非活跃 Token；活跃 Token 始终
    // 只占一个槽位，其余 MAX_TRACKED_TOKENS-1 个槽位照常轮转。
    const activeHash = activeToken ? hashToken(activeToken) : "";
    let victim = oldest;
    if (victim && hashToken(victim) === activeHash) {
      victim = "";
      for (const candidate of statusTokens) {
        if (hashToken(candidate) !== activeHash) {
          victim = candidate;
          break;
        }
      }
    }
    if (!victim) break;
    statusTokens.delete(victim);
    appliedStatuses.delete(hashToken(victim));
    lastKnownVisibility.delete(hashToken(victim));
    pendingWrites.delete(hashToken(victim));
  }
}

function appliedFor(token) {
  if (!token) return undefined;
  const tokenHash = hashToken(token);
  const entry = appliedStatuses.get(tokenHash);
  if (!entry) return undefined;
  // 自然过期后条目失效：GitHub 侧状态已消失，本插件不应再把它当成「自己写过」
  // 而去清除（可能误清用户后来手动设定的状态），也不要用它去重。
  if (
    entry.expiresAtMs > 0 &&
    Number.isFinite(entry.expiresAtMs) &&
    Date.now() >= entry.expiresAtMs
  ) {
    appliedStatuses.delete(tokenHash);
    return undefined;
  }
  return entry;
}

function forgetApplied(token) {
  if (token) appliedStatuses.delete(hashToken(token));
}

function rememberApplied(token, key, writtenAtMs, durationMin, written) {
  if (!token) return;
  const tokenHash = hashToken(token);
  const w = written || {};
  // delete + set：保持 Map 的插入顺序与 statusTokens 的 LRU 顺序一致。
  appliedStatuses.delete(tokenHash);
  appliedStatuses.set(tokenHash, {
    key,
    writtenAtMs,
    // expiresAtMs=0 表示无自然过期（duration=0 时由 GitHub 处理）；无过期时
    // 仍给一个宽松上限供 appliedFor 判定「已自然失效」，避免隔几小时暂停
    // 再发清除请求误清掉用户手动设定的新状态。
    expiresAtMs:
      durationMin > 0
        ? writtenAtMs + durationMin * 60 * 1000
        : writtenAtMs + APPLIED_NO_EXPIRY_LIFETIME_MS,
    // 成功写入时发送的状态信息，供清除前校验当前远端状态（含可见组织与
    // Busy 标记）是否仍属于本插件。
    message: typeof w.message === "string" ? w.message : "",
    emoji: typeof w.emoji === "string" ? w.emoji : "",
    expiresAt: typeof w.expiresAt === "string" ? w.expiresAt : null,
    organizationId:
      typeof w.organizationId === "string" && w.organizationId
        ? w.organizationId
        : null,
    limitedAvailability: w.limitedAvailability === true,
  });
  // 成功写入不能证明此前超时/网络失败、结果不确定的尝试不会被服务端稍后
  // 提交：保留这些挂起记录，供清除时继续比对（否则较早的尝试晚到提交后会
  // 因与最新记录不符而被当作「用户状态」跳过清除）。无挂起记录时此处无操作。
  activeToken = token;
  while (appliedStatuses.size > MAX_TRACKED_TOKENS) {
    // 同 trackToken：保护活跃 Token 的记录不被 LRU 淘汰。活跃条目由
    // trackToken 先行淘汰其非活跃项，这里只需跳过活跃头目。
    const activeHash = activeToken ? hashToken(activeToken) : "";
    let victim = "";
    for (const candidate of appliedStatuses.keys()) {
      if (candidate !== activeHash) {
        victim = candidate;
        break;
      }
    }
    if (!victim) break;
    appliedStatuses.delete(victim);
  }
}

// 记录一次实际发出且「结果不确定」的写入尝试（超时/网络/5xx）：服务端可能
// 已提交该次 payload。同一 Token 保留每次不同尝试的记录；后续确定未提交的
// 失败（限流、鉴权、GraphQL 错误）不会删除这些记录。
function rememberPendingWrite(token, written) {
  if (!token || !written) return;
  const tokenHash = hashToken(token);
  const record = {
    message: typeof written.message === "string" ? written.message : "",
    emoji: typeof written.emoji === "string" ? written.emoji : "",
    expiresAt: typeof written.expiresAt === "string" ? written.expiresAt : null,
    organizationId:
      typeof written.organizationId === "string" && written.organizationId
        ? written.organizationId
        : null,
    limitedAvailability: written.limitedAvailability === true,
    atMs: Date.now(),
  };
  const list = pendingWrites.get(tokenHash) || [];
  const duplicate = list.find(
    (item) =>
      item.message === record.message &&
      item.emoji === record.emoji &&
      item.expiresAt === record.expiresAt &&
      item.organizationId === record.organizationId &&
      item.limitedAvailability === record.limitedAvailability,
  );
  if (duplicate) {
    duplicate.atMs = record.atMs;
    return;
  }
  list.push(record);
  // 每次写入最多 MAX_RETRIES+1 次实际尝试；多保留少量以覆盖多次写入。
  while (list.length > MAX_RETRIES + 2) list.shift();
  pendingWrites.delete(tokenHash);
  pendingWrites.set(tokenHash, list);
  // 纳入状态 Token 跟踪：停止/更换 Token 时同样会走归属校验后的清除。
  trackToken(token);
  while (pendingWrites.size > MAX_TRACKED_TOKENS) {
    const activeHash = activeToken ? hashToken(activeToken) : "";
    let victim = "";
    for (const candidate of pendingWrites.keys()) {
      if (candidate !== tokenHash && candidate !== activeHash) {
        victim = candidate;
        break;
      }
    }
    if (!victim) break;
    pendingWrites.delete(victim);
  }
}

// 返回该 Token 仍有效的全部挂起写入记录（超过宽松存活期的丢弃）。
function pendingWritesFor(token) {
  if (!token) return [];
  const tokenHash = hashToken(token);
  const list = pendingWrites.get(tokenHash);
  if (!list || list.length === 0) return [];
  const now = Date.now();
  const valid = list.filter(
    (item) => now - item.atMs <= APPLIED_NO_EXPIRY_LIFETIME_MS,
  );
  if (valid.length === 0) {
    pendingWrites.delete(tokenHash);
    return [];
  }
  if (valid.length !== list.length) pendingWrites.set(tokenHash, valid);
  return valid;
}

// 清除的唯一前置条件：本进程在该 Token 上留有本插件写入记录——已确认成功写入，
// 或结果不确定、尚待远端状态比对确认的挂起写入。从未写入过（例如首次配置 Token
// 时播放器恰好暂停/停止）的 Token 没有任何记录，绝不清除 GitHub 上可能存在的
// 用户手工状态；即使有记录，真正发送清除前仍须逐字段匹配远端当前状态。
function hasPluginStatusRecord(token) {
  if (!token) return false;
  if (appliedFor(token)) return true;
  return pendingWritesFor(token).length > 0;
}

function forgetPendingWrite(token) {
  if (token) pendingWrites.delete(hashToken(token));
}

// ── 工具：读取设置 ───────────────────────────────────────────────────────
function parseDuration(value) {
  // 仅接受数字与十进制数字字符串；布尔/数组/十六进制等一律视为非法用默认值
  if (value === undefined || value === null) return DEFAULT_DURATION_MIN;
  if (typeof value === "boolean" || Array.isArray(value)) {
    return DEFAULT_DURATION_MIN;
  }
  if (typeof value === "string" && value.trim() === "") {
    return DEFAULT_DURATION_MIN;
  }
  if (typeof value === "object") return DEFAULT_DURATION_MIN;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return DEFAULT_DURATION_MIN;
  }
  // 十六进制/科学计数等非十进制简单表示不予接受
  if (typeof value === "string" && !/^-?\d+(\.\d+)?$/.test(value.trim())) {
    return DEFAULT_DURATION_MIN;
  }
  return Math.min(MAX_DURATION_MIN, Math.max(MIN_DURATION_MIN, parsed));
}

// Unicode emoji-sequences.txt 中全部 RGI_Emoji_Tag_Sequence（Emoji 16.0 起
// 仅英格兰、苏格兰、威尔士三条）；其他标签序列（如 U+E0021 "!" 标签）不是
// 合法旗帜 emoji，不接受。
const FLAG_TAG_SEQUENCES = new Set([
  "\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}", // 英格兰
  "\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}", // 苏格兰
  "\u{1F3F4}\u{E0067}\u{E0062}\u{E0077}\u{E006C}\u{E0073}\u{E007F}", // 威尔士
]);

// 校验是否为「单个 emoji 序列」：基础码点 + 可选 VS16/肤色 + 可选 ZWJ 续接；
// 两 RI 旗帜；键帽含 U+20E3。标签旗帜序列由 FLAG_TAG_SEQUENCES 白名单校验。
const EMOJI_SINGLE_RE =
  /^(?:[©®™\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2190}-\u{21FF}\u{2B00}-\u{2BFF}\u{2300}-\u{23FF}](?:\u{FE0F})?(?:[\u{1F3FB}-\u{1F3FF}])?(?:\u{200D}(?:[©®™\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2190}-\u{21FF}\u{2B00}-\u{2BFF}\u{2300}-\u{23FF}](?:\u{FE0F})?(?:[\u{1F3FB}-\u{1F3FF}])?))*|[\u{1F1E6}-\u{1F1FF}]{2}|[0-9#*](?:\u{FE0F})?\u{20E3})$/u;

function sanitizeEmoji(value) {
  const s = asTrimmedString(value);
  if (!s) return "";
  // 允许 GitHub emoji shortcode，如 :music_note:
  if (/^:[A-Za-z0-9_+-]+:$/.test(s)) return s;
  // emoji 不应包含空白
  if (/\s/.test(s)) return "";
  const points = Array.from(s);
  // 单个 emoji（含 ZWJ 组合/肤色/变体选择符）码点数上限放宽到 12
  if (points.length > 12) return "";
  // 标签旗帜序列只接受 Unicode 数据列出的合法 RGI 序列
  if (FLAG_TAG_SEQUENCES.has(s)) return s;
  return EMOJI_SINGLE_RE.test(s) ? s : "";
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
    emoji: sanitizeEmoji(splayer.getSetting("statusEmoji")),
  };
}

// ── 工具：把模板里的占位符替换成真实值 ───────────────────────────────────
function truncateByCodePoint(text, max) {
  // 按 Unicode 码点截断，避免切断代理对（emoji）产生乱码。
  const points = Array.from(text);
  return points.length <= max ? text : points.slice(0, max).join("");
}

function tidyStatusText(text, template, artistEmpty) {
  let s = String(text).replace(/\t/g, " ").replace(/[ \t]{2,}/g, " ").trim();

  // 反复清除「只剩空白」的括号对，如 ()、[]、【】、（）、<>
  let prev;
  do {
    prev = s;
    s = s.replace(/\(\s*\)|\[\s*\]|【\s*】|（\s*）|<\s*>/g, "");
  } while (s !== prev);

  // 合并被空白分隔的连续分隔符（如 "· ·"、"- -"、"· -"）
  s = s.replace(/([·\-–—|])(?:\s+[·\-–—|])+/g, "$1");
  // 去掉行尾孤立的连接词：仅在模板含 "by {artist}" 且 {artist} 实际为空时，
  // 才删除该连接词，避免误杀以 "By" 结尾的合法歌名/艺人名（如 "Stand By"）。
  if (
    artistEmpty &&
    template &&
    /\bby\s*\{\s*artist\s*\}/i.test(template)
  ) {
    s = s.replace(/\s+by\s*$/i, "");
  }
  // 去掉首尾分隔符及其两侧空白
  s = s.replace(/^[\s·\-–—|]+/, "").replace(/[\s·\-–—|]+$/, "");
  // 收尾压缩空白
  s = s.replace(/\s{2,}/g, " ").trim();
  return s;
}

function buildStatusText(template) {
  const title =
    currentTrack && typeof currentTrack.title === "string"
      ? currentTrack.title
      : "";
  const values = {
    title,
    artist: currentArtist,
    album: currentAlbum,
    state: playbackState,
    by: "using SPlayer-Next",
  };
  const replaced = template.replace(PLACEHOLDER_RE, (placeholder) => {
    const key = placeholder.slice(1, -1);
    const v = values[key];
    return typeof v === "string" ? v : "";
  });
  const tidy = tidyStatusText(
    replaced,
    template,
    values.artist.trim() === "",
  );
  const truncated = truncateByCodePoint(tidy, MAX_STATUS_LEN);
  // 截断后再收尾一次，去掉截断点新露出的悬挂分隔符（如 " -"）
  return truncated.replace(/[\s·\-–—|]+$/, "").trim();
}

// ── GitHub GraphQL 调用封装 ──────────────────────────────────────────────
// 单次请求：解析响应、区分限流/鉴权/网络错误，产出带标注的 GitTuneHttpError。
async function requestOnce(token, payload, options) {
  const opts = options || {};
  const requireMutationStatus = opts.requireMutationStatus !== false;
  const allowNullMutationStatus = opts.allowNullMutationStatus === true;
  // 统一入口检查：限流等待期限内不发送任何请求（包括可见性查询、写入、
  // 清除与后台重试），由调用方按 retryAfterMs 推迟到期限之后。
  const rateLimitWaitMs = rateLimitRemainingMs(token);
  if (rateLimitWaitMs > 0) {
    throw new GitTuneHttpError(
      `GitHub 限流等待中（剩余 ${Math.ceil(rateLimitWaitMs / 1000)}s）`,
      {
        retryable: true,
        rateLimited: true,
        retryAfterMs: rateLimitWaitMs,
      },
    );
  }
  let resp;
  try {
    resp = await withTimeout(
      splayer.request(GITHUB_GRAPHQL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        responseType: "json",
      }),
      REQUEST_TIMEOUT_MS,
      "GitHub 请求",
    );
  } catch (err) {
    if (err instanceof GitTuneHttpError) throw err;
    const text = errText(err);
    if (HOST_PERMANENT_ERROR_RE.test(text)) {
      // 宿主级确定性失败（network 权限被拒 / URL 不在白名单 / 宿主未就绪 /
      // 被取消）不会因 30s 后重试自愈，标记为不可重试并只警告一次，避免外层
      // 30s→60s→…→300s 的无界重试循环。
      if (!hostPermWarned) {
        hostPermWarned = true;
        splayer.log.warn("GitTune: 宿主请求被拒绝，停止自动重试：", text);
      }
      throw new GitTuneHttpError(`GitHub 请求失败：${text}`, {
        retryable: false,
      });
    }
    // 其他网络层异常（DNS、断网、证书等）按可重试处理。
    throw new GitTuneHttpError(`GitHub 请求失败：${text}`, {
      retryable: true,
    });
  }

  if (!resp || typeof resp !== "object") {
    throw new GitTuneHttpError("GitHub 请求无响应对象", { retryable: true });
  }

  const status = Number(resp.status ?? resp.statusCode);
  if (!Number.isInteger(status) || status < 100 || status > 599) {
    throw new GitTuneHttpError(
      `GitHub 响应缺少有效状态码（原始值：${String(resp.status ?? resp.statusCode)}）`,
      { retryable: true },
    );
  }

  const rawBody = resp.body;
  let body = rawBody;
  let bodyParseFailed = false;
  if (typeof rawBody === "string") {
    try {
      body = JSON.parse(rawBody);
    } catch (_) {
      body = undefined;
      bodyParseFailed = true;
    }
  }

  const graphqlError =
    body && Array.isArray(body.errors) && body.errors.length > 0
      ? body.errors[0]
      : null;
  const bodyMessage =
    body && typeof body.message === "string" ? body.message : "";
  const mutationResult =
    body && body.data ? body.data.changeUserStatus : undefined;
  const hasMutationStatus =
    !!mutationResult &&
    Object.prototype.hasOwnProperty.call(mutationResult, "status");

  const headers = resp.headers || {};
  const remaining = headerValue(headers, "x-ratelimit-remaining");
  const retryAfterRaw = headerValue(headers, "retry-after");
  const graphqlRateLimited =
    graphqlError &&
    String(graphqlError.type || "").toUpperCase() === "RATE_LIMITED";
  const isRateLimitedBody =
    /rate limit/i.test(bodyMessage) ||
    (graphqlError && /rate limit/i.test(String(graphqlError.message || "")));
  const rateLimited =
    status === 429 ||
    graphqlRateLimited ||
    (status === 403 &&
      (String(remaining) === "0" || isRateLimitedBody));

  // 限流（含 429/GraphQL RATE_LIMITED/403 一级限流）优先于鉴权分支判断，
  // 并提供 retryAfterMs 供退避使用；一级限流读 x-ratelimit-reset。
  // 注意：非 2xx 且非限流时先走区间重试分支，避免 5xx 的 errors[] 被误判为不可重试。
  if (rateLimited) {
    let retryAfterMs = parseRetryAfter(retryAfterRaw);
    // 主额度（x-ratelimit-remaining: 0）耗尽时必须等到 x-ratelimit-reset；
    // 响应同时带 Retry-After 与 reset 时取两者较晚值，避免在 reset 前重试。
    // 主额度未耗尽（二级限流）时 reset 与本次等待无关，继续忽略 reset。
    const primaryExhausted = String(remaining) === "0";
    if (primaryExhausted) {
      const reset = headerValue(headers, "x-ratelimit-reset");
      if (reset !== undefined && reset !== null && reset !== "") {
        const resetTs = Number(reset);
        if (Number.isFinite(resetTs)) {
          const resetMs = Math.max(0, resetTs * 1000 - Date.now());
          retryAfterMs = Number.isFinite(retryAfterMs)
            ? Math.max(retryAfterMs, resetMs)
            : resetMs;
        }
      }
    }
    if (!Number.isFinite(retryAfterMs)) {
      // 无有效等待头的二级限流（403/429）GitHub 要求至少等待一分钟，
      // 交给外层调度（超过内层 15s 上限会直接放弃本轮）。
      retryAfterMs = SECONDARY_RATE_LIMIT_MIN_WAIT_MS;
    }
    retryAfterMs = Math.max(0, retryAfterMs);
    noteRateLimitDeadline(token, retryAfterMs);
    throw new GitTuneHttpError(`GitHub 限流（HTTP ${status}）`, {
      status,
      retryable: true,
      rateLimited: true,
      retryAfterMs,
    });
  }

  if (status === 401) {
    throw new GitTuneHttpError("GitHub 鉴权失败（HTTP 401）：token 无效或已撤销", {
      status,
      retryable: false,
    });
  }
  if (status === 403) {
    const detail =
      bodyMessage ||
      (graphqlError && graphqlError.message) ||
      "token 权限不足或被组织策略拒绝（403）";
    throw new GitTuneHttpError(`GitHub 拒绝（HTTP ${status}）：${detail}`, {
      status,
      retryable: false,
    });
  }

  // 非 2xx 且非限流/鉴权：408/5xx 可重试，其余不可重试
  if (status < 200 || status >= 300) {
    throw new GitTuneHttpError(`GitHub HTTP ${status}`, {
      status,
      retryable: status >= 500 || status === 408,
    });
  }

  if (requireMutationStatus) {
    if (hasMutationStatus) {
      // 部分错误但 mutation 已返回 status：写入按成功处理，但保留日志。
      if (graphqlError) {
        splayer.log.warn(
          "GitTune: GraphQL 返回部分错误，但状态写入已成功：",
          errText(graphqlError),
        );
      }
      if (mutationResult.status === null && !allowNullMutationStatus) {
        throw new GitTuneHttpError(
          "GitHub 返回的 changeUserStatus.status 为 null",
          { status, retryable: false },
        );
      }
      return body;
    }

    if (graphqlError) {
      throw new GitTuneHttpError(
        `GitHub GraphQL 错误：${graphqlError.message || graphqlError.type || "未知"}`,
        { status, retryable: false },
      );
    }

    const raw =
      typeof rawBody === "string"
        ? rawBody.slice(0, 200)
        : body
          ? JSON.stringify(body).slice(0, 200)
          : "";
    throw new GitTuneHttpError(
      bodyParseFailed
        ? `GitHub 响应不是有效 JSON（HTTP ${status}${raw ? `，原文：${raw}` : ""}）`
        : `GitHub 响应缺少 changeUserStatus.status（HTTP ${status}${raw ? `，原文：${raw}` : ""}）`,
      { status, retryable: false },
    );
  }

  // 查询类请求（如读取当前状态可见性）：只需要 data，不要求 changeUserStatus。
  if (graphqlError) {
    throw new GitTuneHttpError(
      `GitHub GraphQL 错误：${graphqlError.message || graphqlError.type || "未知"}`,
      { status, retryable: false },
    );
  }
  if (!body || !body.data || typeof body.data !== "object") {
    throw new GitTuneHttpError(`GitHub 响应缺少 data（HTTP ${status}）`, {
      status,
      retryable: false,
    });
  }
  return body;
}

// 计算一次失败是否应重试及等待时长：不可重试、已达重试上限，或服务端要求
// 等待超过内层上限（RETRY_MAX_DELAY_MS）时返回 null（放弃本轮，交由外层事件
// 或状态级退避重试），否则返回夹紧后的毫秒数。
function retryDelayFor(err, attempt) {
  if (!err || err.retryable !== true || attempt >= MAX_RETRIES) return null;
  if (
    Number.isFinite(err.retryAfterMs) &&
    err.retryAfterMs > RETRY_MAX_DELAY_MS
  ) {
    return null;
  }
  let delay = err.retryAfterMs;
  if (!Number.isFinite(delay) || delay < 0) {
    delay = RETRY_BASE_MS * 2 ** attempt + Math.floor(Math.random() * 250);
  }
  return Math.min(Math.max(delay, 250), RETRY_MAX_DELAY_MS);
}

// 有限重试：仅对可重试错误退避重试（超时/网络/5xx/408/限流），语义错误直接抛出。
async function githubCall(token, payload, options) {
  let attempt = 0;
  for (; ;) {
    try {
      return await requestOnce(token, payload, options);
    } catch (err) {
      const delay = retryDelayFor(err, attempt);
      if (delay === null) throw err;
      attempt += 1;
      splayer.log.debug(
        `GitTune: 请求失败，将在 ${delay}ms 后重试（${attempt}/${MAX_RETRIES}）：${errText(err)}`,
      );
      await sleep(delay);
    }
  }
}

// 读取当前状态（消息、emoji、到期时间与可见性），用于写入前保留范围与清除前归属校验。
const STATUS_VISIBILITY_QUERY = `
  query StatusVisibility {
    viewer {
      status {
        message
        emoji
        expiresAt
        organization { id }
        indicatesLimitedAvailability
      }
    }
  }
`;

async function readCurrentStatus(token) {
  const body = await githubCall(
    token,
    { query: STATUS_VISIBILITY_QUERY },
    { requireMutationStatus: false },
  );
  const viewer = body && body.data ? body.data.viewer : undefined;
  if (!viewer) {
    throw new GitTuneHttpError("GitHub 未返回 viewer 状态", {
      status: 200,
      retryable: false,
    });
  }
  return viewer.status || null;
}

function rememberVisibility(tokenHash, organizationId, limitedAvailability) {
  lastKnownVisibility.delete(tokenHash);
  lastKnownVisibility.set(tokenHash, { organizationId, limitedAvailability });
  while (lastKnownVisibility.size > MAX_TRACKED_TOKENS) {
    const activeHash = activeToken ? hashToken(activeToken) : "";
    let victim = "";
    for (const candidate of lastKnownVisibility.keys()) {
      if (candidate !== tokenHash && candidate !== activeHash) {
        victim = candidate;
        break;
      }
    }
    if (!victim) break;
    lastKnownVisibility.delete(victim);
  }
}

// 写入前始终重新读取当前可见范围：不使用 TTL 缓存，也不在读取失败时回退到
// 历史快照——历史公开快照可能覆盖用户刚在 GitHub 设置的组织限制。读取失败
// 时抛出可重试错误，由调用方推迟写入并稍后重试。只有成功确认当前无状态
// （status: null）时才回退到同 Token 的最后非空快照；从未读到过则采用
// GitHub 省略 organizationId 时的默认公开范围。
async function getStatusVisibility(token) {
  const tokenHash = hashToken(token);
  const status = await readCurrentStatus(token);
  if (!status) {
    const snapshot = lastKnownVisibility.get(tokenHash);
    return {
      tokenHash,
      organizationId: snapshot ? snapshot.organizationId : null,
      limitedAvailability: snapshot ? snapshot.limitedAvailability : false,
    };
  }
  const organizationId =
    status.organization && status.organization.id
      ? status.organization.id
      : null;
  const limitedAvailability = status.indicatesLimitedAvailability === true;
  rememberVisibility(tokenHash, organizationId, limitedAvailability);
  return { tokenHash, organizationId, limitedAvailability };
}

function sameExpiry(a, b) {
  const aEmpty = a === null || a === undefined || a === "";
  const bEmpty = b === null || b === undefined || b === "";
  if (aEmpty || bEmpty) return aEmpty && bEmpty;
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (Number.isFinite(ta) && Number.isFinite(tb)) return ta === tb;
  return String(a) === String(b);
}

// 当前远端状态是否仍是本插件写入的内容：message / emoji / expiresAt 之外，
// 还必须比对可见组织与 Busy 标记——用户只改了这两项之一时也属于手动修改，
// 应保留用户状态而不是清除。
function matchesWrittenStatus(current, written) {
  if (!current || !written) return false;
  const currentMessage =
    typeof current.message === "string" ? current.message : "";
  const currentEmoji = typeof current.emoji === "string" ? current.emoji : "";
  const writtenMessage =
    typeof written.message === "string" ? written.message : "";
  const writtenEmoji =
    typeof written.emoji === "string" ? written.emoji : "";
  const currentOrgId =
    current.organization && current.organization.id
      ? String(current.organization.id)
      : null;
  const writtenOrgId =
    typeof written.organizationId === "string" && written.organizationId
      ? written.organizationId
      : null;
  const currentBusy = current.indicatesLimitedAvailability === true;
  const writtenBusy = written.limitedAvailability === true;
  return (
    currentMessage === writtenMessage &&
    currentEmoji === writtenEmoji &&
    sameExpiry(current.expiresAt, written.expiresAt) &&
    currentOrgId === writtenOrgId &&
    currentBusy === writtenBusy
  );
}

// 设置/清除自定义状态。
// message 传 null/空表示清除（清除由 clearStatusNow 负责逐次校验）。
// 正时长下每次实际尝试发出前重新读取当前可见范围与 Busy 标记（读取失败时
// 不发送 mutation），并重新计算 expiresAt（重试可能跨越多秒，短时长不能沿用
// 旧时间戳；用户也可能在退避期间修改可见范围）。一次尝试只发送一次
// mutation；结果不确定的失败按实际尝试逐条登记挂起写入。
const SET_STATUS_MUTATION = `
  mutation SetStatus($message: String, $expiresAt: DateTime, $emoji: String, $organizationId: ID, $limitedAvailability: Boolean) {
    changeUserStatus(input: { message: $message, expiresAt: $expiresAt, emoji: $emoji, organizationId: $organizationId, limitedAvailability: $limitedAvailability }) {
      status { message expiresAt emoji }
    }
  }
`;

function buildSetStatusPayload(content, expiresAtIso, emoji, visibility) {
  return {
    query: SET_STATUS_MUTATION,
    variables: {
      message: content || null,
      expiresAt: expiresAtIso,
      emoji: emoji || null,
      organizationId:
        visibility && visibility.organizationId
          ? visibility.organizationId
          : null,
      limitedAvailability: !!(
        visibility && visibility.limitedAvailability
      ),
    },
  };
}

// 返回 { body, baseMs, expiresAtIso, visibility }：baseMs 为实际成功尝试的
// 构造时刻，用于续期基准；visibility 为该次尝试实际使用的可见范围。
// isCancelled 在每轮开始与每次真正发送 mutation 前复检：若等待可见范围查询
// 返回或失败重试期间用户停用了同步、切换了账号/代次，则返回 null 且不再
// 用旧 Token 发送歌曲信息。
async function setUserStatus(token, content, durationMin, emoji, isCancelled) {
  let attempt = 0;
  for (; ;) {
    if (isCancelled && isCancelled()) return null;
    const visibility = await getStatusVisibility(token);
    const baseMs = Date.now();
    const expiresAtIso =
      durationMin && durationMin > 0
        ? new Date(baseMs + durationMin * 60 * 1000).toISOString()
        : null;
    // 查询返回后、真正发出 mutation 前再次确认：查询期间可能已停用或换号。
    if (isCancelled && isCancelled()) return null;
    try {
      const body = await requestOnce(
        token,
        buildSetStatusPayload(content, expiresAtIso, emoji, visibility),
        { allowNullMutationStatus: content === "" },
      );
      return { body, baseMs, expiresAtIso, visibility };
    } catch (err) {
      // 写入超时/网络错误/5xx 时服务端可能已提交该次尝试的 mutation：按本次
      // 实际发出的 payload 登记挂起写入，供随后停止/切换 Token 时经归属校验
      // 补偿清除。后续确定未提交的失败（限流/鉴权/GraphQL 错误）不会删除
      // 这些记录；限流守卫拦截、从未发出的尝试也不会生成记录。
      if (
        content &&
        err &&
        err.retryable === true &&
        err.rateLimited !== true
      ) {
        rememberPendingWrite(token, {
          message: content,
          emoji: emoji || "",
          expiresAt: expiresAtIso,
          organizationId: visibility ? visibility.organizationId : null,
          limitedAvailability: !!(
            visibility && visibility.limitedAvailability
          ),
        });
      }
      const delay = retryDelayFor(err, attempt);
      if (delay === null) throw err;
      attempt += 1;
      splayer.log.debug(
        `GitTune: 写入失败，将在 ${delay}ms 后重试（${attempt}/${MAX_RETRIES}）：${errText(err)}`,
      );
      await sleep(delay);
    }
  }
}

// ── 续期定时器 ───────────────────────────────────────────────────────────
function clearRefreshTimer() {
  if (refreshTimer) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }
}

function scheduleRefreshFrom(entry, durationMin) {
  clearRefreshTimer();
  if (!playing || !playStateInitialized) return;
  if (!durationMin || durationMin <= 0) return;
  const totalMs = durationMin * 60 * 1000;
  const writtenAtMs =
    entry && Number.isFinite(entry.writtenAtMs)
      ? entry.writtenAtMs
      : Date.now();
  const expiresAtMs =
    entry && Number.isFinite(entry.expiresAtMs) && entry.expiresAtMs > 0
      ? entry.expiresAtMs
      : writtenAtMs + totalMs;
  const refreshAtMs =
    writtenAtMs + (expiresAtMs - writtenAtMs) * REFRESH_RATIO;
  // 去重命中时只安排「距离上次写入的 0.8×duration」剩余时间，绝不能从
  // 当前时刻重新计时，否则续期会晚于 GitHub 已收到的 expiresAt。
  const delay = Math.max(1000, Math.round(refreshAtMs - Date.now()));
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    if (playing && playStateInitialized) void push(true);
  }, delay);
  // 若宿主环境支持，避免定时器阻止进程退出
  if (refreshTimer && typeof refreshTimer.unref === "function") {
    refreshTimer.unref();
  }
}

function scheduleRetry(err, operation = 'write') {
  clearRefreshTimer();
  if (!playStateInitialized) return;
  // 服务端 retryAfter 不被 STATUS_RETRY_MAX_MS 截断（见常量注释）：二级限流
  // 要求等 10 分钟时就真的等 10 分钟，而不是 5 分钟后撞墙重试。
  const rawRetryAfter =
    err && Number.isFinite(err.retryAfterMs) ? err.retryAfterMs : 0;
  const retryAfter =
    rawRetryAfter > 0 && rawRetryAfter <= STATUS_RETRY_AFTER_MAX_MS
      ? rawRetryAfter
      : 0;
  const failureCount = operation === 'clear' ? clearStatusFailureCount : writeFailureCount;
  const backoff = Math.min(
    STATUS_RETRY_BASE_MS * 2 ** Math.max(0, failureCount - 1),
    STATUS_RETRY_MAX_MS,
  );
  const delay = Math.max(retryAfter, backoff, 5000);
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    if (playStateInitialized) void push(true);
  }, delay);
  if (refreshTimer && typeof refreshTimer.unref === "function") {
    refreshTimer.unref();
  }
}

// ── 队列 ─────────────────────────────────────────────────────────────────
function invalidateSync() {
  syncGeneration += 1;
  clearRefreshTimer();
  // 已应用状态按 Token 保存在 appliedStatuses 中，由成功写入更新，不在这里清空。
}

function enqueueSync(operation) {
  // 顺序执行；用 catch 吞掉异常保持队列可继续，返回的 promise 永不 reject。
  const run = syncQueue.then(() => operation());
  syncQueue = run.catch((err) => {
    splayer.log.error("GitTune 同步队列错误：", errText(err));
  });
  return syncQueue;
}

// ── 核心：上报一次 ───────────────────────────────────────────────────────
function push(forceRefresh) {
  const requestedGeneration = syncGeneration;
  return enqueueSync(async () => {
    // 首轮快照到达前不按默认状态推送/清除，避免误清用户已有状态。
    if (!playStateInitialized) return;
    const c = cfg();
    if (!c.enabled) {
      clearRefreshTimer();
      return;
    }
    if (!c.token) {
      clearRefreshTimer();
      if (!noTokenWarned) {
        noTokenWarned = true;
        splayer.log.warn("GitTune: 未配置 GitHub Token，跳过同步");
      }
      return;
    }
    noTokenWarned = false;

    const text = buildStatusText(c.template);
    const shouldClear =
      playbackState === "stopped" || (!playing && !c.showPaused) || !text;

    if (shouldClear) {
      clearRefreshTimer();
      // 仅清除本插件写入（或结果不确定、经远端比对确认）且仍匹配的状态：
      // 没有记录的 Token（含首次配置、或停用后记录已清理）绝不发清除请求。
      if (!hasPluginStatusRecord(c.token)) return;
      // 清除不受 generation 限制：旧事件排队的清除仍然有效；若之后有更新的
      // 播放/设置事件，它会在队列中随后写入或重新决策。清除是幂等的，
      // 其失败重试也不受 generation 限制——否则 duration 回调 invalidateSync
      // 后、stopped/paused 且 !showPaused 时不补 push，清除重试会被静默丢弃。
      const result = await clearStatusNow(c.token);
      if (!result.ok && result.retryable) {
        clearStatusFailureCount += 1;
        scheduleRetry(result, 'clear');
      }
      return;
    }

    // 写入：过期代际直接丢弃，避免旧文本覆盖新状态。
    if (requestedGeneration !== syncGeneration) return;

    // 去重：文本、播放态、图标、时长、Token 任一变化都需重新上报。
    const key = [
      text,
      playing,
      c.emoji,
      c.duration,
      hashToken(c.token),
    ].join("|");
    const applied = appliedFor(c.token);
    if (!forceRefresh && applied && key === applied.key) {
      // 内容和配置都没变：按上次写入的 expiresAt 计算剩余续期时间。
      scheduleRefreshFrom(applied, c.duration);
      return;
    }

    try {
      const written = await setUserStatus(
        c.token,
        text,
        c.duration,
        c.emoji,
        () => !isWriteTargetCurrent(c.token, requestedGeneration),
      );
      // 等待可见范围查询或失败重试期间同步被停用/换号，且尚未真正发出
      // mutation：放弃本次写入，绝不再用旧 Token 发布歌曲信息。
      if (!written) {
        splayer.log.debug(
          "GitTune: 同步已停用或账号/代次已变化，放弃本次写入",
        );
        return;
      }
      const { baseMs, expiresAtIso, visibility } = written;
      // 续期基准用实际成功尝试的构造时刻（baseMs），与 GitHub 实际收到的
      // expiresAt 一致；若用响应完成时刻，慢请求会把续期点整体后移、可能晚于 expiresAt。
      trackToken(c.token);
      // 即使写入期间配置/播放状态改变，该账号状态也已写入；记录实际内容
      // （含该次尝试实际使用的可见组织与 Busy 标记），供后续清除判断与去重使用。
      // 是否安排续期则只由最新事件决定。
      rememberApplied(c.token, key, baseMs, c.duration, {
        message: text,
        emoji: c.emoji,
        expiresAt: expiresAtIso,
        organizationId: visibility ? visibility.organizationId : null,
        limitedAvailability: !!(visibility && visibility.limitedAvailability),
      });
      writeFailureCount = 0;
      if (requestedGeneration === syncGeneration) {
        scheduleRefreshFrom(appliedFor(c.token), c.duration);
      }
      splayer.log.debug(
        "GitTune: 已同步 →",
        text,
        c.duration ? `(持续 ${c.duration} 分钟)` : "(由 GitHub 处理过期)",
      );
    } catch (err) {
      splayer.log.error("GitTune 同步失败：", errText(err));
      // 结果不确定的写尝试已在 setUserStatus 内按每次实际发出的尝试逐条登记
      // 为挂起写入（后续确定未提交的失败不会删除这些记录）。
      // 非可重试错误（401/403/参数错误）不再无限重试；瞬时失败按退避重试，
      // 避免状态一直停留在上一首。
      if (
        requestedGeneration === syncGeneration &&
        err &&
        err.retryable === true
      ) {
        writeFailureCount += 1;
        scheduleRetry(err, 'write');
      }
    }
  });
}

// ── 清除状态 ─────────────────────────────────────────────────────────────
function cleanupClearedToken(token) {
  statusTokens.delete(token);
  forgetApplied(token);
  forgetPendingWrite(token);
  staleClearTokens.delete(token);
}

function handleClearFailure(authToken, err) {
  // 确定性鉴权失败（token 已撤销/无权）时不再追踪，避免反复重试刷屏；
  // 同时忘记已应用状态，防止每个停止/暂停事件都重复发起必败请求。
  if (
    err &&
    (err.status === 401 || err.status === 403) &&
    !err.rateLimited
  ) {
    cleanupClearedToken(authToken);
  }
  splayer.log.warn("GitTune 清除状态失败：", errText(err));
  return {
    ok: false,
    retryable: !!(err && err.retryable === true),
    retryAfterMs: err && err.retryAfterMs,
  };
}

// 一次写入尝试是否仍指向当前配置：同步仍启用、账号未换、同步代次未变。
// 用于在每次真正发送播放状态前复检；清除路径不使用此判定（旧账号仍需清理）。
function isWriteTargetCurrent(token, generation) {
  if (generation !== syncGeneration) return false;
  const activeConfig = cfg();
  return activeConfig.enabled && activeConfig.token === token;
}

// 旧账号清除使用的配置判定：用户可能在任何等待期间把配置切回该 Token。
function isTokenActiveAgain(token) {
  const activeConfig = cfg();
  return activeConfig.enabled && activeConfig.token === token;
}

// 三条清除路径（暂停/停止、旧账号清理、后台重试）共用：
// 1) 丢弃已过期或没有记录的清除任务；
// 2) 每次实际发送清除 mutation 前重新读取当前远端状态，确认仍与插件已确认
//    写入或任一有效挂起写入记录一致（message/emoji/expiresAt/可见组织/Busy
//    标记）；用户已手动修改的状态一律保留并停止追踪；
// 3) 一次清除尝试只发送一次 mutation；可重试失败退避后从状态查询与归属校验
//    重新进入，不直接重发 mutation，避免退避期间用户新设的状态被清除；
// 4) 旧账号清除传入 cancelIfActive：每次实际发送前（含状态读取返回后）确认
//    Token 未恢复启用，恢复启用则只取消旧账号清除任务。
async function clearStatusNow(token, options) {
  const authToken = asTrimmedString(token);
  // enabled=false 时仍允许用传入 token 清除；没有 token 时绝不发请求。
  if (!authToken) return { ok: false, retryable: false };
  const cancelIfActive =
    options && typeof options.cancelIfActive === "function"
      ? options.cancelIfActive
      : null;
  // 前置条件：仅清除本插件留下且仍匹配的记录；无记录时连状态查询都不发。
  // 已过期或从未记录的 Token（含刚停用后记录已被清理、仅改设置重新触发 push
  // 的场景）在这里直接丢弃清除任务，不会误清用户手工状态或重复发送清除。
  if (!hasPluginStatusRecord(authToken)) {
    cleanupClearedToken(authToken);
    return { ok: true, retryable: false, skipped: true };
  }

  let attempt = 0;
  for (; ;) {
    if (cancelIfActive && cancelIfActive()) {
      staleClearTokens.delete(authToken);
      clearStatusFailureCount = 0;
      splayer.log.debug("GitTune: Token 已恢复启用，取消旧账号清除");
      return { ok: true, retryable: false, skipped: true, cancelled: true };
    }
    let current;
    try {
      current = await readCurrentStatus(authToken);
    } catch (err) {
      return handleClearFailure(authToken, err);
    }
    // 等待状态查询返回期间用户可能把配置切回该 Token：发送 mutation 前重新确认。
    if (cancelIfActive && cancelIfActive()) {
      staleClearTokens.delete(authToken);
      clearStatusFailureCount = 0;
      splayer.log.debug("GitTune: Token 已恢复启用，取消旧账号清除");
      return { ok: true, retryable: false, skipped: true, cancelled: true };
    }
    // 状态查询（以及上一轮退避）可能跨越记录的到期时间：查询返回后重新读取
    // 已确认写入与挂起写入，只用本轮仍有效的记录做归属比对。否则会用查询前
    // 的旧快照匹配用户在该窗口内新设置的状态，并把它误清除。
    const appliedNow = appliedFor(authToken);
    const pendingNow = pendingWritesFor(authToken);
    const writtenRecords = [];
    if (appliedNow) writtenRecords.push(appliedNow);
    for (const record of pendingNow) writtenRecords.push(record);

    if (!current) {
      // GitHub 侧当前无状态。但若存在结果不确定的挂起写入，它仍可能在客户端
      // 超时后才被服务端提交：确认窗口内保留记录、稍后重新查询确认，而不是
      // 立即丢弃导致随后提交的状态永久残留；超过窗口仍为空才视为无状态。
      const newestPendingAtMs = pendingNow.reduce(
        (max, item) => Math.max(max, item.atMs),
        0,
      );
      if (
        newestPendingAtMs > 0 &&
        Date.now() - newestPendingAtMs < PENDING_CONFIRM_WINDOW_MS
      ) {
        splayer.log.debug(
          "GitTune: 暂未读到状态，等待挂起写入落定后重新确认",
        );
        return { ok: false, retryable: true };
      }
      cleanupClearedToken(authToken);
      clearStatusFailureCount = 0;
      return { ok: true, retryable: false };
    }
    const stillPluginStatus = writtenRecords.some((record) =>
      matchesWrittenStatus(current, record),
    );
    if (!stillPluginStatus) {
      // 当前状态不是本插件写入的内容（用户已手动替换，或仅改动了 Busy
      // 标记/可见组织）：保留用户状态。
      cleanupClearedToken(authToken);
      clearStatusFailureCount = 0;
      splayer.log.debug("GitTune: 当前状态与插件写入不符，跳过清除");
      return { ok: true, retryable: false, skipped: true };
    }
    try {
      await requestOnce(authToken, buildSetStatusPayload("", null, "", null), {
        allowNullMutationStatus: true,
      });
      cleanupClearedToken(authToken);
      clearStatusFailureCount = 0;
      splayer.log.debug("GitTune: 已清除状态");
      return { ok: true, retryable: false };
    } catch (err) {
      const delay = retryDelayFor(err, attempt);
      if (delay === null) return handleClearFailure(authToken, err);
      attempt += 1;
      splayer.log.debug(
        `GitTune: 清除失败，将在 ${delay}ms 后重试（${attempt}/${MAX_RETRIES}）：${errText(err)}`,
      );
      await sleep(delay);
      // 回到循环顶部重新读取远端状态并做归属校验后再决定是否发送清除。
    }
  }
}

async function clearInactiveStatusesNow() {
  if (!playStateInitialized) return;
  // 仅清理本进程内确实写入过状态的 Token，避免误清用户手动设置的状态。
  const candidates = new Set(statusTokens);
  let maxRetryAfterMs = 0;
  let anyRetryableFailure = false;
  for (const token of candidates) {
    // 每个候选发出前重新读取当前配置：等待前一个清除响应期间用户可能把配置
    // 切回该 Token，不能沿用循环开始时的快照而清掉刚重新启用的账号。
    if (isTokenActiveAgain(token)) {
      staleClearTokens.delete(token);
      continue;
    }
    // 清除成功后从待重试集合移除；瞬时失败（5xx/网络/限流）则登记到独立的
    // 待重试集合，由 staleClearTimer 退避重试，避免 Token A→B 时 A 的失败
    // 清除被静默丢弃（duration=0 时旧账号状态会永久残留）。401/403 等
    // 确定性失败由 clearStatusNow 内部移除追踪，这里不登记重试。
    const result = await clearStatusNow(token, {
      cancelIfActive: () => isTokenActiveAgain(token),
    });
    if (result.ok) {
      staleClearTokens.delete(token);
    } else if (result.retryable) {
      staleClearTokens.add(token);
      anyRetryableFailure = true;
      if (Number.isFinite(result.retryAfterMs)) {
        maxRetryAfterMs = Math.max(maxRetryAfterMs, result.retryAfterMs);
      }
    }
  }
  if (anyRetryableFailure) staleClearFailures += 1;
  if (staleClearTokens.size > 0) scheduleStaleClearRetry(maxRetryAfterMs);
}

function clearStaleClearTimer() {
  if (staleClearTimer) {
    clearTimeout(staleClearTimer);
    staleClearTimer = null;
  }
}

function scheduleStaleClearRetry(retryAfterMs = 0) {
  clearStaleClearTimer();
  // staleClearFailures 在调用方「失败后」已递增，与写入通道
  // 2**max(0, failureCount-1) 对齐：首次重试 30s（而非 60s）。与 scheduleRetry
  // 一致：服务端 retryAfter 不被 5min 上限截断（上限 1h，见常量注释）。
  const retryAfter =
    Number.isFinite(retryAfterMs) &&
      retryAfterMs > 0 &&
      retryAfterMs <= STATUS_RETRY_AFTER_MAX_MS
      ? retryAfterMs
      : 0;
  const backoff = Math.min(
    STATUS_RETRY_BASE_MS * 2 ** Math.max(0, staleClearFailures - 1),
    STATUS_RETRY_MAX_MS,
  );
  const delay = Math.max(retryAfter, backoff, 5000);
  staleClearTimer = setTimeout(() => {
    staleClearTimer = null;
    void enqueueSync(retryStaleClearsNow);
  }, delay);
  if (staleClearTimer && typeof staleClearTimer.unref === "function") {
    staleClearTimer.unref();
  }
}

async function retryStaleClearsNow() {
  if (staleClearTokens.size === 0) return;
  const tokens = [...staleClearTokens];
  let anyRetryableFailure = false;
  let maxRetryAfterMs = 0;
  for (const token of tokens) {
    // 每个候选发出前重新读取当前配置：等待前一个响应期间用户可能把配置
    // 切回该 Token，不能沿用循环开始时的快照而清掉刚重新启用的账号。
    if (isTokenActiveAgain(token)) {
      staleClearTokens.delete(token);
      continue;
    }
    const result = await clearStatusNow(token, {
      cancelIfActive: () => isTokenActiveAgain(token),
    });
    if (result.ok) {
      staleClearTokens.delete(token);
    } else if (result.retryable) {
      anyRetryableFailure = true;
      if (Number.isFinite(result.retryAfterMs)) {
        maxRetryAfterMs = Math.max(maxRetryAfterMs, result.retryAfterMs);
      }
    } else {
      // 确定性失败（401/403/宿主永久错误）：clearStatusNow 已移除追踪，
      // 从待重试集合剔除，避免无限循环。
      staleClearTokens.delete(token);
    }
  }
  if (anyRetryableFailure && staleClearTokens.size > 0) {
    staleClearFailures += 1;
    scheduleStaleClearRetry(maxRetryAfterMs);
  } else if (staleClearTokens.size === 0) {
    staleClearFailures = 0;
  }
}

function clearInactiveStatuses() {
  return enqueueSync(clearInactiveStatusesNow);
}

// ── 播放事件订阅 ─────────────────────────────────────────────────────────
splayer.player.on("trackChange", (event) => {
  const track = event && event.track;
  currentTrack = track || null;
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

splayer.player.on("playStateChange", (event) => {
  const state = event && event.state;
  // 白名单：仅接受已知状态；buffering/loading/未知状态直接忽略，避免闪烁和误清。
  if (!KNOWN_STATES.has(state)) return;
  playbackState = state;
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
  invalidateSync();
  if (!c.enabled || !c.token) return;
  // 时长变化：播放中，或暂停但保留状态时，立即按新时长重推（刷新 expiresAt）。
  if (playing || (playbackState === "paused" && c.showPaused)) {
    void push(true);
  } else {
    // stopped/paused 且 !showPaused 时也要补一次 push：invalidateSync 已清除旧
    // 的续期/重试定时器，这里必须重新决策——可能排队清除，或重新安排清除的
    // 退避重试；否则清除重试会被 duration 变更静默丢弃、状态永久残留。
    void push();
  }
});
splayer.onSettingChange("showPaused", () => {
  // 统一由 cfg() 读取最新设置决策，避免回调参数与实时设置的双来源不一致。
  invalidateSync();
  void push();
});

// ── 宿主在插件就绪时会补发已订阅事件的当前状态快照，由上面的回调处理 ─────
splayer.log.info("GitTune 已加载：正在监听播放事件");
