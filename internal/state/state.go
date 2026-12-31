// Package state 提供代理侧纯内存状态：会话表、tab 归属投影、命令关联表与接入点映射。
//
// 红线：本包不做任何 IO，全部状态变更在 State.mu 下串行（对 WS 连接的写操作
// 由调用方 proxy 用 Session.WriteMu 串行）。
//
// 所有权模型：
//   - 每个消费 session 分配独立 token（上游 WS 凭证）并定格绑定源（standalone / extension）
//   - tab（targetId）按归属会话隔离，getTargets 只见本会话名下目标
//   - 下游 CDP sessionId（attach 产物）按归属会话定向路由事件
//   - 命令 id 双向重映射：下游自增 id ↔ (归属 session, 上游原始 id, 处理标签)
package state

import (
	"context"
	"sort"
	"sync"
	"sync/atomic"

	"github.com/coder/websocket"
)

// Session 一个消费 session（对应 agent-browser 的一个 daemon session）。
type Session struct {
	Name  string
	Token string

	writeMu sync.Mutex // 串行化对 WS 的并发写（事件路由/响应回传/拒绝回包）

	mu               sync.Mutex // 守护以下字段
	ownedTargets     map[string]struct{}
	connected        bool
	ws               *websocket.Conn
	autoAttach       bool   // root 级 Target.setAutoAttach(autoAttach=true) 已启用
	discoverTargets  bool   // root 级 Target.setDiscoverTargets(discover=true) 已启用
	downstream       string // 会话绑定的下游形态：standalone | extension（分配时定格）
	origin           string // 最近一次连接入口：alloc（/cdp token）| endpoint:<path>
	downloadBehavior string // 最近一次 Browser.setDownloadBehavior 的 behavior
	downloadPath     string // 最近一次 Browser.setDownloadBehavior 的 downloadPath
}

// SetDownloadConfig 记录本会话通过 Browser.setDownloadBehavior 配置的下载行为与目录。
func (s *Session) SetDownloadConfig(behavior, path string) {
	s.mu.Lock()
	s.downloadBehavior = behavior
	if path != "" {
		s.downloadPath = path
	}
	s.mu.Unlock()
}

// DownloadConfig 返回本会话的下载行为与目录快照。
func (s *Session) DownloadConfig() (behavior, path string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.downloadBehavior, s.downloadPath
}

// Origin 返回最近一次连接入口（alloc | endpoint:<path>）。
func (s *Session) Origin() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.origin
}

// SetOrigin 记录连接入口（在连接接管时调用）。
func (s *Session) SetOrigin(o string) {
	s.mu.Lock()
	s.origin = o
	s.mu.Unlock()
}

// Downstream 返回会话绑定的下游形态（chrome | extension）。
func (s *Session) Downstream() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.downstream
}

// SetDownstream 设置会话下游形态（仅分配路径调用：新建或未连接复用改绑）。
func (s *Session) SetDownstream(kind string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.downstream = kind
}

// AutoAttach 返回 root 级自动附着标志。
func (s *Session) AutoAttach() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.autoAttach
}

// SetAutoAttach 设置 root 级自动附着标志。
func (s *Session) SetAutoAttach(v bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.autoAttach = v
}

// DiscoverTargets 返回 Target.setDiscoverTargets 标志（合成 targetCreated
// 的门控：真 Chrome 仅在发现开启后才推送 target 生命周期事件）。
func (s *Session) DiscoverTargets() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.discoverTargets
}

// SetDiscoverTargets 设置 target 发现标志。
func (s *Session) SetDiscoverTargets(v bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.discoverTargets = v
}

// OwnedTargets 返回名下 target 快照。
func (s *Session) OwnedTargets() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]string, 0, len(s.ownedTargets))
	for tid := range s.ownedTargets {
		out = append(out, tid)
	}
	return out
}

// Connected 返回连接状态。
func (s *Session) Connected() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.connected
}

// WS 返回当前上游连接（无则 nil）。
func (s *Session) WS() *websocket.Conn {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.ws
}

// SetWS 设置/清除连接状态（old 匹配时才清除，防竞态误清）。
func (s *Session) SetWS(conn *websocket.Conn) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.ws = conn
	s.connected = conn != nil
}

