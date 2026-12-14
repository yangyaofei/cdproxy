// bg/commands.js — CDP 根命令与页面会话命令分发，在双通道统一执行 Layer-1 扩展安全护栏。
//
// 依赖边界：导入 ./debugger.js、./downloads.js、./groups.js、./safety.js、./state.js（严格单向 DAG）。

import {
  attachTarget,
  cdpTargetInfo,
  detachChildSession,
  detachSession,
  ensureAttached,
  refreshTargets,
  sendDebuggerCommand,
  targetInfoOf,
  waitForTargetId,
  windowBoundsOf,
} from "./debugger.js";
import {
  cancelActiveDownloadByGuid,
  grantBrowserPermissions,
  handleCookiesViaExtAPI,
  resetAllContentSettings,
  setBrowserPermission,
} from "./downloads.js";
import { addToGroup, groupFor, safeCloseTabs } from "./groups.js";
import { evaluateSafetyGuard } from "./safety.js";
import {
  attached,
  closingTargets,
  formatGroupTitle,
  idEcho,
  nextSid,
  persistStateSoon,
  popupSessionByTab,
  runtime,
  send,
  sessionDownloadBehavior,
  sessionGroups,
  sessionNameOfTabSync,
  sessions,
  tabByTarget,
  targetByTab,
} from "./state.js";

export function respond(id, result) {
  const echo = idEcho.get(id);
  if (echo !== undefined) {
    idEcho.delete(id);
    send({ id, sessionId: echo, result });
  } else {
    send({ id, result });
  }
}

export function respondErr(id, message, code = -32000) {
  const echo = idEcho.get(id);
  if (echo !== undefined) {
    idEcho.delete(id);
    send({ id, sessionId: echo, error: { code, message } });
  } else {
    send({ id, error: { code, message } });
  }
}

export function onCommand(msg) {
  const method = msg.method || "";
  const params = msg.params || {};
  const sid = msg.sessionId;
  if (sid !== undefined && sid !== "") {
    onSessionCommand(msg.id, sid, method, params).catch((err) =>
      send({
        id: msg.id,
        sessionId: sid,
        error: { code: -32000, message: `cdp-ext: ${method} 失败: ${err && err.message ? err.message : String(err)}` },
      }),
    );
    return;
  }
  onRootCommand(msg.id, method, params).catch((err) => {
    respondErr(msg.id, `cdp-ext: ${method} 失败: ${err && err.message ? err.message : String(err)}`);
  });
}

export async function resolveTabForStorage(params, { allowAnyAttached = true } = {}) {
  if (params.abTargetId) {
    let tabId = tabByTarget.get(params.abTargetId);
    if (tabId === undefined) {
      await refreshTargets();
      tabId = tabByTarget.get(params.abTargetId);
    }
    if (tabId !== undefined) return { targetId: params.abTargetId, tabId };
  }
  if (params.abSession) {
    await refreshTargets();
    const gid = await groupFor(params.abSession);
    if (gid !== undefined) {
      const tabs = await chrome.tabs.query({ groupId: gid });
      for (const t of tabs) {
        const e = targetByTab.get(t.id);
        if (e) return { targetId: e.targetId, tabId: t.id };
      }
    }
    for (const [tabId, name] of popupSessionByTab) {
      if (name !== params.abSession) continue;
      const e = targetByTab.get(tabId);
      if (e) return { targetId: e.targetId, tabId };
    }
  }
  if (allowAnyAttached) {
    for (const [tid, rec] of attached) {
      const tabId = rec.tabId ?? tabByTarget.get(tid);
      if (tabId !== undefined) return { targetId: tid, tabId };
    }
  }
  return null;
}

