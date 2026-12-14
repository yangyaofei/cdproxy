// cdp-ext service worker — 反向 CDP 桥入口（Chrome MV3 ES Module）。
//
// 职责：管理反向 WebSocket 连接、手动启停总开关（enabled）、心跳与重连、alarm 保活、
// chrome.storage 实时同步与 Popup/Options 消息通信；
// 核心逻辑按严格无环 DAG 拆分于 ./bg/{state,safety,downloads,debugger,groups,commands}.js。

import { onCommand } from "./bg/commands.js";
import {
  detachAllTargets,
  handleTabReplaced,
  onBrowserDetach,
  refreshTargets,
  registerDebuggerListeners,
  verifyAttached,
} from "./bg/debugger.js";
import { registerDownloadListeners } from "./bg/downloads.js";
import {
  onControl,
  rebuildGroupMaps,
  registerTabLifecycleListeners,
  scheduleReconcile,
  sendGstate,
} from "./bg/groups.js";
import {
  ATTACH_STORAGE_KEY,
  attached,
  clearAllMaps,
  DEFAULT_RELAY,
  diagnoseFailure,
  HEARTBEAT_MS,
  isSessionTabSync,
  lastUserTabByWindow,
  loadPersistedState,
  normalizeGroupPrefix,
  recordNavTarget,
  recordWindowOpen,
  relayConfig,
  runtime,
  STATE_KEY,
  send,
  sessionGroups,
  sessions,
  setConnState,
  tabByTarget,
  targetByTab,
} from "./bg/state.js";

// ── E2E sw_eval 全局兼容桥（ES Module 顶层变量不挂 globalThis，显式暴露既有测试符号）──
globalThis.sessions = sessions;
globalThis.attached = attached;
globalThis.targetByTab = targetByTab;
globalThis.tabByTarget = tabByTarget;
globalThis.onBrowserDetach = onBrowserDetach;
globalThis.refreshTargets = refreshTargets;
Object.defineProperty(globalThis, "ws", {
  get: () => runtime.ws,
  configurable: true,
});

// ── 心跳、停用与反向连接 ──────────────────────────────────────────

function startHeartbeat() {
  stopHeartbeat();
  runtime.heartbeatTimer = setInterval(() => send({ hb: 1 }), HEARTBEAT_MS);
}

function stopHeartbeat() {
  if (runtime.heartbeatTimer) clearInterval(runtime.heartbeatTimer);
  runtime.heartbeatTimer = null;
}

async function disableExtension(relayUrl = runtime.connState.relayUrl) {
  runtime.enabled = false;
  if (runtime.reconnectTimer !== null) {
    clearTimeout(runtime.reconnectTimer);
    runtime.reconnectTimer = null;
  }
  if (runtime.reconcileTimer !== null) {
    clearTimeout(runtime.reconcileTimer);
    runtime.reconcileTimer = null;
  }
  stopHeartbeat();
  if (runtime.ws) {
    const old = runtime.ws;
    runtime.ws = null;
    try {
      old.close(1000, "disabled");
    } catch {}
  }
  setConnState("disabled", "disabled_by_user", relayUrl);
  await detachAllTargets("cdp-ext: extension disabled by user");
}

function scheduleReconnect() {
  if (!runtime.enabled) return;
  if (runtime.reconnectTimer !== null) clearTimeout(runtime.reconnectTimer);
  const wait = runtime.backoffMs;
  runtime.backoffMs = Math.min(runtime.backoffMs * 2, 5000);
  runtime.reconnectTimer = setTimeout(() => {
    runtime.reconnectTimer = null;
    connect(false);
  }, wait);
}

async function resetState() {
  clearAllMaps();
  await refreshTargets();
  const got = await chrome.storage.session.get(ATTACH_STORAGE_KEY);
  const attachedList = got[ATTACH_STORAGE_KEY] || [];
  for (const target of attachedList) {
    chrome.debugger.detach(target).catch(() => {});
  }
  await chrome.storage.session.set({ [ATTACH_STORAGE_KEY]: [] });
  await chrome.storage.session.set({ [STATE_KEY]: null });
}

