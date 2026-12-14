// bg/groups.js — 标签组归属真相（组 = 唯一真相）、防内存休眠、安全关闭与对账同步（sync / gstate / onControl）。
//
// 依赖边界：仅导入 ./debugger.js 与 ./state.js（严格单向 DAG）。

import { cdpTargetInfo, dropTarget, refreshTargets, waitForTargetId } from "./debugger.js";
import {
  attached,
  closingTargets,
  consumeNavTarget,
  consumeWindowOpen,
  formatGroupTitle,
  groupColorFor,
  isSessionTabSync,
  lastUserTabByWindow,
  normalizeGroupPrefix,
  openerByTab,
  parseSessionName,
  persistStateSoon,
  popupSessionByTab,
  RELEASED_SUFFIX,
  rootsByTarget,
  runtime,
  send,
  sessionDownloadBehavior,
  sessionGroupIds,
  sessionGroups,
  tabByTarget,
  targetByTab,
} from "./state.js";

const groupChain = new Map(); // 会话名 → 串行入组 Promise

export function markTabNonDiscardable(tabId) {
  if (tabId === undefined) return;
  chrome.tabs.update(tabId, { autoDiscardable: false }).catch(() => {});
}

// 安全关闭一组 tab：若待关集合恰好覆盖最后一个普通 Chrome 窗口的全部标签页，
// 先补建一张不入组的 about:blank 保活窗口，防止整个浏览器被误关；同时容忍并发已关闭。
export async function safeCloseTabs(tabIds) {
  const uniqueIds = [...new Set((tabIds || []).filter((id) => typeof id === "number"))];
  if (!uniqueIds.length) return;
  const closingSet = new Set(uniqueIds);
  try {
    const wins = await chrome.windows.getAll({ populate: true, windowTypes: ["normal"] });
    if (wins.length === 1) {
      const onlyWin = wins[0];
      const remaining = (onlyWin.tabs || []).filter((t) => !closingSet.has(t.id));
      if (remaining.length === 0) {
        await chrome.tabs.create({ windowId: onlyWin.id, url: "about:blank", active: false }).catch(() => {});
      }
    }
  } catch {
    /* 查询窗口失败时不阻塞主关闭流程 */
  }
  try {
    await chrome.tabs.remove(uniqueIds);
  } catch {
    for (const id of uniqueIds) {
      await chrome.tabs.remove(id).catch(() => {});
    }
  }
}

export async function rebuildGroupMaps() {
  try {
    const groups = await chrome.tabGroups.query({});
    for (const g of groups) {
      const name = parseSessionName(g.title);
      if (name !== null) sessionGroups.set(name, g.id);
    }
  } catch {
    /* tabGroups 权限缺失等，静默降级为不分组 */
  }
}

async function addToGroupInner(sessionName, tabId) {
  try {
    let groupId = sessionGroups.get(sessionName);
    if (groupId !== undefined) {
      const g = await chrome.tabGroups.get(groupId).catch(() => null);
      if (!g) {
        sessionGroups.delete(sessionName);
        groupId = undefined;
      } else if (g.title.endsWith(RELEASED_SUFFIX)) {
        await chrome.tabGroups
          .update(groupId, {
            title: formatGroupTitle(sessionName),
            color: groupColorFor(sessionName),
          })
          .catch(() => {});
      }
    }
    if (groupId === undefined) {
      const found = await chrome.tabGroups.query({ title: formatGroupTitle(sessionName) });
      if (found.length) {
        groupId = found[0].id;
        if (found.length > 1) {
          for (const g of found.slice(1)) {
            const stray = await chrome.tabs.query({ groupId: g.id });
            if (stray.length) {
              await chrome.tabs.group({ tabIds: stray.map((t) => t.id), groupId });
            }
          }
        }
      } else {
        const tomb = await chrome.tabGroups.query({ title: formatGroupTitle(sessionName, true) });
        if (tomb.length) {
          groupId = tomb[0].id;
          await chrome.tabGroups
            .update(groupId, {
              title: formatGroupTitle(sessionName),
              color: groupColorFor(sessionName),
            })
            .catch(() => {});
        }
      }
    }
    if (groupId !== undefined) {
      await chrome.tabs.group({ tabIds: [tabId], groupId });
      sessionGroups.set(sessionName, groupId);
      markTabNonDiscardable(tabId);
      return;
    }
    const tab = await chrome.tabs.get(tabId);
    groupId = await chrome.tabs.group({
      tabIds: [tabId],
      createProperties: { windowId: tab.windowId },
    });
    await chrome.tabGroups.update(groupId, {
      title: formatGroupTitle(sessionName),
      color: groupColorFor(sessionName),
    });
    sessionGroups.set(sessionName, groupId);
    markTabNonDiscardable(tabId);
  } catch (e) {
    console.warn("[cdp-ext] 入组失败（不影响功能，仅无视觉分组）", sessionName, e);
  }
}

