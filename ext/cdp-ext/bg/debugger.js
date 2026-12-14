// bg/debugger.js — chrome.debugger 物理附着、虚拟会话树、目标映射、Inflight 快速失败与 Prerender Tab 替换。
//
// 依赖边界：仅导入 ./downloads.js 与 ./state.js（严格单向 DAG）。

import { handlePageDownloadProgress, handlePageDownloadWillBegin } from "./downloads.js";
import {
  attached,
  childByDsSid,
  failAllInflight,
  failInflightForTarget,
  nextSid,
  openerByTab,
  persistStateSoon,
  popupSessionByTab,
  recordWindowOpen,
  rootsByTarget,
  send,
  sessions,
  tabByTarget,
  targetByTab,
  trackInflight,
  untrackInflight,
} from "./state.js";

// ── Target 映射维护 ──────────────────────────────────────────────

export async function refreshTargets() {
  const infos = await chrome.debugger.getTargets();
  const pagesByTab = new Map();
  for (const ti of infos) {
    if (ti.tabId === undefined || ti.type !== "page") continue;
    const prev = pagesByTab.get(ti.tabId);
    if (!prev) {
      pagesByTab.set(ti.tabId, ti);
      continue;
    }
    const prevScore = (rootsByTarget.has(prev.id) ? 4 : 0) + (attached.has(prev.id) ? 2 : 0) + (prev.attached ? 1 : 0);
    const curScore = (rootsByTarget.has(ti.id) ? 4 : 0) + (attached.has(ti.id) ? 2 : 0) + (ti.attached ? 1 : 0);
    if (curScore > prevScore) pagesByTab.set(ti.tabId, ti);
  }
  for (const [tabId, ti] of pagesByTab) {
    const known = targetByTab.get(tabId);
    const fresh = {
      targetId: ti.id,
      url: ti.url,
      title: ti.title,
      type: ti.type,
      groupId: known?.groupId,
      openerTabId: known?.openerTabId ?? openerByTab.get(tabId),
    };
    targetByTab.set(tabId, fresh);
    tabByTarget.set(ti.id, tabId);
    if (known && known.targetId !== ti.id && !rootsByTarget.has(known.targetId)) {
      tabByTarget.delete(known.targetId);
    }
  }
  return infos;
}

export async function waitForTargetId(tabId, maxAttempts = 80) {
  let targetId = null;
  for (let i = 0; i < maxAttempts && !targetId; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, 25));
    await refreshTargets();
    targetId = (targetByTab.get(tabId) || {}).targetId || null;
  }
  return targetId;
}

export function cdpTargetInfo(ti, openerTabId) {
  const tid = ti.id ?? ti.targetId;
  const tabId = ti.tabId !== undefined ? ti.tabId : tabByTarget.get(tid);
  const resolvedOpenerTabId =
    openerTabId ?? ti.openerTabId ?? (tabId !== undefined ? openerByTab.get(tabId) : undefined);
  const info = {
    targetId: tid,
    type: ti.type || "page",
    title: ti.title || "",
    url: ti.url || "",
    attached: ti.attached !== undefined ? !!ti.attached : attached.has(tid),
    browserContextId: "cdp-ext-default",
  };
  if (tabId !== undefined) info.tabId = tabId;
  if (resolvedOpenerTabId !== undefined && targetByTab.has(resolvedOpenerTabId)) {
    info.openerId = targetByTab.get(resolvedOpenerTabId).targetId;
  }
  return info;
}

export function windowBoundsOf(win) {
  const stateMap = {
    normal: "normal",
    minimized: "minimized",
    maximized: "maximized",
    fullscreen: "fullscreen",
    "locked-fullscreen": "fullscreen",
  };
  return {
    left: win.left ?? 0,
    top: win.top ?? 0,
    width: win.width ?? 0,
    height: win.height ?? 0,
    windowState: stateMap[win.state] || "normal",
  };
}

export async function targetInfoOf(targetId) {
  const infos = await refreshTargets();
  return infos.find((ti) => ti.id === targetId) || null;
}

// ── Inflight CDP 命令透传与快速失败 ───────────────────────────────

