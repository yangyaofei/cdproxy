// bg/state.js — 扩展 Service Worker 共享状态、纯工具函数、传输封装与会话表持久化（零依赖叶模块）。
//
// 职责边界：
//   - 承载全扩展共享的可变 Map/Set 状态与 runtime 控制块（不引入任何其他 bg/* 模块，维持严格无环 DAG）；
//   - 提供零 chrome 依赖的纯函数（分组前缀归一化、标题拼装/解析、会话配色、窗口打开/导航追踪），
//     可在 Node 原生 `node --test` 中直接导入测试；
//   - 封装反向 WebSocket 发送、chrome.storage.session 串行写透持久化，以及 inflight CDP 命令快速失败追踪表。

export const DEFAULT_RELAY = "ws://127.0.0.1:9225/ext";
export const DEFAULT_TOKEN = "";
export const DEFAULT_GROUP_PREFIX = "cdproxy:";
export const HEARTBEAT_MS = 20_000; // 同时兼作 MV3 SW 保活间隔（须 <30s）
export const ATTACH_STORAGE_KEY = "cdpExtAttachedTargets"; // chrome.storage.session
export const STATE_KEY = "cdpExtState";
export const RELEASED_SUFFIX = " · released";
export const GROUP_COLORS = ["red", "yellow", "green", "cyan", "blue", "purple", "pink", "orange"];
export const WINDOW_OPEN_TTL_MS = 3000;
export const NAV_TARGET_TTL_MS = 5000;
export const DOWNLOAD_MATCH_TTL_MS = 10_000;

export const runtime = {
  ws: null,
  backoffMs: 500,
  heartbeatTimer: null,
  reconnectTimer: null,
  reconcileTimer: null,
  sidSeq: 0,
  rootAutoAttach: false,
  activeGroupPrefix: DEFAULT_GROUP_PREFIX,
  enabled: true,
  safetyGuard: true,
  configLoaded: false,
  connState: {
    status: "disconnected", // connected | connecting | auth_error | disconnected | disabled
    reason: "", // invalid_token | missing_token | proxy_offline | source_disabled | disabled_by_user | ""
    relayUrl: DEFAULT_RELAY,
    lastConnectedAt: 0,
  },
  onReconnectRequested: null, // 由 sw.js 注入，避免 groups.js 反向依赖 sw.js
};

// ── 会话组与派生窗口状态 ─────────────────────────────────────────
export const sessionGroups = new Map(); // 会话名 → groupId
export const popupSessionByTab = new Map(); // popup 窗口 tabId → 会话名
export const openerByTab = new Map(); // tabId → openerTabId
export const closingTargets = new Set(); // Target.closeTarget 正在关闭的 targetId
export const recentWindowOpens = []; // { openerTabId, url, at }
export const navTargetsByTab = new Map(); // tabId → { sourceTabId, url, prevActiveTabId, at }
export const lastUserTabByWindow = new Map(); // windowId → 最近一次用户手动激活的组外 tabId

// ── 下载与站点权限状态 ───────────────────────────────────────────
export const sessionDownloadBehavior = new Map(); // sessionName → behavior
export const activeDownloads = new Map(); // guid → 下载跟踪记录
export const downloadGuidById = new Map(); // chrome.downloads item.id → guid
export const unmatchedChromeDownloads = []; // 先于 Page.downloadWillBegin 到达的下载项
export const touchedContentSettings = new Set();

// ── 虚拟会话与目标映射表 ─────────────────────────────────────────
export const sessions = new Map(); // ourSid → { targetId, tabId, children, dsChildSid?, parentOurSid?, rootTargetId?, browser? }
export const rootsByTarget = new Map(); // targetId → Set<ourSid>
export const childByDsSid = new Map(); // dsChildSessionId → { targetId, childTargetId, byParent }
export const attached = new Map(); // targetId → { tabId }
export const targetByTab = new Map(); // tabId → { targetId, url, title, type, groupId?, openerTabId?, prevGroupId?, ungroupedAt? }
export const tabByTarget = new Map(); // targetId → tabId
export const idEcho = new Map(); // 命令 id → 需回带的浏览器会话 sessionId

// ── Inflight CDP 命令追踪（tab 关闭/detach/停用时立即快速失败） ────
export const inflightByTarget = new Map(); // targetId → Map<cmdId, { sid, method, fail }>

// ── 纯函数工具（无 chrome 全局依赖，可直接用于 Node 单测） ────────

export function normalizeGroupPrefix(raw) {
  const s = typeof raw === "string" ? raw.trim() : "";
  return s || DEFAULT_GROUP_PREFIX;
}

export function setActiveGroupPrefix(raw) {
  runtime.activeGroupPrefix = normalizeGroupPrefix(raw);
  return runtime.activeGroupPrefix;
}

