package settings

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func newStore(t *testing.T) (*Store, string) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "settings.json")
	return NewStore(path), path
}

func TestMissingFileReturnsDefaults(t *testing.T) {
	s := NewStore(filepath.Join(t.TempDir(), "none.json"))
	got := s.Get()
	want := Defaults()
	if got.DisconnectReapSeconds != want.DisconnectReapSeconds || got.AllocReapSeconds != want.AllocReapSeconds ||
		len(got.Rewrites) != len(want.Rewrites) {
		t.Fatalf("期望默认值，实际 %+v", got)
	}
}

func TestCorruptFileReturnsDefaults(t *testing.T) {
	path := filepath.Join(t.TempDir(), "settings.json")
	if err := os.WriteFile(path, []byte("{not json"), 0o644); err != nil {
		t.Fatal(err)
	}
	s := NewStore(path)
	if got := s.Get().DisconnectReapSeconds; got != 60.0 {
		t.Fatalf("期望 60，实际 %v", got)
	}
}

func TestKnownFieldsLoaded(t *testing.T) {
	path := filepath.Join(t.TempDir(), "settings.json")
	raw, _ := json.Marshal(map[string]any{"disconnect_reap_seconds": 30, "unknown": 1})
	if err := os.WriteFile(path, raw, 0o644); err != nil {
		t.Fatal(err)
	}
	s := NewStore(path)
	if s.Get().DisconnectReapSeconds != 30.0 {
		t.Fatalf("期望 30，实际 %v", s.Get().DisconnectReapSeconds)
	}
	if s.Get().AllocReapSeconds != 300.0 {
		t.Fatalf("未提及应保持默认 300，实际 %v", s.Get().AllocReapSeconds)
	}
}

func TestRewritesLoaded(t *testing.T) {
	path := filepath.Join(t.TempDir(), "settings.json")
	raw := `{"rewrites":[{"match":"Page.bringToFront","action":"fake","group":"focus","note":"x"},
	                     {"match":"Network.*","action":"rewrite","set":{"block":true}}]}`
	if err := os.WriteFile(path, []byte(raw), 0o644); err != nil {
		t.Fatal(err)
	}
	rules := NewStore(path).Get().Rewrites
	if len(rules) != 2 || rules[0].Match != "Page.bringToFront" || rules[1].Set["block"] != true {
		t.Fatalf("rewrites 加载异常: %+v", rules)
	}
}

func TestRewritesInvalidFallsBackToDefaults(t *testing.T) {
	path := filepath.Join(t.TempDir(), "settings.json")
	if err := os.WriteFile(path, []byte(`{"rewrites":[{"match":"X","action":"nuke"}]}`), 0o644); err != nil {
		t.Fatal(err)
	}
	rules := NewStore(path).Get().Rewrites
	if len(rules) != len(DefaultRewrites()) {
		t.Fatalf("非法规则应回落默认集: %d", len(rules))
	}
}