function connect(force = false) {
  if (runtime.configLoaded && !runtime.enabled) return;
  if (force) {
    if (runtime.reconnectTimer !== null) {
      clearTimeout(runtime.reconnectTimer);
      runtime.reconnectTimer = null;
    }
    runtime.backoffMs = 500;
    if (runtime.ws) {
      const old = runtime.ws;
      runtime.ws = null;
      stopHeartbeat();
      try {
        old.close(1000, "reconnect");
      } catch {}
    }
  } else if (runtime.ws && (runtime.ws.readyState === WebSocket.CONNECTING || runtime.ws.readyState === WebSocket.OPEN)) {
    return;
  }
  relayConfig().then(async ({ url, token, enabled }) => {
    if (!enabled || !runtime.enabled) {
      await disableExtension(url);
      return;
    }
    if (!force && runtime.ws && (runtime.ws.readyState === WebSocket.CONNECTING || runtime.ws.readyState === WebSocket.OPEN)) {
      return;
    }
    setConnState("connecting", "", url);
    let sock;
    try {
      const sep = url.includes("?") ? "&" : "?";
      sock = new WebSocket(`${url}${sep}token=${encodeURIComponent(token)}`);
    } catch {
      setConnState("disconnected", "proxy_offline", url);
      scheduleReconnect();
      return;
    }
    runtime.ws = sock;
    let opened = false;
    sock.onopen = async () => {
      if (runtime.ws !== sock) return;
      if (!runtime.enabled) {
        await disableExtension(url);
        return;
      }
      opened = true;
      runtime.backoffMs = 500;
      setConnState("connected", "", url);
      console.info("[cdp-ext] 已连上 proxy:", url);
      send({ abCtl: "hello", version: chrome.runtime.getManifest().version });
      const restored = await loadPersistedState();
      await refreshTargets();
      if (restored) {
        for (const [, s] of sessions) {
          if (s.tabId === undefined && !s.browser) s.tabId = tabByTarget.get(s.targetId);
        }
        await verifyAttached();
        send({
          abCtl: "restore",
          sessions: [...sessions.entries()].map(([sid, s]) => ({
            sid,
            targetId: s.targetId,
            browser: !!s.browser,
          })),
        });
      } else {
        await resetState();
      }
      await rebuildGroupMaps();
      await sendGstate();
      scheduleReconcile(0);
      startHeartbeat();
    };
    sock.onmessage = (ev) => {
      let msg = null;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg && msg.id !== undefined) return onCommand(msg);
      if (msg && msg.abCtl !== undefined) return onControl(msg);
    };
    sock.onclose = async () => {
      if (runtime.ws !== sock) return;
      stopHeartbeat();
      runtime.ws = null;
      if (!runtime.enabled) {
        setConnState("disabled", "disabled_by_user", url);
        return;
      }
      if (!opened) {
        const diag = await diagnoseFailure(url, token);
        if (runtime.ws === null && runtime.enabled) setConnState(diag.status, diag.reason, url);
      } else {
        setConnState("disconnected", "proxy_offline", url);
      }
      scheduleReconnect();
    };
    sock.onerror = () => {
      /* onclose 随后触发，统一走诊断与重连 */
    };
  });
}

runtime.onReconnectRequested = (force) => connect(force);

// ── 监听器装配 ────────────────────────────────────────────────────

registerDebuggerListeners();
registerDownloadListeners();
registerTabLifecycleListeners();

chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  if (!isSessionTabSync(tabId)) lastUserTabByWindow.set(windowId, tabId);
});

if (chrome.webNavigation && chrome.webNavigation.onCreatedNavigationTarget) {
  chrome.webNavigation.onCreatedNavigationTarget.addListener((details) => {
    if (!details || details.tabId === undefined || details.sourceTabId === undefined) return;
    recordWindowOpen(details.sourceTabId, details.url);
    chrome.tabs
      .get(details.sourceTabId)
      .then((srcTab) => {
        const prevUserTabId = srcTab ? lastUserTabByWindow.get(srcTab.windowId) : undefined;
        recordNavTarget(details.tabId, details.sourceTabId, details.url, prevUserTabId);
      })
      .catch(() => recordNavTarget(details.tabId, details.sourceTabId, details.url, undefined));
  });
}

chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
  handleTabReplaced(addedTabId, removedTabId)
    .then(() => scheduleReconcile(50))
    .catch((e) => console.warn("[cdp-ext] onReplaced 迁移失败", addedTabId, removedTabId, e));
});

chrome.tabs.onMoved.addListener(() => scheduleReconcile());
chrome.tabs.onDetached.addListener(() => scheduleReconcile());
chrome.tabs.onAttached.addListener(() => scheduleReconcile());
if (chrome.tabGroups) {
  chrome.tabGroups.onUpdated.addListener(() => scheduleReconcile());
  chrome.tabGroups.onRemoved.addListener(() => scheduleReconcile());
}