// Write 经写锁串行地向当前连接写一帧（ctx 控制超时）。
func (s *Session) Write(ctx context.Context, data []byte) error {
	conn := s.WS()
	if conn == nil {
		return nil
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return conn.Write(ctx, websocket.MessageText, data)
}

// ClearWSIfCurrent 仅当当前连接仍是 conn 时清除（防顶替后旧读循环误清）。
func (s *Session) ClearWSIfCurrent(conn *websocket.Conn) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ws == conn {
		s.ws = nil
		s.connected = false
		return true
	}
	return false
}

// PendingEntry 下游命令的关联记录。
type PendingEntry struct {
	Sess    *Session // nil = 服务自管理命令（回收关 tab 等）
	UpID    int64
	HasUpID bool
	Tag     string
	Method  string              // 原始 CDP method（响应日志归属用）
	RespCh  chan map[string]any // 非空 = 同步调用（dsCall），响应投递到此
}

// DownloadTrack 进行中的下载项关联记录（按 CDP guid 索引）。
type DownloadTrack struct {
	Sess              *Session
	SuggestedFilename string
	SrcDir            string // standalone 模式下发 setDownloadBehavior 时的有效目录
	SrcBehavior       string // standalone 模式下发 setDownloadBehavior 时的有效 behavior
}

// State 全局状态表。
type State struct {
	mu            sync.Mutex
	nextID        atomic.Int64
	sessions      map[string]*Session       // name → session
	byToken       map[string]*Session       // token → session
	targetOwn     map[string]*Session       // targetId → session
	frameOwn      map[string]*Session       // frameId → session（子帧下载归属反查）
	dsSession     map[string]*Session       // 下游 sessionId → session
	sidTarget     map[string]string         // 下游 sessionId → targetId（revoke 反查）
	pending       map[int64]PendingEntry    // 下游命令 id → 关联
	pendingGroups map[string][]string       // 组名（会话名）→ targetIds：组事实先于会话到达时的领地暂存（alloc 认领）
	downloads     map[string]*DownloadTrack // guid → 下载归属
}

// New 构造空状态表。
func New() *State {
	return &State{
		sessions:      map[string]*Session{},
		byToken:       map[string]*Session{},
		targetOwn:     map[string]*Session{},
		frameOwn:      map[string]*Session{},
		dsSession:     map[string]*Session{},
		sidTarget:     map[string]string{},
		pending:       map[int64]PendingEntry{},
		pendingGroups: map[string][]string{},
		downloads:     map[string]*DownloadTrack{},
	}
}

// Alloc 按名分配 session：同名一律复用（保留原 token 与归属）。
//
// 连接的接管由 WS 层 supersede 完成（新连接顶替旧连接），会话对象与
// token 保持稳定——daemon 重开时会连续多次 launch，replace 语义会制造
// 连接孤儿与 tab 泄漏。downstream 记录会话绑定的下游形态（分配时由
// proxy 按当前设置传入）。返回值 created 表示是否全新创建。
func (st *State) Alloc(name string, token string, downstream string) (*Session, bool) {
	st.mu.Lock()
	defer st.mu.Unlock()
	if existing, ok := st.sessions[name]; ok {
		return existing, false
	}
	sess := &Session{Name: name, Token: token,
		ownedTargets: map[string]struct{}{}, downstream: downstream}
	st.sessions[name] = sess
	st.byToken[token] = sess
	return sess, true
}

// Release 释放 session，返回 session（不存在则 nil）与名下 target 列表。
// chrome 形态由调用方负责关 tab；extension 形态的 tab 处置归扩展的 release
// 策略（组是领地标记，组在即可重新认领）。两者都关闭其上游连接（原生等
// 价：浏览器消亡连接必断，否则 daemon 持僵尸连接继续收发，表现为释放后仍可用）。
func (st *State) Release(name string) (*Session, []string) {
	st.mu.Lock()
	defer st.mu.Unlock()
	sess, ok := st.sessions[name]
	if !ok {
		return nil, nil
	}
	targets := sess.OwnedTargets()
	st.drop(sess)
	return sess, targets
}

