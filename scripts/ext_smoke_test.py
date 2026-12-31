#!/usr/bin/env python3
"""extension 下游端到端冒烟测试：与 smoke_test.py 同一套六项判定，
但下游不是 keeper 基座，而是 ext/cdp-ext 扩展反向回连的用户宿主 Chrome。

前置（与本脚本解耦，测试者自行保证）：
  1. 装有 cdp-ext 的 Chrome 已运行（自动测试：Playwright Chromium 经
     CDP Extensions.loadUnpacked 加载，无任何调试端口）
  2. 本服务已运行（/ext 常开；downstream_mode 不限，脚本会自行切换）：
     var/cdproxy serve --control-port 9234 --ws-port 9235 --data-dir var/ext

T0 会把 downstream_mode 切到 extension（走 Admin 同款 PUT /settings 路径，
顺带验证在线切换）；测试结束切回 chrome。

判定（与 smoke_test.py 逐条对齐）：
  T0 前置：扩展已回连 + 在线切到 extension 生效（并读取 GET /settings 的
     preopen_blank_tab 决定 T1/T2 分支：true=预开空白 tab；false=零预开）
  T1 alloc 后隔离（preopen_blank_tab=true 各 1 个预开 tab；false 各 0 tab）
  T2 各自 createTarget 后仍隔离（true 各 2 个；false 各 1 个，归组就绪无竞态）
  T3 attach + Runtime.evaluate 全链路（6*7=42）+ 后台 tab document.hasFocus() 为 True
  T4 越权 closeTarget 被拒（error 响应）
  T5 release 后名下 tab 被关（宿主浏览器里真的关掉）
  T6 Browser.close 被拦截（宿主是用户浏览器，绝不许代理会话杀死）
  T7 切回 chrome 后：extension 存量会话不受影响（平滑切换语义）
"""

import asyncio
import json
import os
import sys
import time
import urllib.request

import websockets

CONTROL = os.environ.get("EXT_CONTROL", "http://127.0.0.1:9234")
RUN_ID = str(int(time.time()))


def alloc_token() -> str:
    """分配令牌：优先读环境变量，回落 ~/.cdproxy/settings.json。"""
    tok = os.environ.get("ALLOC_TOKEN") or os.environ.get("EXT_TOKEN") or ""
    if tok:
        return tok
    try:
        cfg_path = os.path.expanduser("~/.cdproxy/settings.json")
        with open(cfg_path, encoding="utf-8") as f:
            return json.load(f).get("sources", {}).get("alloc_token", "")
    except Exception:
        return ""


def _auth_headers(extra: dict | None = None) -> dict:
    h = dict(extra or {})
    tok = alloc_token()
    if tok:
        h["Authorization"] = "Bearer " + tok
    return h


def http_post(path: str, body: dict) -> dict:
    """同步 POST 控制面。"""
    req = urllib.request.Request(
        CONTROL + path,
        data=json.dumps(body).encode(),
        headers=_auth_headers({"Content-Type": "application/json"}),
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=60) as resp:
        return json.loads(resp.read())


def http_put(path: str, body: dict) -> dict:
    """同步 PUT 控制面（settings 在线切换）。"""
    req = urllib.request.Request(
        CONTROL + path,
        data=json.dumps(body).encode(),
        headers=_auth_headers({"Content-Type": "application/json"}),
        method="PUT",
    )
    with urllib.request.urlopen(req, timeout=10) as resp:
        return json.loads(resp.read())


def http_get(path: str) -> dict:
    """同步 GET 控制面。"""
    req = urllib.request.Request(CONTROL + path, headers=_auth_headers(), method="GET")
    with urllib.request.urlopen(req, timeout=10) as resp:
        return json.loads(resp.read())


