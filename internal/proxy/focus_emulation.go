// 后台会话虚拟焦点仿真。
//
// focus 规则把 Page.bringToFront / Target.activateTarget 假成功（不抢用户焦点），
// 会话 tab 留在后台时浏览器会降级渲染与定时器，页内 document.hasFocus() 也为 false。
// 代理在拿到 page 级下游 sessionId 的四个时机向其发送
// Emulation.setFocusEmulationEnabled {enabled: true} 补偿：页面在后台也认为自身有焦点。
//
// 该命令使用裸 id（NextBareID，不登记 pending）：响应到达时 TakePending 未命中即丢弃，
// 不会回传上游，也不占用任何会话的响应关联。发送链路按会话绑定的下游形态（双源）选择。
package proxy

import (
	"encoding/json"

	"github.com/yangyaofei/cdproxy/internal/state"
)

// enableVirtualFocus 对指定 page 级下游会话开启焦点仿真：页面在后台也认为自身有焦点，
// 避免 bringToFront 被假成功后渲染/定时器降级。裸 id 不入 pending，响应到达即丢弃。
func (p *Proxy) enableVirtualFocus(dsSid string) {
	if dsSid == "" {
		return
	}
	sess := p.st.SessionOfDs(dsSid)
	if sess == nil {
		return
	}
	kind := sess.Downstream()
	if !p.linkConnected(kind) {
		return
	}
	data, err := json.Marshal(map[string]any{
		"id":        p.st.NextBareID(),
		"sessionId": dsSid,
		"method":    "Emulation.setFocusEmulationEnabled",
		"params":    map[string]any{"enabled": true},
	})
	if err != nil {
		return
	}
	if err := p.dsSend(kind, data); err != nil {
		p.log.Debug("焦点仿真命令发送失败", "session", sess.Name, "ds_session", dsSid, "err", err)
	}
}

// focusAfterStoppedRule 触发点①：上游 Page.bringToFront 命中规则被假成功，
// 且消息带 sessionId 并已绑定到本会话时，对其下游会话开启焦点仿真。
func (p *Proxy) focusAfterStoppedRule(sess *state.Session, method string, msg map[string]any, outcome ruleOutcome) {
	if outcome.Deny || method != "Page.bringToFront" {
		return
	}
	if dsSid, _ := msg["sessionId"].(string); dsSid != "" && p.st.SessionOfDs(dsSid) == sess {
		p.enableVirtualFocus(dsSid)
	}
}

// focusIfPageTarget 对 page 型 target 的下游会话开启焦点仿真（触发点③④共用）。
func (p *Proxy) focusIfPageTarget(dsSid string, targetInfo any) {
	ti, _ := targetInfo.(map[string]any)
	if typ, _ := ti["type"].(string); typ == "page" {
		p.enableVirtualFocus(dsSid)
	}
}

// bindAttachResponse 触发点②：attach 响应拿到下游 sessionId 后绑定归属；
// 仅当上游方法是 Target.attachToTarget（page 级会话）时开启焦点仿真，
// Target.attachToBrowserTarget（browser 级会话）只绑定不发送页面级仿真。
func (p *Proxy) bindAttachResponse(sess *state.Session, dsSid, method string) {
	p.st.BindDsSession(sess, dsSid, "")
	if method == "Target.attachToTarget" {
		p.enableVirtualFocus(dsSid)
	}
}

// bindAttachedTarget 绑定 Target.attachedToTarget 的子会话归属，page 型时开启焦点仿真。
func (p *Proxy) bindAttachedTarget(sess *state.Session, dsSid, targetID string, targetInfo any) {
	p.st.BindDsSession(sess, dsSid, targetID)
	p.focusIfPageTarget(dsSid, targetInfo)
}
