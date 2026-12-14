// config-ui.js — Cdproxy Connector Popup（精简状态与高频控制）与 Settings（完整设置页）共用脚本。
// 职责：实时连接状态、主开关与高频策略即时生效、完整设置表单编辑、跨页面 storage 实时同步与双语切换。
"use strict";

const DEFAULT_RELAY = "ws://127.0.0.1:9225/ext";
const DEFAULT_GROUP_PREFIX = "cdproxy:";

const I18N = {
  zh: {
    pageTitle: "Cdproxy Connector 设置",
    settingsHeading: "设置",
    btnSettings: "设置",
    goToSettings: "前往设置",
    statusConnected: "已连接",
    statusConnecting: "连接中…",
    statusAuthError: "令牌不匹配 (401)",
    statusMissingToken: "请填写连接令牌",
    statusProxyOffline: "未检测到 Cdproxy 运行",
    statusSourceDisabled: "扩展源已在 App 中关闭",
    statusDisconnected: "未连接",
    statusDisabled: "已停用",
    enabledLabel: "启用连接",
    enabledNotice: "已启用并重连…",
    disabledNotice: "已停用连接",
    swReloadRequired: "后台服务版本过旧，请在 chrome://extensions 刷新扩展",
    popupSafetyTitle: "数据安全保护",
    popupSafetySub: "默认拦截清 Cookie / 缓存 / WebAuthn",
    popupPolicyTitle: "会话结束后处理标签页",
    policyShortClose: "关闭标签",
    policyShortMark: "标灰保留",
    policyShortKeep: "原样保留",
    policySavedNotice: "已更新会话结束策略",
    setupNeedToken: "尚未填写连接令牌，请前往设置完成配对。",
    setupAuthMismatch: "连接令牌与 Cdproxy 不匹配，请前往设置更新。",
    overviewTitle: "当前状态",
    overviewPrefix: "分组前缀",
    overviewPolicy: "结束策略",
    overviewGuard: "数据保护",
    guardOn: "已开启",
    guardOff: "已关闭",
    permTitle: "扩展能力与权限说明",
    permIntro: "仅连接本机回环代理，申请的权限用于提供完整 CDP 能力：",
    permTabsTitle: "标签页分组与导航",
    permTabsDesc: "按会话隔离彩色标签组、自动接管新开弹窗，操作不抢前台焦点。",
    permDebuggerTitle: "调试器桥接",
    permDebuggerDesc: "仅按需附加到会话组内标签页，你的日常标签页全程静默不受影响。",
    permStorageTitle: "下载、站点权限与 Cookie",
    permStorageDesc: "打通 Playwright 下载事件、站点授权及零标签页 Cookie 读写。",
    sectionConnection: "连接配置",
    sectionConnectionDesc: "与本机 Cdproxy 配对一次即可；仅在更换端口或重置令牌时需要修改。",
    sectionSessions: "会话与标签页",
    sectionSessionsDesc: "控制 AI 会话在 Chrome 中的标签组命名格式及结束后的清理行为。",
    sectionSafety: "数据安全保护",
    recommendedBadge: "推荐开启",
    safetyGuardHint: "默认拦截可能清除你日常浏览器登录态与凭据的破坏性 CDP 命令；仅在确需放行测试时临时关闭。",
    safetyGuardOnNotice: "已开启数据安全保护",
    safetyGuardOffNotice: "已关闭数据安全保护（允许清理命令）",
    btnReconnect: "重连",
    activeGroupsLabel: "活跃会话",
    noActiveGroups: "暂无活跃会话",
    pairHint: "提示：从 App 复制「配对链接」后粘贴到任意输入框，即可自动拆分地址与令牌。",
    pairParsed: "已自动填入地址与令牌",
    labelRelayUrl: "代理连接地址（WebSocket URL）",
    labelToken: "连接令牌（Access Token）",
    tokenPlaceholder: "粘贴令牌或完整配对链接",
    showToken: "显示",
    hideToken: "隐藏",
    labelGroupPrefix: "标签页分组前缀",
    labelReleasePolicy: "会话结束后如何处理标签页",
    policyCloseTitle: "关闭标签页并移除分组（默认）",
    policyCloseDesc: "会话释放后自动关闭组内全部标签页并移除分组，保持标签栏整洁。",
    policyMarkTitle: "保留标签页，标灰标记（· released）",
    policyMarkDesc: "便于事后检查 AI 操作结果；再次使用同名会话时会自动摘标并整组认领。",
    policyKeepTitle: "原样保留，不做任何改动",
    policyKeepDesc: "保留所有标签页与分组名称，完全交由你手动整理。",
    saveButton: "保存并连接",
    syncBundledButton: "读取 App 默认配置",
    savedNotice: "已保存并重连…",
    syncedNotice: "已同步 App 导出配置",
  },
  en: {
    pageTitle: "Cdproxy Connector Settings",
    settingsHeading: "Settings",
    btnSettings: "Settings",
    goToSettings: "Settings",
    statusConnected: "Connected",
    statusConnecting: "Connecting…",
    statusAuthError: "Token mismatch (401)",
    statusMissingToken: "Access token required",
    statusProxyOffline: "Cdproxy app offline",
    statusSourceDisabled: "Extension source disabled",
    statusDisconnected: "Disconnected",
    statusDisabled: "Disabled",
    enabledLabel: "Enabled",
    enabledNotice: "Enabled & connecting…",
    disabledNotice: "Connection paused",
    swReloadRequired: "Background worker outdated — reload extension in chrome://extensions",
    popupSafetyTitle: "Data Guard",
    popupSafetySub: "Block cookie, cache & WebAuthn wipes",
    popupPolicyTitle: "On Session End",
    policyShortClose: "Close",
    policyShortMark: "Mark grey",
    policyShortKeep: "Keep",
    policySavedNotice: "Session cleanup policy updated",
    setupNeedToken: "Access token is not set yet. Open Settings to pair.",
    setupAuthMismatch: "Access token rejected by Cdproxy. Update it in Settings.",
    overviewTitle: "Overview",
    overviewPrefix: "Group Prefix",
    overviewPolicy: "On Session End",
    overviewGuard: "Data Guard",
    guardOn: "Protected",
    guardOff: "Off",
    permTitle: "Capabilities & Permissions",
    permIntro: "Local loopback bridge only. Permissions enable full CDP compatibility:",
    permTabsTitle: "Tab Groups & Navigation",
    permTabsDesc: "Isolate agent tabs in color-coded groups and capture popups without stealing focus.",
    permDebuggerTitle: "CDP Debugger Bridge",
    permDebuggerDesc: "Attach on demand to controlled tabs only; your regular tabs stay untouched.",
    permStorageTitle: "Downloads, Permissions & Cookies",
    permStorageDesc: "Bridge Playwright downloads, site permissions, and zero-tab cookie queries.",
    sectionConnection: "Connection",
    sectionConnectionDesc: "Pair once with your local Cdproxy service; only edit when port or token rotates.",
    sectionSessions: "Sessions & Tab Groups",
    sectionSessionsDesc: "Configure how agent tab groups are named and cleaned up after each session.",
    sectionSafety: "Safety Guard",
    recommendedBadge: "Recommended",
    safetyGuardHint: "Blocks destructive profile-wide commands by default so agents cannot wipe your daily browser login state.",
    safetyGuardOnNotice: "Data guard enabled",
    safetyGuardOffNotice: "Data guard disabled (destructive commands allowed)",
    btnReconnect: "Reconnect",
    activeGroupsLabel: "Active Sessions",
    noActiveGroups: "No active sessions",
    pairHint: "Tip: paste a full pairing URL (ws://...?token=...) into either field to fill both automatically.",
    pairParsed: "Pairing URL parsed",
    labelRelayUrl: "Proxy WebSocket URL",
    labelToken: "Access Token",
    tokenPlaceholder: "Paste token or full pairing URL",
    showToken: "Show",
    hideToken: "Hide",
    labelGroupPrefix: "Tab Group Prefix",
    labelReleasePolicy: "When a session ends",
    policyCloseTitle: "Close tabs and remove group (default)",
    policyCloseDesc: "Clean up all tabs in the group immediately when a session ends.",
    policyMarkTitle: "Keep tabs, grey-mark group (· released)",
    policyMarkDesc: "Inspect agent output afterwards; reusing the same session name automatically reclaims the group.",
    policyKeepTitle: "Keep tabs and group untouched",
    policyKeepDesc: "Leave every tab and group exactly as-is for manual management.",
    saveButton: "Save & Connect",
    syncBundledButton: "Load App Defaults",
    savedNotice: "Saved & reconnecting…",
    syncedNotice: "Synced from Cdproxy app",
  },
};

