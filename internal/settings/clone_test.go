package settings

import "testing"

func TestGetReturnsDeepCopy(t *testing.T) {
	st, _ := newStore(t)
	// 先写入含嵌套 Set 的规则，验证递归复制
	if _, err := st.Update(map[string]any{"rewrites": []map[string]any{
		{"match": "X", "action": "rewrite", "set": map[string]any{"nested": map[string]any{"k": true}}, "remove": []any{"a.b"}},
	}}); err != nil {
		t.Fatal(err)
	}
	got := st.Get()
	got.Rewrites[0].Set["injected"] = true
	nestedSet, ok := got.Rewrites[0].Set["nested"].(map[string]any)
	if !ok {
		t.Fatalf("嵌套 Set 值类型异常: %T", got.Rewrites[0].Set["nested"])
	}
	nestedSet["k"] = false
	got.Rewrites[0].Remove[0] = "tampered"
	got.Rewrites[0].Match = "tampered"
	got.Endpoints[0].Source = "tampered"
	got.Endpoints[0].Token = "tampered"
	got.Routing.Rules[0].Prefix = "tampered"
	got.Sources.ExtensionToken = "tampered"

	again := st.Get()
	if _, ok := again.Rewrites[0].Set["injected"]; ok {
		t.Fatal("修改 Get 返回值的 Rewrites[0].Set 不应污染内部状态")
	}
	nested, _ := again.Rewrites[0].Set["nested"].(map[string]any)
	if nested["k"] != true {
		t.Fatalf("嵌套 Set 值应被深拷贝，实际 %v", again.Rewrites[0].Set["nested"])
	}
	if again.Rewrites[0].Remove[0] != "a.b" || again.Rewrites[0].Match != "X" {
		t.Fatalf("修改 Get 返回值的 Rewrites 应不影响内部状态: %+v", again.Rewrites[0])
	}
	if again.Endpoints[0].Source == "tampered" || again.Endpoints[0].Token == "tampered" {
		t.Fatalf("修改 Get 返回值的 Endpoints[0] 不应污染内部状态: %+v", again.Endpoints[0])
	}
	if again.Routing.Rules[0].Prefix == "tampered" {
		t.Fatalf("修改 Get 返回值的 Routing.Rules 不应污染内部状态: %+v", again.Routing.Rules)
	}
	if again.Sources.ExtensionToken == "tampered" {
		t.Fatal("修改 Get 返回值的 Sources 不应污染内部状态")
	}
}

func TestStoreMutationReturnsDeepCopy(t *testing.T) {
	st, _ := newStore(t)
	up, err := st.Update(map[string]any{"rewrites": []map[string]any{
		{"match": "X", "action": "rewrite", "set": map[string]any{"k": true}},
	}})
	if err != nil {
		t.Fatal(err)
	}
	mutate := func(s Settings) {
		s.Rewrites[0].Set["k"] = false
		s.Rewrites[0].Remove = append(s.Rewrites[0].Remove, "x")
		s.Endpoints[0].Source = "tampered"
		s.Routing.Rules[0].Prefix = "tampered"
	}
	assertClean := func(label string) {
		got := st.Get()
		if got.Rewrites[0].Set["k"] != true || len(got.Rewrites[0].Remove) != 0 {
			t.Fatalf("%s 返回的 Rewrites 不应污染内部状态: %+v", label, got.Rewrites[0])
		}
		if got.Endpoints[0].Source == "tampered" {
			t.Fatalf("%s 返回的 Endpoints 不应污染内部状态: %+v", label, got.Endpoints[0])
		}
		if got.Routing.Rules[0].Prefix == "tampered" {
			t.Fatalf("%s 返回的 Routing.Rules 不应污染内部状态: %+v", label, got.Routing.Rules)
		}
	}
	mutate(up)
	assertClean("Update")
	re := st.ResetExtensionToken()
	mutate(re)
	assertClean("ResetExtensionToken")
	ra := st.ResetAllocToken()
	mutate(ra)
	assertClean("ResetAllocToken")
	rep, err := st.ResetEndpointToken("default")
	if err != nil {
		t.Fatal(err)
	}
	mutate(rep)
	assertClean("ResetEndpointToken")
}
