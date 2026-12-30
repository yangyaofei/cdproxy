import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";

import {
  cancelActiveDownloadByGuid,
  handlePageDownloadProgress,
  handlePageDownloadWillBegin,
  registerDownloadListeners,
} from "../../ext/cdp-ext/bg/downloads.js";
import {
  activeDownloads,
  downloadGuidById,
  popupSessionByTab,
  runtime,
  sessionDownloadBehavior,
  unmatchedChromeDownloads,
} from "../../ext/cdp-ext/bg/state.js";

const originalChrome = globalThis.chrome;

function captureSent() {
  const sent = [];
  runtime.ws = {
    readyState: 1,
    send: (payload) => {
      sent.push(JSON.parse(payload));
    },
  };
  return sent;
}

function makeChromeStub(items = [], { gateFirstSearch = false, throwFirstSearch = false } = {}) {
  const listeners = { created: [], changed: [] };
  const itemMap = new Map(items.map((it) => [it.id, it]));
  const calls = { search: [], cancel: [], removeFile: [], erase: [] };
  let gate = null;
  if (gateFirstSearch) {
    let release;
    const promise = new Promise((resolve) => {
      release = resolve;
    });
    gate = { promise, release, used: false };
  }
  let shouldThrow = throwFirstSearch;
  globalThis.chrome = {
    downloads: {
      onCreated: { addListener: (fn) => listeners.created.push(fn) },
      onChanged: { addListener: (fn) => listeners.changed.push(fn) },
      search: (query) => {
        calls.search.push(query);
        if (shouldThrow) {
          shouldThrow = false;
          throw new Error("stub search failure");
        }
        const respond = async () => {
          if (gate && !gate.used) {
            gate.used = true;
            await gate.promise;
          }
          if (query && query.id != null) {
            const it = itemMap.get(query.id);
            return it ? [{ ...it }] : [];
          }
          return [...itemMap.values()].map((it) => ({ ...it }));
        };
        return respond();
      },
      cancel: async (id) => {
        calls.cancel.push(id);
      },
      removeFile: async (id) => {
        calls.removeFile.push(id);
      },
      erase: async (query) => {
        calls.erase.push(query);
      },
    },
  };
  return { listeners, itemMap, calls, gate };
}

async function waitFor(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(predicate(), "condition not reached before timeout");
}

function beginDownload({ guid, tabId = 1, url, suggestedFilename }) {
  handlePageDownloadWillBegin(tabId, "T1", {
    guid,
    frameId: "F1",
    url,
    suggestedFilename,
  });
}