export function addToGroup(sessionName, tabId) {
  const run = (groupChain.get(sessionName) || Promise.resolve())
    .catch(() => {})
    .then(() => addToGroupInner(sessionName, tabId));
  groupChain.set(sessionName, run);
  run.finally(() => {
    if (groupChain.get(sessionName) === run) groupChain.delete(sessionName);
  });
  return run;
}

export async function groupFor(sessionName) {
  const cached = sessionGroups.get(sessionName);
  if (cached !== undefined) {
    const inG = await chrome.tabs.query({ groupId: cached });
    if (inG.length) {
      const g = await chrome.tabGroups.get(cached).catch(() => null);
      if (g && parseSessionName(g.title) === sessionName && !g.title.endsWith(RELEASED_SUFFIX)) return cached;
    }
  }
  const byTitle = await chrome.tabGroups.query({ title: formatGroupTitle(sessionName) });
  for (const g of byTitle) {
    const ts = await chrome.tabs.query({ groupId: g.id });
    if (ts.length) {
      sessionGroups.set(sessionName, g.id);
      return g.id;
    }
  }
  return undefined;
}

export async function resolveSessionForTab(tabId, hintGroupId) {
  if (popupSessionByTab.has(tabId)) return popupSessionByTab.get(tabId);
  const gid = hintGroupId ?? targetByTab.get(tabId)?.groupId;
  if (gid !== undefined && gid !== -1) {
    for (const [name, id] of sessionGroups) {
      if (id === gid) {
        const g = await chrome.tabGroups.get(gid).catch(() => null);
        if (g && !g.title.endsWith(RELEASED_SUFFIX)) return name;
      }
    }
  }
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || tab.groupId === undefined || tab.groupId === -1) return null;
  const g = await chrome.tabGroups.get(tab.groupId).catch(() => null);
  if (!g || !g.title || g.title.endsWith(RELEASED_SUFFIX)) return null;
  const name = parseSessionName(g.title);
  if (name !== null) sessionGroups.set(name, g.id);
  return name;
}

export async function collectPopupEntries(sessionName) {
  const out = [];
  for (const [tabId, name] of [...popupSessionByTab.entries()]) {
    if (name !== sessionName) continue;
    const t = await chrome.tabs.get(tabId).catch(() => null);
    if (!t) {
      popupSessionByTab.delete(tabId);
      continue;
    }
    const e = targetByTab.get(tabId);
    if (e) out.push(e);
  }
  return out;
}