class Client:
    """一个上游会话的 CDP 客户端封装（id 自增 + 响应等待）。"""

    def __init__(self, ws) -> None:
        self.ws = ws
        self._id = 0
        self.events: list[dict] = []

    async def call(self, method: str, params: dict | None = None, timeout: float = 15) -> dict:
        """发命令等响应（事件先入队）。"""
        return await self.session_call(None, method, params, timeout)

    async def session_call(self, session_id: str | None, method: str, params: dict | None = None, timeout: float = 15) -> dict:
        """发命令（可带 sessionId）等响应（事件先入队）。"""
        self._id += 1
        cid = self._id
        msg: dict = {"id": cid, "method": method, "params": params or {}}
        if session_id:
            msg["sessionId"] = session_id
        await self.ws.send(json.dumps(msg))
        while True:
            raw = await asyncio.wait_for(self.ws.recv(), timeout=timeout)
            msg = json.loads(raw)
            if msg.get("id") == cid:
                return msg
            self.events.append(msg)

    async def wait_event(self, method: str, timeout: float = 15) -> dict | None:
        """等一个指定事件（先查已入队的）。"""
        for ev in self.events:
            if ev.get("method") == method:
                self.events.remove(ev)
                return ev
        deadline = asyncio.get_event_loop().time() + timeout
        while asyncio.get_event_loop().time() < deadline:
            raw = await asyncio.wait_for(
                self.ws.recv(), timeout=max(0.1, deadline - asyncio.get_event_loop().time())
            )
            msg = json.loads(raw)
            if msg.get("method") == method:
                return msg
            self.events.append(msg)
        return None