export function formatGroupTitle(sessionName, released = false, prefix = runtime.activeGroupPrefix) {
  const p = normalizeGroupPrefix(prefix);
  return `${p} ${sessionName}${released ? RELEASED_SUFFIX : ""}`;
}

export function groupColorFor(name) {
  let h = 0;
  for (const ch of String(name || "")) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return GROUP_COLORS[h % GROUP_COLORS.length];
}

export function parseSessionName(title, prefix = runtime.activeGroupPrefix) {
  if (!title || typeof title !== "string") return null;
  const p = normalizeGroupPrefix(prefix);
  const spaced = `${p} `;
  let name = null;
  if (title.startsWith(spaced)) {
    name = title.slice(spaced.length);
  } else if (title.startsWith(p)) {
    name = title.slice(p.length).trimStart();
  } else {
    return null;
  }
  if (name.endsWith(RELEASED_SUFFIX)) name = name.slice(0, -RELEASED_SUFFIX.length);
  return name || null;
}

export function nextSid() {
  runtime.sidSeq += 1;
  return `E${runtime.sidSeq}`;
}

export function sessionGroupIds() {
  return new Set(sessionGroups.values());
}

export function sessionNameOfTabSync(tabId) {
  if (tabId === undefined) return null;
  if (popupSessionByTab.has(tabId)) return popupSessionByTab.get(tabId);
  const gid = targetByTab.get(tabId)?.groupId;
  if (gid !== undefined && gid !== -1) {
    for (const [name, id] of sessionGroups) {
      if (id === gid) return name;
    }
  }
  return null;
}

export function isSessionTabSync(tabId) {
  if (tabId === undefined) return false;
  if (popupSessionByTab.has(tabId)) return true;
  const gid = targetByTab.get(tabId)?.groupId;
  return gid !== undefined && gid !== -1 && sessionGroupIds().has(gid);
}

export function recordWindowOpen(openerTabId, url) {
  if (openerTabId === undefined) return;
  const now = Date.now();
  while (recentWindowOpens.length && now - recentWindowOpens[0].at > WINDOW_OPEN_TTL_MS) {
    recentWindowOpens.shift();
  }
  recentWindowOpens.push({ openerTabId, url: url || "", at: now });
}

export function consumeWindowOpen(tabUrl) {
  const now = Date.now();
  while (recentWindowOpens.length && now - recentWindowOpens[0].at > WINDOW_OPEN_TTL_MS) {
    recentWindowOpens.shift();
  }
  if (!recentWindowOpens.length) return undefined;
  if (tabUrl) {
    const idx = recentWindowOpens.findIndex((r) => r.url && r.url === tabUrl);
    if (idx >= 0) return recentWindowOpens.splice(idx, 1)[0].openerTabId;
  }
  return recentWindowOpens.shift().openerTabId;
}

export function recordNavTarget(tabId, sourceTabId, url, prevActiveTabId) {
  if (tabId === undefined || sourceTabId === undefined) return;
  const now = Date.now();
  for (const [tid, rec] of navTargetsByTab) {
    if (now - rec.at > NAV_TARGET_TTL_MS) navTargetsByTab.delete(tid);
  }
  navTargetsByTab.set(tabId, {
    sourceTabId,
    url: url || "",
    prevActiveTabId,
    at: now,
  });
}

export function consumeNavTarget(tabId) {
  const rec = navTargetsByTab.get(tabId);
  if (!rec) return null;
  navTargetsByTab.delete(tabId);
  if (Date.now() - rec.at > NAV_TARGET_TTL_MS) return null;
  return rec;
}

// ── Inflight 快速失败表 ──────────────────────────────────────────

export function trackInflight(targetId, cmdId, entry) {
  if (!targetId) return;
  let bucket = inflightByTarget.get(targetId);
  if (!bucket) {
    bucket = new Map();
    inflightByTarget.set(targetId, bucket);
  }
  bucket.set(cmdId, entry);
}

export function untrackInflight(targetId, cmdId) {
  const bucket = inflightByTarget.get(targetId);
  if (!bucket) return;
  bucket.delete(cmdId);
  if (bucket.size === 0) inflightByTarget.delete(targetId);
}

export function failInflightForTarget(targetId, reason) {
  const bucket = inflightByTarget.get(targetId);
  if (!bucket) return;
  inflightByTarget.delete(targetId);
  for (const entry of bucket.values()) {
    entry.fail(reason);
  }
}

export function failAllInflight(reason) {
  for (const targetId of [...inflightByTarget.keys()]) {
    failInflightForTarget(targetId, reason);
  }
}

// ── 传输与持久化 ─────────────────────────────────────────────────

export function send(obj) {
  const sock = runtime.ws;
  if (sock && sock.readyState === 1) {
    sock.send(JSON.stringify(obj));
  }
}