const POLICY_KEYS = { close: "policyShortClose", mark: "policyShortMark", keep: "policyShortKeep" };
const $ = (id) => document.getElementById(id);
const detectLang = () => (/^zh/i.test(String(chrome?.i18n?.getUILanguage?.() || navigator.language || "en")) ? "zh" : "en");

let currentLang = detectLang();
let lastStatusPayload = null;
let currentPolicy = "close";
let stateEpoch = 0;
let noticeTimer = null;

const msg = (key) => I18N[currentLang]?.[key] || I18N.en[key] || key;

const el = {
  version: $("extVersion"),
  openSettings: $("btnOpenSettings"),
  setupBanner: $("setupBanner"),
  setupText: $("setupBannerText"),
  setupBtn: $("btnSetupSettings"),
  status: $("statusBadge"),
  enabled: $("toggleEnabled"),
  reconnect: $("btnReconnect"),
  groups: $("groupsRow"),
  popupPrefix: $("popupPrefixBadge"),
  overviewPrefix: $("overviewPrefix"),
  overviewPolicy: $("overviewPolicy"),
  overviewGuard: $("overviewGuard"),
  relay: $("relayUrl"),
  token: $("token"),
  toggleToken: $("btnToggleToken"),
  prefix: $("groupPrefix"),
  prefixPreview: $("prefixPreview"),
  guard: $("toggleSafetyGuard"),
  save: $("btnSave"),
  sync: $("btnSyncBundled"),
  notice: $("notice"),
};
const policyButtons = [...document.querySelectorAll("[data-policy-btn]")];
const policyRadios = [...document.querySelectorAll('input[name="releasePolicy"]')];
const policyCards = [...document.querySelectorAll("[data-policy-card]")];
const langButtons = [...document.querySelectorAll("[data-lang-btn]")];