// drop 摘除 session 并清理全部关联（调用方持锁）。
func (st *State) drop(sess *Session) {
	delete(st.sessions, sess.Name)
	delete(st.byToken, sess.Token)
	for tid := range sess.ownedTargets {
		delete(st.targetOwn, tid)
	}
	sess.ownedTargets = map[string]struct{}{}
	for sid, s := range st.dsSession {
		if s == sess {
			delete(st.dsSession, sid)
			delete(st.sidTarget, sid)
		}
	}
	for fid, s := range st.frameOwn {
		if s == sess {
			delete(st.frameOwn, fid)
		}
	}
	for guid, tr := range st.downloads {
		if tr.Sess == sess {
			delete(st.downloads, guid)
		}
	}
}

// SessionsByDownstream 返回绑定到某一下游形态的全部会话（快照）。
func (st *State) SessionsByDownstream(kind string) []*Session {
	st.mu.Lock()
	defer st.mu.Unlock()
	out := make([]*Session, 0, len(st.sessions))
	for _, sess := range st.sessions {
		if sess.Downstream() == kind {
			out = append(out, sess)
		}
	}
	return out
}

// SessionCount 当前会话数（含未连接的，分配即计数）。
func (st *State) SessionCount() int {
	st.mu.Lock()
	defer st.mu.Unlock()
	return len(st.sessions)
}

// FindByToken 按上游连接 token 定位 session。
func (st *State) FindByToken(token string) *Session {
	st.mu.Lock()
	defer st.mu.Unlock()
	return st.byToken[token]
}

// FindByName 按会话名定位 session（扩展控制通道用）。
func (st *State) FindByName(name string) *Session {
	st.mu.Lock()
	defer st.mu.Unlock()
	return st.sessions[name]
}

// IsCurrent 该 session 是否仍是同名注册者（防旧实例误触发回收）。
func (st *State) IsCurrent(sess *Session) bool {
	st.mu.Lock()
	defer st.mu.Unlock()
	return st.sessions[sess.Name] == sess
}

// ClearOwnershipFor 清空指定形态下游上的全部归属（该下游重建时调用——
// 另一形态的会话不受牵连），并返回清理前快照：
// owned = session → 名下 targetId 列表；bound = session → 绑定的下游
// sessionId 列表。供 proxy 合成 targetDestroyed / detachedFromTarget 通知
// ——原生 Chrome 中 tab 消亡必推送事件，代理保持上游连接存活（自愈价值）
// 就必须补齐等价可见反应，否则 daemon 持陈旧 pin 表现为「成功但无效」。
func (st *State) ClearOwnershipFor(kind string) (owned map[*Session][]string, bound map[*Session][]string) {
	st.mu.Lock()
	defer st.mu.Unlock()
	owned = map[*Session][]string{}
	bound = map[*Session][]string{}
	for tid, sess := range st.targetOwn {
		if sess.Downstream() != kind {
			continue
		}
		owned[sess] = append(owned[sess], tid)
		delete(st.targetOwn, tid)
		delete(sess.ownedTargets, tid)
	}
	for sid, sess := range st.dsSession {
		if sess.Downstream() != kind {
			continue
		}
		bound[sess] = append(bound[sess], sid)
		delete(st.dsSession, sid)
		delete(st.sidTarget, sid)
	}
	for fid, sess := range st.frameOwn {
		if sess.Downstream() == kind {
			delete(st.frameOwn, fid)
		}
	}
	for guid, tr := range st.downloads {
		if tr.Sess != nil && tr.Sess.Downstream() == kind {
			delete(st.downloads, guid)
		}
	}
	return owned, bound
}

// DetachSessionTargets 静默清掉单个会话的全部归属与绑定（返回快照，不发
// 合成事件——调用方保证此刻无人监听，如未连接会话的下游改绑）。
func (st *State) DetachSessionTargets(sess *Session) (tids []string, sids []string) {
	st.mu.Lock()
	defer st.mu.Unlock()
	for tid := range sess.ownedTargets {
		tids = append(tids, tid)
		delete(st.targetOwn, tid)
	}
	sess.ownedTargets = map[string]struct{}{}
	for sid, s := range st.dsSession {
		if s == sess {
			sids = append(sids, sid)
			delete(st.dsSession, sid)
			delete(st.sidTarget, sid)
		}
	}
	for fid, s := range st.frameOwn {
		if s == sess {
			delete(st.frameOwn, fid)
		}
	}
	for guid, tr := range st.downloads {
		if tr.Sess == sess {
			delete(st.downloads, guid)
		}
	}
	return tids, sids
}