export async function onRootCommand(id, method, params) {
  // Layer-1 安全护栏：默认拦截 profile 级破坏性命令（Cookie/缓存/站点存储/WebAuthn）
  const guard = evaluateSafetyGuard(method, params, { enabled: runtime.safetyGuard });
  if (guard.blocked) {
    return respondErr(id, guard.message, guard.code);
  }

  switch (method) {
    case "Target.getTargets": {
      const infos = await refreshTargets();
      respond(id, { targetInfos: infos.map((ti) => cdpTargetInfo(ti)) });
      return;
    }
    case "Target.getTargetInfo": {
      if (params.targetId === undefined || params.targetId === "") {
        respond(id, {
          targetInfo: { targetId: "browser", type: "browser", title: "", url: "", attached: true },
        });
        return;
      }
      const ti = await targetInfoOf(params.targetId);
      if (!ti) return respondErr(id, `cdp-ext: target ${params.targetId} 不存在`);
      respond(id, { targetInfo: cdpTargetInfo(ti) });
      return;
    }
    case "Target.createTarget": {
      const sessionName = params.abSession || null;
      const tab = await chrome.tabs.create({
        url: params.url || "about:blank",
        active: !params.background,
      });
      const targetId = await waitForTargetId(tab.id);
      if (!targetId) return respondErr(id, "cdp-ext: 新 tab 的 targetId 解析超时");
      const targetInfo = {
        targetId,
        type: "page",
        title: tab.title || "",
        url: tab.url || params.url || "about:blank",
        attached: false,
        browserContextId: "cdp-ext-default",
        tabId: tab.id,
      };
      if (sessionName) {
        await addToGroup(sessionName, tab.id);
        const entry = targetByTab.get(tab.id);
        const gid = sessionGroups.get(sessionName);
        if (entry && gid !== undefined) entry.groupId = gid;
        respond(id, { targetId, abGroup: formatGroupTitle(sessionName) });
      } else {
        if (tab.openerTabId !== undefined && targetByTab.has(tab.openerTabId)) {
          targetInfo.openerId = targetByTab.get(tab.openerTabId).targetId;
        }
        respond(id, { targetId });
      }
      send({ method: "Target.targetCreated", params: { targetInfo } });
      if (runtime.rootAutoAttach) await attachTarget(targetId);
      return;
    }
    case "Target.closeTarget": {
      const tabId = tabByTarget.get(params.targetId);
      if (tabId === undefined) return respondErr(id, `cdp-ext: target ${params.targetId} 不存在`);
      closingTargets.add(params.targetId);
      try {
        await safeCloseTabs([tabId]);
      } catch (err) {
        closingTargets.delete(params.targetId);
        throw err;
      }
      respond(id, { success: true });
      return;
    }
    case "Target.activateTarget": {
      const tabId = tabByTarget.get(params.targetId);
      if (tabId !== undefined) await chrome.tabs.update(tabId, { active: true });
      respond(id, {});
      return;
    }
    case "Target.attachToTarget": {
      if (params.flatten !== true) {
        return respondErr(id, "cdp-ext: 仅支持 flatten 会话（flatten:true）");
      }
      const sidNew = await attachTarget(params.targetId);
      if (!sidNew) return respondErr(id, `cdp-ext: attach ${params.targetId} 失败`);
      respond(id, { sessionId: sidNew });
      return;
    }
    case "Target.detachFromTarget": {
      const sess = sessions.get(params.sessionId);
      if (sess) await detachSession(params.sessionId);
      respond(id, {});
      return;
    }
    case "Target.attachToBrowserTarget": {
      const ourSid = nextSid();
      sessions.set(ourSid, { targetId: "browser", tabId: undefined, children: new Map(), browser: true });
      persistStateSoon();
      respond(id, { sessionId: ourSid });
      return;
    }
    case "Target.setAutoAttach": {
      runtime.rootAutoAttach = !!params.autoAttach;
      persistStateSoon();
      if (runtime.rootAutoAttach) {
        const infos = await refreshTargets();
        for (const ti of infos) {
          if (ti.type === "page") await attachTarget(ti.id);
        }
      }
      respond(id, {});
      return;
    }
    case "Target.setDiscoverTargets":
    case "Target.setRemoteLocations": {
      respond(id, {});
      return;
    }
    case "Target.getBrowserContexts": {
      respond(id, { browserContextIds: [] });
      return;
    }
    case "Storage.getCookies":
    case "Storage.setCookies":
    case "Storage.clearCookies": {
      const picked = await resolveTabForStorage(params, { allowAnyAttached: !chrome.cookies });
      if (picked) {
        await ensureAttached(picked.targetId, picked.tabId);
        const fwd = { ...params };
        delete fwd.abSession;
        delete fwd.abTargetId;
        delete fwd.browserContextId;
        const res = await sendDebuggerCommand(picked.targetId, { tabId: picked.tabId }, method, fwd, { cmdId: id });
        respond(id, res === undefined ? {} : res);
        return;
      }
      if (chrome.cookies) {
        const res = await handleCookiesViaExtAPI(method, params);
        respond(id, res);
        return;
      }
      return respondErr(id, `cdp-ext: 当前会话无可用页面且未授予 cookies 权限，无法执行 ${method}`);
    }
    case "Storage.clearDataForOrigin":
    case "Storage.clearDataForStorageKey": {
      const picked = await resolveTabForStorage(params, { allowAnyAttached: true });
      if (!picked) {
        return respondErr(id, `cdp-ext: 当前无可用页面，无法执行 ${method}`);
      }
      await ensureAttached(picked.targetId, picked.tabId);
      const fwd = { ...params };
      delete fwd.abSession;
      delete fwd.abTargetId;
      delete fwd.browserContextId;
      const res = await sendDebuggerCommand(picked.targetId, { tabId: picked.tabId }, method, fwd, { cmdId: id });
      respond(id, res === undefined ? {} : res);
      return;
    }
    case "Browser.getVersion": {
      const m = /Chrome\/([0-9.]+)/.exec(navigator.userAgent);
      respond(id, {
        protocolVersion: "1.3",
        product: m ? `Chrome/${m[1]}` : "Chrome/cdp-ext-bridge",
        revision: "",
        userAgent: navigator.userAgent,
        jsVersion: "",
      });
      return;
    }
    case "Browser.getWindowForTarget": {
      let tabId = params.targetId ? tabByTarget.get(params.targetId) : undefined;
      if (tabId === undefined && params.targetId) {
        await refreshTargets();
        tabId = tabByTarget.get(params.targetId);
      }
      if (tabId === undefined) return respondErr(id, `cdp-ext: target ${params.targetId || ""} 不存在`);
      const tab = await chrome.tabs.get(tabId);
      const win = await chrome.windows.get(tab.windowId);
      respond(id, { windowId: win.id, bounds: windowBoundsOf(win) });
      return;
    }
    case "Browser.getWindowBounds": {
      if (typeof params.windowId !== "number") {
        return respondErr(id, "cdp-ext: Browser.getWindowBounds 缺少 windowId");
      }
      const win = await chrome.windows.get(params.windowId);
      respond(id, { bounds: windowBoundsOf(win) });
      return;
    }
    case "Browser.setWindowBounds": {
      if (typeof params.windowId !== "number" || !params.bounds || typeof params.bounds !== "object") {
        return respondErr(id, "cdp-ext: Browser.setWindowBounds 参数不完整");
      }
      const b = params.bounds;
      const upd = {};
      if (b.windowState === "minimized" || b.windowState === "maximized" || b.windowState === "fullscreen") {
        upd.state = b.windowState;
      } else {
        if (b.windowState === "normal") upd.state = "normal";
        if (typeof b.left === "number") upd.left = Math.round(b.left);
        if (typeof b.top === "number") upd.top = Math.round(b.top);
        if (typeof b.width === "number") upd.width = Math.round(b.width);
        if (typeof b.height === "number") upd.height = Math.round(b.height);
      }
      await chrome.windows.update(params.windowId, upd);
      respond(id, {});
      return;
    }
    case "Browser.setDownloadBehavior": {
      if (params.abSession) {
        sessionDownloadBehavior.set(params.abSession, params.behavior || "default");
      }
      respond(id, {});
      return;
    }
    case "Browser.cancelDownload": {
      await cancelActiveDownloadByGuid(params.guid);
      respond(id, {});
      return;
    }
    case "Browser.grantPermissions": {
      const errMsg = await grantBrowserPermissions(params);
      if (errMsg) return respondErr(id, errMsg);
      respond(id, {});
      return;
    }
    case "Browser.setPermission": {
      const errMsg = await setBrowserPermission(params);
      if (errMsg) return respondErr(id, errMsg);
      respond(id, {});
      return;
    }
    case "Browser.resetPermissions": {
      await resetAllContentSettings();
      respond(id, {});
      return;
    }
    case "Browser.setDockTile": {
      respond(id, {});
      return;
    }
    case "Browser.close": {
      respondErr(id, "cdp-ext: Browser.close 被扩展层拒绝（宿主是用户自己的浏览器）");
      return;
    }
    default:
      respondErr(id, `cdp-ext: 浏览器级命令不支持: ${method}`);
  }
}