function showNotice(text, isError = false) {
  if (!el.notice) return;
  el.notice.textContent = text;
  el.notice.classList.toggle("error", isError);
  if (noticeTimer) clearTimeout(noticeTimer);
  if (!text) return;
  noticeTimer = setTimeout(() => {
    el.notice.textContent = "";
    el.notice.classList.remove("error");
  }, isError ? 5000 : 2400);
}

function syncPolicyUI(policy) {
  currentPolicy = POLICY_KEYS[policy] ? policy : "close";
  for (const btn of policyButtons) {
    const active = btn.getAttribute("data-policy-btn") === currentPolicy;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-checked", String(active));
  }
  for (const radio of policyRadios) radio.checked = radio.value === currentPolicy;
  for (const card of policyCards) card.classList.toggle("active", card.getAttribute("data-policy-card") === currentPolicy);
  if (el.overviewPolicy) el.overviewPolicy.textContent = msg(POLICY_KEYS[currentPolicy]);
}

function updatePrefixPreview() {
  const p = el.prefix?.value.trim() || DEFAULT_GROUP_PREFIX;
  if (el.prefixPreview) el.prefixPreview.textContent = `${p} research`;
  if (el.overviewPrefix) el.overviewPrefix.textContent = p;
}

function resolveBadge(st, reason) {
  if (st === "disabled" || reason === "disabled_by_user") return ["off", "statusDisabled"];
  if (st === "connected") return ["ok", "statusConnected"];
  if (st === "connecting") return ["warn", "statusConnecting"];
  if (st === "auth_error" || reason === "invalid_token") return ["bad", "statusAuthError"];
  if (reason === "missing_token") return ["bad", "statusMissingToken"];
  if (reason === "source_disabled") return ["warn", "statusSourceDisabled"];
  if (reason === "proxy_offline") return ["warn", "statusProxyOffline"];
  return ["warn", "statusDisconnected"];
}

function renderStatus(state) {
  if (!el.status) return;
  const st = state?.status || "disconnected";
  const reason = state?.reason || "";
  const [cls, key] = resolveBadge(st, reason);
  el.status.className = `badge ${cls}`;
  el.status.textContent = msg(key);
  if (el.setupBanner && el.setupText) {
    const needPair = st !== "disabled" && (reason === "missing_token" || st === "auth_error" || reason === "invalid_token");
    el.setupBanner.hidden = !needPair;
    if (needPair) el.setupText.textContent = msg(reason === "missing_token" ? "setupNeedToken" : "setupAuthMismatch");
  }
}

function syncEnabledControls(enabled) {
  if (el.enabled) el.enabled.checked = enabled;
  if (el.reconnect) el.reconnect.disabled = !enabled;
}

function syncGuardUI(on) {
  if (el.guard) el.guard.checked = on;
  if (el.overviewGuard) {
    el.overviewGuard.textContent = msg(on ? "guardOn" : "guardOff");
    el.overviewGuard.className = `mini-pill ${on ? "ok" : "warn"}`;
  }
}