export function sendDebuggerCommand(targetId, debuggee, method, params, { cmdId, sid } = {}) {
  if (cmdId === undefined || !targetId) {
    return chrome.debugger.sendCommand(debuggee, method, params);
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const finishResolve = (res) => {
      if (settled) return;
      settled = true;
      untrackInflight(targetId, cmdId);
      resolve(res);
    };
    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      untrackInflight(targetId, cmdId);
      reject(err);
    };
    trackInflight(targetId, cmdId, {
      sid: sid || "",
      method,
      fail: (reason) => finishReject(new Error(reason)),
    });
    chrome.debugger.sendCommand(debuggee, method, params).then(finishResolve, finishReject);
  });
}

// ── 物理 Attach / 虚拟会话树 ──────────────────────────────────────

export async function verifyAttached() {
  for (const targetId of [...attached.keys()]) {
    try {
      await chrome.debugger.sendCommand({ targetId }, "Target.getTargetInfo", {});
    } catch {
      try {
        const tabId = tabByTarget.get(targetId);
        await chrome.debugger.attach({ targetId, tabId }, "1.3");
      } catch {
        attached.delete(targetId);
      }
    }
  }
}

export async function ensureAttached(targetId, tabId) {
  if (attached.has(targetId)) return;
  const debuggee = tabId !== undefined ? { tabId } : { targetId };
  try {
    await chrome.debugger.attach(debuggee, "1.3");
  } catch (err) {
    const msg = (err && err.message) || String(err);
    if (!/already attached/i.test(msg)) throw err;
  }
  attached.set(targetId, { tabId });
  persistStateSoon();
}

export async function attachTarget(targetId, parentSid) {
  const tabId = tabByTarget.get(targetId);
  const ti = await targetInfoOf(targetId);
  if (!ti) throw new Error(`target ${targetId} 不存在`);
  const resolvedTabId = tabId ?? ti.tabId;
  await ensureAttached(targetId, resolvedTabId);
  const ourSid = nextSid();
  sessions.set(ourSid, { targetId, tabId: resolvedTabId, children: new Map() });
  if (!rootsByTarget.has(targetId)) rootsByTarget.set(targetId, new Set());
  rootsByTarget.get(targetId).add(ourSid);
  persistStateSoon();
  const openerTabId =
    resolvedTabId !== undefined ? (openerByTab.get(resolvedTabId) ?? targetByTab.get(resolvedTabId)?.openerTabId) : undefined;
  send({
    method: "Target.attachedToTarget",
    params: { sessionId: ourSid, targetInfo: cdpTargetInfo(ti, openerTabId) },
    ...(parentSid ? { sessionId: parentSid } : {}),
  });
  return ourSid;
}

export function purgeChildTree(parentOurSid) {
  const parent = sessions.get(parentOurSid);
  if (!parent || !parent.children) return;
  for (const [dsSid, childOur] of [...parent.children.entries()]) {
    purgeChildTree(childOur);
    sessions.delete(childOur);
    const rec = childByDsSid.get(dsSid);
    if (rec) {
      rec.byParent.delete(parentOurSid);
      if (rec.byParent.size === 0) childByDsSid.delete(dsSid);
    }
  }
  parent.children.clear();
}

export async function detachSession(ourSid) {
  const sess = sessions.get(ourSid);
  if (!sess) return;
  if (sess.dsChildSid) {
    detachChildSession(sess.dsChildSid, sess.targetId);
    return;
  }
  purgeChildTree(ourSid);
  sessions.delete(ourSid);
  const siblings = rootsByTarget.get(sess.targetId);
  if (siblings) siblings.delete(ourSid);
  if (siblings && siblings.size === 0) {
    rootsByTarget.delete(sess.targetId);
    attached.delete(sess.targetId);
    failInflightForTarget(sess.targetId, "cdp-ext: debugger session detached");
    const debuggee = sess.tabId !== undefined ? { tabId: sess.tabId } : { targetId: sess.targetId };
    await chrome.debugger.detach(debuggee).catch(() => {});
  }
  persistStateSoon();
  send({ method: "Target.detachedFromTarget", params: { sessionId: ourSid, targetId: sess.targetId } });
}

