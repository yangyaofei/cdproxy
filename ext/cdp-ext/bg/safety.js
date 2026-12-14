// bg/safety.js — 第一层扩展安全护栏（默认开启，零外部依赖纯函数模块）。
//
// 职责：保护用户的日常 Chrome 浏览器数据（Cookie、缓存、站点存储、WebAuthn 凭证），
// 在扩展模式下默认拦截 profile 级破坏性 CDP 命令并返回标准 CDP -32000 错误，
// 防止 AI Agent 误清日常登录态；用户可在 Cdproxy Connector Options 中显式放行。

export const SAFETY_ERROR_CODE = -32000;

export const SAFETY_BLOCKED_METHODS = Object.freeze([
  "Storage.clearCookies",
  "Network.clearBrowserCookies",
  "Network.clearBrowserCache",
  "Network.deleteCookies",
  "Storage.clearDataForOrigin",
  "Storage.clearDataForStorageKey",
]);

export const SAFETY_BLOCKED_PREFIXES = Object.freeze(["WebAuthn."]);

const BLOCKED_SET = new Set(SAFETY_BLOCKED_METHODS);

export function isSafetyBlockedMethod(method) {
  if (typeof method !== "string" || !method) return false;
  if (BLOCKED_SET.has(method)) return true;
  for (const prefix of SAFETY_BLOCKED_PREFIXES) {
    if (method.startsWith(prefix)) return true;
  }
  return false;
}

export function evaluateSafetyGuard(method, _params, options = {}) {
  const { enabled = true } = options || {};
  if (!enabled) {
    return { blocked: false, code: 0, message: "" };
  }
  if (isSafetyBlockedMethod(method)) {
    return {
      blocked: true,
      code: SAFETY_ERROR_CODE,
      message: `Blocked by cdproxy extension safety guard: ${method} is disabled by default to protect your daily browser data (toggle in Cdproxy Connector Options to allow)`,
    };
  }
  return { blocked: false, code: 0, message: "" };
}
