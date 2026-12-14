package proxy

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/yangyaofei/cdproxy/internal/settings"
)

func mustParams(t *testing.T, s string) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal([]byte(s), &m); err != nil {
		t.Fatalf("params 解析: %v", err)
	}
	return m
}

func TestCreateTargetRewrite(t *testing.T) {
	params := mustParams(t, `{"url":"https://x.com"}`)
	out := applyUpstreamRules(settings.DefaultRewrites(), "Target.createTarget", params)
	if out.Stop {
		t.Fatalf("createTarget 不应停止转发")
	}
	if out.Action != "rewritten" {
		t.Fatalf("action=%s", out.Action)
	}
	if params["background"] != true {
		t.Fatalf("background 未注入: %v", params)
	}
}

func TestBringToFrontFaked(t *testing.T) {
	out := applyUpstreamRules(settings.DefaultRewrites(), "Page.bringToFront", map[string]any{})
	if !out.Stop || out.Action != "focus-guard" {
		t.Fatalf("bringToFront 应假成功: %+v", out)
	}
}

func TestSetWindowBoundsStripFocused(t *testing.T) {
	params := mustParams(t, `{"windowId": 3, "bounds": {"focused": true, "width": 100}}`)
	out := applyUpstreamRules(settings.DefaultRewrites(), "Browser.setWindowBounds", params)
	if out.Stop || out.Action != "rewritten" {
		t.Fatalf("setWindowBounds 应改写: %+v", out)
	}
	bounds, ok := params["bounds"].(map[string]any)
	if !ok {
		t.Fatalf("bounds 类型异常: %T", params["bounds"])
	}
	if _, has := bounds["focused"]; has {
		t.Fatalf("focused 未剥离: %v", bounds)
	}
	if bounds["width"] != float64(100) {
		t.Fatalf("其余字段应保留: %v", bounds)
	}
}

func TestBrowserCloseBaseGuard(t *testing.T) {
	out := applyUpstreamRules(settings.DefaultRewrites(), "Browser.close", map[string]any{})
	if !out.Stop || out.Action != "base-guard" {
		t.Fatalf("Browser.close 应基座保护: %+v", out)
	}
}

func TestPassthroughPreset(t *testing.T) {
	params := mustParams(t, `{"url":"https://x.com"}`)
	out := applyUpstreamRules(settings.PassthroughRewrites(), "Target.createTarget", params)
	if out.Stop || out.Action != "forwarded" {
		t.Fatalf("透传预设下 createTarget 应原样转发: %+v", out)
	}
	if _, has := params["background"]; has {
		t.Fatalf("透传预设不应注入 background")
	}
}

func TestWildcardMatch(t *testing.T) {
	rules := []settings.RewriteRule{{Match: "Network.*", Action: "fake"}}
	if out := applyUpstreamRules(rules, "Network.requestWillBeSent", map[string]any{}); !out.Stop {
		t.Fatalf("前缀通配未命中")
	}
	if out := applyUpstreamRules(rules, "Page.navigate", map[string]any{}); out.Stop {
		t.Fatalf("非前缀方法不应命中")
	}
}

func TestFocusEmulationPassthroughLogged(t *testing.T) {
	out := applyUpstreamRules(settings.DefaultRewrites(), "Emulation.setFocusEmulationEnabled", map[string]any{"enabled": true})
	if out.Stop || out.Action != "forwarded" || out.Delta == "" {
		t.Fatalf("焦点仿真应透传且带说明: %+v", out)
	}
}

func TestDenyRulesExactWildcardAndPassthrough(t *testing.T) {
	rules := settings.SafetyDenyRules()

	exact := applyUpstreamRules(rules, "Storage.clearCookies", map[string]any{})
	if !exact.Stop || !exact.Deny || exact.Action != "safety-guard" {
		t.Fatalf("Storage.clearCookies 应被 deny 拦截: %+v", exact)
	}
	if !strings.Contains(exact.ErrorMessage, "Blocked by cdproxy safety rule: Storage.clearCookies") {
		t.Fatalf("错误消息缺少方法名与前缀: %q", exact.ErrorMessage)
	}
	if !strings.HasPrefix(exact.Delta, "denied（") {
		t.Fatalf("delta 格式异常: %q", exact.Delta)
	}

	wild := applyUpstreamRules(rules, "WebAuthn.addVirtualAuthenticator", map[string]any{})
	if !wild.Stop || !wild.Deny || wild.Action != "safety-guard" {
		t.Fatalf("WebAuthn.* 通配应被 deny 拦截: %+v", wild)
	}
	if !strings.Contains(wild.ErrorMessage, "WebAuthn.addVirtualAuthenticator") {
		t.Fatalf("通配错误消息异常: %q", wild.ErrorMessage)
	}

	allowed := applyUpstreamRules(rules, "Storage.getCookies", map[string]any{})
	if allowed.Stop || allowed.Deny || allowed.Action != "forwarded" {
		t.Fatalf("未匹配命令应正常透传: %+v", allowed)
	}
}

func TestProxyUpstreamDenyReturnsCDPError(t *testing.T) {
	p, name, rx, cleanup := newTestProxyWithUpstream(t, dsStandalone)
	defer cleanup()

	// 标记下游在线，让命令进入可配置规则引擎而非 no-downstream 分支
	p.mu.Lock()
	p.chrome = &dsLink{kind: dsStandalone, ident: "mock-chrome"}
	p.mu.Unlock()

	combined := append(settings.DefaultRewrites(), settings.SafetyDenyRules()...)
	if _, err := p.store.Update(map[string]any{"rewrites": combined}); err != nil {
		t.Fatalf("更新安全规则失败: %v", err)
	}

	sess := p.st.FindByName(name)
	p.onUpstreamMessage(sess, []byte(`{"id":42,"method":"Storage.clearCookies","params":{}}`))

	reply := readEvent(t, rx)
	if reply["id"] != float64(42) {
		t.Fatalf("期望 id=42，实际 %v", reply["id"])
	}
	errObj, ok := reply["error"].(map[string]any)
	if !ok {
		t.Fatalf("期望返回 CDP error 对象，实际 %+v", reply)
	}
	if errObj["code"] != float64(-32000) {
		t.Fatalf("期望 CDP 错误码 -32000，实际 %v", errObj["code"])
	}
	msg, _ := errObj["message"].(string)
	if !strings.Contains(msg, "Blocked by cdproxy safety rule: Storage.clearCookies") {
		t.Fatalf("CDP 错误消息异常: %q", msg)
	}
	entries := p.ilog.Ring(name, 10)
	if len(entries) == 0 || entries[len(entries)-1].Action != "safety-guard" {
		t.Fatalf("交互日志应记录 safety-guard，实际 %+v", entries)
	}

	// fake 规则不受影响，仍返回空 result
	p.onUpstreamMessage(sess, []byte(`{"id":43,"method":"Page.bringToFront","params":{}}`))
	fakeReply := readEvent(t, rx)
	if fakeReply["id"] != float64(43) || fakeReply["error"] != nil || fakeReply["result"] == nil {
		t.Fatalf("fake 规则应继续返回空 result: %+v", fakeReply)
	}
}