export async function dropTarget(targetId, { notify = true } = {}) {
  failInflightForTarget(targetId, "cdp-ext: target closed or dropped");
  const siblings = rootsByTarget.get(targetId);
  if (!siblings) {
    attached.delete(targetId);
    return;
  }
  for (const ourSid of [...siblings]) {
    purgeChildTree(ourSid);
    sessions.delete(ourSid);
    if (notify) {
      send({ method: "Target.detachedFromTarget", params: { sessionId: ourSid, targetId } });
    }
  }
  rootsByTarget.delete(targetId);
  attached.delete(targetId);
  persistStateSoon();
}

export async function detachAllTargets(reason = "cdp-ext: extension disabled by user") {
  failAllInflight(reason);
  const entries = [...attached.entries()];
  attached.clear();
  for (const [targetId, rec] of entries) {
    const tabId = rec?.tabId ?? tabByTarget.get(targetId);
    const debuggee = tabId !== undefined ? { tabId } : { targetId };
    await chrome.debugger.detach(debuggee).catch(() => {});
  }
  sessions.clear();
  rootsByTarget.clear();
  childByDsSid.clear();
  persistStateSoon();
}

export function attachChildSession(parentOurSids, dsSid, params, rootTargetId) {
  if (!dsSid) return;
  const childTargetId = (params && params.targetInfo && params.targetInfo.targetId) || "";
  if (!childByDsSid.has(dsSid)) {
    childByDsSid.set(dsSid, { targetId: rootTargetId, childTargetId, byParent: new Map() });
  }
  const rec = childByDsSid.get(dsSid);
  if (childTargetId && !rec.childTargetId) rec.childTargetId = childTargetId;
  for (const parentOur of parentOurSids) {
    if (rec.byParent.has(parentOur)) continue;
    const parent = sessions.get(parentOur);
    if (!parent) continue;
    const childOur = nextSid();
    parent.children.set(dsSid, childOur);
    rec.byParent.set(parentOur, childOur);
    sessions.set(childOur, {
      targetId: childTargetId || rootTargetId,
      rootTargetId,
      tabId: parent.tabId,
      dsChildSid: dsSid,
      parentOurSid: parentOur,
      children: new Map(),
    });
    send({
      method: "Target.attachedToTarget",
      params: { ...params, sessionId: childOur },
      sessionId: parentOur,
    });
  }
  persistStateSoon();
}

export function detachChildSession(dsSid, targetIdFromParams) {
  const rec = dsSid && childByDsSid.get(dsSid);
  if (!rec) return;
  for (const [parentOur, childOur] of [...rec.byParent.entries()]) {
    purgeChildTree(childOur);
    sessions.delete(childOur);
    send({
      method: "Target.detachedFromTarget",
      params: { sessionId: childOur, targetId: targetIdFromParams || rec.childTargetId },
      sessionId: parentOur,
    });
    const parent = sessions.get(parentOur);
    if (parent) parent.children.delete(dsSid);
  }
  childByDsSid.delete(dsSid);
  persistStateSoon();
}

export async function onBrowserDetach(targetId, reason) {
  if (!targetId) return;
  failInflightForTarget(targetId, `cdp-ext: debugger detached (${reason || "unknown"})`);
  if (reason === "target_closed") {
    await dropTarget(targetId);
    send({ method: "Target.targetDestroyed", params: { targetId } });
    return;
  }
  attached.delete(targetId);
  for (const ourSid of rootsByTarget.get(targetId) || []) {
    purgeChildTree(ourSid);
  }
  for (const [dsSid, rec] of [...childByDsSid]) {
    if (rec.targetId === targetId) {
      for (const childOur of rec.byParent.values()) sessions.delete(childOur);
      childByDsSid.delete(dsSid);
    }
  }
  persistStateSoon();
  console.info("[cdp-ext] 调试被浏览器侧断开，会话软休眠（下一条命令自动重挂）", targetId, reason);
}

// ── Prerender / Instant Tab 替换迁移（chrome.tabs.onReplaced） ───