// OwnTarget 登记 tab 归属（创建响应到达时调用）。
func (st *State) OwnTarget(sess *Session, targetID string) {
	st.mu.Lock()
	defer st.mu.Unlock()
	sess.ownedTargets[targetID] = struct{}{}
	st.targetOwn[targetID] = sess
}

// OwnFrame 登记 frameId → session 映射（供子帧触发 Browser.downloadWillBegin 反查归属）。
func (st *State) OwnFrame(sess *Session, frameID string) {
	if sess == nil || frameID == "" {
		return
	}
	st.mu.Lock()
	st.frameOwn[frameID] = sess
	st.mu.Unlock()
}

// FrameOwnerOf 查询 frameId 所属会话（优先 targetOwn，回退 frameOwn）。
func (st *State) FrameOwnerOf(frameID string) *Session {
	if frameID == "" {
		return nil
	}
	st.mu.Lock()
	defer st.mu.Unlock()
	if s := st.targetOwn[frameID]; s != nil {
		return s
	}
	return st.frameOwn[frameID]
}

// TrackDownload 登记进行中的下载项归属。
func (st *State) TrackDownload(guid string, sess *Session, suggestedFilename, srcDir, srcBehavior string) {
	if guid == "" || sess == nil {
		return
	}
	st.mu.Lock()
	st.downloads[guid] = &DownloadTrack{
		Sess:              sess,
		SuggestedFilename: suggestedFilename,
		SrcDir:            srcDir,
		SrcBehavior:       srcBehavior,
	}
	st.mu.Unlock()
}

// DownloadOf 查询下载项归属快照。
func (st *State) DownloadOf(guid string) (DownloadTrack, bool) {
	st.mu.Lock()
	defer st.mu.Unlock()
	tr, ok := st.downloads[guid]
	if !ok || tr == nil {
		return DownloadTrack{}, false
	}
	return *tr, true
}

// UntrackDownload 移除已完成或已取消的下载项记录。
func (st *State) UntrackDownload(guid string) {
	st.mu.Lock()
	delete(st.downloads, guid)
	st.mu.Unlock()
}

// PendingGroupClaim 认领待领组：组事实先于同名会话到达（扩展先连上、
// 会话后 alloc，或会话已释放但组保留）时，组成员暂存于 pendingGroups；
// alloc 同名会话时一次性认领全部成员。组在即领地在（浏览器是唯一真相）。
func (st *State) PendingGroupClaim(name string) []string {
	st.mu.Lock()
	defer st.mu.Unlock()
	tids := st.pendingGroups[name]
	delete(st.pendingGroups, name)
	return tids
}

// SetPendingGroup 暂存一组无主领地（会话不存在时的组事实）。
func (st *State) SetPendingGroup(name string, targetIDs []string) {
	st.mu.Lock()
	defer st.mu.Unlock()
	if len(targetIDs) == 0 {
		delete(st.pendingGroups, name)
		return
	}
	st.pendingGroups[name] = targetIDs
}

// OwnerOf 查询 tab 归属。
func (st *State) OwnerOf(targetID string) *Session {
	st.mu.Lock()
	defer st.mu.Unlock()
	return st.targetOwn[targetID]
}

// DropTarget tab 消亡（targetDestroyed 事件）时解除归属。
func (st *State) DropTarget(targetID string) {
	st.mu.Lock()
	defer st.mu.Unlock()
	if sess, ok := st.targetOwn[targetID]; ok {
		delete(sess.ownedTargets, targetID)
		delete(st.targetOwn, targetID)
	}
	for sid, tid := range st.sidTarget {
		if tid == targetID {
			delete(st.sidTarget, sid)
		}
	}
}

