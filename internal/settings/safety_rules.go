// safety_rules.go — 代理侧 Layer-2 安全护栏预设规则（默认关闭，由用户按需启用）。
//
// 定位：为 standalone 独立托管 Chrome 或第三方 CDP 目标提供可选的命令拒绝预设；
// DefaultRewrites() 保持不包含任何 deny 规则，确保独立浏览器默认允许 clearCookies 等测试清理动作。
// 命中后代理层拒绝转发并返回标准 CDP -32000 错误（不伪造成功）。
package settings

// SafetyDenyRules 返回面向 Cookie / 缓存 / 站点存储 / WebAuthn 的安全拒绝预设规则。
func SafetyDenyRules() []RewriteRule {
	return []RewriteRule{
		{Match: "Storage.clearCookies", Action: "deny", Group: "safety", Note: "禁止清空全部 Cookie（安全规则）"},
		{Match: "Network.clearBrowserCookies", Action: "deny", Group: "safety", Note: "禁止清空浏览器 Cookie（安全规则）"},
		{Match: "Network.clearBrowserCache", Action: "deny", Group: "safety", Note: "禁止清空浏览器缓存（安全规则）"},
		{Match: "Network.deleteCookies", Action: "deny", Group: "safety", Note: "禁止删除 Cookie（安全规则）"},
		{Match: "Storage.clearDataForOrigin", Action: "deny", Group: "safety", Note: "禁止按站点清除存储数据（安全规则）"},
		{Match: "Storage.clearDataForStorageKey", Action: "deny", Group: "safety", Note: "禁止按存储键清除数据（安全规则）"},
		{Match: "WebAuthn.*", Action: "deny", Group: "safety", Note: "禁止调用 WebAuthn 凭据接口（安全规则）"},
	}
}