export async function syncSession(sessionName) {
  if (!runtime.ws || runtime.ws.readyState !== 1) return;
  await refreshTargets();
  const groupId = await groupFor(sessionName);
  const byTid = new Map();
  if (groupId !== undefined) {
    const tabs = await chrome.tabs.query({ groupId });
    for (const t of tabs) {
      markTabNonDiscardable(t.id);
      const e = targetByTab.get(t.id);
      if (e) {
        e.groupId = groupId;
        byTid.set(e.targetId, e);
      }
    }
  }
  for (const e of await collectPopupEntries(sessionName)) {
    byTid.set(e.targetId, e);
  }
  if (groupId === undefined && byTid.size === 0) {
    if (sessionGroups.has(sessionName)) {
      const tomb = await chrome.tabGroups.query({ title: formatGroupTitle(sessionName, true) }).catch(() => []);
      if (tomb.length === 0) {
        sessionGroups.delete(sessionName);
        send({ abCtl: "sync", session: sessionName, targetIds: [], infos: [] });
      }
    }
    return;
  }
  const entries = [...byTid.values()];
  send({
    abCtl: "sync",
    session: sessionName,
    targetIds: entries.map((e) => e.targetId),
    infos: entries.map((e) => cdpTargetInfo(e, e.openerTabId)),
  });
}

export function scheduleReconcile(delayMs = 300) {
  if (runtime.reconcileTimer !== null) clearTimeout(runtime.reconcileTimer);
  runtime.reconcileTimer = setTimeout(async () => {
    runtime.reconcileTimer = null;
    if (!runtime.ws || runtime.ws.readyState !== 1) return;
    const names = new Set([...sessionGroups.keys(), ...popupSessionByTab.values()]);
    if (names.size === 0) return;
    try {
      await refreshTargets();
      for (const sessionName of names) {
        await syncSession(sessionName);
      }
    } catch (e) {
      console.warn("[cdp-ext] 组对账失败", e);
    }
  }, delayMs);
}

export async function sendGstate() {
  if (!runtime.ws || runtime.ws.readyState !== 1) return;
  try {
    await refreshTargets();
    const groups = await chrome.tabGroups.query({});
    const bySession = new Map();
    for (const g of groups) {
      if (!g.title || g.title.endsWith(RELEASED_SUFFIX)) continue;
      const name = parseSessionName(g.title);
      if (name === null) continue;
      const tabs = await chrome.tabs.query({ groupId: g.id });
      for (const t of tabs) {
        markTabNonDiscardable(t.id);
        const e = targetByTab.get(t.id);
        if (e) e.groupId = g.id;
      }
      if (!bySession.has(name)) bySession.set(name, new Map());
      const map = bySession.get(name);
      for (const t of tabs) {
        const e = targetByTab.get(t.id);
        if (e) map.set(e.targetId, e);
      }
    }
    for (const [tabId, name] of [...popupSessionByTab.entries()]) {
      const t = await chrome.tabs.get(tabId).catch(() => null);
      if (!t) {
        popupSessionByTab.delete(tabId);
        continue;
      }
      const e = targetByTab.get(tabId);
      if (!e) continue;
      if (!bySession.has(name)) bySession.set(name, new Map());
      bySession.get(name).set(e.targetId, e);
    }
    send({
      abCtl: "gstate",
      groups: [...bySession.entries()].map(([session, map]) => {
        const entries = [...map.values()];
        return {
          session,
          targetIds: entries.map((e) => e.targetId),
          infos: entries.map((e) => cdpTargetInfo(e, e.openerTabId)),
        };
      }),
    });
  } catch (e) {
    console.warn("[cdp-ext] gstate 上报失败", e);
  }
}