// BindDsSession 绑定下游 attach sessionId → session（事件路由依据），
// 同时记录 sessionId → targetId（revoke 时反查该 tab 的全部下游会话）。
// targetId 可为空（响应路径无 tid 时），事件路径会带上补全。
func (st *State) BindDsSession(sess *Session, dsSessionID string, targetID string) {
	st.mu.Lock()
	defer st.mu.Unlock()
	st.dsSession[dsSessionID] = sess
	if targetID != "" {
		st.sidTarget[dsSessionID] = targetID
	}
}

// SessionOfDs 下游 sessionId → session（事件路由查询）。
func (st *State) SessionOfDs(dsSessionID string) *Session {
	st.mu.Lock()
	defer st.mu.Unlock()
	return st.dsSession[dsSessionID]
}

// SidsOfTarget 该 target 名下的全部下游 sessionId（revoke 合成事件用）。
func (st *State) SidsOfTarget(targetID string) []string {
	st.mu.Lock()
	defer st.mu.Unlock()
	var out []string
	for sid, tid := range st.sidTarget {
		if tid == targetID {
			out = append(out, sid)
		}
	}
	return out
}

// UnbindDsSession 下游 session 拆除（detachedFromTarget 事件）。
func (st *State) UnbindDsSession(dsSessionID string) {
	st.mu.Lock()
	defer st.mu.Unlock()
	delete(st.dsSession, dsSessionID)
	delete(st.sidTarget, dsSessionID)
}

// NextBareID 分配一个不登记 pending 的下游命令 id（代理自发的单向命令用）。
// 响应到达时 TakePending 未命中即按未知响应丢弃，不会串扰或回传上游。
func (st *State) NextBareID() int64 {
	return st.nextID.Add(1)
}

// NextDsID 登记一条上游命令，返回重映射后的下游 id。
func (st *State) NextDsID(sess *Session, upID int64, hasUpID bool, tag, method string) int64 {
	dsID := st.nextID.Add(1)
	st.mu.Lock()
	st.pending[dsID] = PendingEntry{Sess: sess, UpID: upID, HasUpID: hasUpID, Tag: tag, Method: method}
	st.mu.Unlock()
	return dsID
}

// NextCallID 分配一个同步调用的下游 id（响应经 RespCh 投递）。
func (st *State) NextCallID(ch chan map[string]any, method string) int64 {
	st.mu.Lock()
	defer st.mu.Unlock()
	id := st.nextID.Add(1)
	st.pending[id] = PendingEntry{Method: method, RespCh: ch}
	return id
}

// NextSessCallID 分配一个「会话署名」的同步调用下游 id：响应先做 tag 处理
// （attach 绑定 / create 归属），再投递 RespCh。用于代理主动发起、需要与
// 上游应答保持时序的命令（setAutoAttach 改写的同步补挂）。
func (st *State) NextSessCallID(sess *Session, tag, method string, ch chan map[string]any) int64 {
	st.mu.Lock()
	defer st.mu.Unlock()
	id := st.nextID.Add(1)
	st.pending[id] = PendingEntry{Sess: sess, Tag: tag, Method: method, RespCh: ch}
	return id
}

// TakePending 响应到达时取回关联（一次性）。
func (st *State) TakePending(dsID int64) (PendingEntry, bool) {
	st.mu.Lock()
	defer st.mu.Unlock()
	entry, ok := st.pending[dsID]
	if ok {
		delete(st.pending, dsID)
	}
	return entry, ok
}

// Snapshot 会话状态快照（status 端点用，已连接优先、按名称排序，保证列表稳定不跳行）。
func (st *State) Snapshot() []map[string]any {
	st.mu.Lock()
	defer st.mu.Unlock()
	out := make([]map[string]any, 0, len(st.sessions))
	for _, sess := range st.sessions {
		out = append(out, map[string]any{
			"name":       sess.Name,
			"connected":  sess.Connected(),
			"targets":    len(sess.ownedTargets),
			"downstream": sess.Downstream(),
			"via":        sess.Origin(),
		})
	}
	sort.Slice(out, func(i, j int) bool {
		ci, _ := out[i]["connected"].(bool)
		cj, _ := out[j]["connected"].(bool)
		if ci != cj {
			return ci
		}
		ni, _ := out[i]["name"].(string)
		nj, _ := out[j]["name"].(string)
		return ni < nj
	})
	return out
}