function renderGroups(groups, prefix) {
  if (!el.groups) return;
  const p = (prefix || "").trim() || DEFAULT_GROUP_PREFIX;
  el.groups.innerHTML = "";
  if (!groups?.length) {
    const empty = document.createElement("span");
    empty.className = "muted-val";
    empty.textContent = msg("noActiveGroups");
    el.groups.appendChild(empty);
    return;
  }
  for (const name of groups) {
    const chip = document.createElement("span");
    chip.className = "group-chip";
    chip.textContent = `${p} ${name}`;
    el.groups.appendChild(chip);
  }
}

function renderPayload(res, fillInputs = false) {
  if (el.version && res.version) el.version.textContent = `v${res.version}`;
  const isEnabled = res.enabled !== false && res.config?.enabled !== false;
  const isGuarded = res.safetyGuard !== false && res.config?.safetyGuard !== false;
  const prefix = res.config?.groupPrefix || DEFAULT_GROUP_PREFIX;
  syncEnabledControls(isEnabled);
  syncGuardUI(isGuarded);
  syncPolicyUI(res.config?.releasePolicy || "close");
  renderStatus(isEnabled ? res.connState : { status: "disabled", reason: "disabled_by_user" });
  renderGroups(res.activeGroups, prefix);
  if (el.popupPrefix) el.popupPrefix.textContent = `${prefix} research`;
  if (el.overviewPrefix) el.overviewPrefix.textContent = prefix;
  if (el.sync) el.sync.style.display = res.config?.hasBundled ? "" : "none";
  if (fillInputs && res.config && el.relay && el.token && el.prefix) {
    el.relay.value = res.config.url || DEFAULT_RELAY;
    el.token.value = res.config.token || "";
    el.prefix.value = prefix;
    updatePrefixPreview();
  }
}

function applyI18n() {
  document.documentElement.lang = currentLang === "zh" ? "zh-CN" : "en";
  document.title = msg("pageTitle");
  for (const node of document.querySelectorAll("[data-i18n]")) {
    const val = msg(node.getAttribute("data-i18n"));
    if (val) node.textContent = val;
  }
  for (const node of document.querySelectorAll("[data-i18n-placeholder]")) {
    const val = msg(node.getAttribute("data-i18n-placeholder"));
    if (val) node.setAttribute("placeholder", val);
  }
  if (el.toggleToken && el.token) {
    el.toggleToken.textContent = msg(el.token.type === "password" ? "showToken" : "hideToken");
  }
  if (el.openSettings) el.openSettings.title = msg("btnSettings");
  for (const btn of langButtons) btn.classList.toggle("active", btn.getAttribute("data-lang-btn") === currentLang);
  if (lastStatusPayload) renderPayload(lastStatusPayload, false);
}

