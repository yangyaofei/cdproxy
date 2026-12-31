// bg/downloads.js — 下载桥接（chrome.downloads）、站点权限（chrome.contentSettings）与 0-tab Cookie 回落。
//
// 依赖边界：仅导入 ./state.js（严格单向 DAG）。

import {
  activeDownloads,
  DOWNLOAD_MATCH_TTL_MS,
  downloadGuidById,
  send,
  sessionDownloadBehavior,
  sessionNameOfTabSync,
  touchedContentSettings,
  unmatchedChromeDownloads,
} from "./state.js";

const textEncoder = new TextEncoder();

export const CDP_PERMISSION_TO_CONTENT_SETTING = {
  geolocation: "location",
  location: "location",
  notifications: "notifications",
  camera: "camera",
  videoCapture: "camera",
  microphone: "microphone",
  audioCapture: "microphone",
  automaticDownloads: "automaticDownloads",
  "automatic-downloads": "automaticDownloads",
  popups: "popups",
  cookies: "cookies",
  images: "images",
  javascript: "javascript",
  fullscreen: "fullscreen",
  mouselock: "mouselock",
  "pointer-lock": "mouselock",
};

export const RESETTABLE_CONTENT_SETTINGS = [
  "location",
  "notifications",
  "camera",
  "microphone",
  "automaticDownloads",
  "popups",
  "cookies",
  "images",
  "javascript",
  "fullscreen",
  "mouselock",
];

function basenameOf(p) {
  if (!p) return "";
  const idx = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
  return idx >= 0 ? p.slice(idx + 1) : p;
}

function stripChromeDupSuffix(name) {
  return name.replace(/ \(\d+\)(\.[^.]+)?$/, "$1");
}

function positiveBytes(...values) {
  for (const v of values) {
    if (typeof v === "number" && Number.isFinite(v) && v > 0) return v;
  }
  return 0;
}

export function matchChromeDownloadScore(rec, item) {
  if (!item) return 0;
  if (rec.url && (item.url === rec.url || item.finalUrl === rec.url)) return 3;
  if (rec.suggestedFilename && item.filename) {
    const base = basenameOf(item.filename);
    if (base === rec.suggestedFilename || stripChromeDupSuffix(base) === rec.suggestedFilename) {
      return 2;
    }
  }
  const itemTs = typeof item.at === "number" ? item.at : item.startTime ? Date.parse(item.startTime) : Number.NaN;
  if (Number.isFinite(itemTs) && Math.abs(itemTs - rec.createdAt) <= DOWNLOAD_MATCH_TTL_MS) {
    return 1;
  }
  return 0;
}

export async function cancelChromeDownload(downloadId, eraseAfter = false) {
  if (!chrome.downloads || downloadId == null) return;
  await chrome.downloads.cancel(downloadId).catch(() => {});
  if (eraseAfter) {
    await chrome.downloads.removeFile(downloadId).catch(() => {});
    await chrome.downloads.erase({ id: downloadId }).catch(() => {});
  }
}

function bindChromeDownload(rec, itemId, filename) {
  rec.downloadId = itemId;
  downloadGuidById.set(itemId, rec.guid);
  if (filename) rec.filename = filename;
  if (rec.deny || rec.canceledRequested) {
    cancelChromeDownload(itemId, rec.deny);
  }
}

function pruneUnmatchedChromeDownloads() {
  const now = Date.now();
  while (unmatchedChromeDownloads.length && now - unmatchedChromeDownloads[0].at > DOWNLOAD_MATCH_TTL_MS) {
    unmatchedChromeDownloads.shift();
  }
}

export function handlePageDownloadWillBegin(tabId, rootTargetId, params) {
  const guid = params && params.guid;
  if (!guid || activeDownloads.has(guid)) return;
  const sessionName = sessionNameOfTabSync(tabId);
  const behavior = sessionName ? sessionDownloadBehavior.get(sessionName) || "default" : "default";
  const rec = {
    guid,
    rootTargetId: rootTargetId || "",
    tabId,
    frameId: (params && params.frameId) || "",
    url: (params && params.url) || "",
    suggestedFilename: (params && params.suggestedFilename) || "",
    deny: behavior === "deny",
    canceledRequested: false,
    downloadId: null,
    filename: "",
    createdAt: Date.now(),
    completing: false,
    finished: false,
  };
  activeDownloads.set(guid, rec);
  pruneUnmatchedChromeDownloads();
  let bestIdx = -1;
  let bestScore = 0;
  for (let i = 0; i < unmatchedChromeDownloads.length; i++) {
    const score = matchChromeDownloadScore(rec, unmatchedChromeDownloads[i]);
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }
  if (bestIdx >= 0 && (bestScore >= 2 || unmatchedChromeDownloads.length === 1)) {
    const matched = unmatchedChromeDownloads.splice(bestIdx, 1)[0];
    bindChromeDownload(rec, matched.id, matched.filename);
  }
  send({
    method: "Browser.downloadWillBegin",
    params: {
      frameId: rec.frameId,
      guid: rec.guid,
      url: rec.url,
      suggestedFilename: rec.suggestedFilename,
      abTargetId: rec.rootTargetId,
    },
  });
}

