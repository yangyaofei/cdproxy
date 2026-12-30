// Settings 深拷贝辅助：Store.Get 返回前复制所有切片与映射（含 RewriteRule.Set
// 的嵌套值），保证调用方修改快照不会污染 Store 内部状态或造成数据竞争。
package settings

// cloneSettings 返回 Settings 的深拷贝。
func cloneSettings(in Settings) Settings {
	out := in
	if in.Rewrites != nil {
		out.Rewrites = make([]RewriteRule, len(in.Rewrites))
		copy(out.Rewrites, in.Rewrites)
		for i := range out.Rewrites {
			if in.Rewrites[i].Set != nil {
				out.Rewrites[i].Set = cloneAnyMap(in.Rewrites[i].Set)
			}
			if in.Rewrites[i].Remove != nil {
				out.Rewrites[i].Remove = append([]string{}, in.Rewrites[i].Remove...)
			}
		}
	}
	if in.Endpoints != nil {
		out.Endpoints = make([]Endpoint, len(in.Endpoints))
		copy(out.Endpoints, in.Endpoints)
	}
	if in.Routing.Rules != nil {
		out.Routing.Rules = make([]SourceRoute, len(in.Routing.Rules))
		copy(out.Routing.Rules, in.Routing.Rules)
	}
	// Sources 目前全部为标量字段（字符串/布尔），无引用类型需要复制。
	return out
}

// cloneAnyMap 深拷贝 map[string]any（递归复制嵌套 map/slice 值）。
func cloneAnyMap(m map[string]any) map[string]any {
	out := make(map[string]any, len(m))
	for k, v := range m {
		out[k] = cloneAnyValue(v)
	}
	return out
}

// cloneAnyValue 复制 any 中的引用类型值；标量原样返回。
func cloneAnyValue(v any) any {
	switch x := v.(type) {
	case map[string]any:
		return cloneAnyMap(x)
	case []any:
		out := make([]any, len(x))
		for i, item := range x {
			out[i] = cloneAnyValue(item)
		}
		return out
	case []string:
		return append([]string{}, x...)
	default:
		return v
	}
}