chrome.alarms.create("cdp-ext-keepalive", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== "cdp-ext-keepalive") return;
  if (runtime.configLoaded && !runtime.enabled) return;
  if (!runtime.ws) connect(false);
  if (runtime.enabled) scheduleReconcile(0);
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local") return;
  if (changes.safetyGuard) {
    runtime.safetyGuard = changes.safetyGuard.newValue !== false;
  }
  if (changes.groupPrefix && typeof changes.groupPrefix.newValue === "string") {
    runtime.activeGroupPrefix = normalizeGroupPrefix(changes.groupPrefix.newValue);
  }
  if (changes.enabled) {
    const nextEnabled = changes.enabled.newValue !== false;
    if (nextEnabled !== runtime.enabled) {
      if (nextEnabled) {
        runtime.enabled = true;
        connect(true);
      } else {
        disableExtension();
      }
    }
  }
});

// ── Popup / Options 页面消息通信 ──────────────────────────────────

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || !msg.type) return false;
  (async () => {
    try {
      if (msg.type === "getStatus") {
        const cfg = await relayConfig(false);
        if (!cfg.enabled && runtime.connState.status !== "disabled") {
          setConnState("disabled", "disabled_by_user", cfg.url);
        }
        sendResponse({
          ok: true,
          version: chrome.runtime.getManifest().version,
          connState: { ...runtime.connState },
          config: cfg,
          enabled: cfg.enabled,
          safetyGuard: cfg.safetyGuard,
          activeGroups: [...sessionGroups.keys()],
        });
        return;
      }
      if (msg.type === "setEnabled") {
        const nextEnabled = msg.enabled !== false;
        runtime.enabled = nextEnabled;
        await chrome.storage.local.set({ enabled: nextEnabled });
        if (nextEnabled) {
          connect(true);
        } else {
          await disableExtension();
        }
        sendResponse({ ok: true, enabled: runtime.enabled, connState: { ...runtime.connState } });
        return;
      }
      if (msg.type === "setSafetyGuard") {
        const nextGuard = msg.safetyGuard !== false;
        runtime.safetyGuard = nextGuard;
        await chrome.storage.local.set({ safetyGuard: nextGuard });
        sendResponse({ ok: true, safetyGuard: runtime.safetyGuard });
        return;
      }
      if (msg.type === "setReleasePolicy") {
        const allowed = ["close", "mark", "keep"];
        const nextPolicy = allowed.includes(msg.releasePolicy) ? msg.releasePolicy : "close";
        await chrome.storage.local.set({ releasePolicy: nextPolicy });
        sendResponse({ ok: true, releasePolicy: nextPolicy });
        return;
      }
      if (msg.type === "saveConfig") {
        const nextUrl = (msg.relayUrl || "").trim() || DEFAULT_RELAY;
        const nextToken = (msg.token || "").trim();
        const nextPrefix = normalizeGroupPrefix(msg.groupPrefix);
        const nextPolicy = msg.releasePolicy || "close";
        const nextEnabled = typeof msg.enabled === "boolean" ? msg.enabled : runtime.enabled;
        const nextGuard = typeof msg.safetyGuard === "boolean" ? msg.safetyGuard : runtime.safetyGuard;
        const prefixChanged = nextPrefix !== runtime.activeGroupPrefix;
        runtime.activeGroupPrefix = nextPrefix;
        runtime.enabled = nextEnabled;
        runtime.safetyGuard = nextGuard;
        await chrome.storage.local.set({
          relayUrl: nextUrl,
          token: nextToken,
          groupPrefix: nextPrefix,
          releasePolicy: nextPolicy,
          enabled: nextEnabled,
          safetyGuard: nextGuard,
        });
        if (prefixChanged) {
          sessionGroups.clear();
          await rebuildGroupMaps();
        }
        if (nextEnabled) {
          connect(true);
        } else {
          await disableExtension(nextUrl);
        }
        sendResponse({ ok: true, enabled: nextEnabled, safetyGuard: nextGuard, connState: { ...runtime.connState } });
        return;
      }
      if (msg.type === "reconnect") {
        if (runtime.enabled) connect(true);
        sendResponse({ ok: true, enabled: runtime.enabled, connState: { ...runtime.connState } });
        return;
      }
      if (msg.type === "syncBundled") {
        const cfg = await relayConfig(true);
        sessionGroups.clear();
        await rebuildGroupMaps();
        if (cfg.enabled) connect(true);
        sendResponse({ ok: true, config: cfg, connState: { ...runtime.connState } });
        return;
      }
      sendResponse({ ok: false, error: "unknown message type" });
    } catch (e) {
      sendResponse({ ok: false, error: String(e && e.message ? e.message : e) });
    }
  })();
  return true;
});

chrome.runtime.onStartup.addListener(() => connect(false));
chrome.runtime.onInstalled.addListener(() => connect(true));
connect(false);
