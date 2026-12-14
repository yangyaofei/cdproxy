import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  evaluateSafetyGuard,
  isSafetyBlockedMethod,
  SAFETY_BLOCKED_METHODS,
  SAFETY_ERROR_CODE,
} from "../../ext/cdp-ext/bg/safety.js";
import {
  clearAllMaps,
  consumeNavTarget,
  consumeWindowOpen,
  DEFAULT_GROUP_PREFIX,
  failAllInflight,
  failInflightForTarget,
  formatGroupTitle,
  GROUP_COLORS,
  groupColorFor,
  normalizeGroupPrefix,
  parseSessionName,
  recordNavTarget,
  recordWindowOpen,
  setActiveGroupPrefix,
  trackInflight,
  untrackInflight,
} from "../../ext/cdp-ext/bg/state.js";

describe("Layer-1 Extension Safety Guard (bg/safety.js)", () => {
  it("blocks all profile-wide destructive methods by default", () => {
    for (const method of SAFETY_BLOCKED_METHODS) {
      assert.equal(isSafetyBlockedMethod(method), true);
      const res = evaluateSafetyGuard(method, {});
      assert.equal(res.blocked, true, `${method} should be blocked by default`);
      assert.equal(res.code, SAFETY_ERROR_CODE);
      assert.match(res.message, new RegExp(method.replace(".", "\\.")));
      assert.match(res.message, /Cdproxy Connector Options/);
    }
  });

  it("blocks any WebAuthn.* wildcard method when enabled", () => {
    const webAuthnMethods = [
      "WebAuthn.enable",
      "WebAuthn.addVirtualAuthenticator",
      "WebAuthn.clearCredentials",
      "WebAuthn.removeVirtualAuthenticator",
    ];
    for (const method of webAuthnMethods) {
      assert.equal(isSafetyBlockedMethod(method), true);
      const res = evaluateSafetyGuard(method, {}, { enabled: true });
      assert.equal(res.blocked, true, `${method} should be blocked`);
      assert.equal(res.code, -32000);
      assert.ok(res.message.includes(method));
    }
  });

  it("allows safe read/navigation/cookie-set methods when enabled", () => {
    const allowedMethods = [
      "Storage.getCookies",
      "Storage.setCookies",
      "Page.navigate",
      "Runtime.evaluate",
      "Network.enable",
      "Network.getCookies",
      "Target.createTarget",
      "Browser.getVersion",
      "",
      null,
    ];
    for (const method of allowedMethods) {
      assert.equal(isSafetyBlockedMethod(method), false);
      const res = evaluateSafetyGuard(method, {}, { enabled: true });
      assert.equal(res.blocked, false, `${String(method)} should be allowed`);
      assert.equal(res.message, "");
    }
  });

  it("allows all methods when explicitly disabled (opt-out)", () => {
    for (const method of [...SAFETY_BLOCKED_METHODS, "WebAuthn.enable", "WebAuthn.clearCredentials"]) {
      const res = evaluateSafetyGuard(method, {}, { enabled: false });
      assert.equal(res.blocked, false, `${method} should pass when safetyGuard=false`);
      assert.equal(res.code, 0);
      assert.equal(res.message, "");
    }
  });
});

describe("Pure state helpers (bg/state.js)", () => {
  it("normalizes group prefixes with default fallback", () => {
    assert.equal(normalizeGroupPrefix(""), DEFAULT_GROUP_PREFIX);
    assert.equal(normalizeGroupPrefix("   "), DEFAULT_GROUP_PREFIX);
    assert.equal(normalizeGroupPrefix(null), DEFAULT_GROUP_PREFIX);
    assert.equal(normalizeGroupPrefix(undefined), DEFAULT_GROUP_PREFIX);
    assert.equal(normalizeGroupPrefix("  agent: "), "agent:");
  });

  it("formats and parses live and released group titles symmetrically", () => {
    setActiveGroupPrefix(DEFAULT_GROUP_PREFIX);
    assert.equal(formatGroupTitle("research"), "cdproxy: research");
    assert.equal(formatGroupTitle("research", true), "cdproxy: research · released");
    assert.equal(parseSessionName("cdproxy: research"), "research");
    assert.equal(parseSessionName("cdproxy: research · released"), "research");
    assert.equal(parseSessionName("cdproxy:research"), "research");
    assert.equal(parseSessionName("other: research"), null);
    assert.equal(parseSessionName("cdproxy: "), null);
    assert.equal(parseSessionName(""), null);

    assert.equal(formatGroupTitle("s1", false, "ai:"), "ai: s1");
    assert.equal(parseSessionName("ai: s1 · released", "ai:"), "s1");
  });

  it("assigns deterministic Chrome tab group colors", () => {
    const c1 = groupColorFor("session-alpha");
    const c2 = groupColorFor("session-alpha");
    assert.equal(c1, c2);
    assert.ok(GROUP_COLORS.includes(c1));
    assert.ok(GROUP_COLORS.includes(groupColorFor("中文会话")));
    assert.ok(GROUP_COLORS.includes(groupColorFor("")));
  });

  it("tracks windowOpen and webNavigation target attribution", () => {
    clearAllMaps();
    recordWindowOpen(10, "https://example.com/a");
    recordWindowOpen(20, "https://example.com/b");
    assert.equal(consumeWindowOpen("https://example.com/b"), 20);
    assert.equal(consumeWindowOpen("https://other.invalid"), 10);
    assert.equal(consumeWindowOpen(""), undefined);

    recordNavTarget(99, 10, "https://example.com/popup", 5);
    const nav = consumeNavTarget(99);
    assert.equal(nav?.sourceTabId, 10);
    assert.equal(nav?.prevActiveTabId, 5);
    assert.equal(consumeNavTarget(99), null);
  });

  it("fast-fails tracked inflight commands on target drop or disable", () => {
    clearAllMaps();
    const failures = [];
    trackInflight("T1", 1, { sid: "E1", method: "Runtime.evaluate", fail: (r) => failures.push(["T1:1", r]) });
    trackInflight("T1", 2, { sid: "E1", method: "Page.navigate", fail: (r) => failures.push(["T1:2", r]) });
    trackInflight("T2", 3, { sid: "E2", method: "DOM.getDocument", fail: (r) => failures.push(["T2:3", r]) });

    untrackInflight("T1", 2);
    failInflightForTarget("T1", "detached");
    assert.deepEqual(failures, [["T1:1", "detached"]]);

    failAllInflight("disabled");
    assert.deepEqual(failures, [
      ["T1:1", "detached"],
      ["T2:3", "disabled"],
    ]);
  });
});