export async function handleTabReplaced(addedTabId, removedTabId) {
  const oldEntry = targetByTab.get(removedTabId);
  const popupSess = popupSessionByTab.get(removedTabId);
  const openerId = openerByTab.get(removedTabId);

  if (popupSess !== undefined) {
    popupSessionByTab.delete(removedTabId);
    popupSessionByTab.set(addedTabId, popupSess);
  }
  if (openerId !== undefined) {
    openerByTab.delete(removedTabId);
    openerByTab.set(addedTabId, openerId);
  }
  for (const [tid, op] of [...openerByTab.entries()]) {
    if (op === removedTabId) openerByTab.set(tid, addedTabId);
  }

  targetByTab.delete(removedTabId);
  await refreshTargets();

  const newEntry = targetByTab.get(addedTabId);
  const oldTargetId = oldEntry?.targetId;
  const newTargetId = newEntry?.targetId || oldTargetId;
  if (newEntry && oldEntry?.groupId !== undefined && newEntry.groupId === undefined) {
    newEntry.groupId = oldEntry.groupId;
  }
  if (newTargetId) {
    tabByTarget.set(newTargetId, addedTabId);
  }
  if (oldTargetId) {
    tabByTarget.set(oldTargetId, addedTabId);
    const wasAttached = attached.has(oldTargetId);
    if (wasAttached) {
      attached.set(oldTargetId, { tabId: addedTabId });
      if (newTargetId && newTargetId !== oldTargetId) {
        attached.delete(oldTargetId);
        await ensureAttached(newTargetId, addedTabId).catch(() => {});
      }
    }
    if (newTargetId && newTargetId !== oldTargetId && rootsByTarget.has(oldTargetId)) {
      const sids = rootsByTarget.get(oldTargetId);
      rootsByTarget.delete(oldTargetId);
      rootsByTarget.set(newTargetId, sids);
    }
  }
  for (const sess of sessions.values()) {
    if (sess.tabId === removedTabId) {
      sess.tabId = addedTabId;
      if (oldTargetId && newTargetId && sess.targetId === oldTargetId) sess.targetId = newTargetId;
      if (oldTargetId && newTargetId && sess.rootTargetId === oldTargetId) sess.rootTargetId = newTargetId;
    }
  }
  persistStateSoon();
}

export function registerDebuggerListeners() {
  chrome.debugger.onEvent.addListener((source, method, params) => {
    if (source.sessionId) {
      const rec = childByDsSid.get(source.sessionId);
      if (!rec) return;
      if (method === "Target.attachedToTarget") {
        attachChildSession(rec.byParent.values(), params && params.sessionId, params, rec.targetId);
        return;
      }
      if (method === "Target.detachedFromTarget") {
        const innerDsSid = params && params.sessionId;
        if (innerDsSid && childByDsSid.has(innerDsSid)) {
          detachChildSession(innerDsSid, params && params.targetId);
        } else {
          detachChildSession(source.sessionId, params && params.targetId);
        }
        return;
      }
      if (method === "Page.windowOpen" && source.tabId !== undefined) {
        recordWindowOpen(source.tabId, params && params.url);
      }
      if (method === "Page.downloadWillBegin") {
        handlePageDownloadWillBegin(source.tabId ?? tabByTarget.get(rec.targetId), rec.targetId, params);
      } else if (method === "Page.downloadProgress") {
        handlePageDownloadProgress(params);
      }
      for (const childOur of rec.byParent.values()) {
        send({ method, params, sessionId: childOur });
      }
      return;
    }

    const targetId = (targetByTab.get(source.tabId) || {}).targetId || source.targetId;
    const siblings = rootsByTarget.get(targetId);
    if (!siblings || siblings.size === 0) return;

    if (method === "Target.attachedToTarget") {
      attachChildSession(siblings, params && params.sessionId, params, targetId);
      return;
    }
    if (method === "Target.detachedFromTarget") {
      detachChildSession(params && params.sessionId, params && params.targetId);
      return;
    }
    if (method === "Page.windowOpen" && source.tabId !== undefined) {
      recordWindowOpen(source.tabId, params && params.url);
    }
    if (method === "Page.downloadWillBegin") {
      handlePageDownloadWillBegin(source.tabId, targetId, params);
    } else if (method === "Page.downloadProgress") {
      handlePageDownloadProgress(params);
    }
    for (const ourSid of siblings) {
      send({ method, params, sessionId: ourSid });
    }
  });

  chrome.debugger.onDetach.addListener((source, reason) => {
    const targetId = (targetByTab.get(source.tabId) || {}).targetId || source.targetId;
    onBrowserDetach(targetId, reason);
  });
}