export async function onSessionCommand(id, sid, method, params) {
  const sess = sessions.get(sid);
  if (!sess) {
    return send({ id, sessionId: sid, error: { code: -32000, message: `cdp-ext: 未知 sessionId ${sid}` } });
  }

  // Layer-1 安全护栏：页面会话与浏览器会话统一强制拦截
  const guard = evaluateSafetyGuard(method, params, { enabled: runtime.safetyGuard });
  if (guard.blocked) {
    return send({ id, sessionId: sid, error: { code: guard.code, message: guard.message } });
  }

  if (sess.browser) {
    idEcho.set(id, sid);
    if (method === "Target.attachToTarget") {
      if (params.flatten !== true) {
        return respondErr(id, "cdp-ext: 仅支持 flatten 会话（flatten:true）");
      }
      try {
        const pageSid = await attachTarget(params.targetId, sid);
        return respond(id, { sessionId: pageSid });
      } catch (err) {
        return respondErr(id, `cdp-ext: attach ${params.targetId} 失败: ${err && err.message}`);
      }
    }
    if (method === "Target.detachFromTarget") {
      if (params.sessionId) await detachSession(params.sessionId);
      return respond(id, {});
    }
    try {
      await onRootCommand(id, method, params);
    } catch (err) {
      respondErr(id, `cdp-ext: ${method} 失败: ${err && err.message ? err.message : String(err)}`);
    }
    return;
  }

  if (method === "Browser.getVersion" || method === "Browser.getWindowBounds" || method === "Browser.setWindowBounds") {
    idEcho.set(id, sid);
    try {
      await onRootCommand(id, method, params);
    } catch (err) {
      respondErr(id, `cdp-ext: ${method} 失败: ${err && err.message ? err.message : String(err)}`);
    }
    return;
  }
  if (method === "Browser.getWindowForTarget") {
    let tabId = sess.tabId;
    if (params.targetId) tabId = tabByTarget.get(params.targetId) ?? tabId;
    if (tabId === undefined) {
      return send({ id, sessionId: sid, error: { code: -32000, message: "cdp-ext: 当前会话缺少 tabId" } });
    }
    const tab = await chrome.tabs.get(tabId);
    const win = await chrome.windows.get(tab.windowId);
    return send({ id, sessionId: sid, result: { windowId: win.id, bounds: windowBoundsOf(win) } });
  }
  if (method === "Page.setDownloadBehavior") {
    const sessionName = params.abSession || sessionNameOfTabSync(sess.tabId);
    if (sessionName) {
      sessionDownloadBehavior.set(sessionName, params.behavior || "default");
    }
    return send({ id, sessionId: sid, result: {} });
  }
  if (method === "Target.detachFromTarget" && params.sessionId) {
    const childSess = sessions.get(params.sessionId);
    if (childSess && childSess.dsChildSid) {
      const dsChildSid = childSess.dsChildSid;
      const target = sess.dsChildSid ? { tabId: sess.tabId, sessionId: sess.dsChildSid } : { tabId: sess.tabId };
      try {
        await chrome.debugger.sendCommand(target, "Target.detachFromTarget", { sessionId: dsChildSid });
      } catch {
        /* 子目标可能已自行退出 */
      }
      detachChildSession(dsChildSid, childSess.targetId);
      return send({ id, sessionId: sid, result: {} });
    }
  }

  const rootTid = sess.rootTargetId || sess.targetId;
  try {
    await ensureAttached(rootTid, sess.tabId);
  } catch (err) {
    return send({
      id,
      sessionId: sid,
      error: {
        code: -32000,
        message: `cdp-ext: 会话 ${sid} 处于休眠，重新附加 ${rootTid} 失败（tab 已关或被 DevTools 占用）: ${err && err.message ? err.message : String(err)}`,
      },
    });
  }
  const target = sess.dsChildSid ? { tabId: sess.tabId, sessionId: sess.dsChildSid } : { tabId: sess.tabId };
  sendDebuggerCommand(rootTid, target, method, params, { cmdId: id, sid })
    .then((result) => send({ id, sessionId: sid, result: result === undefined ? {} : result }))
    .catch((err) =>
      send({
        id,
        sessionId: sid,
        error: { code: -32000, message: `${method}: ${err && err.message ? err.message : String(err)}` },
      }),
    );
}