describe("Download completion fallback via chrome.downloads.onChanged (bg/downloads.js)", () => {
  beforeEach(() => {
    activeDownloads.clear();
    downloadGuidById.clear();
    unmatchedChromeDownloads.length = 0;
    sessionDownloadBehavior.clear();
    popupSessionByTab.clear();
    runtime.ws = null;
  });

  afterEach(() => {
    if (originalChrome === undefined) {
      delete globalThis.chrome;
    } else {
      globalThis.chrome = originalChrome;
    }
  });

  it("finalizes as completed from onChanged complete with disk path and byte counts", async () => {
    const sent = captureSent();
    const stub = makeChromeStub([{ id: 7, url: "https://example.com/report.pdf", filename: "", state: "in_progress" }]);
    registerDownloadListeners();

    beginDownload({
      guid: "g1",
      url: "https://example.com/report.pdf",
      suggestedFilename: "report.pdf",
    });
    stub.listeners.created[0]({ id: 7, url: "https://example.com/report.pdf", filename: "" });
    stub.listeners.changed[0]({ id: 7, filename: { current: "/Users/test/Downloads/report.pdf" } });
    stub.itemMap.set(7, {
      id: 7,
      url: "https://example.com/report.pdf",
      filename: "/Users/test/Downloads/report.pdf",
      state: "complete",
      totalBytes: 4321,
      bytesReceived: 4321,
    });

    stub.listeners.changed[0]({ id: 7, state: { current: "complete" } });
    await waitFor(() => activeDownloads.size === 0);

    let progress = sent.filter((m) => m.method === "Browser.downloadProgress");
    assert.equal(progress.length, 1);
    assert.deepEqual(progress[0].params, {
      guid: "g1",
      totalBytes: 4321,
      receivedBytes: 4321,
      state: "completed",
      abFilename: "/Users/test/Downloads/report.pdf",
    });
    assert.equal(downloadGuidById.has(7), false);

    // debugger 的 completed 随后到达，不得重复 finalize
    handlePageDownloadProgress({
      guid: "g1",
      state: "completed",
      totalBytes: 4321,
      receivedBytes: 4321,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    progress = sent.filter((m) => m.method === "Browser.downloadProgress");
    assert.equal(progress.length, 1);
  });

  it("skips debugger completed while onChanged complete handling is in flight", async () => {
    const sent = captureSent();
    const stub = makeChromeStub(
      [
        {
          id: 8,
          url: "https://example.com/report.pdf",
          filename: "/Users/test/Downloads/report.pdf",
          state: "complete",
          totalBytes: 4321,
          bytesReceived: 4321,
        },
      ],
      { gateFirstSearch: true },
    );
    registerDownloadListeners();

    beginDownload({
      guid: "g2",
      url: "https://example.com/report.pdf",
      suggestedFilename: "report.pdf",
    });
    stub.listeners.created[0]({ id: 8, url: "https://example.com/report.pdf", filename: "" });
    stub.listeners.changed[0]({ id: 8, state: { current: "complete" } });

    const rec = activeDownloads.get("g2");
    assert.equal(rec.completing, true);

    handlePageDownloadProgress({
      guid: "g2",
      state: "completed",
      totalBytes: 4321,
      receivedBytes: 4321,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(sent.filter((m) => m.method === "Browser.downloadProgress").length, 0);

    stub.gate.release();
    await waitFor(() => activeDownloads.size === 0);
    const progress = sent.filter((m) => m.method === "Browser.downloadProgress");
    assert.equal(progress.length, 1);
    assert.equal(progress[0].params.state, "completed");
  });

  it("does not finalize as completed when download is denied", async () => {
    const sent = captureSent();
    popupSessionByTab.set(5, "sess-deny");
    sessionDownloadBehavior.set("sess-deny", "deny");
    const stub = makeChromeStub([{ id: 11, url: "https://example.com/secret.bin", filename: "" }]);
    registerDownloadListeners();

    beginDownload({
      guid: "g-deny",
      tabId: 5,
      url: "https://example.com/secret.bin",
      suggestedFilename: "secret.bin",
    });
    const rec = activeDownloads.get("g-deny");
    assert.equal(rec.deny, true);
    stub.listeners.created[0]({ id: 11, url: "https://example.com/secret.bin", filename: "" });
    assert.equal(rec.downloadId, 11);
    sent.length = 0;

    stub.itemMap.set(11, {
      id: 11,
      url: "https://example.com/secret.bin",
      filename: "/Users/test/Downloads/secret.bin",
      state: "complete",
      totalBytes: 12,
      bytesReceived: 12,
    });
    stub.listeners.changed[0]({ id: 11, state: { current: "complete" } });
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.equal(rec.completing, false);
    assert.equal(rec.finished, false);
    assert.equal(activeDownloads.has("g-deny"), true);
    assert.equal(sent.filter((m) => m.method === "Browser.downloadProgress").length, 0);
  });

  it("does not finalize as completed when cancel was requested", async () => {
    const sent = captureSent();
    const stub = makeChromeStub([{ id: 12, url: "https://example.com/big.iso", filename: "" }]);
    registerDownloadListeners();

    beginDownload({
      guid: "g-cancel",
      url: "https://example.com/big.iso",
      suggestedFilename: "big.iso",
    });
    stub.listeners.created[0]({ id: 12, url: "https://example.com/big.iso", filename: "" });
    const rec = activeDownloads.get("g-cancel");
    await cancelActiveDownloadByGuid("g-cancel");
    assert.equal(rec.canceledRequested, true);
    sent.length = 0;

    stub.itemMap.set(12, {
      id: 12,
      url: "https://example.com/big.iso",
      filename: "/Users/test/Downloads/big.iso",
      state: "complete",
      totalBytes: 99,
      bytesReceived: 99,
    });
    stub.listeners.changed[0]({ id: 12, state: { current: "complete" } });
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.equal(rec.completing, false);
    assert.equal(rec.finished, false);
    assert.equal(activeDownloads.has("g-cancel"), true);
    assert.equal(sent.filter((m) => m.method === "Browser.downloadProgress").length, 0);
  });

  it("skips debugger canceled while onChanged complete handling is in flight", async () => {
    const sent = captureSent();
    const stub = makeChromeStub(
      [
        {
          id: 13,
          url: "https://example.com/race.bin",
          filename: "/Users/test/Downloads/race.bin",
          state: "complete",
          totalBytes: 9,
          bytesReceived: 9,
        },
      ],
      { gateFirstSearch: true },
    );
    registerDownloadListeners();

    beginDownload({
      guid: "g-race-cancel",
      url: "https://example.com/race.bin",
      suggestedFilename: "race.bin",
    });
    stub.listeners.created[0]({ id: 13, url: "https://example.com/race.bin", filename: "" });
    stub.listeners.changed[0]({ id: 13, state: { current: "complete" } });

    const rec = activeDownloads.get("g-race-cancel");
    assert.equal(rec.completing, true);
    handlePageDownloadProgress({
      guid: "g-race-cancel",
      state: "canceled",
      totalBytes: 9,
      receivedBytes: 3,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(rec.finished, false);

    stub.gate.release();
    await waitFor(() => activeDownloads.size === 0);
    const progress = sent.filter((m) => m.method === "Browser.downloadProgress");
    assert.equal(progress.length, 1);
    assert.equal(progress[0].params.state, "completed");
  });

  it("reports zero bytes instead of -1 when download size is unknown", async () => {
    const sent = captureSent();
    const stub = makeChromeStub([
      {
        id: 31,
        url: "https://example.com/unknown.bin",
        filename: "/Users/test/Downloads/unknown.bin",
        state: "complete",
        totalBytes: -1,
        fileSize: -1,
        bytesReceived: -1,
      },
    ]);
    registerDownloadListeners();

    beginDownload({
      guid: "g-unknown",
      url: "https://example.com/unknown.bin",
      suggestedFilename: "unknown.bin",
    });
    stub.listeners.created[0]({ id: 31, url: "https://example.com/unknown.bin", filename: "" });
    stub.listeners.changed[0]({ id: 31, state: { current: "complete" } });
    await waitFor(() => activeDownloads.size === 0);

    const progress = sent.filter((m) => m.method === "Browser.downloadProgress");
    assert.equal(progress.length, 1);
    assert.equal(progress[0].params.totalBytes, 0);
    assert.equal(progress[0].params.receivedBytes, 0);
  });

  it("resets completing and warns when complete handler throws before finalize", async () => {
    const sent = captureSent();
    const stub = makeChromeStub(
      [
        {
          id: 32,
          url: "https://example.com/fail.bin",
          filename: "/Users/test/Downloads/fail.bin",
          state: "complete",
          totalBytes: 77,
          bytesReceived: 77,
        },
      ],
      { throwFirstSearch: true },
    );
    registerDownloadListeners();

    beginDownload({
      guid: "g-fail",
      url: "https://example.com/fail.bin",
      suggestedFilename: "fail.bin",
    });
    stub.listeners.created[0]({ id: 32, url: "https://example.com/fail.bin", filename: "" });

    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => warnings.push(args);
    try {
      stub.listeners.changed[0]({ id: 32, state: { current: "complete" } });
      const rec = activeDownloads.get("g-fail");
      await waitFor(() => rec.completing === false);
      assert.equal(rec.finished, false);
      assert.equal(activeDownloads.has("g-fail"), true);
      assert.equal(warnings.length, 1);
      assert.match(String(warnings[0][0]), /下载完成事件处理异常/);

      handlePageDownloadProgress({
        guid: "g-fail",
        state: "completed",
        totalBytes: 77,
        receivedBytes: 77,
      });
      await waitFor(() => activeDownloads.size === 0);
      const progress = sent.filter((m) => m.method === "Browser.downloadProgress");
      assert.equal(progress.length, 1);
      assert.deepEqual(progress[0].params, {
        guid: "g-fail",
        totalBytes: 77,
        receivedBytes: 77,
        state: "completed",
        abFilename: "/Users/test/Downloads/fail.bin",
      });
    } finally {
      console.warn = originalWarn;
    }
  });

  it("keeps interrupted path finalizing as canceled after defer delay", () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const sent = captureSent();
      const stub = makeChromeStub([{ id: 21, url: "https://example.com/part.bin", filename: "" }]);
      registerDownloadListeners();

      beginDownload({
        guid: "g-int",
        url: "https://example.com/part.bin",
        suggestedFilename: "part.bin",
      });
      stub.listeners.created[0]({ id: 21, url: "https://example.com/part.bin", filename: "" });
      const rec = activeDownloads.get("g-int");
      sent.length = 0;

      stub.listeners.changed[0]({ id: 21, filename: { current: "/Users/test/Downloads/part.bin.crdownload" } });
      assert.equal(rec.filename, "/Users/test/Downloads/part.bin.crdownload");
      stub.listeners.changed[0]({ id: 21, state: { current: "interrupted" } });
      mock.timers.tick(249);
      assert.equal(activeDownloads.has("g-int"), true);
      mock.timers.tick(1);
      assert.equal(activeDownloads.has("g-int"), false);
      const progress = sent.filter((m) => m.method === "Browser.downloadProgress");
      assert.equal(progress.length, 1);
      assert.deepEqual(progress[0].params, {
        guid: "g-int",
        totalBytes: 0,
        receivedBytes: 0,
        state: "canceled",
      });
    } finally {
      mock.timers.reset();
    }
  });
});
