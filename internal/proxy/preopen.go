// 会话预开空白 tab（AllocSession 使用）。
//
// extension 源受 settings.preopen_blank_tab 控制：开启时同步预开 about:blank 并夹带
// abSession 让扩展归组；关闭时跳过预开，由客户端首个 Target.createTarget 夹带 abSession
// 归组（避免多连接时在宿主浏览器堆出空白 tab）。standalone 源保持预开不变。
package proxy

import (
	"time"

	"github.com/yangyaofei/cdproxy/internal/settings"
	"github.com/yangyaofei/cdproxy/internal/state"
)

// preopenSessionTab 为全新（或改绑）会话预开后台空白 tab；失败仅记日志，会话仍可用。
func (p *Proxy) preopenSessionTab(sess *state.Session, name, mode string, cfg settings.Settings) {
	if mode == dsExtension {
		if !cfg.PreopenBlankTab {
			return
		}
		// 扩展的 createTarget 应答要等归组完成（首个组创建数十毫秒），
		// fire-and-forget 会让客户端紧随的 getTargets 跑在归属记录之前
		// （T1 竞态实测复现）。同步等应答：alloc 返回时 tab 已归属。
		params := map[string]any{"url": "about:blank", "background": true, "abSession": name}
		if err := p.dsCommandSync(sess, "Target.createTarget", params, "create", 3*time.Second); err != nil {
			p.log.Error("预开 tab 失败（会话仍可用，首个命令会开新 tab）", "session", name, "err", err)
		}
		return
	}
	params := map[string]any{"url": "about:blank", "background": true}
	if err := p.dsCommand(sess, 0, false, "Target.createTarget", params, "create"); err != nil {
		p.log.Error("预开 tab 失败（会话仍可用，首个命令会开新 tab）", "session", name, "err", err)
	}
}