func TestDownstreamModeAndExtToken(t *testing.T) {
	path := filepath.Join(t.TempDir(), "settings.json")
	if err := os.WriteFile(path, []byte(`{"downstream_mode":"extension","ext_token":"tok-1"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	s := NewStore(path)
	// 旧键迁移：downstream_mode=extension → routing.default_source=extension
	if s.Get().Routing.DefaultSource != SourceExtension || s.Get().Sources.ExtensionToken != "tok-1" {
		t.Fatalf("旧键迁移异常: default=%s token=%s", s.Get().Routing.DefaultSource, s.Get().Sources.ExtensionToken)
	}
	// 非法枚举忽略（旧键通道）；空 token 忽略
	updated, err := s.Update(map[string]any{"downstream_mode": "bogus", "ext_token": "   "})
	if err != nil {
		t.Fatal(err)
	}
	if updated.Routing.DefaultSource != SourceExtension || updated.Sources.ExtensionToken != "tok-1" {
		t.Fatalf("非法值应被忽略保持原值: default=%s token=%s", updated.Routing.DefaultSource, updated.Sources.ExtensionToken)
	}
	updated, err = s.Update(map[string]any{"downstream_mode": "chrome", "ext_token": "tok-2"})
	if err != nil {
		t.Fatal(err)
	}
	if updated.Routing.DefaultSource != SourceStandalone || updated.Sources.ExtensionToken != "tok-2" {
		t.Fatalf("合法更新未生效: default=%s token=%s", updated.Routing.DefaultSource, updated.Sources.ExtensionToken)
	}
	// 新结构整对象更新：sources + routing（含前缀规则表）
	updated, err = s.Update(map[string]any{
		"sources": map[string]any{"standalone_enabled": true, "extension_enabled": false, "token": "tok-3"},
		"routing": map[string]any{"default_source": "extension",
			"rules": []any{map[string]any{"prefix": "sa-", "source": "standalone"}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if updated.Sources.ExtensionEnabled || updated.Sources.ExtensionToken != "tok-3" {
		t.Fatalf("sources 更新异常: %+v", updated.Sources)
	}
	if updated.Routing.DefaultSource != SourceExtension || len(updated.Routing.Rules) != 1 ||
		updated.Routing.Rules[0].Prefix != "sa-" {
		t.Fatalf("routing 更新异常: %+v", updated.Routing)
	}
	// 子对象合并语义：只传 default_source 不清空 rules；只传 token 不动开关
	updated, err = s.Update(map[string]any{"routing": map[string]any{"default_source": "standalone"}})
	if err != nil {
		t.Fatal(err)
	}
	if len(updated.Routing.Rules) != 1 || updated.Routing.Rules[0].Prefix != "sa-" {
		t.Fatalf("routing 部分更新不应清空 rules: %+v", updated.Routing)
	}
	updated, err = s.Update(map[string]any{"sources": map[string]any{"token": "tok-4"}})
	if err != nil {
		t.Fatal(err)
	}
	if !updated.Sources.StandaloneEnabled || updated.Sources.ExtensionEnabled || updated.Sources.ExtensionToken != "tok-4" {
		t.Fatalf("sources 部分更新不应动开关: %+v", updated.Sources)
	}
	// 两源同时禁用被拒
	if _, err := s.Update(map[string]any{"sources": map[string]any{"standalone_enabled": false, "extension_enabled": false}}); err == nil {
		t.Fatal("两源同时禁用应报错")
	}
	// 默认值：令牌自动生成（强随机、非 dev），内置两条接入点
	fresh := NewStore(filepath.Join(t.TempDir(), "none.json"))
	if fresh.Get().Routing.DefaultSource != SourceStandalone {
		t.Fatalf("默认应为 standalone: %+v", fresh.Get().Routing)
	}
	if len(fresh.Get().Routing.Rules) != 1 || fresh.Get().Routing.Rules[0].Prefix != "ext-" {
		t.Fatalf("默认路由规则应含 ext- 前缀: %+v", fresh.Get().Routing)
	}
	ft := fresh.Get().Sources.ExtensionToken
	fa := fresh.Get().Sources.AllocToken
	if len(ft) < 16 || ft == "dev" || len(fa) < 16 {
		t.Fatalf("首启应生成强随机令牌: ext=%q alloc=%q", ft, fa)
	}
	eps := fresh.Get().Endpoints
	if len(eps) != 3 || eps[0].Path != "default" || eps[0].Source != "" || eps[1].Path != "standalone" || eps[2].Path != "extension" {
		t.Fatalf("首启应生成内置三条接入点（default/standalone/extension）: %+v", eps)
	}
	for _, ep := range eps {
		if len(ep.Token) < 16 {
			t.Fatalf("接入点令牌应自动生成: %+v", ep)
		}
		if ep.EffectiveSession() != "" {
			t.Fatalf("内置入口默认应为动态会话（EffectiveSession 为空）: %+v", ep)
		}
	}
	// 弱默认 dev 在加载时被废除换新（旧文件迁移路径）
	devPath := filepath.Join(t.TempDir(), "dev.json")
	if err := os.WriteFile(devPath, []byte(`{"sources":{"token":"dev","alloc_token":"dev"}}`), 0o644); err != nil {
		t.Fatal(err)
	}
	ds := NewStore(devPath)
	if ds.Get().Sources.ExtensionToken == "dev" || ds.Get().Sources.AllocToken == "dev" {
		t.Fatalf("dev 默认令牌应被自动废除: %+v", ds.Get().Sources)
	}
	// alloc_token 持久化跨重载不变 + 文件权限收紧 0600
	savedAlloc := ds.Get().Sources.AllocToken
	ds2 := NewStore(devPath)
	if ds2.Get().Sources.AllocToken != savedAlloc {
		t.Fatalf("alloc_token 重载后不应改变: %q vs %q", ds2.Get().Sources.AllocToken, savedAlloc)
	}
	if fi, err := os.Stat(devPath); err == nil && fi.Mode().Perm() != 0o600 {
		t.Fatalf("settings.json 权限应收紧为 0600，实际 %o", fi.Mode().Perm())
	}
	// 旧配置迁移：仅有 standalone + extension 时自动前置补齐 default 且保留原令牌不动
	legacyPath := filepath.Join(t.TempDir(), "legacy.json")
	if err := os.WriteFile(legacyPath, []byte(`{"endpoints":[{"path":"standalone","source":"standalone","token":"sa-tok-1234567890abcdef"},{"path":"extension","source":"extension","token":"ext-tok-1234567890abcdef"}]}`), 0o644); err != nil {
		t.Fatal(err)
	}
	ls := NewStore(legacyPath)
	leps := ls.Get().Endpoints
	if len(leps) != 3 || leps[0].Path != "default" || leps[0].Source != "" ||
		leps[1].Token != "sa-tok-1234567890abcdef" || leps[2].Token != "ext-tok-1234567890abcdef" {
		t.Fatalf("旧配置迁移应前置补齐 default 且保留原令牌: %+v", leps)
	}
}

func TestEndpointsUpdate(t *testing.T) {
	store, _ := newStore(t)
	base := store.Get()
	tokDef := base.Endpoints[0].Token
	tokSA := base.Endpoints[1].Token
	// 整表更新：保留内置三条 + 新增自定义固定会话端点（支持 source="" 跟随默认）；token 不随 PUT 变
	updated, err := store.Update(map[string]any{"endpoints": []any{
		map[string]any{"path": "default", "source": ""},
		map[string]any{"path": "standalone", "source": "standalone", "session": "base-work"},
		map[string]any{"path": "extension", "source": "extension"},
		map[string]any{"path": "work", "source": "extension", "session": "research"},
		map[string]any{"path": "auto-group", "source": ""},
	}})
	if err != nil {
		t.Fatal(err)
	}
	if len(updated.Endpoints) != 5 {
		t.Fatalf("应有五条接入点: %+v", updated.Endpoints)
	}
	if updated.Endpoints[0].Token != tokDef || updated.Endpoints[1].Token != tokSA {
		t.Fatalf("PUT 不应更换现有接入点令牌: %+v", updated.Endpoints)
	}
	if updated.Endpoints[1].Session != "base-work" || updated.Endpoints[3].Session != "research" || updated.Endpoints[4].EffectiveSession() != "auto-group" {
		t.Fatalf("session 名未生效: %+v", updated.Endpoints)
	}
	if len(updated.Endpoints[3].Token) < 16 {
		t.Fatalf("新接入点应自动生成令牌: %+v", updated.Endpoints[3])
	}
	// 非法：保留字 / 重复 / 非法 source / 内置源篡改 / 保留 session 名
	if _, err := store.Update(map[string]any{"endpoints": []any{map[string]any{"path": "cdp", "source": "standalone"}}}); err == nil {
		t.Fatal("保留字 path 应被拒绝")
	}
	if _, err := store.Update(map[string]any{"endpoints": []any{map[string]any{"path": "session", "source": "standalone"}}}); err == nil {
		t.Fatal("保留字 session path 应被拒绝")
	}
	if _, err := store.Update(map[string]any{"endpoints": []any{
		map[string]any{"path": "a1", "source": "standalone"},
		map[string]any{"path": "a1", "source": "extension"},
	}}); err == nil {
		t.Fatal("重复 path 应被拒绝")
	}
	if _, err := store.Update(map[string]any{"endpoints": []any{map[string]any{"path": "ok", "source": "bogus"}}}); err == nil {
		t.Fatal("非法 source 应被拒绝")
	}
	if _, err := store.Update(map[string]any{"endpoints": []any{map[string]any{"path": "default", "source": "extension"}}}); err == nil {
		t.Fatal("default 入口强制改 source 应被拒绝")
	}
	if _, err := store.Update(map[string]any{"endpoints": []any{map[string]any{"path": "work", "source": "extension", "session": "extension"}}}); err == nil {
		t.Fatal("保留字 session 名应被拒绝")
	}
	// 重置令牌：新值生效；reset 是写时复制——旧快照（updated）不受影响
	oldTok := updated.Endpoints[3].Token
	after, err := store.ResetEndpointToken("work")
	if err != nil || after.Endpoints[3].Token == oldTok {
		t.Fatalf("重置应换新令牌: err=%v old=%s new=%s", err, oldTok, after.Endpoints[3].Token)
	}
	if updated.Endpoints[3].Token != oldTok {
		t.Fatalf("reset 不应改动旧快照（写时复制）: %s", updated.Endpoints[3].Token)
	}
	if _, err := store.ResetEndpointToken("nope"); err == nil {
		t.Fatal("重置不存在的接入点应报错")
	}
}

func TestUpdatePersistsAndApplies(t *testing.T) {
	store, path := newStore(t)
	updated, err := store.Update(map[string]any{"alloc_reap_seconds": 120.0})
	if err != nil {
		t.Fatal(err)
	}
	if updated.AllocReapSeconds != 120.0 {
		t.Fatalf("期望 120，实际 %v", updated.AllocReapSeconds)
	}
	if re := NewStore(path).Get().AllocReapSeconds; re != 120.0 {
		t.Fatalf("重载应持久化为 120，实际 %v", re)
	}
}

func TestUpdateClampsToMinimum(t *testing.T) {
	store, _ := newStore(t)
	if got := store.mustUpdate(t, "disconnect_reap_seconds", 0.0); got != 5.0 {
		t.Fatalf("期望钳制到 5，实际 %v", got)
	}
}

func TestUpdateRejectsUnknownButIgnoresNonNumeric(t *testing.T) {
	store, _ := newStore(t)
	// 未知键：必须报错（静默吞掉会让调用方误以为已生效）
	if _, err := store.Update(map[string]any{"hack": 1}); err == nil {
		t.Fatal("未知键必须报错")
	}
	// 已知键的非数值：类型不匹配忽略，不报错不改动
	updated, err := store.Update(map[string]any{"alloc_reap_seconds": "fast"})
	if err != nil {
		t.Fatal(err)
	}
	base := Defaults()
	if updated.AllocReapSeconds != base.AllocReapSeconds {
		t.Fatalf("非数值应被忽略，实际 %+v", updated)
	}
}

func TestUpdateRewrites(t *testing.T) {
	store, path := newStore(t)
	rules := []map[string]any{{"match": "Page.bringToFront", "action": "fake"}}
	if _, err := store.Update(map[string]any{"rewrites": rules}); err != nil {
		t.Fatal(err)
	}
	if got := NewStore(path).Get().Rewrites; len(got) != 1 || got[0].Match != "Page.bringToFront" {
		t.Fatalf("rewrites 应持久化: %+v", got)
	}
	// 非法 action → 422 语义（返回错误，不改当前值）
	if _, err := store.Update(map[string]any{"rewrites": []map[string]any{{"match": "X", "action": "nuke"}}}); err == nil {
		t.Fatal("非法 action 应报错")
	}
	if got := store.Get().Rewrites; len(got) != 1 {
		t.Fatalf("失败更新不应改动当前值: %d", len(got))
	}
}

func TestUpdateRejectsNilPatch(t *testing.T) {
	store, _ := newStore(t)
	if _, err := store.Update(nil); err == nil {
		t.Fatal("nil patch 应报错")
	}
}

func (s *Store) mustUpdate(t *testing.T, key string, value any) any {
	t.Helper()
	updated, err := s.Update(map[string]any{key: value})
	if err != nil {
		t.Fatal(err)
	}
	switch key {
	case "disconnect_reap_seconds":
		return updated.DisconnectReapSeconds
	case "alloc_reap_seconds":
		return updated.AllocReapSeconds
	}
	return nil
}

func TestUpdateRejectsUnknownKeys(t *testing.T) {
	s := NewStore(t.TempDir() + "/settings.json")
	if _, err := s.Update(map[string]any{"focus_mode": "steal"}); err == nil {
		t.Fatal("未知键必须报错（静默吞掉会让调用方误以为已生效）")
	}
	if _, err := s.Update(map[string]any{"popup_policy": "close"}); err == nil {
		t.Fatal("popup_policy 已移除（事件向永不回写），作为未知键必须报错")
	}
}

func TestKeeperIdleShutdownClampAndDisable(t *testing.T) {
	s := NewStore(t.TempDir() + "/settings.json")
	up, err := s.Update(map[string]any{"keeper_idle_shutdown_seconds": 5.0})
	if err != nil {
		t.Fatal(err)
	}
	if up.KeeperIdleShutdownSeconds != 60 {
		t.Fatalf("启用时下限 60，实际 %v", up.KeeperIdleShutdownSeconds)
	}
	up, err = s.Update(map[string]any{"keeper_idle_shutdown_seconds": 0.0})
	if err != nil || up.KeeperIdleShutdownSeconds != 0 {
		t.Fatalf("0 应原样通过（禁用），实际 %v err=%v", up.KeeperIdleShutdownSeconds, err)
	}
}

func TestAdminWebEnabledToggle(t *testing.T) {
	st := NewStore(filepath.Join(t.TempDir(), "settings.json"))
	// 默认关（零值即关）
	if st.Get().AdminWebEnabled {
		t.Fatal("admin_web_enabled 默认应为关")
	}
	// Update 开
	if _, err := st.Update(map[string]any{"admin_web_enabled": true}); err != nil {
		t.Fatalf("开启失败: %v", err)
	}
	if !st.Get().AdminWebEnabled {
		t.Fatal("Update 后应为开")
	}
	// Update 关（回写磁盘的值再加载仍一致）
	if _, err := st.Update(map[string]any{"admin_web_enabled": false}); err != nil {
		t.Fatalf("关闭失败: %v", err)
	}
	if st.Get().AdminWebEnabled {
		t.Fatal("Update 后应为关")
	}
}

func TestPreopenBlankTabMissingKeyDefaultsTrue(t *testing.T) {
	path := filepath.Join(t.TempDir(), "settings.json")
	if err := os.WriteFile(path, []byte(`{"disconnect_reap_seconds":30}`), 0o644); err != nil {
		t.Fatal(err)
	}
	st := NewStore(path)
	if !st.Get().PreopenBlankTab {
		t.Fatal("旧版 settings.json 缺 preopen_blank_tab 键时应加载默认 true")
	}
}
func TestPreopenBlankTabDefaultAndUpdate(t *testing.T) {
	st, path := newStore(t)
	if !st.Get().PreopenBlankTab {
		t.Fatal("preopen_blank_tab 默认应为开（保持现状）")
	}
	up, err := st.Update(map[string]any{"preopen_blank_tab": false})
	if err != nil {
		t.Fatalf("关闭 preopen_blank_tab 失败: %v", err)
	}
	if up.PreopenBlankTab {
		t.Fatal("Update 后 preopen_blank_tab 应为关")
	}
	if NewStore(path).Get().PreopenBlankTab {
		t.Fatal("preopen_blank_tab=false 应持久化并在重载后保持")
	}
	up, err = st.Update(map[string]any{"preopen_blank_tab": true})
	if err != nil || !up.PreopenBlankTab {
		t.Fatalf("重新开启 preopen_blank_tab 失败: up=%+v err=%v", up, err)
	}
	// 非布尔值忽略且不报错（沿用其他布尔开关的宽松校验语义）
	up, err = st.Update(map[string]any{"preopen_blank_tab": "no"})
	if err != nil || !up.PreopenBlankTab {
		t.Fatalf("非布尔值应被忽略: up=%+v err=%v", up, err)
	}
}

func TestGroupPrefixDefaultAndUpdate(t *testing.T) {
	path := filepath.Join(t.TempDir(), "settings.json")
	st := NewStore(path)
	if got := st.Get().Sources.GroupPrefix; got != DefaultGroupPrefix {
		t.Fatalf("默认 group_prefix 应为 %q，实际 %q", DefaultGroupPrefix, got)
	}
	if got := FormatGroupPrefix(st.Get().Sources.GroupPrefix); got != "cdproxy: " {
		t.Fatalf("FormatGroupPrefix = %q, want %q", got, "cdproxy: ")
	}
	up, err := st.Update(map[string]any{"sources": map[string]any{"group_prefix": "  myai:  "}})
	if err != nil {
		t.Fatalf("合法更新失败: %v", err)
	}
	if up.Sources.GroupPrefix != "myai:" {
		t.Fatalf("group_prefix 应规范化为 myai:，实际 %q", up.Sources.GroupPrefix)
	}
	// 重载持久化值保持一致
	reloaded := NewStore(path)
	if reloaded.Get().Sources.GroupPrefix != "myai:" {
		t.Fatalf("重载后 group_prefix = %q, want myai:", reloaded.Get().Sources.GroupPrefix)
	}
	// 传空字符串回落默认值
	up, err = st.Update(map[string]any{"sources": map[string]any{"group_prefix": ""}})
	if err != nil || up.Sources.GroupPrefix != DefaultGroupPrefix {
		t.Fatalf("空值应回落默认 %q，实际 %q err=%v", DefaultGroupPrefix, up.Sources.GroupPrefix, err)
	}
	// 超长拒绝
	if _, err := st.Update(map[string]any{"sources": map[string]any{"group_prefix": "123456789012345678901234567890123"}}); err == nil {
		t.Fatal("超过 32 字符应报错")
	}
}

func TestRewriteDenyValidationAndSafetyPreset(t *testing.T) {
	// DefaultRewrites 默认不得包含任何 deny 规则（standalone / 第三方默认不拦截 clearCookies）
	for _, r := range DefaultRewrites() {
		if r.Action == "deny" {
			t.Fatalf("DefaultRewrites 不应包含 deny 规则: %+v", r)
		}
	}

	// SafetyDenyRules 必须全部通过校验，包含 7 条安全拒绝规则
	safety := SafetyDenyRules()
	if len(safety) != 7 {
		t.Fatalf("期望 7 条安全规则，实际 %d", len(safety))
	}
	if err := validRewrites(safety); err != nil {
		t.Fatalf("SafetyDenyRules 校验失败: %v", err)
	}
	for _, r := range safety {
		if r.Action != "deny" || r.Group != "safety" {
			t.Fatalf("安全预设字段异常: %+v", r)
		}
	}

	// 非法 action 仍被拒绝
	if err := validRewrites([]RewriteRule{{Match: "Storage.clearCookies", Action: "drop"}}); err == nil {
		t.Fatal("非法 action 应被 validRewrites 拒绝")
	}

	// Store.Update 与磁盘重载保留 deny 规则
	st, path := newStore(t)
	combined := append(DefaultRewrites(), safety...)
	updated, err := st.Update(map[string]any{"rewrites": combined})
	if err != nil {
		t.Fatalf("写入含 deny 的 rewrites 失败: %v", err)
	}
	if len(updated.Rewrites) != len(combined) {
		t.Fatalf("期望 %d 条规则，实际 %d", len(combined), len(updated.Rewrites))
	}
	reloaded := NewStore(path).Get().Rewrites
	if len(reloaded) != len(combined) || reloaded[len(reloaded)-1].Action != "deny" {
		t.Fatalf("重载后 deny 规则丢失: %+v", reloaded)
	}
}