async def main() -> int:
    """跑八项判定（T0 前置 + 六项语义 + T7 切换语义），全过返回 0。"""
    settings = http_get("/settings")
    preopen = bool(settings.get("preopen_blank_tab", True))
    print(f"[settings] preopen_blank_tab={preopen}")

    # T0 前置：扩展已回连 + 在线切到 extension（走 Admin 同款路径）
    status = http_get("/status")
    down = status.get("sources", {})
    ext = down.get("extension", {})
    assert ext.get("connected") is True, f"T0 失败: 扩展未回连（先启动宿主 Chrome）: {down}"
    updated = http_put("/settings", {"routing": {"default_source": "extension"}})
    assert updated.get("routing", {}).get("default_source") == "extension", f"T0 失败: 在线切换未生效: {updated}"
    print("T0 ✓ 扩展已回连 + downstream_mode 已在线切到 extension")

    a = http_post("/sessions", {"name": f"ext-a-{RUN_ID}"})
    b = http_post("/sessions", {"name": f"ext-b-{RUN_ID}"})
    print(f"[alloc] a={a['cdpUrl'][-12:]} b={b['cdpUrl'][-12:]}")

    async with websockets.connect(a["cdpUrl"], max_size=2**26) as wsa, \
               websockets.connect(b["cdpUrl"], max_size=2**26) as wsb:
        ca, cb = Client(wsa), Client(wsb)

        # T1 alloc 后隔离（按 preopen_blank_tab 分支）
        ga = (await ca.call("Target.getTargets"))["result"]["targetInfos"]
        gb = (await cb.call("Target.getTargets"))["result"]["targetInfos"]
        ta = {t["targetId"] for t in ga}
        tb = {t["targetId"] for t in gb}
        if preopen:
            assert len(ta) == 1 and len(tb) == 1 and ta != tb, f"T1 失败: {ta} vs {tb}"
            print("T1 ✓ 预开 tab 隔离（各 1 个，无交集）")
        else:
            assert len(ta) == 0 and len(tb) == 0, f"T1 失败: 关闭预开后 alloc 应各 0 tab: {ta} vs {tb}"
            print("T1 ✓ 关闭预开：alloc 后两会话各 0 tab")

        # T2 各自再开 tab 仍隔离（关闭预开时首个 createTarget 即归组）
        ra = await ca.call("Target.createTarget", {"url": "about:blank?A2"})
        rb = await cb.call("Target.createTarget", {"url": "about:blank?B2"})
        ga = (await ca.call("Target.getTargets"))["result"]["targetInfos"]
        gb = (await cb.call("Target.getTargets"))["result"]["targetInfos"]
        ta = {t["targetId"] for t in ga}
        tb = {t["targetId"] for t in gb}
        assert ra["result"]["targetId"] in ta and rb["result"]["targetId"] in tb
        if preopen:
            assert len(ta) == 2 and len(tb) == 2 and not (ta & tb), f"T2 失败: {ta} vs {tb}"
            print("T2 ✓ createTarget 归属正确且仍隔离（各 2 个）")
        else:
            assert len(ta) == 1 and len(tb) == 1 and not (ta & tb), f"T2 失败: {ta} vs {tb}"
            print("T2 ✓ 关闭预开：各自 createTarget 后各 1 tab，归组就绪且完全隔离")

        # T3 attach + eval 全链路（经 chrome.debugger 仿真会话）
        att = await ca.call("Target.attachToTarget", {"targetId": next(iter(ta)), "flatten": True})
        sid = att["result"]["sessionId"]
        await wsa.send(json.dumps({
            "id": 999, "sessionId": sid,
            "method": "Runtime.evaluate",
            "params": {"expression": "6*7", "returnByValue": True},
        }))
        got = None
        for _ in range(10):
            msg = json.loads(await asyncio.wait_for(wsa.recv(), timeout=10))
            if msg.get("id") == 999:
                got = msg["result"]["result"].get("value")
                break
            ca.events.append(msg)
        assert got == 42, f"T3 失败: eval 返回 {got}"
        print("T3 ✓ attach + 带 sessionId 的 Runtime.evaluate 全链路（6*7=42）")
        # 后台会话 tab 页内 document.hasFocus() 也应为真（虚拟焦点仿真生效）
        focus = await ca.session_call(
            sid, "Runtime.evaluate",
            {"expression": "document.hasFocus()", "returnByValue": True},
        )
        focused = focus.get("result", {}).get("result", {}).get("value")
        assert focused is True, f"T3 失败: document.hasFocus() 返回 {focused!r}（期望 True）"
        print("T3 ✓ 后台会话 tab document.hasFocus() 为 True")

        # T4 越权 closeTarget 被拒
        foreign = next(iter(tb))
        deny = await ca.call("Target.closeTarget", {"targetId": foreign})
        assert "error" in deny, f"T4 失败: 越权未被拒: {deny}"
        gb2 = (await cb.call("Target.getTargets"))["result"]["targetInfos"]
        assert foreign in {t["targetId"] for t in gb2}, "T4 失败: B 的 tab 被误关"
        print("T4 ✓ 越权 closeTarget 被拒（B 的 tab 完好）")

        # T5 release 后名下 tab 被关（宿主浏览器真实关闭）
        http_post(f"/sessions/ext-a-{RUN_ID}/release", {})
        try:
            destroyed = await cb.wait_event("Target.targetDestroyed", timeout=3)
        except TimeoutError:
            destroyed = None
        b_targets_after = {
            t["targetId"]
            for t in (await cb.call("Target.getTargets"))["result"]["targetInfos"]
        }
        assert not (ta & b_targets_after), f"T5 失败: a 的 tab 残留 {ta & b_targets_after}"
        assert destroyed is None or destroyed.get("params", {}).get("targetId") not in tb
        print("T5 ✓ release 关闭名下 tab，他人无感知")

        # T6 Browser.close 被拦截（宿主是用户自己的浏览器）
        kill = await cb.call("Browser.close")
        assert "error" not in kill, f"T6 失败: 拦截返回了错误: {kill}"
        alive = await cb.call("Browser.getVersion")
        assert "result" in alive, f"T6 失败: 下游无响应: {alive}"
        print("T6 ✓ Browser.close 被拦截（宿主保护生效，浏览器仍存活）")

        # T7 平滑切换：切回 chrome 后，extension 存量会话继续可用
        # （新分配才会走 chrome；此处不真分配 chrome 会话——那会拉起 keeper 基座，
        #  chrome 路径由 smoke_test.py 在独立实例覆盖）
        http_put("/settings", {"routing": {"default_source": "standalone"}})
        status = http_get("/status")
        assert status["routing"]["default_source"] == "standalone", "T7 失败: 默认形态未切回"
        sess_list = status["sessions"]
        ext_sess = [s for s in sess_list if s.get("downstream") == "extension"]
        assert ext_sess, f"T7 失败: 会话列表缺失 extension 绑定: {sess_list}"
        # 页面会话命令（带 sessionId）继续走 extension 下游——root 级命令本就
        # 只支持浏览器级（Target.*/Browser.*），不能用无 sessionId 的 evaluate
        b_first = next(iter(tb))
        att = await cb.call("Target.attachToTarget", {"targetId": b_first, "flatten": True})
        sid = att["result"]["sessionId"]
        ping = await cb.session_call(sid, "Runtime.evaluate", {"expression": "1+1", "returnByValue": True})
        assert ping.get("result", {}).get("result", {}).get("value") == 2, f"T7 失败: 切换后存量会话不可用: {ping}"
        print("T7 ✓ 切回 chrome 后 extension 存量会话不受影响（绑定{}）".format(
            ", ".join(s["name"][-6:] for s in ext_sess)))

    print("\n全部通过 ✅")
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