export function serializeState() {
  const sess = {};
  for (const [sid, s] of sessions) {
    sess[sid] = {
      targetId: s.targetId,
      tabId: s.tabId,
      browser: !!s.browser,
      ...(s.dsChildSid ? { dsChildSid: s.dsChildSid } : {}),
      ...(s.parentOurSid ? { parentOurSid: s.parentOurSid } : {}),
      ...(s.rootTargetId ? { rootTargetId: s.rootTargetId } : {}),
    };
  }
  const roots = {};
  for (const [tid, set] of rootsByTarget) roots[tid] = [...set];
  const children = {};
  for (const [dsSid, c] of childByDsSid) {
    const byParent = {};
    for (const [p, child] of c.byParent) byParent[p] = child;
    children[dsSid] = { targetId: c.targetId, childTargetId: c.childTargetId || "", byParent };
  }
  const popups = {};
  for (const [tabId, name] of popupSessionByTab) popups[String(tabId)] = name;
  const openers = {};
  for (const [tabId, openerId] of openerByTab) openers[String(tabId)] = openerId;
  return {
    sidSeq: runtime.sidSeq,
    rootAutoAttach: runtime.rootAutoAttach,
    sessions: sess,
    roots,
    children,
    attached: [...attached.keys()],
    popups,
    openers,
  };
}

let persistChain = Promise.resolve();

export function persistStateSoon() {
  if (typeof chrome === "undefined" || !chrome.storage || !chrome.storage.session) return;
  persistChain = persistChain
    .then(async () => {
      const st = serializeState();
      await chrome.storage.session.set({ [STATE_KEY]: st });
    })
    .catch(() => {
      /* 存储不可用时退化为无持久化 */
    });
}

export async function loadPersistedState() {
  try {
    const got = await chrome.storage.session.get(STATE_KEY);
    const st = got[STATE_KEY];
    if (!st) return false;
    runtime.sidSeq = st.sidSeq || 0;
    runtime.rootAutoAttach = !!st.rootAutoAttach;
    for (const [sid, s] of Object.entries(st.sessions || {})) {
      sessions.set(sid, {
        targetId: s.targetId,
        tabId: s.tabId,
        browser: !!s.browser,
        ...(s.dsChildSid ? { dsChildSid: s.dsChildSid } : {}),
        ...(s.parentOurSid ? { parentOurSid: s.parentOurSid } : {}),
        ...(s.rootTargetId ? { rootTargetId: s.rootTargetId } : {}),
        children: new Map(),
      });
    }
    for (const [tid, sids] of Object.entries(st.roots || {})) {
      rootsByTarget.set(tid, new Set(sids));
    }
    for (const [dsSid, c] of Object.entries(st.children || {})) {
      const byParent = new Map(Object.entries(c.byParent || {}));
      childByDsSid.set(dsSid, { targetId: c.targetId, childTargetId: c.childTargetId || "", byParent });
      for (const [p, child] of byParent) {
        const parent = sessions.get(p);
        if (parent) parent.children.set(dsSid, child);
      }
    }
    for (const tid of st.attached || []) attached.set(tid, {});
    for (const [k, name] of Object.entries(st.popups || {})) {
      const tabId = Number(k);
      if (Number.isInteger(tabId) && name) popupSessionByTab.set(tabId, name);
    }
    for (const [k, v] of Object.entries(st.openers || {})) {
      const tabId = Number(k);
      if (Number.isInteger(tabId) && Number.isInteger(v)) openerByTab.set(tabId, v);
    }
    return true;
  } catch (err) {
    console.warn("[cdp-ext] 持久化恢复异常（按冷启动处理）", err && err.message);
    return false;
  }
}

export function clearAllMaps() {
  failAllInflight("cdp-ext: 会话状态已重置");
  sessions.clear();
  rootsByTarget.clear();
  childByDsSid.clear();
  attached.clear();
  targetByTab.clear();
  tabByTarget.clear();
  popupSessionByTab.clear();
  openerByTab.clear();
  closingTargets.clear();
  recentWindowOpens.length = 0;
  navTargetsByTab.clear();
  sessionDownloadBehavior.clear();
  activeDownloads.clear();
  downloadGuidById.clear();
  unmatchedChromeDownloads.length = 0;
  touchedContentSettings.clear();
  idEcho.clear();
  runtime.rootAutoAttach = false;
  runtime.sidSeq = 0;
  sessionGroups.clear();
}

// ── Badge、连接状态与配置加载（仅运行期调用，模块顶层零 chrome 依赖）──