export async function onControl(msg) {
  switch (msg.abCtl) {
    case "release": {
      const sessionName = msg.session;
      sessionDownloadBehavior.delete(sessionName);
      const cfg = await chrome.storage.local.get(["releasePolicy"]);
      const policy = cfg.releasePolicy || "close";
      const groupId = await groupFor(sessionName);
      const tabIdsToDrop = new Set();
      if (groupId !== undefined) {
        const tabs = await chrome.tabs.query({ groupId });
        for (const t of tabs) tabIdsToDrop.add(t.id);
      }
      const popupTabIds = [];
      for (const [tabId, name] of [...popupSessionByTab.entries()]) {
        if (name === sessionName) {
          tabIdsToDrop.add(tabId);
          popupTabIds.push(tabId);
        }
      }
      for (const tabId of tabIdsToDrop) {
        const tid = (targetByTab.get(tabId) || {}).targetId;
        if (tid) await dropTarget(tid);
      }
      if (policy === "close") {
        if (tabIdsToDrop.size > 0) {
          await safeCloseTabs([...tabIdsToDrop]);
        }
        for (const tabId of popupTabIds) popupSessionByTab.delete(tabId);
      } else if (policy === "mark" && groupId !== undefined) {
        await chrome.tabGroups
          .update(groupId, {
            title: formatGroupTitle(sessionName, true),
            color: "grey",
          })
          .catch(() => {});
      }
      break;
    }
    case "config": {
      const updates = {};
      let prefixChanged = false;
      let urlChanged = false;
      if (typeof msg.groupPrefix === "string" && msg.groupPrefix.trim()) {
        const nextPrefix = normalizeGroupPrefix(msg.groupPrefix);
        if (nextPrefix !== runtime.activeGroupPrefix) {
          runtime.activeGroupPrefix = nextPrefix;
          updates.groupPrefix = nextPrefix;
          prefixChanged = true;
        }
      }
      if (typeof msg.relayUrl === "string" && msg.relayUrl.trim()) {
        const nextUrl = msg.relayUrl.trim();
        if (nextUrl !== runtime.connState.relayUrl) {
          updates.relayUrl = nextUrl;
          urlChanged = true;
        }
      }
      if (Object.keys(updates).length) {
        await chrome.storage.local.set(updates).catch(() => {});
      }
      if (prefixChanged) {
        sessionGroups.clear();
        await rebuildGroupMaps();
        await sendGstate();
      }
      if (urlChanged && typeof runtime.onReconnectRequested === "function") {
        setTimeout(() => runtime.onReconnectRequested(true), 120);
      }
      break;
    }
    case "reload": {
      console.info("[cdp-ext] 收到 proxy 重载指令");
      setTimeout(() => chrome.runtime.reload(), 60);
      break;
    }
  }
}

// ── Tabs / WebNavigation / TabGroups 生命周期监听与焦点回弹抑制 ────

async function restoreUserFocusIfStolen(newTab, prevUserTabId) {
  if (!newTab || !newTab.active || prevUserTabId === undefined || prevUserTabId === newTab.id) return;
  if (isSessionTabSync(prevUserTabId)) return;
  const prevTab = await chrome.tabs.get(prevUserTabId).catch(() => null);
  if (!prevTab || prevTab.windowId !== newTab.windowId) return;
  if (prevTab.groupId !== undefined && prevTab.groupId !== -1 && sessionGroupIds().has(prevTab.groupId)) return;
  await chrome.tabs.update(prevUserTabId, { active: true }).catch(() => {});
}

