// 布尔开关类设置（ports_enabled / admin_web_enabled / preopen_blank_tab）的
// 载入与 patch 辅助：集中处理原始 JSON 读取与类型不匹配时静默忽略的既有语义。
package settings

// applyBoolSettings 将 settings.json 原始对象中的布尔开关载入设置（缺省或非布尔保持默认）。
func applyBoolSettings(raw map[string]any, out *Settings) {
	if v, ok := raw["admin_web_enabled"].(bool); ok {
		out.AdminWebEnabled = v
	}
	if v, ok := raw["preopen_blank_tab"].(bool); ok {
		out.PreopenBlankTab = v
	}
	if v, ok := raw["ports_enabled"].(bool); ok {
		out.PortsEnabled = v
	}
}

// applyBoolPatch 应用布尔类设置的 patch；key 属于布尔开关时返回 true（值非布尔则忽略不改）。
func applyBoolPatch(key string, value any, out *Settings) bool {
	b, isBool := value.(bool)
	switch key {
	case "ports_enabled":
		if isBool {
			out.PortsEnabled = b
		}
		return true
	case "admin_web_enabled":
		if isBool {
			out.AdminWebEnabled = b
		}
		return true
	case "preopen_blank_tab":
		if isBool {
			out.PreopenBlankTab = b
		}
		return true
	}
	return false
}