function tryParsePairingString(raw) {
  const text = (raw || "").trim();
  if (!text || (!text.includes("token=") && !/^wss?:\/\//i.test(text))) return null;
  try {
    const u = new URL(text.replace(/^http:/i, "ws:").replace(/^https:/i, "wss:"));
    const token = u.searchParams.get("token");
    if (!token) return null;
    u.searchParams.delete("token");
    return { relayUrl: u.toString().replace(/\?$/, ""), token };
  } catch {
    return null;
  }
}

async function refresh(fillInputs = false) {
  const epoch = stateEpoch;
  try {
    const res = await chrome.runtime.sendMessage({ type: "getStatus" });
    if (!res?.ok || epoch !== stateEpoch) return;
    lastStatusPayload = res;
    renderPayload(res, fillInputs);
  } catch {}
}

async function sendSwitchUpdate(payload, onOk, onRollback) {
  const epoch = ++stateEpoch;
  try {
    const res = await chrome.runtime.sendMessage(payload);
    if (epoch !== stateEpoch) return;
    if (!res?.ok) {
      onRollback();
      showNotice(msg("swReloadRequired"), true);
      return;
    }
    onOk(res);
  } catch {
    if (epoch !== stateEpoch) return;
    onRollback();
    showNotice(msg("swReloadRequired"), true);
  }
}

async function persistPolicy(nextPolicy) {
  const prev = currentPolicy;
  syncPolicyUI(nextPolicy);
  await sendSwitchUpdate(
    { type: "setReleasePolicy", releasePolicy: nextPolicy },
    () => showNotice(msg("policySavedNotice")),
    () => syncPolicyUI(prev),
  );
}

function handleSmartInput(inputEl) {
  const parsed = el.relay && el.token ? tryParsePairingString(inputEl.value) : null;
  if (!parsed) return;
  el.relay.value = parsed.relayUrl;
  el.token.value = parsed.token;
  showNotice(msg("pairParsed"));
}

el.relay?.addEventListener("input", () => handleSmartInput(el.relay));
el.token?.addEventListener("input", () => handleSmartInput(el.token));
el.prefix?.addEventListener("input", updatePrefixPreview);

for (const btn of langButtons) {
  btn.addEventListener("click", async () => {
    const next = btn.getAttribute("data-lang-btn");
    if (next !== "zh" && next !== "en") return;
    currentLang = next;
    applyI18n();
    chrome.storage.local.set({ uiLang: currentLang }).catch(() => {});
  });
}

for (const btn of policyButtons) {
  btn.addEventListener("click", () => {
    const next = btn.getAttribute("data-policy-btn");
    if (next && next !== currentPolicy) persistPolicy(next);
  });
}
for (const radio of policyRadios) {
  radio.addEventListener("change", () => {
    if (radio.checked) persistPolicy(radio.value);
  });
}

el.toggleToken?.addEventListener("click", () => {
  if (!el.token) return;
  const hidden = el.token.type === "password";
  el.token.type = hidden ? "text" : "password";
  el.toggleToken.textContent = msg(hidden ? "hideToken" : "showToken");
});

el.save?.addEventListener("click", async () => {
  if (!el.relay || !el.token || !el.prefix) return;
  stateEpoch += 1;
  const parsed = tryParsePairingString(el.relay.value) || tryParsePairingString(el.token.value);
  if (parsed) {
    el.relay.value = parsed.relayUrl;
    el.token.value = parsed.token;
  }
  await chrome.runtime.sendMessage({
    type: "saveConfig",
    relayUrl: el.relay.value.trim() || DEFAULT_RELAY,
    token: el.token.value.trim(),
    groupPrefix: el.prefix.value.trim() || DEFAULT_GROUP_PREFIX,
    releasePolicy: currentPolicy,
    enabled: el.enabled ? el.enabled.checked : true,
    safetyGuard: el.guard ? el.guard.checked : true,
  });
  showNotice(msg("savedNotice"));
  setTimeout(() => refresh(false), 350);
  setTimeout(() => refresh(false), 1100);
});

el.enabled?.addEventListener("change", () => {
  const next = el.enabled.checked;
  syncEnabledControls(next);
  sendSwitchUpdate(
    { type: "setEnabled", enabled: next },
    (res) => {
      if (res.connState) renderStatus(res.connState);
      showNotice(msg(next ? "enabledNotice" : "disabledNotice"));
      setTimeout(() => refresh(false), 350);
    },
    () => syncEnabledControls(!next),
  );
});

el.guard?.addEventListener("change", () => {
  const next = el.guard.checked;
  syncGuardUI(next);
  sendSwitchUpdate(
    { type: "setSafetyGuard", safetyGuard: next },
    () => showNotice(msg(next ? "safetyGuardOnNotice" : "safetyGuardOffNotice")),
    () => syncGuardUI(!next),
  );
});

el.reconnect?.addEventListener("click", async () => {
  if (el.reconnect.disabled) return;
  await chrome.runtime.sendMessage({ type: "reconnect" });
  setTimeout(() => refresh(false), 300);
  setTimeout(() => refresh(false), 1000);
});

el.sync?.addEventListener("click", async () => {
  const res = await chrome.runtime.sendMessage({ type: "syncBundled" });
  if (res?.ok && res.config && el.relay && el.token && el.prefix) {
    el.relay.value = res.config.url || DEFAULT_RELAY;
    el.token.value = res.config.token || "";
    el.prefix.value = res.config.groupPrefix || DEFAULT_GROUP_PREFIX;
    updatePrefixPreview();
    showNotice(msg("syncedNotice"));
    setTimeout(() => refresh(false), 400);
  }
});

const openSettings = () => chrome.runtime.openOptionsPage();
el.openSettings?.addEventListener("click", openSettings);
el.setupBtn?.addEventListener("click", openSettings);

chrome?.storage?.onChanged?.addListener((changes, areaName) => {
  if (areaName !== "local") return;
  if (changes.uiLang && (changes.uiLang.newValue === "zh" || changes.uiLang.newValue === "en")) {
    currentLang = changes.uiLang.newValue;
    applyI18n();
  }
  if (changes.releasePolicy && typeof changes.releasePolicy.newValue === "string") {
    syncPolicyUI(changes.releasePolicy.newValue);
  }
  if (changes.safetyGuard) syncGuardUI(changes.safetyGuard.newValue !== false);
});

chrome.storage.local
  .get(["uiLang"])
  .then((got) => {
    if (got.uiLang === "zh" || got.uiLang === "en") currentLang = got.uiLang;
  })
  .catch(() => {})
  .finally(() => {
    applyI18n();
    refresh(true);
  });
setInterval(() => refresh(false), 1500);