export function registerTabLifecycleListeners() {
  chrome.tabs.onCreated.addListener((tab) => {
    const navRec = consumeNavTarget(tab.id);
    const fromWindowOpen = consumeWindowOpen(tab.pendingUrl || tab.url || "");
    const effectiveOpenerTabId =
      navRec?.sourceTabId !== undefined
        ? navRec.sourceTabId
        : fromWindowOpen !== undefined
          ? fromWindowOpen
          : tab.openerTabId;
    const prevUserTabId = navRec?.prevActiveTabId ?? lastUserTabByWindow.get(tab.windowId);

    if (effectiveOpenerTabId !== undefined) {
      openerByTab.set(tab.id, effectiveOpenerTabId);
      (async () => {
        try {
          const sessionName = await resolveSessionForTab(effectiveOpenerTabId);
          if (!sessionName) {
            await refreshTargets();
            const entry = targetByTab.get(tab.id);
            if (entry && tab.groupId !== undefined) entry.groupId = tab.groupId;
            return;
          }
          const targetId = await waitForTargetId(tab.id);
          if (!targetId) return;
          const win = tab.windowId !== undefined ? await chrome.windows.get(tab.windowId).catch(() => null) : null;
          if (win && win.type !== "normal") {
            popupSessionByTab.set(tab.id, sessionName);
            markTabNonDiscardable(tab.id);
            persistStateSoon();
          } else {
            await addToGroup(sessionName, tab.id);
            const gid = sessionGroups.get(sessionName);
            const entry = targetByTab.get(tab.id);
            if (entry && gid !== undefined) entry.groupId = gid;
            await restoreUserFocusIfStolen(tab, prevUserTabId);
          }
          const entry = targetByTab.get(tab.id);
          if (entry) entry.openerTabId = effectiveOpenerTabId;
          await syncSession(sessionName);
        } catch (e) {
          console.warn("[cdp-ext] 自动归属派生 tab/popup 失败", tab.id, e);
        }
      })();
      return;
    }
    refreshTargets().then(() => {
      const entry = targetByTab.get(tab.id);
      if (entry && tab.groupId !== undefined) entry.groupId = tab.groupId;
      if (tab.groupId !== undefined && tab.groupId !== -1 && sessionGroupIds().has(tab.groupId)) {
        markTabNonDiscardable(tab.id);
        scheduleReconcile(50);
      }
    });
  });

  chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (changeInfo.groupId !== undefined || changeInfo.windowId !== undefined) scheduleReconcile();
    const entry = targetByTab.get(tabId);
    if (!entry) return;
    if (changeInfo.url) entry.url = changeInfo.url;
    if (changeInfo.title) entry.title = changeInfo.title;
    if (tab && tab.groupId !== undefined) {
      const prev = entry.groupId;
      if (tab.groupId === -1 && prev && prev !== -1 && sessionGroupIds().has(prev)) {
        entry.prevGroupId = prev;
        entry.ungroupedAt = Date.now();
      } else if (tab.groupId !== -1) {
        entry.prevGroupId = undefined;
        entry.ungroupedAt = 0;
      }
      entry.groupId = tab.groupId;
    }
    const isMember = (entry.groupId && sessionGroupIds().has(entry.groupId)) || popupSessionByTab.has(tabId);
    if (!isMember) return;
    send({
      method: "Target.targetInfoChanged",
      params: {
        targetInfo: cdpTargetInfo(
          { ...entry, attached: attached.has(entry.targetId), tabId },
          entry.openerTabId ?? openerByTab.get(tabId),
        ),
      },
    });
  });

  chrome.tabs.onRemoved.addListener((tabId) => {
    for (const [winId, uid] of [...lastUserTabByWindow.entries()]) {
      if (uid === tabId) lastUserTabByWindow.delete(winId);
    }
    const entry = targetByTab.get(tabId);
    const wasPopup = popupSessionByTab.delete(tabId);
    openerByTab.delete(tabId);
    scheduleReconcile();
    if (!entry) return;
    targetByTab.delete(tabId);
    tabByTarget.delete(entry.targetId);
    const wasClosingTarget = closingTargets.delete(entry.targetId);
    const gids = sessionGroupIds();
    const recentlyUngrouped =
      entry.prevGroupId && gids.has(entry.prevGroupId) && Date.now() - (entry.ungroupedAt || 0) < 1000;
    const wasMember = (entry.groupId && gids.has(entry.groupId)) || recentlyUngrouped || wasPopup || wasClosingTarget;
    if (!wasMember) {
      if (rootsByTarget.has(entry.targetId)) dropTarget(entry.targetId, { notify: false });
      return;
    }
    dropTarget(entry.targetId).then(() => {
      send({ method: "Target.targetDestroyed", params: { targetId: entry.targetId } });
    });
  });
}