export function finalizeDownload(rec, state, totalBytes, receivedBytes, abFilename) {
  if (rec.finished) return;
  rec.finished = true;
  activeDownloads.delete(rec.guid);
  if (rec.downloadId !== null) downloadGuidById.delete(rec.downloadId);
  send({
    method: "Browser.downloadProgress",
    params: {
      guid: rec.guid,
      totalBytes: totalBytes ?? 0,
      receivedBytes: receivedBytes ?? 0,
      state,
      ...(abFilename ? { abFilename } : {}),
    },
  });
}

export async function resolveDownloadDiskPath(rec) {
  if (!chrome.downloads) return "";
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (rec.downloadId !== null) {
      const items = await chrome.downloads.search({ id: rec.downloadId }).catch(() => []);
      const it = items && items[0];
      if (it) {
        if (it.filename) rec.filename = it.filename;
        if (it.state === "complete" && it.filename) return it.filename;
        if (it.state === "interrupted") return "";
      }
    } else {
      const items = await chrome.downloads.search({ orderBy: ["-startTime"], limit: 10 }).catch(() => []);
      let best = null;
      let bestScore = 0;
      let windowCandidates = 0;
      for (const it of items || []) {
        if (downloadGuidById.has(it.id)) continue;
        const score = matchChromeDownloadScore(rec, it);
        if (score >= 1) windowCandidates++;
        if (score > bestScore) {
          bestScore = score;
          best = it;
        }
      }
      if (best && (bestScore >= 2 || (bestScore === 1 && windowCandidates === 1))) {
        rec.downloadId = best.id;
        downloadGuidById.set(best.id, rec.guid);
        if (best.filename) rec.filename = best.filename;
        if (best.state === "complete" && best.filename) return best.filename;
        if (best.state === "interrupted") return "";
      }
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  return rec.filename || "";
}

export function handlePageDownloadProgress(params) {
  const guid = params && params.guid;
  const rec = guid && activeDownloads.get(guid);
  if (!rec || rec.finished) return;
  const st = (params && params.state) || "inProgress";
  if (st === "inProgress") {
    send({
      method: "Browser.downloadProgress",
      params: {
        guid,
        totalBytes: params.totalBytes ?? 0,
        receivedBytes: params.receivedBytes ?? 0,
        state: "inProgress",
      },
    });
    return;
  }
  if (st === "canceled") {
    if (rec.completing) return;
    finalizeDownload(rec, "canceled", params.totalBytes, params.receivedBytes, "");
    return;
  }
  if (st === "completed") {
    if (rec.completing) return;
    rec.completing = true;
    (async () => {
      try {
        if (rec.deny || rec.canceledRequested) {
          if (rec.downloadId === null && chrome.downloads) {
            await resolveDownloadDiskPath(rec);
          }
          if (rec.downloadId !== null) {
            await cancelChromeDownload(rec.downloadId, rec.deny);
          }
          finalizeDownload(rec, "canceled", params.totalBytes, params.receivedBytes, "");
          return;
        }
        const diskPath = await resolveDownloadDiskPath(rec);
        finalizeDownload(rec, "completed", params.totalBytes, params.receivedBytes, diskPath);
      } catch (err) {
        console.warn("[cdp-ext] 下载完成处理异常，等待后续事件兜底", err);
      } finally {
        if (!rec.finished) rec.completing = false;
      }
    })();
  }
}

export async function cancelActiveDownloadByGuid(guid) {
  const rec = guid && activeDownloads.get(guid);
  if (!rec) return;
  rec.canceledRequested = true;
  if (!chrome.downloads) return;
  if (rec.downloadId === null) {
    const deadline = Date.now() + 600;
    while (rec.downloadId === null && !rec.finished && Date.now() < deadline) {
      const items = await chrome.downloads.search({ orderBy: ["-startTime"], limit: 5 }).catch(() => []);
      for (const it of items || []) {
        if (!downloadGuidById.has(it.id) && matchChromeDownloadScore(rec, it) >= 2) {
          rec.downloadId = it.id;
          downloadGuidById.set(it.id, rec.guid);
          break;
        }
      }
      if (rec.downloadId === null) await new Promise((r) => setTimeout(r, 30));
    }
  }
  if (rec.downloadId !== null) {
    await chrome.downloads.cancel(rec.downloadId).catch(() => {});
  }
}

export function registerDownloadListeners() {
  if (!chrome.downloads) return;
  chrome.downloads.onCreated.addListener((item) => {
    if (!item || item.id == null) return;
    pruneUnmatchedChromeDownloads();
    let bestRec = null;
    let bestScore = 0;
    let openUnbound = 0;
    for (const rec of activeDownloads.values()) {
      if (rec.downloadId !== null || rec.finished) continue;
      openUnbound++;
      const score = matchChromeDownloadScore(rec, item);
      if (score > bestScore) {
        bestScore = score;
        bestRec = rec;
      }
    }
    if (bestRec && (bestScore >= 2 || (bestScore === 1 && openUnbound === 1))) {
      bindChromeDownload(bestRec, item.id, item.filename);
      return;
    }
    unmatchedChromeDownloads.push({
      id: item.id,
      url: item.url || "",
      finalUrl: item.finalUrl || "",
      filename: item.filename || "",
      at: Date.now(),
    });
  });

  chrome.downloads.onChanged.addListener((delta) => {
    if (!delta || delta.id == null) return;
    const guid = downloadGuidById.get(delta.id);
    const rec = guid && activeDownloads.get(guid);
    if (!rec) return;
    if (delta.filename && delta.filename.current) {
      rec.filename = delta.filename.current;
    }
    if (
      delta.state &&
      delta.state.current === "complete" &&
      !rec.finished &&
      !rec.completing &&
      !rec.deny &&
      !rec.canceledRequested
    ) {
      rec.completing = true;
      (async () => {
        try {
          const diskPath = await resolveDownloadDiskPath(rec);
          const items = await chrome.downloads.search({ id: delta.id }).catch(() => []);
          const it = items?.[0];
          const totalBytes = positiveBytes(it?.totalBytes, it?.fileSize, it?.bytesReceived);
          const receivedBytes = positiveBytes(it?.bytesReceived, it?.fileSize, totalBytes);
          finalizeDownload(rec, "completed", totalBytes, receivedBytes, diskPath);
        } catch (err) {
          console.warn("[cdp-ext] 下载完成事件处理异常，等待后续事件兜底", err);
        } finally {
          if (!rec.finished) rec.completing = false;
        }
      })();
      return;
    }
    if (delta.state && delta.state.current === "interrupted" && !rec.finished && !rec.completing) {
      setTimeout(() => {
        if (!rec.finished && !rec.completing) {
          finalizeDownload(rec, "canceled", 0, 0, "");
        }
      }, 250);
    }
  });
}

// ── 站点权限（chrome.contentSettings） ────────────────────────────

export function contentSettingPattern(origin) {
  if (!origin || origin === "*") return "<all_urls>";
  const u = new URL(origin);
  return `${u.origin}/*`;
}

export function callContentSetting(cs, methodName, arg) {
  return new Promise((resolve, reject) => {
    try {
      const maybePromise = cs[methodName](arg, () => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
        } else {
          resolve();
        }
      });
      if (maybePromise && typeof maybePromise.then === "function") {
        maybePromise.then(resolve, reject);
      }
    } catch (err) {
      reject(err);
    }
  });
}