export function updateBadge(status, reason) {
  if (typeof chrome === "undefined" || !chrome.action || !chrome.action.setBadgeText) return;
  try {
    if (status === "disabled") {
      chrome.action.setBadgeText({ text: "OFF" });
      chrome.action.setBadgeBackgroundColor({ color: "#64748b" });
      chrome.action.setBadgeTextColor?.({ color: "#ffffff" });
    } else if (status === "connected") {
      chrome.action.setBadgeText({ text: "ON" });
      chrome.action.setBadgeBackgroundColor({ color: "#16a34a" });
      chrome.action.setBadgeTextColor?.({ color: "#ffffff" });
    } else if (status === "auth_error" || reason === "missing_token" || reason === "invalid_token") {
      chrome.action.setBadgeText({ text: "!" });
      chrome.action.setBadgeBackgroundColor({ color: "#dc2626" });
      chrome.action.setBadgeTextColor?.({ color: "#ffffff" });
    } else if (status === "connecting") {
      chrome.action.setBadgeText({ text: "…" });
      chrome.action.setBadgeBackgroundColor({ color: "#64748b" });
      chrome.action.setBadgeTextColor?.({ color: "#ffffff" });
    } else {
      chrome.action.setBadgeText({ text: "" });
    }
  } catch {
    /* ignore badge errors */
  }
}

export function setConnState(status, reason = "", relayUrl = runtime.connState.relayUrl) {
  runtime.connState.status = status;
  runtime.connState.reason = reason;
  if (relayUrl) runtime.connState.relayUrl = relayUrl;
  if (status === "connected") runtime.connState.lastConnectedAt = Date.now();
  updateBadge(status, reason);
}

export async function loadBundledConfig() {
  try {
    const resp = await fetch(chrome.runtime.getURL("runtime-config.json"), { cache: "no-store" });
    if (!resp.ok) return null;
    const data = await resp.json();
    if (!data || typeof data !== "object") return null;
    return {
      relayUrl: typeof data.relayUrl === "string" ? data.relayUrl.trim() : "",
      token: typeof data.token === "string" ? data.token.trim() : "",
      groupPrefix: normalizeGroupPrefix(data.groupPrefix),
      generatedAt: typeof data.generatedAt === "string" ? data.generatedAt : "",
    };
  } catch {
    return null;
  }
}

export async function relayConfig(forceBundled = false) {
  const [got, bundled] = await Promise.all([
    chrome.storage.local.get([
      "relayUrl",
      "token",
      "groupPrefix",
      "releasePolicy",
      "enabled",
      "safetyGuard",
      "_syncedFrom",
    ]),
    loadBundledConfig(),
  ]);
  let url = typeof got.relayUrl === "string" ? got.relayUrl.trim() : "";
  let token = typeof got.token === "string" ? got.token.trim() : "";
  let groupPrefix = normalizeGroupPrefix(got.groupPrefix);
  const releasePolicy = got.releasePolicy || "close";
  const enabled = got.enabled !== false;
  const safetyGuard = got.safetyGuard !== false;

  if (bundled && (forceBundled || (bundled.generatedAt && bundled.generatedAt !== got._syncedFrom) || (!url && !token))) {
    if (bundled.relayUrl) url = bundled.relayUrl;
    if (bundled.token !== undefined) token = bundled.token;
    if (bundled.groupPrefix) groupPrefix = normalizeGroupPrefix(bundled.groupPrefix);
    await chrome.storage.local
      .set({
        relayUrl: url || DEFAULT_RELAY,
        token,
        groupPrefix,
        releasePolicy,
        enabled,
        safetyGuard,
        _syncedFrom: bundled.generatedAt || "bundled",
      })
      .catch(() => {});
  }

  url = url || DEFAULT_RELAY;
  runtime.activeGroupPrefix = normalizeGroupPrefix(groupPrefix);
  runtime.enabled = enabled;
  runtime.safetyGuard = safetyGuard;
  runtime.configLoaded = true;
  return {
    url,
    token,
    groupPrefix: runtime.activeGroupPrefix,
    releasePolicy,
    enabled,
    safetyGuard,
    hasBundled: !!bundled,
  };
}

export async function diagnoseFailure(wsUrl, token) {
  try {
    const httpUrl = wsUrl.replace(/^ws:/i, "http:").replace(/^wss:/i, "https:");
    const sep = httpUrl.includes("?") ? "&" : "?";
    const full = `${httpUrl}${sep}token=${encodeURIComponent(token || "")}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 2000);
    const resp = await fetch(full, { method: "GET", signal: ctrl.signal, cache: "no-store" });
    clearTimeout(timer);
    if (resp.status === 401) {
      return { status: "auth_error", reason: token ? "invalid_token" : "missing_token" };
    }
    if (resp.status === 503 || resp.status === 403) {
      return { status: "disconnected", reason: "source_disabled" };
    }
    return { status: "disconnected", reason: "proxy_offline" };
  } catch {
    return { status: "disconnected", reason: "proxy_offline" };
  }
}
