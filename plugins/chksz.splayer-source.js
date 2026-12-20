/**
 * @name        ChKSz 音源
 * @id          chksz.splayer-source
 * @version     0.10.2
 * @description 为 SPlayer-Next 解析网易云 / QQ 音乐 / 酷狗音源：超清母带、Hi-Res、无损，默认波点（酷我接口）免费无损兜底，ChKSz 持久化熔断快速失败
 * @author      HSJ-BanFan
 * @homepage    https://github.com/HSJ-BanFan/splayer-chksz-plugin
 * @type        source
 * @grant       network
 * @apiLevel    2
 * @updateUrl   https://raw.githubusercontent.com/HSJ-BanFan/splayer-chksz-plugin/main/dist/chksz.splayer-source.js
 * @changelog   修复 Android WebView / Chromium 路由计时器触发 Illegal invocation，恢复播放地址、歌词、封面与搜索解析，兼容沙箱注入计时器
 */
(() => {
  // src/core/errors.js
  var pluginError = (code, message, extra = {}) => Object.assign(new Error(message), { code, ...extra });
  var isHostCancellationError = (error) => ["PLUGIN_CANCELLED", "PLUGIN_ABORTED", "ABORT_ERR", "ERR_ABORTED"].includes(
    String(error?.code)
  ) || error?.name === "AbortError";
  var isResolutionTimeoutError = (error) => error?.code === "CHKSZ_RESOLUTION_TIMEOUT";
  var isConfigChangedError = (error) => error?.code === "CHKSZ_CONFIG_CHANGED";
  var isTerminalError = (error) => isHostCancellationError(error) || isResolutionTimeoutError(error) || isConfigChangedError(error);
  var isRequestTimeoutError = (error) => error?.code === "CHKSZ_REQUEST_TIMEOUT";
  var isHostRequestTimeoutError = (error) => [
    "PLUGIN_REQUEST_TIMEOUT",
    "REQUEST_TIMEOUT",
    "ETIMEDOUT",
    "ESOCKETTIMEDOUT"
  ].includes(String(error?.code)) || error?.name === "TimeoutError";

  // src/core/circuit-breaker.js
  var BACKOFF = [12e4, 6e5, 18e5, 72e5];
  var MAX_BACKOFF = BACKOFF.at(-1);
  var HYDRATION_TIMEOUT = 100;
  var fingerprint = (scope) => [17, 31, 71, 127].map((seed) => {
    let hash = seed;
    for (const char of scope)
      hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
    return (hash >>> 0).toString(16).padStart(8, "0");
  }).join("");
  function createPersistence(storage) {
    const supported = typeof storage?.get === "function" && typeof storage?.set === "function";
    const queues = /* @__PURE__ */ new Map();
    return {
      load(key) {
        return supported ? Promise.resolve().then(() => storage.get(key)).catch(() => void 0) : Promise.resolve();
      },
      save(key, snapshot, valid) {
        if (!supported) return;
        const previous = queues.get(key) ?? Promise.resolve();
        const pending = previous.catch(() => {
        }).then(() => valid() ? storage.set(key, snapshot) : void 0).catch(() => {
        });
        queues.set(key, pending);
        pending.then(() => {
          if (queues.get(key) === pending) queues.delete(key);
        });
      }
    };
  }
  function createCircuitBreaker({
    clock = Date.now,
    persistence = createPersistence(),
    scope = ""
  } = {}) {
    const scopeId = fingerprint(scope);
    const entries = /* @__PURE__ */ new Map();
    const tickets = /* @__PURE__ */ new Set();
    let active = true;
    const snapshotOf = (entry) => ({
      scope: scopeId,
      failures: entry.failures,
      openUntil: entry.openUntil
    });
    function entryFor(id) {
      if (!entries.has(id)) {
        const entry = {
          failures: 0,
          openUntil: 0,
          epoch: 0,
          revision: 0,
          halfProbe: null,
          scheduled: false,
          hydrated: false
        };
        entries.set(id, entry);
        let finish;
        entry.ready = new Promise((resolve) => {
          finish = resolve;
        });
        const timer = setTimeout(() => entry.finish(), HYDRATION_TIMEOUT);
        entry.finish = () => {
          entry.hydrated = true;
          clearTimeout(timer);
          finish();
        };
        Promise.resolve().then(() => persistence.load(`breaker:v1:${id}`)).then((saved) => {
          if (!active || entry.hydrated || entry.revision || saved?.scope !== scopeId) return;
          if (!Number.isInteger(saved.failures) || saved.failures < 1 || saved.failures > BACKOFF.length || !Number.isFinite(saved.openUntil) || saved.openUntil < 0 || saved.openUntil > clock() + MAX_BACKOFF)
            return;
          entry.failures = saved.failures;
          entry.openUntil = saved.openUntil;
        }).catch(() => {
        }).finally(entry.finish);
      }
      return entries.get(id);
    }
    function persist(id, entry) {
      if (entry.scheduled || !active) return;
      entry.scheduled = true;
      Promise.resolve().then(() => {
        entry.scheduled = false;
        if (!active) return;
        const revision = entry.revision;
        persistence.save(
          `breaker:v1:${id}`,
          snapshotOf(entry),
          () => active && entry.revision === revision
        );
      }).catch(() => {
      });
    }
    function acquire(id) {
      if (!active) return null;
      const entry = entryFor(id);
      if (entry.openUntil > clock() || entry.halfProbe) return null;
      entry.finish();
      const token = {
        id,
        epoch: entry.epoch,
        halfOpen: entry.failures > 0,
        settled: false
      };
      if (token.halfOpen) entry.halfProbe = token;
      tickets.add(token);
      return token;
    }
    function complete(token, outcome, retryAfterSeconds = 0) {
      if (!token || token.settled || !active) return;
      token.settled = true;
      tickets.delete(token);
      const entry = entryFor(token.id);
      if (entry.halfProbe === token) entry.halfProbe = null;
      if (entry.epoch !== token.epoch) {
        if (outcome === "service" && entry.failures > 0 && Number.isFinite(retryAfterSeconds)) {
          const until = clock() + Math.min(MAX_BACKOFF, Math.max(0, retryAfterSeconds * 1e3));
          if (until > entry.openUntil) {
            entry.openUntil = until;
            entry.revision++;
            persist(token.id, entry);
          }
        }
        return;
      }
      entry.revision++;
      if (outcome === "service") {
        entry.failures = Math.min(entry.failures + 1, BACKOFF.length);
        const retry = Number.isFinite(retryAfterSeconds) ? Math.max(0, retryAfterSeconds * 1e3) : 0;
        entry.openUntil = clock() + Math.min(MAX_BACKOFF, Math.max(BACKOFF[entry.failures - 1], retry));
        entry.epoch++;
        persist(token.id, entry);
      } else if (outcome === "success") {
        if (entry.failures > 0) entry.epoch++;
        entry.failures = 0;
        entry.openUntil = 0;
        persist(token.id, entry);
      }
    }
    return {
      acquire,
      complete,
      hydrate(ids) {
        return Promise.all(ids.map((id) => entryFor(id).ready));
      },
      inspect(id) {
        const e = entryFor(id);
        return {
          failures: e.failures,
          openUntil: e.openUntil,
          state: e.halfProbe ? "half-open" : e.failures ? "open" : "closed"
        };
      },
      snapshot(id) {
        return snapshotOf(entryFor(id));
      },
      dispose() {
        for (const ticket of tickets) complete(ticket, "candidate");
        active = false;
        for (const entry of entries.values()) entry.finish();
      }
    };
  }

  // src/core/session.js
  var empty = (value) => value === void 0 || value === null || value === "";
  var parseChannelIds = (value) => [
    ...new Set(
      String(value ?? "").split(/[,\n]/).map((id) => id.trim()).filter(Boolean)
    )
  ];
  function createSessions(runtime, providers2, { clock = Date.now } = {}) {
    let session;
    const invalidate = () => {
      session?.breaker.dispose();
      session = void 0;
    };
    if (typeof runtime.onSettingChange === "function")
      for (const key of [
        "apiKey",
        "thirdPartyFallback",
        "crossPlatformFallback",
        "directSearchFallback",
        "smartCache",
        "playableFirst",
        "verifyDelivery",
        "economyMode",
        "metadataFallback",
        "fallbackChannelOrder",
        "disabledChannels"
      ]) {
        try {
          runtime.onSettingChange(key, invalidate);
        } catch {
        }
      }
    const persistence = createPersistence(runtime.storage);
    const flag = (key, fallback) => empty(runtime.getSetting(key)) ? fallback : runtime.getSetting(key) === true;
    function readConfig() {
      return {
        apiKey: String(runtime.getSetting("apiKey") ?? "").trim(),
        thirdPartyFallback: flag("thirdPartyFallback", true),
        crossPlatformFallback: flag("crossPlatformFallback", true),
        directSearchFallback: flag("directSearchFallback", true),
        smartCache: flag("smartCache", true),
        playableFirst: flag("playableFirst", false),
        verifyDelivery: flag("verifyDelivery", true),
        economyMode: flag("economyMode", false),
        metadataFallback: flag("metadataFallback", true),
        fallbackChannelOrder: parseChannelIds(
          runtime.getSetting("fallbackChannelOrder")
        ),
        disabledChannels: parseChannelIds(runtime.getSetting("disabledChannels"))
      };
    }
    function getSession() {
      const config = readConfig();
      const signature = JSON.stringify(config);
      if (session?.signature !== signature) {
        session?.breaker.dispose();
        session = {
          config,
          apiKey: config.apiKey,
          signature,
          clock,
          pending: /* @__PURE__ */ new Map(),
          probes: /* @__PURE__ */ new Map(),
          providers: Object.fromEntries(
            providers2.map((provider) => [provider.id, provider.createState()])
          ),
          breaker: createCircuitBreaker({ clock, persistence, scope: signature })
        };
      }
      return session;
    }
    const assertCurrentSession = (state) => {
      if (state !== getSession())
        throw pluginError("CHKSZ_CONFIG_CHANGED", "\u914D\u7F6E\u5DF2\u53D8\u5316\uFF0C\u8BF7\u91CD\u65B0\u64AD\u653E\u3002");
    };
    return { getSession, assertCurrentSession };
  }

  // src/core/utils.js
  var isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
  var redactionRules = [];
  var registerRedactionRules = (rules = []) => redactionRules.push(...rules);
  var createRedactor = (rules = []) => (value) => {
    let text = String(value ?? "").replace(
      /([?&](?:api[_-]?key|token|vkey|sign|cookie|guid)=)[^&\s]+/gi,
      "$1[REDACTED]"
    );
    for (const { pattern, replacement = "[REDACTED]" } of [
      ...redactionRules,
      ...rules
    ])
      text = text.replace(pattern, replacement);
    return text;
  };
  var redactSensitiveData = (value) => createRedactor()(value);
  var parseRetryAfterSeconds = (value) => {
    const text = String(value ?? "").trim();
    const seconds = /^\d+(?:\.\d+)?$/.test(text) ? Number(text) : /^[A-Za-z]{3,},? .+GMT$/.test(text) ? (Date.parse(text) - Date.now()) / 1e3 : 0;
    return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 7200) : 0;
  };
  var textOrEmpty = (value) => typeof value === "string" ? value.trim() : "";
  var getHeader = (headers, name) => {
    if (!isRecord(headers)) return "";
    const wanted = name.toLowerCase();
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === wanted && typeof value === "string") return value;
    }
    return "";
  };
  var parseLooseJson = (body) => {
    if (isRecord(body)) return body;
    if (typeof body !== "string") return void 0;
    const text = body.trim().replace(/^[\w$.]+\s*\(/, "").replace(/\)\s*;?\s*$/, "");
    try {
      const parsed = JSON.parse(text);
      return isRecord(parsed) ? parsed : void 0;
    } catch {
      return void 0;
    }
  };
  var readCache = (map, key) => {
    const entry = map.get(key);
    if (!entry) return void 0;
    if (entry.until <= Date.now()) {
      map.delete(key);
      return void 0;
    }
    return entry.value;
  };
  var writeCache = (map, key, value, until) => {
    if (until <= Date.now()) return;
    map.delete(key);
    while (map.size >= CACHE_LIMIT) map.delete(map.keys().next().value);
    map.set(key, { value, until });
  };
  var remainingSeconds = (until, clock = Date.now) => Math.max(0, Math.ceil((Number(until) - clock()) / 1e3));
  var CACHE_LIMIT = 128;
  var CACHE_TTL = 5 * 6e4;
  var UNAVAILABLE_TTL = 6e4;
  var URL_EXPIRY_MARGIN = 3e4;
  var sharePending = async (state, map, key, operation) => {
    if (!state.config.smartCache) return operation();
    const existing = map.get(key);
    if (existing) return existing;
    if (map.size >= CACHE_LIMIT) return operation();
    const pending = Promise.resolve().then(operation);
    map.set(key, pending);
    try {
      return await pending;
    } finally {
      if (map.get(key) === pending) map.delete(key);
    }
  };
  var textFromValue = (value) => {
    if (typeof value === "string") return value;
    if (!isRecord(value)) return "";
    for (const key of ["lyric", "text", "content"]) {
      if (typeof value[key] === "string") return value[key];
    }
    return "";
  };
  var extractTextField = (body, names) => {
    for (const container of [body, body?.data, body?.result]) {
      if (!isRecord(container)) continue;
      for (const name of names) {
        const text = textFromValue(container[name]);
        if (text) return text;
      }
    }
    return "";
  };

  // src/core/http.js
  function spendBudget(budget, clock = Date.now) {
    if (!budget) return;
    if (budget.remaining <= 0 || clock() >= budget.deadline)
      throw pluginError(
        budget.code ?? "PROVIDER_BUDGET_EXHAUSTED",
        "\u8BF7\u6C42\u6216\u65F6\u95F4\u9884\u7B97\u5DF2\u7528\u5C3D\u3002"
      );
    budget.remaining--;
  }
  async function requestWithTimeout(runtime, url, options, timeoutCode = "CHKSZ_REQUEST_TIMEOUT") {
    const timeout = Number(options?.timeout) > 0 ? Number(options.timeout) : 2e4;
    let timer;
    try {
      return await Promise.race([
        Promise.resolve().then(() => runtime.request(url, options)),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(
              pluginError(
                timeoutCode,
                timeoutCode === "CHKSZ_RESOLUTION_TIMEOUT" ? "SPlayer \u64AD\u653E\u5730\u5740\u89E3\u6790\u5DF2\u8FBE\u5230\u65F6\u95F4\u4E0A\u9650\u3002" : `\u8BF7\u6C42\u8D85\u8FC7 ${timeout} \u6BEB\u79D2\u3002`
              )
            ),
            timeout
          );
        })
      ]);
    } finally {
      if (timer !== void 0) clearTimeout(timer);
    }
  }
  var createBudgetedRequester = ({ runtime, deadline = Infinity, budget, clock = Date.now }) => async (url, options = {}) => {
    const remaining = deadline - clock();
    if (remaining <= 0)
      throw pluginError(
        "CHKSZ_RESOLUTION_TIMEOUT",
        "SPlayer \u64AD\u653E\u5730\u5740\u89E3\u6790\u5DF2\u8FBE\u5230\u65F6\u95F4\u4E0A\u9650\u3002"
      );
    const stageRemaining = budget ? budget.deadline - clock() : Infinity;
    if (budget && (budget.remaining <= 0 || stageRemaining <= 0)) {
      throw pluginError(
        budget.code ?? "PROVIDER_BUDGET_EXHAUSTED",
        "\u6E20\u9053\u5DF2\u8FBE\u5230\u8BF7\u6C42\u6216\u65F6\u95F4\u4E0A\u9650\u3002"
      );
    }
    if (budget) budget.remaining--;
    const requested = options.timeout > 0 ? options.timeout : 2e4;
    const timeout = Math.max(1, Math.min(requested, remaining, stageRemaining));
    const code = remaining <= Math.min(requested, stageRemaining) ? "CHKSZ_RESOLUTION_TIMEOUT" : stageRemaining <= requested ? budget.code ?? "PROVIDER_BUDGET_EXHAUSTED" : "CHKSZ_REQUEST_TIMEOUT";
    return requestWithTimeout(runtime, url, { ...options, timeout }, code);
  };

  // src/core/probe.js
  function createProbe(runtime, sessions2) {
    const { assertCurrentSession } = sessions2;
    const requestWithTimeout2 = (url, options, code) => requestWithTimeout(runtime, url, options, code);
    const PROBE_TIMEOUT = 4e3;
    const PROBE_RANGE = "bytes=0-3";
    const UNREACHABLE_PROBE_CODES = /* @__PURE__ */ new Set([
      "CHKSZ_REQUEST_TIMEOUT",
      "PLUGIN_REQUEST_TIMEOUT",
      "PLUGIN_NETWORK_ERROR",
      "REQUEST_TIMEOUT",
      "ETIMEDOUT",
      "ESOCKETTIMEDOUT",
      "ENOTFOUND",
      "ECONNREFUSED",
      "ECONNRESET",
      "EAI_AGAIN"
    ]);
    const isProbeBodyEmpty = (body) => {
      if (body === void 0 || body === null || body === "") return true;
      if (typeof body === "string") return body.length === 0;
      if (typeof body.byteLength === "number") return body.byteLength === 0;
      if (typeof body.length === "number") return body.length === 0;
      return false;
    };
    const probeDelivery = async (url, state, deadline, { strict = false, globalBudget } = {}) => {
      assertCurrentSession(state);
      const cached = readCache(state.probes, url);
      if (cached !== void 0) return cached;
      const remaining = Number.isFinite(deadline) ? deadline - Date.now() : Infinity;
      if (remaining <= 0) return "";
      let response;
      spendBudget(globalBudget);
      try {
        response = await requestWithTimeout2(url, {
          method: "GET",
          headers: { Range: PROBE_RANGE },
          responseType: "arraybuffer",
          timeout: Math.max(1, Math.min(PROBE_TIMEOUT, remaining))
        });
      } catch (error) {
        if (isTerminalError(error)) throw error;
        assertCurrentSession(state);
        if (!UNREACHABLE_PROBE_CODES.has(String(error?.code))) {
          runtime.log.debug(
            `\u4EA4\u4ED8\u4F53\u68C0\u65E0\u6CD5\u5224\u5B9A\uFF0C\u6309\u53EF\u7528\u5904\u7406\uFF1A${redactSensitiveData(error?.message ?? error)}`
          );
          return "";
        }
        const reason = `\u5730\u5740\u6253\u4E0D\u5F00\uFF08${redactSensitiveData(error?.message ?? error)}\uFF09`;
        writeCache(state.probes, url, reason, Date.now() + CACHE_TTL);
        return reason;
      }
      assertCurrentSession(state);
      const status = Number(response?.status) || 0;
      if (status < 200 || status >= 300) {
        const reason = `\u5730\u5740\u8FD4\u56DE HTTP ${status}`;
        writeCache(state.probes, url, reason, Date.now() + CACHE_TTL);
        return reason;
      }
      if (strict) {
        const contentType = getHeader(response?.headers, "content-type");
        if (/^text\//i.test(contentType)) {
          const reason = `\u5730\u5740\u8FD4\u56DE\u7684\u662F\u7F51\u9875\uFF08Content-Type ${redactSensitiveData(contentType)}\uFF09`;
          writeCache(state.probes, url, reason, Date.now() + CACHE_TTL);
          return reason;
        }
        if (isProbeBodyEmpty(response?.body)) {
          const reason = "\u5730\u5740\u6CA1\u6709\u8FD4\u56DE\u4EFB\u4F55\u6570\u636E";
          writeCache(state.probes, url, reason, Date.now() + CACHE_TTL);
          return reason;
        }
      }
      writeCache(state.probes, url, "", Date.now() + CACHE_TTL);
      return "";
    };
    return { probeDelivery };
  }

  // src/core/matcher.js
  var DURATION_TOLERANCE_SECONDS = 20;
  var SEARCH_RESULT_LIMIT = 10;
  var SEARCH_KEYWORD_MAX_LENGTH = 60;
  var CROSS_PLATFORM_MAX_CANDIDATES = 3;
  var ARTIST_SEPARATOR = /[/、,，&]/;
  var TITLE_BRACKET_PATTERN = /[（(\[【][^）)\]】]{0,40}[）)\]】]/g;
  var TITLE_TRAILING_VARIANT_PATTERN = /[\s\-–—_]+(?:live|remaster(?:ed)?|version|ver\.?|instrumental|inst\.?|off\s*vocal|伴奏|现场|演唱会).*$/i;
  var stripTitleVariant = (value) => {
    const original = textOrEmpty(value);
    const stripped = original.replace(TITLE_BRACKET_PATTERN, " ").replace(TITLE_TRAILING_VARIANT_PATTERN, "").replace(/\s+/g, " ").trim();
    return stripped || original;
  };
  var getTrackDescriptor = (musicInfo) => ({
    name: textOrEmpty(musicInfo?.name),
    singer: textOrEmpty(musicInfo?.singer),
    interval: textOrEmpty(musicInfo?.interval)
  });
  var normaliseText = (value) => String(value ?? "").toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
  var splitArtists = (value) => String(value ?? "").split(ARTIST_SEPARATOR).map(normaliseText).filter(Boolean);
  var exactlyEqual = (a, b) => Boolean(a) && Boolean(b) && a === b;
  var parseDurationSeconds = (value) => {
    if (typeof value === "number") {
      if (!Number.isFinite(value) || value <= 0) return 0;
      return value >= 36e3 ? value / 1e3 : value;
    }
    const text = textOrEmpty(value);
    const clock = /^(\d{1,3}):(\d{2})$/.exec(text);
    if (clock) return Number(clock[1]) * 60 + Number(clock[2]);
    return parseDurationSeconds(Number(text));
  };
  var isVariantFallback = (wantedTitle, candidateTitle) => {
    const wanted = textOrEmpty(wantedTitle);
    const candidate = textOrEmpty(candidateTitle);
    const wantedBase = stripTitleVariant(wanted);
    const candidateBase = stripTitleVariant(candidate);
    if (normaliseText(wantedBase) === normaliseText(wanted)) return false;
    if (normaliseText(candidateBase) !== normaliseText(candidate)) return false;
    return exactlyEqual(normaliseText(wantedBase), normaliseText(candidateBase));
  };
  var matchScore = (track, candidate, {
    requireSinger = false,
    requireDuration = false,
    requireDurationForRelaxed = false
  } = {}) => {
    if (!isRecord(candidate)) return 0;
    const wantedName = normaliseText(track.name);
    const candidateName = normaliseText(candidate.name);
    const exact = exactlyEqual(wantedName, candidateName);
    const relaxed = !exact && isVariantFallback(track.name, candidate.name);
    if (!exact && !relaxed) return 0;
    const wantedArtists = splitArtists(track.singer);
    const candidateArtists = splitArtists(candidate.singer);
    if (requireSinger && !wantedArtists.length) return 0;
    if (wantedArtists.length && (!candidateArtists.length || !wantedArtists.some(
      (artist) => candidateArtists.some((other) => exactlyEqual(artist, other))
    ))) {
      return 0;
    }
    const wantedSeconds = parseDurationSeconds(track.interval);
    const candidateSeconds = parseDurationSeconds(
      candidate.interval ?? candidate.duration
    );
    if (requireDuration && wantedSeconds && !candidateSeconds) return 0;
    if (requireDurationForRelaxed && relaxed && wantedSeconds && !candidateSeconds)
      return 0;
    if (wantedSeconds && candidateSeconds && Math.abs(wantedSeconds - candidateSeconds) > DURATION_TOLERANCE_SECONDS) {
      return 0;
    }
    return exact ? 2 : 1;
  };
  var buildSearchKeyword = (track) => {
    const primaryArtist = track.singer.split(ARTIST_SEPARATOR)[0].trim();
    const title = stripTitleVariant(track.name).slice(0, SEARCH_KEYWORD_MAX_LENGTH).trim();
    const keyword = [title, primaryArtist].filter(Boolean).join(" ");
    return keyword.length > SEARCH_KEYWORD_MAX_LENGTH ? title : keyword;
  };
  var createTrackMatcher = () => ({
    descriptor: getTrackDescriptor,
    keyword: buildSearchKeyword,
    stripTitleVariant,
    score: matchScore
  });
  var trackMatcher = createTrackMatcher();
  var normaliseCandidate = (candidate) => {
    if (!isRecord(candidate)) return candidate;
    const rawSinger = candidate.singer ?? candidate.artist ?? candidate.artists;
    const singer = Array.isArray(rawSinger) ? rawSinger.map((item) => textOrEmpty(item?.name ?? item)).filter(Boolean).join("/") : textOrEmpty(rawSinger);
    return singer && singer !== candidate.singer ? { ...candidate, singer } : candidate;
  };
  var extractCandidates = (body) => {
    for (const container of [body, body?.data, body?.result]) {
      if (Array.isArray(container)) return container.map(normaliseCandidate);
      for (const key of ["list", "songs", "items"]) {
        if (Array.isArray(container?.[key]))
          return container[key].map(normaliseCandidate);
      }
    }
    return [];
  };
  var extractTrackDetails = (body) => {
    for (const container of [body, body?.data, body?.result]) {
      if (!isRecord(container)) continue;
      const details = {};
      for (const key of [
        "name",
        "singer",
        "artist",
        "artists",
        "interval",
        "duration"
      ]) {
        if (container[key] !== void 0 && container[key] !== null && container[key] !== "") {
          details[key] = container[key];
        }
      }
      if (!details.singer) {
        const singer = textOrEmpty(details.artist || details.artists);
        if (singer) details.singer = singer;
      }
      if (Object.keys(details).length > 0) return details;
    }
    return {};
  };

  // src/providers/contract.js
  function validateProviders(providers2) {
    const ids = /* @__PURE__ */ new Set();
    for (const provider of providers2) {
      if (!provider.id || ids.has(provider.id) || !["primary", "thirdParty"].includes(provider.tier) || !Array.isArray(provider.stages) || !Array.isArray(provider.supportedSources) || typeof provider.createState !== "function" || typeof provider.checkAvailability !== "function" || typeof provider.classifyError !== "function" || !provider.capabilities)
        throw new Error("Invalid provider contract.");
      ids.add(provider.id);
    }
    return providers2;
  }

  // src/core/router.js
  var DEFAULT_ROUTES = [
    { stage: "same", tier: "primary" },
    { stage: "same", tier: "thirdParty" },
    { stage: "cross", tier: "primary" },
    { stage: "cross", tier: "thirdParty" }
  ];
  var THIRD_PARTY_FIRST_ROUTES = [
    { stage: "same", tier: "thirdParty" },
    { stage: "same", tier: "primary" },
    { stage: "cross", tier: "primary" },
    { stage: "cross", tier: "thirdParty" }
  ];
  var SOURCE_ROUTES = {
    tx: THIRD_PARTY_FIRST_ROUTES,
    kg: THIRD_PARTY_FIRST_ROUTES
  };
  var DEFAULT_TIMERS = {
    setTimeout: (...args) => setTimeout(...args),
    clearTimeout: (...args) => clearTimeout(...args)
  };
  function createRouter({
    runtime,
    sessions: sessions2,
    providers: providers2,
    routeTable = DEFAULT_ROUTES,
    sourceRoutes = SOURCE_ROUTES,
    clock = Date.now,
    totalBudget = 18e3,
    totalRequests = 64,
    timers = DEFAULT_TIMERS
  }) {
    validateProviders(providers2);
    const ordered = (config, tier) => providers2.filter((p) => p.tier === tier).map((provider, index) => ({ provider, index })).sort((a, b) => {
      const rank = (id) => {
        const i = config.fallbackChannelOrder.indexOf(id);
        return i < 0 ? Infinity : i;
      };
      return rank(a.provider.id) - rank(b.provider.id) || a.index - b.index;
    }).map(({ provider }) => provider);
    function assertActive(ctx) {
      sessions2.assertCurrentSession(ctx.state);
      if (ctx.expired || clock() >= ctx.deadline)
        throw pluginError(
          "CHKSZ_RESOLUTION_TIMEOUT",
          "SPlayer \u64AD\u653E\u5730\u5740\u89E3\u6790\u5DF2\u8FBE\u5230\u65F6\u95F4\u4E0A\u9650\u3002"
        );
    }
    async function attempt(provider, task, ctx) {
      assertActive(ctx);
      const redact = createRedactor(provider.redactionRules);
      const trace = {
        providerId: provider.id,
        providerName: provider.name,
        stage: task.stage,
        tier: provider.tier,
        status: "skipped",
        reason: "",
        error: null
      };
      ctx.attempts.push(trace);
      const config = ctx.state.config;
      if (config.disabledChannels.includes(provider.id)) {
        trace.reason = "\u6E20\u9053\u5DF2\u7981\u7528\uFF0C\u672A\u53D1\u8D77\u8BF7\u6C42";
        return null;
      }
      if (provider.tier === "thirdParty" && !config.thirdPartyFallback) {
        trace.reason = "\u7B2C\u4E09\u65B9\u514D\u8D39\u515C\u5E95\u672A\u5F00\u542F\uFF0C\u8BF7\u624B\u52A8\u5F00\u542F\u4EE5\u5141\u8BB8\u5411\u7B2C\u4E09\u65B9\u53D1\u9001\u6B4C\u66F2 ID \u6216\u6B4C\u540D";
        return null;
      }
      if (!provider.supportedSources.includes(task.source) || typeof provider.capabilities[task.capability] !== "function") {
        trace.reason = "\u4E0D\u652F\u6301\u6B64\u6765\u6E90\u6216\u80FD\u529B";
        return null;
      }
      const available = await provider.checkAvailability(ctx.state, task);
      assertActive(ctx);
      if (!available.ok) {
        trace.reason = redact(available.reason ?? "\u6E20\u9053\u4E0D\u53EF\u7528");
        trace.status = available.cooldown ? "cooldown" : "skipped";
        if (available.code)
          trace.error = { code: available.code, message: trace.reason };
        return null;
      }
      if (!provider.managesServiceBreakers) {
        await ctx.state.breaker.hydrate([provider.id]);
        assertActive(ctx);
      }
      const ticket = provider.managesServiceBreakers ? void 0 : ctx.state.breaker.acquire(provider.id);
      if (!provider.managesServiceBreakers && !ticket) {
        trace.status = "cooldown";
        trace.reason = `\u670D\u52A1\u6545\u969C\u51B7\u5374\u4E2D\u6216\u534A\u5F00\u63A2\u6D4B\u6B63\u5728\u8FDB\u884C\uFF08${Math.max(0, Math.ceil((ctx.state.breaker.inspect(provider.id).openUntil - clock()) / 1e3))} \u79D2\uFF09\uFF0C\u672A\u53D1\u8D77\u8BF7\u6C42`;
        runtime.log.warn(`${provider.name}${trace.reason}`);
        return null;
      }
      if (ticket) ctx.tickets.add(ticket);
      try {
        const result = await provider.capabilities[task.capability](task, ctx);
        assertActive(ctx);
        const hit = task.capability === "resolveUrl" ? Boolean(result?.url) : task.capability === "search" ? Boolean(result?.list?.length) : task.capability === "cover" ? Boolean(result?.url) : Boolean(result?.lyric || result?.awlyric);
        trace.status = hit ? "hit" : "miss";
        trace.reason = hit ? "\u5DF2\u8FD4\u56DE\u7ED3\u679C" : "\u672A\u5339\u914D\u5230\u53EF\u7528\u7ED3\u679C";
        ctx.state.breaker.complete(ticket, hit ? "success" : "candidate");
        if (hit) return result;
        return null;
      } catch (error) {
        const kind = isTerminalError(error) ? "terminal" : provider.classifyError(error);
        trace.status = "error";
        trace.error = {
          code: error?.code ?? "PROVIDER_ERROR",
          message: redact(error?.message ?? error)
        };
        trace.reason = kind;
        if (!["terminal", "service", "candidate"].includes(kind)) {
          ctx.state.breaker.complete(ticket, "candidate");
          throw pluginError(
            "FALLBACK_CLASSIFY_INVALID",
            `provider ${provider.id} \u8FD4\u56DE\u4E86\u672A\u77E5\u7684\u5931\u8D25\u5206\u7C7B\uFF1A${String(kind)}\u3002`
          );
        }
        ctx.state.breaker.complete(
          ticket,
          kind === "service" ? "service" : "candidate",
          error?.retryAfterSeconds
        );
        if (kind === "terminal") throw error;
        if (kind === "service") provider.onServiceError?.(ctx.state, error);
        if (provider.tier === "primary" && task.stage === "same") {
          ctx.primaryError = error;
          ctx.primaryProvider = provider;
        }
        runtime.log.warn(
          `${provider.name}${kind === "service" ? "\u514D\u8D39\u6E90\u515C\u5E95\u5931\u8D25" : `\u5019\u9009\uFF08${error?.candidateId ?? task.id}\uFF09\u4E0D\u53EF\u7528`}\uFF1A${trace.error.message}`
        );
        return null;
      } finally {
        ctx.tickets.delete(ticket);
      }
    }
    function context(state, budget = totalBudget) {
      const deadline = clock() + budget;
      const globalBudget = {
        remaining: totalRequests,
        deadline,
        code: "CHKSZ_RESOLUTION_TIMEOUT"
      };
      return {
        state,
        deadline,
        globalBudget,
        attempts: [],
        private: /* @__PURE__ */ new Map(),
        tickets: /* @__PURE__ */ new Set(),
        expired: false,
        request: createBudgetedRequester({
          runtime,
          deadline,
          budget: globalBudget,
          clock
        })
      };
    }
    async function bounded(ctx, operation) {
      let timer;
      try {
        return await Promise.race([
          Promise.resolve().then(operation),
          new Promise((_, reject) => {
            timer = timers.setTimeout(
              () => {
                ctx.expired = true;
                for (const ticket of ctx.tickets)
                  ctx.state.breaker.complete(ticket, "candidate");
                reject(
                  pluginError(
                    "CHKSZ_RESOLUTION_TIMEOUT",
                    "SPlayer \u64AD\u653E\u5730\u5740\u89E3\u6790\u5DF2\u8FBE\u5230\u65F6\u95F4\u4E0A\u9650\u3002"
                  )
                );
              },
              Math.max(1, ctx.deadline - clock())
            );
          })
        ]);
      } finally {
        for (const ticket of ctx.tickets)
          ctx.state.breaker.complete(ticket, "candidate");
        ctx.tickets.clear();
        if (timer !== void 0) timers.clearTimeout(timer);
      }
    }
    function failure(ctx, track) {
      const primary = ctx.attempts.filter((a) => a.tier === "primary" && a.error);
      const selected = ctx.primaryProvider?.diagnoseFailure?.({
        attempts: ctx.attempts,
        track,
        source: ctx.source
      }) ?? primary.filter((a) => a.status === "error").at(-1)?.error ?? primary.at(-1)?.error;
      const detail = ctx.attempts.map(
        (a) => `${a.providerName} ${a.stage}/${a.tier} ${a.status}\uFF1A${a.error?.message ?? a.reason}`
      ).join("\uFF1B");
      return pluginError(
        selected?.code ?? "CHKSZ_TRACK_UNAVAILABLE",
        `${selected?.message ?? `\u672A\u5339\u914D\u5230\u300A${track.name}\u300B\u7684\u64AD\u653E\u5730\u5740\uFF0C\u8BF7\u68C0\u67E5\u6E20\u9053\u8BBE\u7F6E\u3002`} ${detail}`,
        { attempts: ctx.attempts }
      );
    }
    async function resolve(input) {
      const state = sessions2.getSession();
      const track = trackMatcher.descriptor(input.track);
      const quality = ["lq", "sq", "hq", "lossless", "hi-res"].includes(
        input.quality
      ) ? input.quality : "hq";
      const key = JSON.stringify([
        input.source,
        String(input.id),
        quality,
        track
      ]);
      const result = await sharePending(state, state.pending, key, async () => {
        const ctx = context(state);
        ctx.source = input.source;
        return bounded(ctx, async () => {
          const slots = routeTable === DEFAULT_ROUTES ? sourceRoutes[input.source] ?? routeTable : routeTable;
          for (const slot of slots) {
            if (slot.stage === "cross" && (!state.config.crossPlatformFallback || !track.name))
              continue;
            for (const provider of ordered(state.config, slot.tier)) {
              if (!provider.stages.includes(slot.stage)) continue;
              if (ctx.primaryError && (provider.tier === "thirdParty" || slot.stage === "cross") && ctx.primaryProvider?.canFallback?.(ctx.primaryError) === false)
                continue;
              const value = await attempt(
                provider,
                {
                  ...input,
                  id: slot.stage === "cross" ? "" : input.id,
                  track,
                  quality,
                  stage: slot.stage,
                  capability: "resolveUrl"
                },
                ctx
              );
              if (value) return value;
            }
          }
          throw failure(ctx, track);
        });
      });
      sessions2.assertCurrentSession(state);
      return { ...result };
    }
    async function metadata(capability, task) {
      const state = sessions2.getSession(), ctx = context(state, 1e4);
      ctx.source = task.source;
      return bounded(ctx, async () => {
        for (const tier of ["primary", "thirdParty"])
          for (const provider of ordered(state.config, tier)) {
            const result = await attempt(
              provider,
              { ...task, stage: "same", capability },
              ctx
            );
            if (result) return result;
          }
        if (ctx.attempts.some((a) => a.status === "error" || a.error))
          throw failure(ctx, { name: task.keyword ?? "" });
        return capability === "search" ? { list: [] } : capability === "cover" ? { url: "" } : { lyric: "", tlyric: "", rlyric: "", awlyric: "" };
      });
    }
    return {
      resolve,
      searchMetadata: (task) => metadata("search", task),
      getLyric: (task) => metadata("lyric", task),
      getCover: (task) => metadata("cover", task)
    };
  }

  // src/core/platforms.js
  var PLATFORMS = {
    wy: { name: "ChKSz \u7F51\u6613\u4E91", ids: ["id", "songId", "songmid"] },
    tx: { name: "ChKSz QQ \u97F3\u4E50", ids: ["songmid", "mid", "id", "songId"] },
    kg: { name: "ChKSz \u9177\u72D7", ids: ["hash", "id", "songId"] }
  };
  function getMusicId(source, musicInfo) {
    if (!PLATFORMS[source])
      throw pluginError(
        "CHKSZ_SOURCE_UNSUPPORTED",
        `\u4E0D\u652F\u6301\u7684 SPlayer \u97F3\u6E90\uFF1A${String(source)}\u3002`
      );
    if (!isRecord(musicInfo))
      throw pluginError("CHKSZ_TRACK_INVALID", "SPlayer \u672A\u63D0\u4F9B\u6709\u6548\u7684\u6B4C\u66F2\u4FE1\u606F\u3002");
    for (const key of PLATFORMS[source].ids) {
      const value = musicInfo[key];
      if (typeof value === "string" && value.trim()) return value.trim();
      if (typeof value === "number" && Number.isFinite(value))
        return String(value);
    }
    throw pluginError("CHKSZ_TRACK_INVALID", "\u6B4C\u66F2\u7F3A\u5C11\u5E73\u53F0 ID\uFF0C\u65E0\u6CD5\u8BF7\u6C42\u97F3\u6E90\u3002");
  }

  // src/core/runtime-adapter.js
  var createRuntimeAdapter = (runtime) => ({
    register(metadata) {
      runtime.register(metadata);
    },
    bind({ musicUrl, musicLyric, musicPic, musicSearch }) {
      runtime.on("musicUrl", musicUrl);
      runtime.on("musicLyric", musicLyric);
      runtime.on("musicPic", musicPic);
      runtime.on("musicSearch", musicSearch);
    }
  });
  var registration = {
    sources: Object.fromEntries(
      Object.entries(PLATFORMS).map(([source, { name }]) => [
        source,
        {
          name,
          actions: ["musicUrl", "musicLyric", "musicPic", "musicSearch"],
          qualities: ["lq", "sq", "hq", "lossless", "hi-res"]
        }
      ])
    ),
    settings: [
      {
        key: "apiKey",
        type: "text",
        label: "ChKSz API Key",
        default: "",
        placeholder: "chksz_...",
        description: "\u53EF\u9009\uFF1B\u4E0D\u914D\u7F6E\u65F6\u9ED8\u8BA4\u4F7F\u7528\u6CE2\u70B9\u514D\u8D39\u6E90\u515C\u5E95\u3002\u4EC5\u4FDD\u5B58\u5728\u672C\u673A\u8BBE\u7F6E\u4E2D\uFF0C\u4E0D\u8981\u5206\u4EAB\u914D\u7F6E\u6587\u4EF6\u3002"
      },
      {
        key: "crossPlatformFallback",
        type: "switch",
        label: "\u4E3B\u6E20\u9053\u4E0D\u53EF\u7528\u65F6\u8DE8\u5E73\u53F0\u515C\u5E95",
        default: true,
        description: "\u6309\u6B4C\u540D\u3001\u6B4C\u624B\u548C\u65F6\u957F\u5728\u5176\u4ED6\u5E73\u53F0\u5339\u914D\u540C\u4E00\u9996\u6B4C\uFF0C\u518D\u4F7F\u7528\u76EE\u6807\u5E73\u53F0\u81EA\u5DF1\u7684 ID \u89E3\u6790\u3002ChKSz \u5339\u914D\u4F1A\u6D88\u8017\u989D\u5916\u989D\u5EA6\u3002"
      },
      {
        key: "thirdPartyFallback",
        type: "switch",
        label: "\u6CE2\u70B9\u514D\u8D39\u6E90\u515C\u5E95\uFF08\u9177\u6211\u63A5\u53E3\uFF09",
        default: true,
        description: "\u9ED8\u8BA4\u5F00\u542F\u3002QQ / \u9177\u72D7\u4F18\u5148\u8D70\u6CE2\u70B9\uFF08\u9177\u6211\u5B98\u65B9\u63A5\u53E3\uFF09\uFF0C\u7F51\u6613\u4E91\u5728 ChKSz \u4E0D\u53EF\u7528\u6216\u51B7\u5374\u65F6\u8D70\u6CE2\u70B9\uFF0C\u68C0\u7D22\u65E0\u635F FLAC / 320k MP3 \u4E14\u4E0D\u6D88\u8017 ChKSz \u989D\u5EA6\uFF1B\u5173\u95ED\u540E\u4EC5\u4F7F\u7528 ChKSz\u3002"
      },
      {
        key: "fallbackChannelOrder",
        type: "text",
        label: "\u9AD8\u7EA7\uFF1A\u6E20\u9053\u987A\u5E8F",
        default: "",
        placeholder: "bodian",
        description: "\u9017\u53F7\u5206\u9694\u6E20\u9053 ID\uFF1B\u7559\u7A7A\u6309\u6CE8\u518C\u987A\u5E8F\u3002\u4EC5\u5728\u540C\u4E00\u9636\u6BB5\u3001\u540C\u4E00\u5C42\u7EA7\u5185\u91CD\u6392\u3002"
      },
      {
        key: "disabledChannels",
        type: "text",
        label: "\u9AD8\u7EA7\uFF1A\u7981\u7528\u6E20\u9053",
        default: "",
        placeholder: "bodian",
        description: "\u9017\u53F7\u6216\u6362\u884C\u5206\u9694\u6E20\u9053 ID\uFF1B\u7981\u7528\u540E\u8BE5\u6E20\u9053\u4E0D\u4F1A\u53D1\u9001\u4EFB\u4F55\u8BF7\u6C42\uFF0C\u5305\u62EC\u5143\u6570\u636E\u4E0E\u521D\u59CB\u5316\u8BF7\u6C42\u3002"
      },
      {
        key: "directSearchFallback",
        type: "switch",
        label: "ChKSz \u641C\u7D22\u4E0D\u53EF\u7528\u65F6\u6539\u7528 QQ \u97F3\u4E50\u516C\u5F00\u641C\u7D22",
        default: true,
        description: "QQ \u516C\u5F00\u641C\u7D22\u627E mid\uFF0C\u518D\u4EA4\u7ED9 ChKSz \u89E3\u6790\uFF1B\u516C\u5F00\u641C\u7D22\u4E0D\u6D88\u8017 ChKSz \u989D\u5EA6\u3002"
      },
      {
        key: "smartCache",
        type: "switch",
        label: "\u667A\u80FD\u8BF7\u6C42\u590D\u7528",
        default: true,
        description: "\u5408\u5E76\u76F8\u540C\u64AD\u653E\u8BF7\u6C42\uFF1B\u7F13\u5B58\u660E\u786E\u6709\u6548\u7684\u5730\u5740\u4E0E\u641C\u7D22\u7ED3\u679C\uFF0C\u77ED\u6682\u8DF3\u8FC7\u4E0D\u53EF\u7528\u97F3\u8D28\u3002\u5207\u6362\u914D\u7F6E\u4F1A\u6E05\u7A7A\u3002"
      },
      {
        key: "playableFirst",
        type: "switch",
        label: "\u53EF\u64AD\u653E\u4F18\u5148\uFF08\u6BCD\u5E26\u6863\u7559\u5230\u6700\u540E\uFF09",
        default: false,
        description: "\u7F51\u7EDC\u6216\u8BBE\u5907\u65E0\u6CD5\u52A0\u8F7D\u6BCD\u5E26\u65F6\uFF0C\u5148\u53D6 hires\u3001\u65E0\u635F\u7B49\u901A\u7528\u6863\u4F4D\uFF0C\u628A\u7F51\u6613\u4E91\u6BCD\u5E26/\u97F3\u6548\u6863\u7559\u5230\u6700\u540E\u3002"
      },
      {
        key: "verifyDelivery",
        type: "switch",
        label: "\u4EA4\u4ED8\u4F53\u68C0\uFF08\u8FD4\u56DE\u524D\u9A8C\u8BC1\u5730\u5740\u80FD\u62C9\u6D41\uFF09",
        default: true,
        description: "\u5148\u53D6\u64AD\u653E\u5730\u5740\u7684\u524D\u51E0\u4E2A\u5B57\u8282\u786E\u8BA4\u53EF\u8BBF\u95EE\uFF1BCDN \u8BF7\u6C42\u4E0D\u6D88\u8017 ChKSz \u989D\u5EA6\u3002"
      },
      {
        key: "economyMode",
        type: "switch",
        label: "\u7701\u914D\u989D\u6A21\u5F0F\uFF08\u51CF\u5C11\u97F3\u8D28\u4E0E\u5019\u9009\u63A2\u6D4B\uFF09",
        default: false,
        description: "\u4EC5\u5C1D\u8BD5\u76EE\u6807\u4E0E\u6807\u51C6\u97F3\u8D28\uFF1BChKSz \u6BCF\u4E2A\u8DE8\u5E73\u53F0\u6765\u6E90\u4EC5\u63A2\u6D4B\u4E00\u4E2A\u5019\u9009\uFF0C\u6700\u591A\u56DB\u6B21\u8BF7\u6C42\u3002\u53EF\u80FD\u9519\u8FC7\u53EF\u64AD\u7248\u672C\u3002"
      },
      {
        key: "metadataFallback",
        type: "switch",
        label: "\u5141\u8BB8\u4E3A\u6B4C\u8BCD\u548C\u5C01\u9762\u989D\u5916\u8BF7\u6C42",
        default: true,
        description: "\u5173\u95ED\u540E\u53EA\u4F7F\u7528\u5DF2\u6709\u7F13\u5B58\u548C\u4F9B\u7ED9\u7684\u5143\u6570\u636E\uFF0C\u4E0D\u4E3A\u6B4C\u8BCD\u3001\u5C01\u9762\u6216\u5BBF\u4E3B\u641C\u7D22\u989D\u5916\u8BF7\u6C42\u3002"
      }
    ]
  };
  function bindRouter(runtime, router) {
    const adapter = createRuntimeAdapter(runtime);
    adapter.register(registration);
    adapter.bind({
      musicUrl: ({ source, quality, musicInfo }) => router.resolve({
        source,
        quality,
        id: getMusicId(source, musicInfo),
        track: musicInfo
      }),
      musicLyric: ({ source, musicInfo }) => router.getLyric({ source, id: getMusicId(source, musicInfo) }),
      musicPic: ({ source, musicInfo }) => {
        if (!PLATFORMS[source])
          throw pluginError(
            "CHKSZ_SOURCE_UNSUPPORTED",
            `\u4E0D\u652F\u6301\u7684 SPlayer \u97F3\u6E90\uFF1A${String(source)}\u3002`
          );
        const supplied = [
          musicInfo?.cover,
          musicInfo?.picUrl,
          musicInfo?.album?.picUrl,
          musicInfo?.album?.cover
        ].find(
          (value) => typeof value === "string" && /^https?:\/\//i.test(value)
        );
        return supplied ? Promise.resolve({ url: supplied }) : router.getCover({ source, id: getMusicId(source, musicInfo) });
      },
      musicSearch: (task) => {
        if (!PLATFORMS[task.source])
          throw pluginError(
            "CHKSZ_SOURCE_UNSUPPORTED",
            `\u4E0D\u652F\u6301\u7684 SPlayer \u97F3\u6E90\uFF1A${String(task.source)}\u3002`
          );
        return router.searchMetadata(task);
      }
    });
  }

  // src/providers/chksz/policies.js
  var API_BASE_URL = "https://api.chksz.com";
  var DEFAULT_REQUEST_TIMEOUT = 12e3;
  var UPSTREAM_DEGRADED_REQUEST_TIMEOUT = 8e3;
  var isAccountError = (error) => /^CHKSZ_(CONFIG_|RATE_LIMITED$|HTTP_(401|402|403|429)$)/.test(
    String(error?.code)
  );
  var isCrossPlatformLimitError = (error) => error?.code === "CHKSZ_CROSS_PLATFORM_LIMIT";
  var CROSS_PLATFORM_REQUEST_BUDGET = 8;
  var CROSS_PLATFORM_TIME_BUDGET = 1e4;
  var CROSS_PLATFORM_LIMIT_ERROR = "CHKSZ_CROSS_PLATFORM_LIMIT";
  var CROSS_PLATFORM_UNAVAILABLE_ERROR = "CHKSZ_CROSS_PLATFORM_UNAVAILABLE";
  var CHANNEL_COOLDOWN_ERROR = "CHKSZ_CHANNEL_COOLDOWN";
  var RATE_LIMIT_ERROR = "CHKSZ_RATE_LIMITED";
  var NETWORK_ERROR = "CHKSZ_NETWORK_ERROR";
  var SEARCH_OUTAGE_THRESHOLD = 3;
  var DIRECT_SEARCH_ERROR = "CHKSZ_DIRECT_SEARCH_FAILED";
  var QQ_PUBLIC_SEARCH_URL = "https://u.y.qq.com/cgi-bin/musicu.fcg";
  var DIRECT_SEARCH_TIMEOUT = 4e3;
  var createSearchId = () => String(
    BigInt(Math.floor(Math.random() * 20) + 1) * 18014398509481984n + BigInt(Math.floor(Math.random() * 4194305)) * 4294967296n + BigInt(Date.now() % 864e5)
  );
  var TRACK_UNAVAILABLE_TTL = CACHE_TTL;
  var DELIVERY_UNUSABLE_ERROR = "CHKSZ_DELIVERY_UNUSABLE";
  var QUALITY_NAMES = ["lq", "sq", "hq", "lossless", "hi-res"];
  var MASTER_TIER_LEVELS = /* @__PURE__ */ new Set(["jymaster", "jyeffect", "sky"]);
  var NATIVE_QUALITY_LEVELS = {
    standard: "lq",
    "128k": "lq",
    exhigh: "hq",
    "320k": "hq",
    lossless: "lossless",
    flac: "lossless",
    hires: "hi-res",
    master: "hi-res",
    jymaster: "hi-res",
    sky: "hi-res",
    jyeffect: "hi-res"
  };
  var QUALITY_FALLBACKS = Object.fromEntries(
    QUALITY_NAMES.map((quality, index) => [
      quality,
      QUALITY_NAMES.slice(0, index + 1).reverse()
    ])
  );
  var SOURCE_POLICIES = {
    wy: {
      name: "ChKSz \u7F51\u6613\u4E91",
      identity: { idParameter: "id", idFields: ["id", "songId", "songmid"] },
      playback: {
        endpoint: "/api/163_music",
        qualityParameter: "level",
        qualityValues: {
          "hi-res": "jymaster",
          lossless: "lossless",
          hq: "exhigh",
          sq: "exhigh",
          lq: "standard"
        },
        qualityAlternatives: { "hi-res": ["hires"] },
        qualityFallbacks: QUALITY_FALLBACKS
      },
      search: {
        endpoint: "/api/163_search",
        keywordParameter: "keyword",
        params: { limit: SEARCH_RESULT_LIMIT },
        candidateIdField: "id"
      },
      // NetEase lacks the rights to many catalogues; look the same song up elsewhere.
      crossPlatform: { sources: ["tx", "kg"] },
      actions: {
        musicLyric: { endpoint: "/api/163_lyric", params: {} },
        musicPic: {
          endpoint: "https://music.163.com/api/song/detail/",
          request: "songMetadata",
          params: {}
        }
      }
    },
    tx: {
      name: "ChKSz QQ \u97F3\u4E50",
      identity: {
        idParameter: "mid",
        idFields: ["songmid", "mid", "id", "songId"]
      },
      playback: {
        endpoint: "/api/qq_music",
        qualityParameter: "size",
        qualityValues: {
          "hi-res": "master",
          lossless: "flac",
          hq: "320k",
          sq: "320k",
          lq: "128k"
        },
        qualityAlternatives: { "hi-res": ["hires"] },
        qualityFallbacks: QUALITY_FALLBACKS
      },
      search: {
        endpoint: "/api/qq_music",
        keywordParameter: "msg",
        params: { num: SEARCH_RESULT_LIMIT },
        candidateIdField: "mid"
      },
      crossPlatform: { sources: ["wy", "kg"] },
      // ChKSz 搜索不可用时的备用搜索：QQ 音乐公开接口，结果映射成与 ChKSz 搜索相同的候选字段。
      directSearch: {
        name: "QQ \u97F3\u4E50\u516C\u5F00\u641C\u7D22",
        endpoint: QQ_PUBLIC_SEARCH_URL,
        cacheVersion: "qq-lite-v1",
        request: (keyword) => ({
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "User-Agent": "QQMusic 14090008(android 15)",
            Referer: "https://y.qq.com",
            Cookie: "tmeLoginType=-1;"
          },
          body: JSON.stringify({
            comm: {
              ct: 11,
              cv: "1003006",
              v: "1003006",
              chid: "10003505",
              os_ver: "15",
              phonetype: "24122RKC7C",
              tmeAppID: "qqmusiclight",
              nettype: "NETWORK_WIFI",
              udid: "0",
              OpenUDID: "0",
              QIMEI36: "0",
              uin: "0"
            },
            request: {
              module: "music.search.SearchCgiService",
              method: "DoSearchForQQMusicLite",
              param: {
                search_id: createSearchId(),
                remoteplace: "search.android.keyboard",
                query: keyword,
                page_num: 1,
                num_per_page: SEARCH_RESULT_LIMIT,
                search_type: 0,
                highlight: 0,
                nqc_flag: 0,
                page_id: 1,
                grp: 1
              }
            }
          })
        }),
        candidates: (body) => {
          const outer = body?.code;
          const inner = body?.request?.code;
          if (outer !== 0 || inner !== 0) {
            const codeLabel = (value) => typeof value === "number" ? value : "invalid";
            throw pluginError(
              DIRECT_SEARCH_ERROR,
              `QQ \u97F3\u4E50\u516C\u5F00\u641C\u7D22\u4E1A\u52A1\u5931\u8D25\uFF08outer=${codeLabel(outer)}\uFF0Cinner=${codeLabel(inner)}\uFF09\u3002`
            );
          }
          const list = body?.request?.data?.body?.item_song;
          if (!Array.isArray(list)) {
            throw pluginError(
              DIRECT_SEARCH_ERROR,
              "QQ \u97F3\u4E50\u516C\u5F00\u641C\u7D22\u8FD4\u56DE\u7684\u6B4C\u66F2\u5217\u8868\u7ED3\u6784\u65E0\u6548\u3002"
            );
          }
          return list.slice(0, SEARCH_RESULT_LIMIT).map((item) => ({
            // title retains Live/Remix markers; the bare name must not bypass version checks.
            name: textOrEmpty(item?.title),
            singer: (Array.isArray(item?.singer) ? item.singer : []).map((artist) => textOrEmpty(artist?.name)).filter(Boolean).join("/"),
            album: textOrEmpty(item?.album?.name) || textOrEmpty(item?.album?.title),
            interval: Number(item?.interval) || void 0,
            mid: textOrEmpty(item?.mid)
          })).filter((item) => item.mid && item.name);
        }
      },
      actions: {
        musicLyric: { request: "trackDetails" },
        musicPic: { request: "trackDetails" }
      }
    },
    kg: {
      name: "ChKSz \u9177\u72D7",
      identity: { idParameter: "id", idFields: ["hash", "id", "songId"] },
      playback: {
        endpoint: "/api/kugou_music",
        qualityParameter: "size",
        qualityValues: {
          "hi-res": "master",
          lossless: "flac",
          hq: "320k",
          sq: "320k",
          lq: "128k"
        },
        qualityAlternatives: { "hi-res": ["hires"] },
        qualityFallbacks: QUALITY_FALLBACKS
      },
      search: {
        endpoint: "/api/kugou_music",
        keywordParameter: "msg",
        params: {},
        candidateIdField: "id"
      },
      crossPlatform: { sources: ["tx", "wy"] },
      actions: {
        musicLyric: { request: "trackDetails" },
        musicPic: { request: "trackDetails" }
      }
    }
  };
  var getSourcePolicy = (source) => {
    const policy = SOURCE_POLICIES[source];
    if (!policy) {
      throw pluginError(
        "CHKSZ_SOURCE_UNSUPPORTED",
        `\u4E0D\u652F\u6301\u7684 SPlayer \u97F3\u6E90\uFF1A${String(source)}\u3002`
      );
    }
    return policy;
  };
  var buildTrackParams = (source, id, quality, nativeQualityOverride) => {
    const policy = getSourcePolicy(source);
    const requestedQuality = QUALITY_NAMES.includes(quality) ? quality : "hq";
    return {
      policy,
      requestedQuality,
      params: {
        [policy.identity.idParameter]: id,
        [policy.playback.qualityParameter]: nativeQualityOverride ?? policy.playback.qualityValues[requestedQuality],
        type: "json"
      }
    };
  };
  var buildActionRequest = (source, action, id) => {
    const policy = getSourcePolicy(source);
    const actionPolicy = policy.actions[action];
    const params = {
      [policy.identity.idParameter]: id,
      ...actionPolicy.params
    };
    if (actionPolicy.request === "trackDetails") {
      params[policy.playback.qualityParameter] = policy.playback.qualityValues.lq;
      params.type = "json";
    }
    return {
      endpoint: actionPolicy.endpoint ?? policy.playback.endpoint,
      params
    };
  };
  var selectQualityCandidates = (policy, requestedQuality, config = {}) => {
    const { economyMode = false, playableFirst = true } = config;
    const logicalQualities = economyMode ? [requestedQuality, "lq"] : policy.playback.qualityFallbacks?.[requestedQuality] ?? [
      requestedQuality
    ];
    const attemptedNativeQualities = /* @__PURE__ */ new Set();
    const { qualityValues } = policy.playback;
    const candidates = logicalQualities.flatMap(
      (candidateQuality) => [
        qualityValues[candidateQuality],
        ...economyMode ? [] : policy.playback.qualityAlternatives?.[candidateQuality] ?? []
      ].map((nativeQuality) => ({ candidateQuality, nativeQuality }))
    ).filter(({ nativeQuality }) => {
      if (attemptedNativeQualities.has(nativeQuality)) return false;
      attemptedNativeQualities.add(nativeQuality);
      return true;
    });
    if (!playableFirst || economyMode) return candidates;
    return [
      ...candidates.filter(
        ({ nativeQuality }) => !MASTER_TIER_LEVELS.has(nativeQuality)
      ),
      ...candidates.filter(
        ({ nativeQuality }) => MASTER_TIER_LEVELS.has(nativeQuality)
      )
    ];
  };

  // src/providers/chksz/client.js
  function createChkszClient(runtime, sessions2) {
    const { getSession, assertCurrentSession } = sessions2;
    const assertContext = (context) => {
      const owner = context.breakerScope?.context ?? context;
      assertCurrentSession(owner.state);
      if (owner.expired || owner.state.clock() >= owner.deadline)
        throw pluginError(
          "CHKSZ_RESOLUTION_TIMEOUT",
          "SPlayer \u64AD\u653E\u5730\u5740\u89E3\u6790\u5DF2\u8FBE\u5230\u65F6\u95F4\u4E0A\u9650\u3002"
        );
    };
    const requestWithTimeout2 = (url, options, code) => requestWithTimeout(runtime, url, options, code);
    const assertRateLimit = (state) => {
      const remaining = breakerRemaining(state, "chksz:account");
      if (remaining > 0) {
        throw pluginError(
          RATE_LIMIT_ERROR,
          `ChKSz \u8BF7\u6C42\u53D7\u9650\uFF1A\u8BF7\u5728 ${remaining} \u79D2\u540E\u518D\u8BD5\u3002`
        );
      }
    };
    const breakerRemaining = (state, key) => remainingSeconds(state.breaker.inspect(key).openUntil, state.clock);
    const isUpstreamUnavailableError = (error) => [502, 503, 504].includes(Number(error?.status));
    const canDirectSearch = (state, source) => Boolean(getSourcePolicy(source).directSearch) && Boolean(state?.config.directSearchFallback);
    const coolingDownPlatform = (state, source) => breakerRemaining(state, `chksz:${source}:playback`) || (canDirectSearch(state, source) ? 0 : breakerRemaining(state, `chksz:${source}:search`));
    const isSearchNotFoundError = (error) => error?.code === "CHKSZ_HTTP_404" && !isUnavailableQualityError(error);
    const noteSearchOutcome = (state, source, keyword, error) => {
      if (!error) {
        state.providers.chksz.searchFailures.delete(source);
        return;
      }
      if (isUpstreamUnavailableError(error)) {
        return;
      }
      if (!isSearchNotFoundError(error)) return;
      const keywords = state.providers.chksz.searchFailures.get(source) ?? /* @__PURE__ */ new Set();
      keywords.add(keyword);
      state.providers.chksz.searchFailures.set(source, keywords);
      if (keywords.size >= SEARCH_OUTAGE_THRESHOLD) {
        state.providers.chksz.searchFailures.delete(source);
        state.breaker.complete(
          state.breaker.acquire(`chksz:${source}:search`),
          "service"
        );
      }
    };
    const trackUnavailableKey = (source, id) => `${source}:${String(id)}`;
    const readUnavailableTrack = (state, source, id) => {
      const key = trackUnavailableKey(source, id);
      const entry = state.providers.chksz.unavailableTracks.get(key);
      if (!entry) return void 0;
      if (entry.until <= Date.now()) {
        state.providers.chksz.unavailableTracks.delete(key);
        return void 0;
      }
      return entry.error;
    };
    const rememberUnavailableTrack = (state, source, id, error) => {
      if (!state.config.smartCache) return;
      const key = trackUnavailableKey(source, id);
      state.providers.chksz.unavailableTracks.delete(key);
      while (state.providers.chksz.unavailableTracks.size >= CACHE_LIMIT) {
        state.providers.chksz.unavailableTracks.delete(
          state.providers.chksz.unavailableTracks.keys().next().value
        );
      }
      state.providers.chksz.unavailableTracks.set(key, {
        error,
        until: Date.now() + TRACK_UNAVAILABLE_TTL
      });
    };
    const buildApiUrl = (endpoint, params, apiKey) => {
      const url = new URL(`${API_BASE_URL}${endpoint}`);
      for (const [key, value] of Object.entries({
        ...params,
        apikey: apiKey
      })) {
        if (value !== void 0 && value !== null && value !== "") {
          url.searchParams.set(key, String(value));
        }
      }
      return url.toString();
    };
    const getBodyMessage = (body) => {
      if (!isRecord(body)) return "";
      for (const key of ["msg", "message", "error"]) {
        const value = body[key];
        if (typeof value === "string" && value.trim()) return value.trim();
        if (isRecord(value) && typeof value.message === "string" && value.message.trim()) {
          return value.message.trim();
        }
      }
      return "";
    };
    const throwHttpError = (response) => {
      const status = Number(response?.status) || 0;
      const bodyMessage = redactSensitiveData(getBodyMessage(response?.body));
      const parts = [`ChKSz \u8BF7\u6C42\u5931\u8D25\uFF08HTTP ${status}\uFF09`];
      if (bodyMessage) parts.push(bodyMessage);
      const retryAfter = getHeader(response?.headers, "retry-after");
      if (retryAfter && status === 429) {
        parts.push(`\u8BF7\u5728 ${redactSensitiveData(retryAfter)} \u79D2\u540E\u518D\u8BD5`);
      }
      if (status === 402 || status === 429) {
        const free = getHeader(response?.headers, "x-quota-free-remaining");
        const paid = getHeader(response?.headers, "x-quota-paid-remaining");
        if (free !== "" || paid !== "") {
          parts.push(
            `\u514D\u8D39\u989D\u5EA6\u5269\u4F59 ${redactSensitiveData(free || "?")}\uFF0C\u4ED8\u8D39\u989D\u5EA6\u5269\u4F59 ${redactSensitiveData(paid || "?")}`
          );
        }
      }
      const code = status > 0 ? `CHKSZ_HTTP_${status}` : "CHKSZ_HTTP_ERROR";
      const error = pluginError(code, parts.join("\uFF1A"));
      error.status = status;
      const retryAfterSeconds = parseRetryAfterSeconds(retryAfter);
      if (Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0) {
        error.retryAfterSeconds = retryAfterSeconds;
      }
      throw error;
    };
    const throwApiError = (body) => {
      const apiCode = Number(body?.code);
      if (!Number.isInteger(apiCode) || apiCode === 200) return;
      const bodyMessage = redactSensitiveData(getBodyMessage(body));
      const isHttpStatus = apiCode >= 400 && apiCode <= 599;
      const prefix = isHttpStatus ? `ChKSz \u8BF7\u6C42\u5931\u8D25\uFF08HTTP ${apiCode}\uFF09` : `ChKSz \u8FD4\u56DE\u9519\u8BEF\u7801 ${apiCode}`;
      const code = isHttpStatus ? `CHKSZ_HTTP_${apiCode}` : `CHKSZ_API_${apiCode}`;
      const error = pluginError(
        code,
        bodyMessage ? `${prefix}\uFF1A${bodyMessage}` : prefix
      );
      error.status = apiCode;
      throw error;
    };
    const isUnavailableQualityError = (error) => error?.code === "CHKSZ_HTTP_404" && /music url not found\s*,\s*song may be unavailable at this quality level/i.test(
      error.message || ""
    );
    const isOperationalError = (error) => error?.code === NETWORK_ERROR || isRequestTimeoutError(error);
    const isProviderError = (error) => /^CHKSZ_(HTTP(?:_\d{3}|_ERROR)|API_|INVALID_RESPONSE)/.test(
      String(error?.code)
    );
    const performRequestJson = async (endpoint, params, context) => {
      const { budget, deadline, state, globalBudget } = context;
      assertContext(context);
      let timeout = ["/api/qq_music", "/api/kugou_music"].includes(endpoint) ? UPSTREAM_DEGRADED_REQUEST_TIMEOUT : DEFAULT_REQUEST_TIMEOUT;
      let timeoutCode = "CHKSZ_REQUEST_TIMEOUT";
      const remainingResolutionTime = Number.isFinite(deadline) ? deadline - state.clock() : Infinity;
      if (remainingResolutionTime <= 0) {
        throw pluginError(
          "CHKSZ_RESOLUTION_TIMEOUT",
          "SPlayer \u64AD\u653E\u5730\u5740\u89E3\u6790\u5DF2\u8FBE\u5230\u65F6\u95F4\u4E0A\u9650\u3002"
        );
      }
      if (budget) {
        const remainingTime = budget.deadline - state.clock();
        if (budget.remaining <= 0 || remainingTime <= 0) {
          throw pluginError(
            CROSS_PLATFORM_LIMIT_ERROR,
            "ChKSz \u8DE8\u5E73\u53F0\u515C\u5E95\u5DF2\u8FBE\u5230\u8BF7\u6C42\u6216\u65F6\u95F4\u4E0A\u9650\u3002"
          );
        }
        budget.remaining -= 1;
        if (remainingTime <= timeout) timeoutCode = CROSS_PLATFORM_LIMIT_ERROR;
        timeout = Math.max(1, Math.min(timeout, remainingTime));
      }
      if (Number.isFinite(remainingResolutionTime)) {
        if (remainingResolutionTime < timeout) {
          timeoutCode = "CHKSZ_RESOLUTION_TIMEOUT";
        }
        timeout = Math.max(1, Math.min(timeout, remainingResolutionTime));
      }
      spendBudget(globalBudget, state.clock);
      const requestUrl = buildApiUrl(endpoint, params, state.apiKey);
      const requestOptions = {
        method: "GET",
        responseType: "json",
        timeout
      };
      let response;
      try {
        response = await requestWithTimeout2(
          requestUrl,
          requestOptions,
          timeoutCode
        );
      } catch (error) {
        assertContext(context);
        if (isHostCancellationError(error)) {
          const code = typeof error?.code === "string" && error.code ? error.code : "PLUGIN_CANCELLED";
          throw pluginError(
            code,
            redactSensitiveData(error?.message ?? "SPlayer \u5DF2\u53D6\u6D88\u8BF7\u6C42\u3002")
          );
        }
        if (isRequestTimeoutError(error) || isResolutionTimeoutError(error) || isCrossPlatformLimitError(error)) {
          throw error;
        }
        if (isHostRequestTimeoutError(error)) {
          const hostTimeoutCode = timeoutCode === "CHKSZ_RESOLUTION_TIMEOUT" && Number.isFinite(deadline) && state.clock() >= deadline ? "CHKSZ_RESOLUTION_TIMEOUT" : timeoutCode === CROSS_PLATFORM_LIMIT_ERROR && budget && state.clock() >= budget.deadline ? CROSS_PLATFORM_LIMIT_ERROR : "CHKSZ_REQUEST_TIMEOUT";
          throw pluginError(
            hostTimeoutCode,
            hostTimeoutCode === "CHKSZ_RESOLUTION_TIMEOUT" ? "SPlayer \u64AD\u653E\u5730\u5740\u89E3\u6790\u5DF2\u8FBE\u5230\u65F6\u95F4\u4E0A\u9650\u3002" : hostTimeoutCode === CROSS_PLATFORM_LIMIT_ERROR ? "ChKSz \u8DE8\u5E73\u53F0\u515C\u5E95\u5DF2\u8FBE\u5230\u8BF7\u6C42\u6216\u65F6\u95F4\u4E0A\u9650\u3002" : `ChKSz \u8BF7\u6C42\u8D85\u8FC7 ${timeout} \u6BEB\u79D2\u3002`
          );
        }
        throw pluginError(
          NETWORK_ERROR,
          `ChKSz \u7F51\u7EDC\u8BF7\u6C42\u5931\u8D25\uFF1A${redactSensitiveData(error?.message ?? error)}`
        );
      }
      assertContext(context);
      if (!response || Number(response.status) < 200 || Number(response.status) >= 300) {
        throwHttpError(response);
      }
      if (!isRecord(response.body)) {
        throw pluginError(
          "CHKSZ_INVALID_RESPONSE",
          "ChKSz \u8FD4\u56DE\u7684\u4E0D\u662F\u6709\u6548 JSON \u5BF9\u8C61\u3002"
        );
      }
      throwApiError(response.body);
      return response.body;
    };
    const requestKey = (endpoint, params) => JSON.stringify([
      endpoint,
      Object.entries(params).sort(
        ([left], [right]) => left.localeCompare(right)
      )
    ]);
    const isTierUnavailable = (error) => isUnavailableQualityError(error) || error?.code === DELIVERY_UNUSABLE_ERROR;
    const hasActionMetadata = (body, action) => {
      const fields = action === "musicLyric" ? ["lyric", "lrc", "awlyric", "yrc", "qrc", "krc"] : ["cover", "coverUrl", "pic", "picUrl", "albumCover"];
      const text = extractTextField(body, fields);
      return Boolean(text) && (action === "musicLyric" || /^https?:\/\//i.test(text));
    };
    const requestJson = async (endpoint, params, context = {}) => {
      const state = context.state ?? getSession();
      context = { ...context, state };
      assertContext(context);
      if (context.budget && state.clock() >= context.budget.deadline) {
        throw pluginError(
          CROSS_PLATFORM_LIMIT_ERROR,
          "ChKSz \u8DE8\u5E73\u53F0\u515C\u5E95\u5DF2\u8FBE\u5230\u8BF7\u6C42\u6216\u65F6\u95F4\u4E0A\u9650\u3002"
        );
      }
      const key = requestKey(endpoint, params);
      const cached = state.config.smartCache && readCache(state.providers.chksz.responses, key);
      if (cached && (cached.error || !context.action || hasActionMetadata(cached.body, context.action))) {
        runtime.log.debug(`ChKSz \u590D\u7528\u7F13\u5B58\uFF1A${endpoint}`);
        if (cached.error) throw cached.error;
        return cached.body;
      }
      let body;
      const source = Object.entries(SOURCE_POLICIES).find(
        ([, policy]) => policy.playback.endpoint === endpoint || policy.search.endpoint === endpoint || Object.values(policy.actions).some(
          (action) => action.endpoint === endpoint
        )
      )?.[0];
      const channel = `chksz:${source}:${params.msg || params.keyword ? "search" : "playback"}`;
      await state.breaker.hydrate(["chksz:account", channel]);
      assertContext(context);
      let accountTicket, channelTicket;
      const acquire = (id) => {
        if (!context.breakerScope) return state.breaker.acquire(id);
        const tickets = context.breakerScope.tickets;
        if (!tickets.has(id)) {
          const ticket = state.breaker.acquire(id);
          if (ticket) {
            tickets.set(id, ticket);
            context.breakerScope.context.tickets?.add(ticket);
          }
        }
        return tickets.get(id);
      };
      try {
        assertRateLimit(state);
        accountTicket = acquire("chksz:account");
        channelTicket = acquire(channel);
        if (!accountTicket || !channelTicket) {
          state.breaker.complete(accountTicket, "candidate");
          state.breaker.complete(channelTicket, "candidate");
          throw pluginError(
            "CHKSZ_CHANNEL_COOLDOWN",
            "ChKSz \u901A\u9053\u51B7\u5374\u4E2D\u6216\u534A\u5F00\u63A2\u6D4B\u5DF2\u5728\u8FDB\u884C\uFF0C\u672A\u53D1\u8D77\u8BF7\u6C42\u3002"
          );
        }
        body = await performRequestJson(endpoint, params, { ...context, state });
        assertContext(context);
        if (!context.breakerScope) {
          state.breaker.complete(accountTicket, "candidate");
          state.breaker.complete(channelTicket, "candidate");
        }
      } catch (error) {
        try {
          assertContext(context);
        } catch (inactive) {
          state.breaker.complete(accountTicket, "candidate");
          state.breaker.complete(channelTicket, "candidate");
          throw inactive;
        }
        if (isAccountError(error))
          state.breaker.complete(
            accountTicket,
            "service",
            error.retryAfterSeconds
          );
        if (isUpstreamUnavailableError(error))
          state.breaker.complete(
            channelTicket,
            "service",
            error.retryAfterSeconds
          );
        if (!context.breakerScope || isTerminalError(error)) {
          state.breaker.complete(accountTicket, "candidate");
          state.breaker.complete(channelTicket, "candidate");
        }
        if (accountTicket?.settled)
          context.breakerScope?.tickets.delete("chksz:account");
        if (channelTicket?.settled) context.breakerScope?.tickets.delete(channel);
        if (state.config.smartCache && isUnavailableQualityError(error)) {
          writeCache(
            state.providers.chksz.responses,
            key,
            { error },
            Date.now() + UNAVAILABLE_TTL
          );
        }
        throw error;
      }
      assertCurrentSession(state);
      if (state.config.smartCache) {
        if (params.msg || params.keyword) {
          const hasSearchShape = [body, body?.data, body?.result].some(
            (value) => Array.isArray(value) || Array.isArray(value?.list)
          );
          if (hasSearchShape) {
            const ttl = extractCandidates(body).length ? CACHE_TTL : UNAVAILABLE_TTL;
            writeCache(
              state.providers.chksz.responses,
              key,
              { body },
              Date.now() + ttl
            );
          }
        } else {
          const expiry = extractExpiry(body);
          if (extractUrl(body) && expiry) {
            writeCache(
              state.providers.chksz.responses,
              key,
              { body },
              Math.min(expiry - URL_EXPIRY_MARGIN, Date.now() + CACHE_TTL)
            );
          }
          for (const [source2, policy] of Object.entries(SOURCE_POLICIES)) {
            if (policy.playback.endpoint === endpoint && params[policy.identity.idParameter] != null) {
              writeCache(
                state.providers.chksz.metadata,
                JSON.stringify([
                  source2,
                  String(params[policy.identity.idParameter])
                ]),
                body,
                Date.now() + CACHE_TTL
              );
            }
          }
        }
      }
      return body;
    };
    const withBreakerOutcome = async (context, operation, isHit) => {
      const breakerScope = { tickets: /* @__PURE__ */ new Map(), acceptedSource: void 0, context };
      const scoped = { ...context, breakerScope };
      let hit = false;
      try {
        const result = await operation(scoped);
        assertContext(context);
        hit = isHit(result);
        return result;
      } finally {
        for (const [id, ticket] of breakerScope.tickets) {
          const accepted = id === "chksz:account" || id.startsWith(`chksz:${breakerScope.acceptedSource}:`);
          context.state.breaker.complete(
            ticket,
            hit && accepted ? "success" : "candidate"
          );
          context.tickets?.delete(ticket);
        }
      }
    };
    const extractUrl = (body) => {
      const candidates = [
        body?.url,
        body?.data?.url,
        body?.result?.url,
        typeof body?.data === "string" ? body.data : void 0,
        typeof body?.result === "string" ? body.result : void 0
      ];
      const url = candidates.find(
        (value) => typeof value === "string" && value.trim()
      );
      if (!url) return "";
      const trimmed = url.trim();
      return /^https?:\/\//i.test(trimmed) ? trimmed : "";
    };
    const normaliseExpiry = (value) => {
      const number = typeof value === "number" ? value : Number(value);
      if (!Number.isFinite(number) || number <= 0) return void 0;
      const expiry = number < 1e12 ? number * 1e3 : number;
      return expiry > Date.now() ? expiry : void 0;
    };
    const extractExpiry = (body) => {
      for (const container of [body, body?.data, body?.result]) {
        if (!isRecord(container)) continue;
        for (const key of ["expire", "expiresAt", "expires_at", "urlExpire"]) {
          const expiry = normaliseExpiry(container[key]);
          if (expiry) return expiry;
        }
      }
      return void 0;
    };
    const readServedQuality = (body) => {
      for (const container of [body, body?.data, body?.result]) {
        if (!isRecord(container)) continue;
        for (const key of ["level", "bitrate", "format"]) {
          const logical = NATIVE_QUALITY_LEVELS[textOrEmpty(container[key]).toLowerCase()];
          if (logical) return logical;
        }
      }
      return "";
    };
    const normalisePlaybackResponse = (body) => {
      const url = extractUrl(body);
      if (!url) {
        const message = redactSensitiveData(getBodyMessage(body));
        throw pluginError(
          "CHKSZ_NO_URL",
          message ? `ChKSz \u672A\u8FD4\u56DE\u64AD\u653E\u5730\u5740\uFF1A${message}` : "ChKSz \u672A\u8FD4\u56DE\u64AD\u653E\u5730\u5740\u3002"
        );
      }
      const result = { url };
      const expire = extractExpiry(body);
      if (expire) result.expire = expire;
      return result;
    };
    return {
      assertContext,
      withBreakerOutcome,
      requestJson,
      requestKey,
      hasActionMetadata,
      extractUrl,
      extractExpiry,
      readServedQuality,
      normalisePlaybackResponse,
      readUnavailableTrack,
      rememberUnavailableTrack,
      isUnavailableQualityError,
      isTierUnavailable,
      isOperationalError,
      isProviderError,
      isUpstreamUnavailableError,
      canDirectSearch,
      coolingDownPlatform,
      noteSearchOutcome
    };
  }

  // src/providers/chksz/playback.js
  function createPlayback(runtime, sessions2, { client, probe: probe2 }) {
    const { probeDelivery } = probe2;
    const {
      requestJson,
      extractUrl,
      readServedQuality,
      normalisePlaybackResponse,
      readUnavailableTrack,
      rememberUnavailableTrack,
      isUnavailableQualityError,
      isTierUnavailable
    } = client;
    const cachedBody = (state, endpoint, params) => state.config.smartCache && readCache(
      state.providers.chksz.responses,
      client.requestKey(endpoint, params)
    )?.body;
    const hasCachedPlayback = (state, source, id, quality) => {
      const { policy, requestedQuality } = buildTrackParams(source, id, quality);
      return selectQualityCandidates(policy, requestedQuality, state.config).some(
        ({ candidateQuality, nativeQuality }) => {
          const { params } = buildTrackParams(
            source,
            id,
            candidateQuality,
            nativeQuality
          );
          return Boolean(
            extractUrl(cachedBody(state, policy.playback.endpoint, params))
          );
        }
      );
    };
    const resolveOnPlatform = async (source, quality, id, requestContext = {}) => {
      const { policy, requestedQuality } = buildTrackParams(source, id, quality);
      const state = requestContext.state;
      const remembered = state ? readUnavailableTrack(state, source, id) : void 0;
      if (remembered) throw remembered;
      const economyMode = state?.config.economyMode;
      let qualityCandidates = selectQualityCandidates(
        policy,
        requestedQuality,
        state?.config
      );
      if (requestContext.cacheOnly)
        qualityCandidates = qualityCandidates.filter(
          ({ candidateQuality, nativeQuality }) => {
            const { params } = buildTrackParams(
              source,
              id,
              candidateQuality,
              nativeQuality
            );
            return Boolean(
              extractUrl(cachedBody(state, policy.playback.endpoint, params))
            );
          }
        );
      let body;
      let resolvedQuality = requestedQuality;
      for (const [
        index,
        { candidateQuality, nativeQuality }
      ] of qualityCandidates.entries()) {
        const { params } = buildTrackParams(
          source,
          id,
          candidateQuality,
          nativeQuality
        );
        try {
          body = await requestJson(
            policy.playback.endpoint,
            params,
            requestContext
          );
          if (state?.config.verifyDelivery) {
            const candidateUrl = extractUrl(body);
            if (candidateUrl) {
              const unusable = await probeDelivery(
                candidateUrl,
                state,
                requestContext.deadline,
                { globalBudget: requestContext.globalBudget }
              );
              if (unusable) throw pluginError(DELIVERY_UNUSABLE_ERROR, unusable);
            }
          }
          resolvedQuality = candidateQuality;
          break;
        } catch (error) {
          const hasFallback = index < qualityCandidates.length - 1;
          if (!hasFallback && state && !economyMode && isUnavailableQualityError(error)) {
            rememberUnavailableTrack(state, source, id, error);
          }
          if (!hasFallback || !isTierUnavailable(error)) throw error;
        }
      }
      const result = normalisePlaybackResponse(body);
      result.quality = readServedQuality(body) || resolvedQuality;
      return { result, body };
    };
    return { resolveOnPlatform, hasCachedPlayback };
  }

  // src/providers/chksz/search.js
  function createSearch(runtime, sessions2, { client, playback }) {
    const { assertCurrentSession } = sessions2;
    const requestWithTimeout2 = (url, options, code) => requestWithTimeout(runtime, url, options, code);
    const {
      requestJson,
      requestKey,
      isOperationalError,
      isProviderError,
      canDirectSearch,
      coolingDownPlatform,
      noteSearchOutcome
    } = client;
    const { resolveOnPlatform } = playback;
    const breakerRemaining = (state, key) => remainingSeconds(state.breaker.inspect(key).openUntil, state.clock);
    const performDirectSearch = async (source, keyword, { budget, deadline, state, globalBudget, breakerScope } = {}) => {
      const clock = state?.clock ?? Date.now;
      const { directSearch } = getSourcePolicy(source);
      if (state) assertCurrentSession(state);
      const cacheKey = requestKey(directSearch.cacheVersion, { keyword });
      const assertSearchDeadline = () => {
        if (state) client.assertContext({ state, deadline, breakerScope });
        if (Number.isFinite(deadline) && clock() >= deadline) {
          throw pluginError(
            "CHKSZ_RESOLUTION_TIMEOUT",
            "SPlayer \u64AD\u653E\u5730\u5740\u89E3\u6790\u5DF2\u8FBE\u5230\u65F6\u95F4\u4E0A\u9650\u3002"
          );
        }
        if (budget && clock() >= budget.deadline) {
          throw pluginError(
            CROSS_PLATFORM_LIMIT_ERROR,
            "ChKSz \u8DE8\u5E73\u53F0\u515C\u5E95\u5DF2\u8FBE\u5230\u8BF7\u6C42\u6216\u65F6\u95F4\u4E0A\u9650\u3002"
          );
        }
      };
      assertSearchDeadline();
      if (state?.config.smartCache) {
        const cached = readCache(state.providers.chksz.responses, cacheKey);
        if (cached?.candidates) return cached.candidates;
      }
      const channel = `chksz:${source}:direct`;
      if (state) await state.breaker.hydrate([channel]);
      assertSearchDeadline();
      const cooldown = state ? breakerRemaining(state, `chksz:${source}:direct`) : 0;
      if (cooldown > 0) {
        throw pluginError(
          DIRECT_SEARCH_ERROR,
          `${directSearch.name}\u6545\u969C\u51B7\u5374\u4E2D\uFF08${cooldown} \u79D2\uFF09\uFF0C\u672A\u53D1\u8D77\u8BF7\u6C42\u3002`
        );
      }
      let timeout = DIRECT_SEARCH_TIMEOUT;
      let timeoutCode = "CHKSZ_REQUEST_TIMEOUT";
      if (budget) {
        const remaining = budget.deadline - clock();
        if (remaining <= 0) {
          throw pluginError(
            CROSS_PLATFORM_LIMIT_ERROR,
            "ChKSz \u8DE8\u5E73\u53F0\u515C\u5E95\u5DF2\u8FBE\u5230\u8BF7\u6C42\u6216\u65F6\u95F4\u4E0A\u9650\u3002"
          );
        }
        if (remaining <= timeout) {
          timeout = remaining;
          timeoutCode = CROSS_PLATFORM_LIMIT_ERROR;
        }
      }
      if (Number.isFinite(deadline)) {
        const remaining = deadline - clock();
        if (remaining <= 0) {
          throw pluginError(
            "CHKSZ_RESOLUTION_TIMEOUT",
            "SPlayer \u64AD\u653E\u5730\u5740\u89E3\u6790\u5DF2\u8FBE\u5230\u65F6\u95F4\u4E0A\u9650\u3002"
          );
        }
        if (remaining < timeout) {
          timeout = remaining;
          timeoutCode = "CHKSZ_RESOLUTION_TIMEOUT";
        }
      }
      const ticket = breakerScope?.tickets.get(channel) ?? state?.breaker.acquire(channel);
      if (state && !ticket)
        throw pluginError(
          DIRECT_SEARCH_ERROR,
          `${directSearch.name}\u534A\u5F00\u63A2\u6D4B\u6B63\u5728\u8FDB\u884C\uFF0C\u672A\u53D1\u8D77\u8BF7\u6C42\u3002`
        );
      if (ticket && breakerScope) {
        breakerScope.tickets.set(channel, ticket);
        breakerScope.context.tickets?.add(ticket);
      }
      try {
        let response;
        spendBudget(globalBudget, clock);
        try {
          response = await requestWithTimeout2(
            directSearch.endpoint,
            {
              ...directSearch.request(keyword),
              responseType: "json",
              timeout: Math.max(1, timeout)
            },
            timeoutCode
          );
        } catch (error) {
          if (isHostCancellationError(error) || isResolutionTimeoutError(error) || isCrossPlatformLimitError(error)) {
            throw error;
          }
          if (state) assertCurrentSession(state);
          assertSearchDeadline();
          throw pluginError(
            DIRECT_SEARCH_ERROR,
            `${directSearch.name}\u8BF7\u6C42\u5931\u8D25\uFF1A${redactSensitiveData(error?.message ?? error)}`
          );
        }
        if (state) assertCurrentSession(state);
        assertSearchDeadline();
        const status = Number(response?.status) || 0;
        if (status < 200 || status >= 300) {
          throw pluginError(
            DIRECT_SEARCH_ERROR,
            `${directSearch.name}\u8FD4\u56DE HTTP ${status}\u3002`
          );
        }
        const body = parseLooseJson(response?.body);
        if (!body) {
          throw pluginError(
            DIRECT_SEARCH_ERROR,
            `${directSearch.name}\u8FD4\u56DE\u7684\u4E0D\u662F\u6709\u6548 JSON\u3002`
          );
        }
        const candidates = directSearch.candidates(body);
        if (state?.config.smartCache) {
          writeCache(
            state.providers.chksz.responses,
            cacheKey,
            { candidates },
            clock() + (candidates.length ? CACHE_TTL : UNAVAILABLE_TTL)
          );
        }
        if (!breakerScope) state?.breaker.complete(ticket, "candidate");
        return candidates;
      } catch (error) {
        try {
          assertSearchDeadline();
        } catch (inactive) {
          state?.breaker.complete(ticket, "candidate");
          throw inactive;
        }
        state?.breaker.complete(
          ticket,
          isTerminalError(error) || isCrossPlatformLimitError(error) ? "candidate" : "service",
          error.retryAfterSeconds
        );
        breakerScope?.tickets.delete(channel);
        throw error;
      } finally {
        if (ticket?.settled) breakerScope?.context.tickets?.delete(ticket);
      }
    };
    const isSearchTermination = (error) => isTerminalError(error) || isCrossPlatformLimitError(error) || isAccountError(error);
    const searchCandidates = async (source, keyword, requestContext = {}) => {
      const policy = getSourcePolicy(source);
      const { search, directSearch } = policy;
      const state = requestContext.state;
      const useDirect = canDirectSearch(state, source);
      const searchCooldown = state ? breakerRemaining(state, `chksz:${source}:search`) : 0;
      let providerError;
      if (searchCooldown > 0) {
        providerError = pluginError(
          CHANNEL_COOLDOWN_ERROR,
          `${policy.name}\u641C\u7D22\u901A\u9053\u6545\u969C\u51B7\u5374\u4E2D\uFF08${searchCooldown} \u79D2\uFF09\uFF0C\u672A\u53D1\u8D77\u8BF7\u6C42\u3002`
        );
        if (!useDirect) throw providerError;
        runtime.log.warn(providerError.message);
      } else {
        try {
          const body = await requestJson(
            search.endpoint,
            { ...search.params, [search.keywordParameter]: keyword },
            requestContext
          );
          if (state) noteSearchOutcome(state, source, keyword);
          const candidates = extractCandidates(body);
          if (candidates.length || !useDirect) return candidates;
        } catch (error) {
          if (isSearchTermination(error)) throw error;
          if (state) noteSearchOutcome(state, source, keyword, error);
          if (!useDirect || !(isProviderError(error) || isOperationalError(error)))
            throw error;
          providerError = error;
        }
      }
      try {
        const candidates = await performDirectSearch(
          source,
          keyword,
          requestContext
        );
        runtime.log.info(
          `${policy.name}\u641C\u7D22${providerError ? `\u5931\u8D25\uFF08${providerError.message}\uFF09` : "\u6CA1\u6709\u7ED3\u679C"}\uFF0C${directSearch.name}\u8FD4\u56DE ${candidates.length} \u4E2A\u5019\u9009\u3002`
        );
        return candidates;
      } catch (error) {
        if (isSearchTermination(error)) throw error;
        if (state) {
          assertCurrentSession(state);
        }
        const message = redactSensitiveData(error?.message ?? error);
        runtime.log.warn(message);
        throw pluginError(
          providerError && providerError.code !== CHANNEL_COOLDOWN_ERROR ? providerError.code : DIRECT_SEARCH_ERROR,
          `${providerError?.message ?? `${policy.name}\u641C\u7D22\u6CA1\u6709\u7ED3\u679C`}\uFF1B${message}`
        );
      }
    };
    const findMatchingTracks = async (source, track, requestContext = {}, matchOptions = {}) => {
      const { search } = getSourcePolicy(source);
      const keyword = trackMatcher.keyword(track);
      const candidates = await searchCandidates(source, keyword, requestContext);
      const matches = [];
      for (const rawCandidate of candidates) {
        const candidate = normaliseCandidate(rawCandidate);
        const score = trackMatcher.score(track, candidate, matchOptions);
        if (score <= 0 || !isRecord(candidate)) continue;
        const rawId = candidate[search.candidateIdField];
        const id = typeof rawId === "number" ? String(rawId) : textOrEmpty(rawId);
        if (id) matches.push({ candidate, id, score });
      }
      return matches.sort((left, right) => right.score - left.score).slice(
        0,
        requestContext.state?.config.economyMode ? 1 : CROSS_PLATFORM_MAX_CANDIDATES
      ).map(({ candidate, id }) => ({ candidate, id }));
    };
    const resolveAcrossPlatforms = async (policy, quality, track, deadline, state, primaryError, globalBudget, breakerScope) => {
      const budget = {
        remaining: state.config.economyMode ? 4 : CROSS_PLATFORM_REQUEST_BUDGET,
        deadline: Math.min(deadline, state.clock() + CROSS_PLATFORM_TIME_BUDGET)
      };
      const requestContext = {
        budget,
        deadline,
        state,
        globalBudget,
        breakerScope
      };
      const attempts = [];
      let firstRecoverableError;
      let completedSearch = false;
      const rememberRecoverableError = (error) => {
        if (!firstRecoverableError && (isOperationalError(error) || isProviderError(error) || error?.code === DIRECT_SEARCH_ERROR)) {
          firstRecoverableError = error;
        }
      };
      for (const targetSource of policy.crossPlatform.sources) {
        const targetPolicy = getSourcePolicy(targetSource);
        const cooldownSeconds = coolingDownPlatform(state, targetSource);
        if (cooldownSeconds > 0) {
          attempts.push({
            name: targetPolicy.name,
            outcome: "cooldown",
            cooldownSeconds
          });
          runtime.log.warn(
            `${targetPolicy.name} \u4E0A\u6E38\u6545\u969C\u51B7\u5374\u4E2D\uFF0C${cooldownSeconds} \u79D2\u5185\u8DF3\u8FC7\u300A${track.name}\u300B\u7684\u8DE8\u5E73\u53F0\u5339\u914D\u3002`
          );
          continue;
        }
        try {
          const trackHasDuration = parseDurationSeconds(track.interval) > 0;
          const matchOptions = {
            // ChKSz's NetEase search contract does not promise duration. Keep exact
            // title matches usable, but never let an unknown-duration clean title
            // replace a versioned original through the relaxed-match path.
            requireDurationForRelaxed: targetSource === "wy" && trackHasDuration,
            requireDuration: targetSource !== "wy" && trackHasDuration
          };
          const searchMatchOptions = {
            requireDurationForRelaxed: matchOptions.requireDurationForRelaxed
          };
          const matches = await findMatchingTracks(
            targetSource,
            track,
            requestContext,
            searchMatchOptions
          );
          completedSearch = true;
          attempts.push({
            name: targetPolicy.name,
            outcome: matches.length ? "candidates" : "no-match"
          });
          for (const { candidate, id } of matches) {
            try {
              const resolution = await resolveOnPlatform(
                targetSource,
                quality,
                id,
                requestContext
              );
              const details = extractTrackDetails(resolution.body);
              const resolvedCandidate = {
                ...candidate,
                ...details
              };
              if (targetSource === "tx" && matchOptions.requireDuration && parseDurationSeconds(details.interval ?? details.duration) <= 0) {
                runtime.log.warn(
                  `${targetPolicy.name} \u5019\u9009\uFF08${id}\uFF09\u8BE6\u60C5\u7F3A\u5C11\u6709\u6548\u65F6\u957F\uFF0C\u8DF3\u8FC7\u300A${track.name}\u300B\u3002`
                );
                continue;
              }
              if (trackMatcher.score(track, resolvedCandidate, matchOptions) <= 0) {
                runtime.log.warn(
                  `${targetPolicy.name} \u5019\u9009\uFF08${id}\uFF09\u672A\u901A\u8FC7\u300A${track.name}\u300B\u7684\u65F6\u957F\u6821\u9A8C\u3002`
                );
                continue;
              }
              runtime.log.info(
                `\u300A${track.name}\u300B\u5728${policy.name}\u4E0D\u53EF\u7528\uFF0C\u5DF2\u6539\u7528 ${targetPolicy.name} \u64AD\u653E\uFF08${id}\uFF09\u3002`
              );
              if (breakerScope) breakerScope.acceptedSource = targetSource;
              return resolution.result;
            } catch (error) {
              if (isHostCancellationError(error)) throw error;
              if (isResolutionTimeoutError(error)) throw error;
              if (isCrossPlatformLimitError(error)) {
                if (firstRecoverableError) throw firstRecoverableError;
                throw error;
              }
              if (isAccountError(error)) throw error;
              rememberRecoverableError(error);
              if (breakerRemaining(state, `chksz:${targetSource}:playback`) > 0)
                break;
              runtime.log.warn(
                `${targetPolicy.name} \u5339\u914D\u300A${track.name}\u300B\u5931\u8D25\uFF1A${error?.message ?? error}`
              );
            }
          }
        } catch (error) {
          if (isHostCancellationError(error)) throw error;
          if (isResolutionTimeoutError(error)) throw error;
          if (isCrossPlatformLimitError(error)) {
            if (firstRecoverableError) throw firstRecoverableError;
            throw error;
          }
          if (isAccountError(error)) throw error;
          rememberRecoverableError(error);
          attempts.push({ name: targetPolicy.name, outcome: "error", error });
          runtime.log.warn(
            `${targetPolicy.name} \u5339\u914D\u300A${track.name}\u300B\u5931\u8D25\uFF1A${error?.message ?? error}`
          );
        }
      }
      if (!completedSearch && attempts.length > 0 && !isOperationalError(firstRecoverableError)) {
        const detail = attempts.map(
          ({ name, outcome, error, cooldownSeconds }) => outcome === "cooldown" ? `${name}\uFF08${cooldownSeconds} \u79D2\u51B7\u5374\u4E2D\uFF0C\u672A\u53D1\u8D77\u8BF7\u6C42\uFF09` : `${name}\uFF08${error?.message ?? "\u672A\u5B8C\u6210\u641C\u7D22"}\uFF09`
        ).join("\uFF1B");
        throw pluginError(
          CROSS_PLATFORM_UNAVAILABLE_ERROR,
          `${policy.name}\u65E0\u6CD5\u63D0\u4F9B\u300A${track.name}\u300B\u7684\u64AD\u653E\u5730\u5740\uFF08${primaryError?.message ?? "\u6CA1\u6709\u53EF\u7528\u97F3\u8D28"}\uFF09\uFF0C\u4E14\u8DE8\u5E73\u53F0\u641C\u7D22\u672A\u80FD\u5B8C\u6210\uFF1A${detail}\u3002\u4EE5\u4E0A\u662F\u5404\u641C\u7D22\u6216\u89E3\u6790\u901A\u9053\u7684\u72B6\u6001\uFF0C\u4E0D\u4EE3\u8868\u6B4C\u66F2\u4E0D\u5B58\u5728\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5\u6216\u66F4\u6362\u97F3\u6E90\u3002`
        );
      }
      if (firstRecoverableError) throw firstRecoverableError;
      if (budget.remaining <= 0 || budget.deadline - state.clock() <= 0) {
        throw pluginError(
          CROSS_PLATFORM_LIMIT_ERROR,
          "ChKSz \u8DE8\u5E73\u53F0\u515C\u5E95\u5DF2\u8FBE\u5230\u8BF7\u6C42\u6216\u65F6\u95F4\u4E0A\u9650\u3002"
        );
      }
      return null;
    };
    return { searchCandidates, resolveAcrossPlatforms };
  }

  // src/providers/chksz/metadata.js
  function createMetadata(runtime, sessions2, { client, search }) {
    const { getSession, assertCurrentSession } = sessions2;
    const requestWithTimeout2 = (url, options, code) => requestWithTimeout(runtime, url, options, code);
    const { requestJson, requestKey, hasActionMetadata } = client;
    const { searchCandidates } = search;
    const hasCachedSearch = (state, task) => {
      const policy = getSourcePolicy(task.source);
      const query = textOrEmpty(task.keyword).slice(0, SEARCH_KEYWORD_MAX_LENGTH);
      const key = requestKey(policy.search.endpoint, {
        ...policy.search.params,
        [policy.search.keywordParameter]: query
      });
      return Boolean(
        state.config.smartCache && readCache(state.providers.chksz.responses, key)?.body
      );
    };
    const searchMetadata = async ({ source, keyword, page = 1, limit = SEARCH_RESULT_LIMIT }, context = {}) => {
      const policy = getSourcePolicy(source);
      const state = context.state ?? getSession();
      const query = textOrEmpty(keyword).slice(0, SEARCH_KEYWORD_MAX_LENGTH);
      if (!state.config.metadataFallback || !query || page !== 1)
        return { list: [] };
      const count = Number.isInteger(limit) ? Math.max(1, Math.min(limit, SEARCH_RESULT_LIMIT)) : SEARCH_RESULT_LIMIT;
      const deadline = Math.min(
        context.deadline ?? Infinity,
        Date.now() + CROSS_PLATFORM_TIME_BUDGET
      );
      const candidates = await searchCandidates(source, query, {
        ...context,
        state,
        deadline,
        budget: { remaining: 2, deadline }
      });
      assertCurrentSession(state);
      return {
        list: candidates.slice(0, count).map((candidate) => {
          const id = textOrEmpty(
            String(candidate?.[policy.search.candidateIdField] ?? "")
          );
          const seconds = parseDurationSeconds(
            candidate?.interval ?? candidate?.duration
          );
          const rawSinger = candidate?.singer ?? candidate?.artist ?? candidate?.artists;
          const singer = Array.isArray(rawSinger) ? rawSinger.map((item) => textOrEmpty(item?.name ?? item)).filter(Boolean).join("/") : textOrEmpty(rawSinger);
          const rawAlbum = candidate?.album;
          return {
            id,
            name: textOrEmpty(candidate?.name),
            singer,
            album: typeof rawAlbum === "string" ? rawAlbum : textOrEmpty(rawAlbum?.name),
            ...seconds > 0 ? { durationMs: seconds * 1e3 } : {},
            cover: extractTextField(candidate, [
              "cover",
              "coverUrl",
              "pic",
              "picUrl",
              "albumCover"
            ])
          };
        }).filter((candidate) => candidate.id && candidate.name)
      };
    };
    const requestSongMetadata = async (id, state, context) => {
      if (!/^\d+$/.test(String(id))) return {};
      const url = new URL(SOURCE_POLICIES.wy.actions.musicPic.endpoint);
      url.searchParams.set("id", String(id));
      url.searchParams.set("ids", JSON.stringify([Number(id)]));
      let response;
      assertCurrentSession(state);
      spendBudget(context.globalBudget);
      try {
        response = await requestWithTimeout2(url.toString(), {
          method: "GET",
          responseType: "json",
          timeout: Math.max(
            1,
            Math.min(CROSS_PLATFORM_TIME_BUDGET, context.deadline - Date.now())
          )
        });
      } catch (error) {
        if (isTerminalError(error)) throw error;
        throw pluginError(
          NETWORK_ERROR,
          redactSensitiveData(error?.message ?? error)
        );
      }
      assertCurrentSession(state);
      if (response?.status < 200 || response?.status >= 300 || !response?.status) {
        throw pluginError(
          "CHKSZ_METADATA_FAILED",
          `\u7F51\u6613\u4E91\u6B4C\u66F2\u8BE6\u60C5\u8FD4\u56DE HTTP ${Number(response?.status) || 0}\u3002`
        );
      }
      const body = parseLooseJson(response.body);
      if (body?.code !== 200 || !Array.isArray(body?.songs)) {
        throw pluginError("CHKSZ_METADATA_FAILED", "\u7F51\u6613\u4E91\u6B4C\u66F2\u8BE6\u60C5\u54CD\u5E94\u65E0\u6548\u3002");
      }
      const song = body.songs.find((item) => String(item?.id) === String(id));
      return { cover: song?.album?.picUrl ?? song?.al?.picUrl ?? "" };
    };
    const readActionCache = (state, source, action, id) => {
      const { endpoint, params } = buildActionRequest(source, action, id);
      const key = requestKey(endpoint, params);
      if (state.config.smartCache) {
        const metadata = readCache(
          state.providers.chksz.metadata,
          JSON.stringify([source, String(id)])
        );
        if (hasActionMetadata(metadata, action)) return metadata;
        const cached = readCache(state.providers.chksz.actions, key);
        if (hasActionMetadata(cached, action)) return cached;
      }
      return void 0;
    };
    const requestAction = async (source, action, id, context = {}) => {
      const state = context.state ?? getSession();
      const { endpoint, params } = buildActionRequest(source, action, id);
      const key = requestKey(endpoint, params);
      const cached = readActionCache(state, source, action, id);
      if (cached) return cached;
      if (!state.config.metadataFallback) return {};
      return sharePending(
        state,
        state.providers.chksz.actionPending,
        key,
        async () => {
          const body = source === "wy" && action === "musicPic" ? await requestSongMetadata(id, state, context) : await requestJson(endpoint, params, {
            ...context,
            state,
            action
          });
          if (state.config.smartCache)
            writeCache(
              state.providers.chksz.actions,
              key,
              body,
              Date.now() + CACHE_TTL
            );
          return body;
        }
      );
    };
    return { searchMetadata, requestAction, readActionCache, hasCachedSearch };
  }

  // src/providers/chksz/index.js
  var chkszRedactionRules = [
    { pattern: /chksz_[A-Za-z0-9._~-]+/gi, replacement: "chksz_[REDACTED]" }
  ];
  function createChkszProvider(runtime, sessions2, { probe: probe2 }) {
    const client = createChkszClient(runtime, sessions2);
    const playback = createPlayback(runtime, sessions2, { client, probe: probe2 });
    const search = createSearch(runtime, sessions2, { client, playback });
    const metadata = createMetadata(runtime, sessions2, { client, search });
    return {
      id: "chksz",
      name: "ChKSz",
      tier: "primary",
      stages: ["same", "cross"],
      supportedSources: Object.keys(SOURCE_POLICIES),
      // The client owns account and platform-specific service tickets.
      managesServiceBreakers: true,
      redactionRules: chkszRedactionRules,
      canFallback: (error) => isAccountError(error) || error?.code === "CHKSZ_CHANNEL_COOLDOWN" || client.isUpstreamUnavailableError(error) || client.isUnavailableQualityError(error),
      diagnoseFailure({ attempts, track, source }) {
        const primary = attempts.filter(
          (a) => a.providerId === "chksz" && a.error
        );
        let selected = primary.filter((a) => a.status === "error").at(-1)?.error ?? primary.at(-1)?.error;
        const crossRan = attempts.some(
          (a) => a.stage === "cross" && ["hit", "miss", "error"].includes(a.status)
        );
        const names = SOURCE_POLICIES[source].crossPlatform.sources.map((id) => SOURCE_POLICIES[id].name).join("\u3001");
        if (crossRan && selected?.code === "CHKSZ_HTTP_404" && /quality level/i.test(selected.message))
          selected = {
            code: "CHKSZ_TRACK_UNAVAILABLE",
            message: `\u5728 ${names} \u4E2D\u672A\u5339\u914D\u5230\u540C\u4E00\u9996\u6B4C\u300A${track.name}\u300B\u3002`
          };
        if (crossRan && primary.filter((a) => a.status === "error").length === 1 && /^CHKSZ_HTTP_50[234]$/.test(selected?.code ?? ""))
          selected = {
            code: "CHKSZ_CROSS_PLATFORM_UNAVAILABLE",
            message: `${names} \u5404\u901A\u9053\u6682\u4E0D\u53EF\u7528\uFF0C\u4E0D\u4EE3\u8868\u6B4C\u66F2\u4E0D\u5B58\u5728\u3002`
          };
        return selected;
      },
      createState: () => ({
        responses: /* @__PURE__ */ new Map(),
        metadata: /* @__PURE__ */ new Map(),
        actions: /* @__PURE__ */ new Map(),
        actionPending: /* @__PURE__ */ new Map(),
        searchFailures: /* @__PURE__ */ new Map(),
        unavailableTracks: /* @__PURE__ */ new Map()
      }),
      async checkAvailability(state, task) {
        if (task.capability === "cover" && task.source === "wy")
          return { ok: true };
        if (!state.apiKey)
          return {
            ok: false,
            code: "CHKSZ_CONFIG_MISSING",
            reason: "\u672A\u914D\u7F6E ChKSz API Key\uFF1B\u8BF7\u914D\u7F6E Key \u6216\u624B\u52A8\u5F00\u542F\u7B2C\u4E09\u65B9\u514D\u8D39\u515C\u5E95\u3002"
          };
        if (!/^chksz_[A-Za-z0-9._~-]+$/.test(state.apiKey))
          return {
            ok: false,
            code: "CHKSZ_CONFIG_INVALID",
            reason: "ChKSz API Key \u683C\u5F0F\u65E0\u6548\uFF1B\u8BF7\u914D\u7F6E\u6709\u6548 Key \u6216\u624B\u52A8\u5F00\u542F\u7B2C\u4E09\u65B9\u514D\u8D39\u515C\u5E95\u3002"
          };
        if (task.stage === "same" && task.capability === "resolveUrl" && playback.hasCachedPlayback(state, task.source, task.id, task.quality))
          return { ok: true };
        if (["lyric", "cover"].includes(task.capability) && metadata.readActionCache(
          state,
          task.source,
          task.capability === "lyric" ? "musicLyric" : "musicPic",
          task.id
        ))
          return { ok: true };
        if (task.capability === "search" && metadata.hasCachedSearch(state, task))
          return { ok: true };
        await state.breaker.hydrate([
          "chksz:account",
          ...task.stage === "same" && task.capability === "resolveUrl" ? [`chksz:${task.source}:playback`] : []
        ]);
        const account = state.breaker.inspect("chksz:account");
        if (account.openUntil > state.clock() || account.state === "half-open")
          return {
            ok: false,
            cooldown: true,
            code: "CHKSZ_RATE_LIMITED",
            reason: `ChKSz \u8D26\u6237\u8BF7\u6C42\u53D7\u9650\uFF1A\u8BF7\u5728 ${remainingSeconds(account.openUntil, state.clock)} \u79D2\u540E\u518D\u8BD5\u3002`
          };
        if (task.stage === "same" && task.capability === "resolveUrl") {
          const channel = state.breaker.inspect(
            `chksz:${task.source}:playback`
          );
          if (channel.openUntil > state.clock() || channel.state === "half-open")
            return {
              ok: false,
              cooldown: true,
              code: "CHKSZ_CHANNEL_COOLDOWN",
              reason: `${SOURCE_POLICIES[task.source].name}\u4E0A\u6E38\u901A\u9053\u51B7\u5374\u4E2D\uFF08${remainingSeconds(channel.openUntil, state.clock)} \u79D2\uFF09\uFF0C\u672A\u53D1\u8D77\u8BF7\u6C42\u3002`
            };
        }
        return { ok: true };
      },
      classifyError(error) {
        if (isTerminalError(error)) return "terminal";
        return isAccountError(error) || client.isUpstreamUnavailableError(error) ? "service" : "candidate";
      },
      capabilities: {
        resolveUrl(task, ctx) {
          return client.withBreakerOutcome(
            ctx,
            async (scoped) => {
              if (task.stage === "cross")
                return search.resolveAcrossPlatforms(
                  SOURCE_POLICIES[task.source],
                  task.quality,
                  task.track,
                  scoped.deadline,
                  scoped.state,
                  scoped.primaryError,
                  scoped.globalBudget,
                  scoped.breakerScope
                );
              const cooling = [
                "chksz:account",
                `chksz:${task.source}:playback`
              ].some((id) => {
                const channel = ctx.state.breaker.inspect(id);
                return channel.openUntil > ctx.state.clock() || channel.state === "half-open";
              });
              if (cooling && playback.hasCachedPlayback(
                ctx.state,
                task.source,
                task.id,
                task.quality
              ))
                scoped.cacheOnly = true;
              const resolution = await playback.resolveOnPlatform(
                task.source,
                task.quality,
                task.id,
                scoped
              );
              scoped.breakerScope.acceptedSource = task.source;
              runtime.log.info(
                `\u300A${task.track.name || task.id}\u300B\u5DF2\u7531${SOURCE_POLICIES[task.source].name}\u89E3\u6790\uFF0C\u4EA4\u4ED8\u97F3\u8D28 ${resolution.result.quality}\u3002`
              );
              return resolution.result;
            },
            (result) => Boolean(result?.url)
          );
        },
        search: (task, ctx) => client.withBreakerOutcome(
          ctx,
          async (scoped) => {
            const result = await metadata.searchMetadata(task, scoped);
            scoped.breakerScope.acceptedSource = task.source;
            return result;
          },
          (result) => Boolean(result?.list?.length)
        ),
        lyric(task, ctx) {
          return client.withBreakerOutcome(
            ctx,
            async (scoped) => {
              const body = await metadata.requestAction(
                task.source,
                "musicLyric",
                task.id,
                scoped
              );
              scoped.breakerScope.acceptedSource = task.source;
              return {
                lyric: extractTextField(body, ["lyric", "lrc"]),
                tlyric: extractTextField(body, ["tlyric", "tlrc", "translation"]),
                rlyric: extractTextField(body, [
                  "rlyric",
                  "romalrc",
                  "romanization"
                ]),
                awlyric: extractTextField(body, ["awlyric", "yrc", "qrc", "krc"])
              };
            },
            (result) => Boolean(result?.lyric || result?.awlyric)
          );
        },
        cover(task, ctx) {
          return client.withBreakerOutcome(
            ctx,
            async (scoped) => {
              const body = await metadata.requestAction(
                task.source,
                "musicPic",
                task.id,
                scoped
              );
              scoped.breakerScope.acceptedSource = task.source;
              const cover = extractTextField(body, [
                "cover",
                "coverUrl",
                "pic",
                "picUrl",
                "albumCover"
              ]);
              return { url: /^https?:\/\//i.test(cover) ? cover : "" };
            },
            (result) => Boolean(result?.url)
          );
        }
      }
    };
  }

  // src/providers/bodian/md5.js
  var utf8 = (text) => {
    const bytes = [];
    for (let i = 0; i < text.length; i++) {
      let point = text.charCodeAt(i);
      if (point >= 55296 && point <= 56319) {
        const next = text.charCodeAt(i + 1);
        if (next >= 56320 && next <= 57343) {
          point = 65536 + (point - 55296 << 10) + next - 56320;
          i++;
        } else point = 65533;
      } else if (point >= 56320 && point <= 57343) point = 65533;
      if (point < 128) bytes.push(point);
      else if (point < 2048)
        bytes.push(192 | point >> 6, 128 | point & 63);
      else if (point < 65536)
        bytes.push(224 | point >> 12, 128 | point >> 6 & 63, 128 | point & 63);
      else
        bytes.push(
          240 | point >> 18,
          128 | point >> 12 & 63,
          128 | point >> 6 & 63,
          128 | point & 63
        );
    }
    return bytes;
  };
  var shifts = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
  var constants = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) | 0);
  function md5(value) {
    const bytes = utf8(String(value));
    const length = bytes.length;
    bytes.push(128);
    while (bytes.length % 64 !== 56) bytes.push(0);
    const low = length * 8 >>> 0;
    const high = Math.floor(length / 536870912);
    for (const word of [low, high])
      for (let shift = 0; shift < 32; shift += 8) bytes.push(word >>> shift & 255);
    const hash = [1732584193, 4023233417, 2562383102, 271733878];
    for (let offset = 0; offset < bytes.length; offset += 64) {
      const words = Array.from({ length: 16 }, (_, i) => {
        const j = offset + i * 4;
        return bytes[j] | bytes[j + 1] << 8 | bytes[j + 2] << 16 | bytes[j + 3] << 24;
      });
      let [a, b, c, d] = hash;
      for (let i = 0; i < 64; i++) {
        const round = i >> 4;
        const f = round === 0 ? b & c | ~b & d : round === 1 ? d & b | ~d & c : round === 2 ? b ^ c ^ d : c ^ (b | ~d);
        const index = round === 0 ? i : round === 1 ? (5 * i + 1) % 16 : round === 2 ? (3 * i + 5) % 16 : 7 * i % 16;
        const sum = a + f + constants[i] + words[index] | 0;
        const shift = shifts[round * 4 + i % 4];
        const next = b + (sum << shift | sum >>> 32 - shift) | 0;
        a = d;
        d = c;
        c = b;
        b = next;
      }
      for (const [i, word] of [a, b, c, d].entries()) hash[i] = hash[i] + word | 0;
    }
    return hash.map((word) => [0, 8, 16, 24].map((shift) => (word >>> shift & 255).toString(16).padStart(2, "0")).join("")).join("");
  }

  // src/providers/bodian/index.js
  var bodianRedactionRules = [
    { pattern: /(["']?\b(?:devid|qimei36|sign|token)["']?\s*[:=]\s*["']?)[^&;\s"',}]+/gi, replacement: "$1[REDACTED]" }
  ];
  var AUDIO_PATH = "/api/play/music/v2/audioUrl";
  var UNLOCK_URL = "https://bd-api.kuwo.cn/api/service/advert/watch?uid=-1&token=&timestamp=1724306124436&sign=15a676d66285117ad714e8c8371691da";
  var SEARCH_URL = "https://search.kuwo.cn/r.s?correct=1&vipver=1&stype=comprehensive&encoding=utf8&rformat=json&mobi=1&show_copyright_off=1&searchapi=6&all=";
  var bodianAudioUrl = (rid, br, timestamp) => {
    const query = `br=${br}&musicId=${rid}&timestamp=${timestamp}`;
    const sorted = query.replace(/[^a-zA-Z0-9]/g, "").split("").sort().join("");
    return `https://bd-api.kuwo.cn${AUDIO_PATH}?${query}&sign=${md5(`kuwotest${sorted}${AUDIO_PATH}`)}`;
  };
  var generateDeviceId = () => String(Math.floor(Math.random() * 9e10) + 1e10);
  var decodeEntities = (value) => textOrEmpty(value).replace(
    /&(?:amp|lt|gt|quot|#39|apos|nbsp);/g,
    (entity) => ({
      "&amp;": "&",
      "&lt;": "<",
      "&gt;": ">",
      "&quot;": '"',
      "&#39;": "'",
      "&apos;": "'",
      "&nbsp;": " "
    })[entity]
  );
  function createBodianProvider(runtime, sessions2, { probe: probe2 }) {
    const redact = createRedactor(bodianRedactionRules);
    const classifyError = (error) => {
      if (isTerminalError(error)) return "terminal";
      const code = String(error?.code ?? "");
      if ([
        "BODIAN_UNLOCK_FAILED",
        "BODIAN_NETWORK_ERROR",
        "BODIAN_INVALID_RESPONSE",
        "BODIAN_HTTP_ERROR",
        "CHKSZ_REQUEST_TIMEOUT"
      ].includes(code)) return "service";
      const status = Number(/^BODIAN_HTTP_(\d+)$/.exec(code)?.[1] ?? 0);
      return status === 429 || status >= 500 || status >= 400 && status !== 404 ? "service" : "candidate";
    };
    const clock = (ctx) => ctx.state.clock();
    const assertActive = (ctx) => {
      sessions2.assertCurrentSession(ctx.state);
      if (ctx.owner.expired || clock(ctx) >= ctx.deadline)
        throw pluginError("CHKSZ_RESOLUTION_TIMEOUT", "SPlayer \u64AD\u653E\u5730\u5740\u89E3\u6790\u5DF2\u8FBE\u5230\u65F6\u95F4\u4E0A\u9650\u3002");
      if (clock(ctx) >= ctx.stageDeadline)
        throw pluginError("BODIAN_BUDGET_EXHAUSTED", "\u6CE2\u70B9\u514D\u8D39\u6E90\u515C\u5E95\u5DF2\u8FBE\u5230\u65F6\u95F4\u4E0A\u9650\u3002");
    };
    const cached = (ctx, key) => {
      assertActive(ctx);
      if (!ctx.state.config.smartCache) return void 0;
      const entry = ctx.bodian.responses.get(key);
      if (!entry) return void 0;
      if (entry.until <= clock(ctx)) {
        ctx.bodian.responses.delete(key);
        return void 0;
      }
      return entry.value;
    };
    const cache = (ctx, key, value, ttl = CACHE_TTL) => {
      assertActive(ctx);
      if (!ctx.state.config.smartCache || ttl <= 0) return;
      const map = ctx.bodian.responses;
      map.delete(key);
      while (map.size >= CACHE_LIMIT) map.delete(map.keys().next().value);
      map.set(key, { value, until: clock(ctx) + ttl });
    };
    const timeoutFor = (ctx, step) => Math.max(1, Math.min(step, ctx.stageDeadline - clock(ctx), ctx.deadline - clock(ctx)));
    const timeoutCode = (ctx, step) => ctx.deadline - clock(ctx) <= Math.min(step, ctx.stageDeadline - clock(ctx)) ? "CHKSZ_RESOLUTION_TIMEOUT" : ctx.stageDeadline - clock(ctx) <= step ? "BODIAN_BUDGET_EXHAUSTED" : "CHKSZ_REQUEST_TIMEOUT";
    const headers = (ctx) => ({
      "user-agent": "Dart/2.19 (dart:io)",
      plat: "ar",
      channel: "aliopen",
      devid: ctx.bodian.deviceId,
      ver: "3.9.0"
    });
    const request = async (url, options, ctx, step) => {
      assertActive(ctx);
      spendBudget(ctx.budget, () => clock(ctx));
      spendBudget(ctx.globalBudget, () => clock(ctx));
      let response;
      try {
        response = await requestWithTimeout(runtime, url, {
          ...options,
          responseType: "json",
          timeout: timeoutFor(ctx, step)
        }, timeoutCode(ctx, step));
      } catch (error) {
        assertActive(ctx);
        if (isTerminalError(error))
          throw pluginError(error.code || "PLUGIN_CANCELLED", redact(error.message));
        if (error?.code === "BODIAN_BUDGET_EXHAUSTED") throw error;
        throw pluginError(
          isHostRequestTimeoutError(error) || isRequestTimeoutError(error) ? "CHKSZ_REQUEST_TIMEOUT" : "BODIAN_NETWORK_ERROR",
          `\u6CE2\u70B9\u8BF7\u6C42\u5931\u8D25\uFF1A${redact(error?.message ?? error)}`
        );
      }
      assertActive(ctx);
      const status = Number(response?.status) || 0;
      if (status < 200 || status >= 300)
        throw pluginError(
          `BODIAN_HTTP_${status || "ERROR"}`,
          `\u6CE2\u70B9\u8BF7\u6C42\u5931\u8D25\uFF08HTTP ${status}\uFF09\u3002`,
          { status, retryAfterSeconds: parseRetryAfterSeconds(getHeader(response?.headers, "retry-after")) }
        );
      const body = parseLooseJson(response?.body);
      if (!isRecord(body))
        throw pluginError("BODIAN_INVALID_RESPONSE", "\u6CE2\u70B9\u8FD4\u56DE\u7684\u4E0D\u662F\u6709\u6548 JSON \u5BF9\u8C61\u3002");
      return body;
    };
    const waitForUnlock = async (pending, ctx) => {
      assertActive(ctx);
      let timer;
      try {
        await Promise.race([pending, new Promise((_, reject) => {
          timer = setTimeout(() => reject(pluginError(
            timeoutCode(ctx, 3e3),
            "\u7B49\u5F85\u6CE2\u70B9\u89E3\u9501\u5DF2\u8FBE\u5230\u65F6\u95F4\u4E0A\u9650\u3002"
          )), timeoutFor(ctx, 3e3));
        })]);
        assertActive(ctx);
      } finally {
        if (timer !== void 0) clearTimeout(timer);
      }
    };
    const ensureUnlocked = async (ctx) => {
      assertActive(ctx);
      const bodian = ctx.bodian;
      if (bodian.unlockUntil > clock(ctx)) return;
      const initiated = !bodian.unlockPending;
      const pending = bodian.unlockPending ?? (() => {
        const next = (async () => {
          let body;
          try {
            body = await request(UNLOCK_URL, {
              method: "POST",
              headers: {
                ...headers(ctx),
                qimei36: "1e9970cbcdc20a031dee9f37100017e1840e",
                "content-type": "application/json; charset=utf-8"
              },
              body: JSON.stringify({ type: 5, subType: 5, musicId: 0, adToken: "" })
            }, ctx, 3e3);
          } catch (error) {
            if (isTerminalError(error) || error?.code === "BODIAN_BUDGET_EXHAUSTED") throw error;
            throw pluginError(
              "BODIAN_UNLOCK_FAILED",
              `\u6CE2\u70B9\u89E3\u9501\u5931\u8D25\uFF1A${redact(error.message)}`,
              { retryAfterSeconds: error.retryAfterSeconds }
            );
          }
          if (body.code !== 200) throw pluginError("BODIAN_UNLOCK_FAILED", "\u6CE2\u70B9\u672A\u6210\u529F\u89E3\u9501\u4F1A\u8BDD\u3002");
          const expireTime = Math.max(120, Math.min(1800, Number(body?.data?.expireTime) || 1800));
          assertActive(ctx);
          bodian.unlockUntil = clock(ctx) + expireTime * 1e3 - 6e4;
        })().finally(() => {
          if (bodian.unlockPending === next) bodian.unlockPending = null;
        });
        bodian.unlockPending = next;
        return next;
      })();
      try {
        await waitForUnlock(pending, ctx);
      } catch (error) {
        assertActive(ctx);
        if (!initiated && bodian.unlockPending !== pending && (isHostCancellationError(error) || error?.code === "CHKSZ_RESOLUTION_TIMEOUT" || error?.code === "BODIAN_BUDGET_EXHAUSTED"))
          return ensureUnlocked(ctx);
        throw error;
      }
    };
    const searchCandidates = async (track, ctx) => {
      const keyword = trackMatcher.keyword(track);
      const key = `bodian:search:v1:${keyword}`;
      let candidates = cached(ctx, key);
      if (candidates === void 0) {
        const body = await request(`${SEARCH_URL}${encodeURIComponent(keyword)}`, { method: "GET" }, ctx, 3500);
        const page = Array.isArray(body.content) && body.content.find((item) => Array.isArray(item?.musicpage?.abslist));
        if (!page) throw pluginError("BODIAN_INVALID_RESPONSE", "\u6CE2\u70B9\u8FD4\u56DE\u7684\u6B4C\u66F2\u5217\u8868\u7ED3\u6784\u65E0\u6548\u3002");
        candidates = page.musicpage.abslist.filter(isRecord).map((item) => ({
          rid: String(item.MUSICRID ?? "").replace(/^MUSIC_/, ""),
          name: decodeEntities(item.SONGNAME),
          singer: decodeEntities(item.ARTIST),
          interval: Number(item.DURATION) || void 0
        })).filter((item) => /^\d+$/.test(item.rid) && item.name);
        cache(ctx, key, candidates, candidates.length ? CACHE_TTL : UNAVAILABLE_TTL);
      }
      const hasDuration = parseDurationSeconds(track.interval) > 0;
      return candidates.map((candidate) => ({ candidate, score: trackMatcher.score(
        track,
        candidate,
        { requireDuration: hasDuration, requireDurationForRelaxed: hasDuration }
      ) })).filter(({ score }) => score > 0).sort((a, b) => b.score - a.score).slice(0, ctx.state.config.economyMode ? 1 : CROSS_PLATFORM_MAX_CANDIDATES).map(({ candidate }) => candidate);
    };
    const resolveCandidate = async (candidate, tier, ctx) => {
      const key = `bodian:url:v1:${candidate.rid}:${tier.br}`;
      const hit = cached(ctx, key);
      if (hit) return { ...hit };
      await ensureUnlocked(ctx);
      const usedUnlockUntil = ctx.bodian.unlockUntil;
      const fetchAudio = () => request(
        bodianAudioUrl(candidate.rid, tier.br, clock(ctx)),
        { method: "GET", headers: { ...headers(ctx), "X-Forwarded-For": "1.0.1.114" } },
        ctx,
        3500
      );
      let body = await fetchAudio();
      if (body.code === 20018) {
        if (!ctx.unlockRetried) {
          ctx.unlockRetried = true;
          if (ctx.bodian.unlockUntil === usedUnlockUntil) ctx.bodian.unlockUntil = 0;
          await ensureUnlocked(ctx);
          body = await fetchAudio();
        }
        if (body.code === 20018) throw pluginError("BODIAN_UNLOCK_FAILED", "\u6CE2\u70B9\u91CD\u8BD5\u89E3\u9501\u540E\u4ECD\u62D2\u7EDD\u64AD\u653E\u3002");
      }
      if (body.code !== 200)
        throw pluginError("BODIAN_NO_URL", "\u6CE2\u70B9\u6CA1\u6709\u8FD4\u56DE\u5019\u9009\u64AD\u653E\u5730\u5740\u3002");
      const data = body.data;
      const validUrl = (value, httpsOnly = false) => {
        const text = textOrEmpty(value);
        if (!(httpsOnly ? /^https:\/\//i : /^https?:\/\//i).test(text)) return "";
        try {
          return new URL(text).hostname ? text : "";
        } catch {
          return "";
        }
      };
      const url = validUrl(data?.audioHttpsUrl, true) || validUrl(data?.audioUrl);
      if (!url) throw pluginError("BODIAN_NO_URL", "\u6CE2\u70B9\u5019\u9009\u6CA1\u6709\u6709\u6548\u7684\u64AD\u653E\u76F4\u94FE\u3002");
      if (ctx.state.config.verifyDelivery) {
        assertActive(ctx);
        if (readCache(ctx.state.probes, url) === void 0) spendBudget(ctx.budget, () => clock(ctx));
        const unusable = await probe2.probeDelivery(
          url,
          ctx.state,
          Math.min(ctx.stageDeadline, ctx.deadline),
          { strict: true, globalBudget: ctx.globalBudget }
        );
        assertActive(ctx);
        if (unusable) throw pluginError("BODIAN_DELIVERY_UNUSABLE", unusable);
      }
      const format = textOrEmpty(data?.format).toLowerCase();
      const bitrate = Number(data?.bitrate);
      const hasQuality = format || data?.bitrate !== void 0 && data?.bitrate !== null && data?.bitrate !== "";
      const quality = format === "flac" || bitrate >= 1e3 ? "lossless" : hasQuality ? "hq" : tier.quality;
      const resolution = { url, quality };
      const expire = Number(data?.expire ?? body.expire);
      if (Number.isFinite(expire) && expire > 0) {
        const until = expire < 1e12 ? expire * 1e3 : expire;
        if (until > clock(ctx)) resolution.expire = until;
      }
      cache(ctx, key, resolution, resolution.expire ? Math.min(CACHE_TTL, resolution.expire - URL_EXPIRY_MARGIN - clock(ctx)) : CACHE_TTL);
      return { ...resolution };
    };
    const resolveUrl = async (task, context) => {
      if (!task.track?.name) return null;
      const { state, deadline, globalBudget } = context;
      const stageDeadline = Math.min(deadline, state.clock() + 5e3);
      const ctx = {
        state,
        deadline,
        globalBudget,
        owner: context,
        stageDeadline,
        bodian: state.providers.bodian,
        unlockRetried: false,
        budget: { remaining: state.config.economyMode ? 4 : 6, deadline: stageDeadline, code: "BODIAN_BUDGET_EXHAUSTED" }
      };
      context.private.set("bodian", ctx);
      assertActive(ctx);
      const tiers = ["hi-res", "lossless"].includes(task.quality) ? [{ br: "2000kflac", quality: "lossless" }, { br: "320kmp3", quality: "hq" }] : [{ br: "320kmp3", quality: "hq" }];
      let lastError;
      for (const candidate of await searchCandidates(task.track, ctx)) {
        for (const tier of tiers) {
          try {
            const resolution = await resolveCandidate(candidate, tier, ctx);
            runtime.log.info(`\u300A${task.track.name || task.id}\u300B\u5DF2\u7531\u6CE2\u70B9\u515C\u5E95\u89E3\u6790\uFF08\u6765\u6E90 ${task.source}\uFF0Crid ${candidate.rid}\uFF09\uFF0C\u4EA4\u4ED8\u97F3\u8D28 ${resolution.quality}\u3002`);
            return resolution;
          } catch (error) {
            if (classifyError(error) !== "candidate" || error?.code === "BODIAN_BUDGET_EXHAUSTED") throw error;
            lastError = error;
            runtime.log.warn(`\u6CE2\u70B9\u5019\u9009\uFF08${candidate.rid}\uFF09\u4E0D\u53EF\u7528\uFF1A${redact(error?.message ?? error)}`);
          }
        }
      }
      if (lastError) throw lastError;
      return null;
    };
    return {
      id: "bodian",
      name: "\u6CE2\u70B9",
      tier: "thirdParty",
      stages: ["same"],
      supportedSources: ["wy", "tx", "kg"],
      redactionRules: bodianRedactionRules,
      createState: () => ({ deviceId: generateDeviceId(), unlockUntil: 0, unlockPending: null, responses: /* @__PURE__ */ new Map() }),
      checkAvailability: () => ({ ok: true }),
      classifyError,
      capabilities: { resolveUrl }
    };
  }

  // src/providers/registry.js
  var createDefaultProviders = (runtime, sessions2, shared) => {
    registerRedactionRules([...chkszRedactionRules, ...bodianRedactionRules]);
    return validateProviders([
      createChkszProvider(runtime, sessions2, shared),
      createBodianProvider(runtime, sessions2, shared)
    ]);
  };

  // src/index.js
  var providers = [];
  var sessions = createSessions(splayer, providers);
  var probe = createProbe(splayer, sessions);
  providers.push(...createDefaultProviders(splayer, sessions, { probe }));
  bindRouter(splayer, createRouter({ runtime: splayer, sessions, providers }));
})();