export async function applyContentSetting(apiKey, pattern, setting) {
  const cs = chrome.contentSettings && chrome.contentSettings[apiKey];
  if (!cs || typeof cs.set !== "function") {
    throw new Error(`chrome.contentSettings.${apiKey} 不可用`);
  }
  const effective =
    setting === "ask" && (apiKey === "popups" || apiKey === "images" || apiKey === "javascript") ? "allow" : setting;
  await callContentSetting(cs, "set", { primaryPattern: pattern, setting: effective });
  touchedContentSettings.add(apiKey);
}

export async function resetAllContentSettings() {
  if (!chrome.contentSettings) return;
  const keys = new Set([...touchedContentSettings, ...RESETTABLE_CONTENT_SETTINGS]);
  for (const key of keys) {
    const cs = chrome.contentSettings[key];
    if (cs && typeof cs.clear === "function") {
      await callContentSetting(cs, "clear", {}).catch(() => {});
    }
  }
  touchedContentSettings.clear();
}

export async function grantBrowserPermissions(params) {
  if (!chrome.contentSettings) {
    return "cdp-ext: 未授予 contentSettings 权限，无法执行 Browser.grantPermissions";
  }
  const perms = Array.isArray(params.permissions) ? params.permissions : [];
  const unsupported = [];
  const apiKeys = [];
  for (const p of perms) {
    const key = CDP_PERMISSION_TO_CONTENT_SETTING[p];
    if (!key || !chrome.contentSettings[key]) {
      unsupported.push(String(p));
    } else {
      apiKeys.push(key);
    }
  }
  if (unsupported.length > 0) {
    return `cdp-ext: Browser.grantPermissions 不支持权限 [${unsupported.join(", ")}]（Chrome contentSettings API 未开放该类型，如需此权限请改用 standalone 源）`;
  }
  const pattern = contentSettingPattern(params.origin);
  for (const key of apiKeys) {
    await applyContentSetting(key, pattern, "allow");
  }
  return null;
}

export async function setBrowserPermission(params) {
  if (!chrome.contentSettings) {
    return "cdp-ext: 未授予 contentSettings 权限，无法执行 Browser.setPermission";
  }
  const permName = params.permission && params.permission.name;
  const key = CDP_PERMISSION_TO_CONTENT_SETTING[permName];
  if (!key || !chrome.contentSettings[key]) {
    return `cdp-ext: Browser.setPermission 不支持权限 "${permName || ""}"（Chrome contentSettings API 未开放该类型，如需此权限请改用 standalone 源）`;
  }
  const settingMap = { granted: "allow", denied: "block", prompt: "ask" };
  const mapped = settingMap[params.setting];
  if (!mapped) {
    return `cdp-ext: Browser.setPermission 无效 setting: ${params.setting}`;
  }
  await applyContentSetting(key, contentSettingPattern(params.origin), mapped);
  return null;
}

// ── 0-tab Cookie 回落（chrome.cookies） ───────────────────────────

export async function handleCookiesViaExtAPI(method, params) {
  if (method === "Storage.getCookies") {
    const raw = await chrome.cookies.getAll({});
    const sameSiteMap = { no_restriction: "None", lax: "Lax", strict: "Strict" };
    const cookies = raw.map((c) => {
      const out = {
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: c.path,
        expires: c.session || c.expirationDate === undefined ? -1 : c.expirationDate,
        size: textEncoder.encode(c.name + c.value).length,
        httpOnly: !!c.httpOnly,
        secure: !!c.secure,
        session: !!c.session,
        priority: "Medium",
        sameParty: false,
        sourceScheme: c.secure ? "Secure" : "NonSecure",
        sourcePort: c.secure ? 443 : 80,
      };
      if (sameSiteMap[c.sameSite]) out.sameSite = sameSiteMap[c.sameSite];
      return out;
    });
    return { cookies };
  }
  if (method === "Storage.setCookies") {
    const sameSiteRev = { None: "no_restriction", Lax: "lax", Strict: "strict" };
    for (const c of params.cookies || []) {
      let url = c.url;
      if (!url) {
        const host = (c.domain || "").replace(/^\./, "");
        if (!host) throw new Error("cookie 缺少 url 与 domain");
        const scheme = c.secure ? "https" : "http";
        const path = c.path && c.path.startsWith("/") ? c.path : "/";
        url = `${scheme}://${host}${path}`;
      }
      const details = { url, name: c.name, value: c.value };
      if (c.domain) details.domain = c.domain;
      if (c.path) details.path = c.path;
      if (c.secure !== undefined) details.secure = !!c.secure;
      if (c.httpOnly !== undefined) details.httpOnly = !!c.httpOnly;
      if (typeof c.expires === "number" && c.expires > 0) details.expirationDate = c.expires;
      if (c.sameSite && sameSiteRev[c.sameSite]) details.sameSite = sameSiteRev[c.sameSite];
      await chrome.cookies.set(details);
    }
    return {};
  }
  if (method === "Storage.clearCookies") {
    const raw = await chrome.cookies.getAll({});
    for (const c of raw) {
      const host = (c.domain || "").replace(/^\./, "");
      if (!host) continue;
      const url = `${c.secure ? "https" : "http"}://${host}${c.path || "/"}`;
      await chrome.cookies.remove({ url, name: c.name, storeId: c.storeId }).catch(() => {});
    }
    return {};
  }
  throw new Error(`未知 cookies 方法: ${method}`);
}
