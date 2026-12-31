package proxy

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

type fakeDownstream struct {
	rx chan map[string]any
}

// attachFakeDownstream 为测试代理挂一条假下游链路：收到的每条消息进入 rx。
func attachFakeDownstream(t *testing.T, p *Proxy, kind string) *fakeDownstream {
	t.Helper()
	rx := make(chan map[string]any, 64)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		conn.SetReadLimit(1 << 20)
		for {
			_, data, err := conn.Read(r.Context())
			if err != nil {
				return
			}
			var m map[string]any
			if json.Unmarshal(data, &m) == nil {
				rx <- m
			}
		}
	}))
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	conn, resp, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(srv.URL, "http"), nil)
	cancel()
	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}
	if err != nil {
		srv.Close()
		t.Fatalf("dial fake downstream: %v", err)
	}
	link := &dsLink{kind: kind, ident: "fake-" + kind, conn: conn}
	p.mu.Lock()
	if kind == dsExtension {
		p.ext = link
	} else {
		p.chrome = link
	}
	p.mu.Unlock()
	t.Cleanup(func() {
		_ = conn.Close(websocket.StatusNormalClosure, "test done")
		srv.Close()
	})
	return &fakeDownstream{rx: rx}
}

func waitFocusCommand(t *testing.T, fd *fakeDownstream, wantSid string) float64 {
	t.Helper()
	select {
	case msg := <-fd.rx:
		if msg["method"] != "Emulation.setFocusEmulationEnabled" {
			t.Fatalf("期望 Emulation.setFocusEmulationEnabled，实际 %v", msg)
		}
		if msg["sessionId"] != wantSid {
			t.Fatalf("期望 sessionId=%s，实际 %v", wantSid, msg["sessionId"])
		}
		params, _ := msg["params"].(map[string]any)
		if params["enabled"] != true {
			t.Fatalf("期望 params.enabled=true，实际 %v", params)
		}
		id, ok := msg["id"].(float64)
		if !ok {
			t.Fatalf("期望数值 id，实际 %v", msg["id"])
		}
		return id
	case <-time.After(2 * time.Second):
		t.Fatal("等待焦点仿真命令超时")
		return 0
	}
}

func assertNoDownstreamMessage(t *testing.T, fd *fakeDownstream, wait time.Duration) {
	t.Helper()
	select {
	case msg := <-fd.rx:
		t.Fatalf("不应发送下游消息，实际收到 %v", msg)
	case <-time.After(wait):
	}
}

func TestVirtualFocus_BringToFrontFakeSuccessTriggersFocusEmulation(t *testing.T) {
	p, name, upRx, cleanup := newTestProxyWithUpstream(t, dsExtension)
	defer cleanup()
	fd := attachFakeDownstream(t, p, dsExtension)
	sess := p.st.FindByName(name)
	p.st.OwnTarget(sess, "T1")
	p.st.BindDsSession(sess, "E1", "T1")

	p.onUpstreamMessage(sess, []byte(`{"id":7,"sessionId":"E1","method":"Page.bringToFront","params":{}}`))

	focusID := waitFocusCommand(t, fd, "E1")
	if _, ok := p.st.TakePending(int64(focusID)); ok {
		t.Fatalf("裸 id %v 不应登记 pending", focusID)
	}
	ev := readEvent(t, upRx)
	if ev["id"] != float64(7) {
		t.Fatalf("上游应收到原始 id=7 的假成功响应，实际 %v", ev)
	}
}

func TestVirtualFocus_AttachResponseTriggersFocusEmulation(t *testing.T) {
	p, name, upRx, cleanup := newTestProxyWithUpstream(t, dsExtension)
	defer cleanup()
	fd := attachFakeDownstream(t, p, dsExtension)
	sess := p.st.FindByName(name)

	dsID := p.st.NextDsID(sess, 5, true, "attach", "Target.attachToTarget")
	p.onDsResponse(map[string]any{
		"id":     float64(dsID),
		"result": map[string]any{"sessionId": "E2"},
	})

	waitFocusCommand(t, fd, "E2")
	ev := readEvent(t, upRx)
	if ev["id"] != float64(5) {
		t.Fatalf("上游应收到原始 id=5 的 attach 响应，实际 %v", ev)
	}
}

func TestVirtualFocus_AttachToBrowserTargetResponseBindsWithoutFocusEmulation(t *testing.T) {
	p, name, upRx, cleanup := newTestProxyWithUpstream(t, dsExtension)
	defer cleanup()
	fd := attachFakeDownstream(t, p, dsExtension)
	sess := p.st.FindByName(name)

	dsID := p.st.NextDsID(sess, 6, true, "attach", "Target.attachToBrowserTarget")
	p.onDsResponse(map[string]any{
		"id":     float64(dsID),
		"result": map[string]any{"sessionId": "E_BROWSER"},
	})

	if got := p.st.SessionOfDs("E_BROWSER"); got == nil || got != sess {
		t.Fatalf("browser 级会话应绑定到本会话，实际 %v", got)
	}
	assertNoDownstreamMessage(t, fd, 150*time.Millisecond)
	ev := readEvent(t, upRx)
	if ev["id"] != float64(6) {
		t.Fatalf("上游应收到原始 id=6 的 attachToBrowserTarget 响应，实际 %v", ev)
	}
}

func TestVirtualFocus_RootAttachedToTargetPageTriggersFocusEmulation(t *testing.T) {
	p, name, upRx, cleanup := newTestProxyWithUpstream(t, dsExtension)
	defer cleanup()
	fd := attachFakeDownstream(t, p, dsExtension)
	sess := p.st.FindByName(name)
	p.st.OwnTarget(sess, "T3")

	p.onDsEvent(map[string]any{
		"method": "Target.attachedToTarget",
		"params": map[string]any{
			"sessionId":  "E3",
			"targetInfo": map[string]any{"targetId": "T3", "type": "page"},
		},
	}, dsExtension)

	waitFocusCommand(t, fd, "E3")
	ev := readEvent(t, upRx)
	if ev["method"] != "Target.attachedToTarget" {
		t.Fatalf("上游应收到 attachedToTarget，实际 %v", ev)
	}
}

func TestVirtualFocus_NestedAttachedToTargetPageTriggersFocusEmulation(t *testing.T) {
	p, name, upRx, cleanup := newTestProxyWithUpstream(t, dsExtension)
	defer cleanup()
	fd := attachFakeDownstream(t, p, dsExtension)
	sess := p.st.FindByName(name)
	p.st.OwnTarget(sess, "T4")
	p.st.BindDsSession(sess, "E1", "T4")

	p.onDsEvent(map[string]any{
		"sessionId": "E1",
		"method":    "Target.attachedToTarget",
		"params": map[string]any{
			"sessionId":  "E4",
			"targetInfo": map[string]any{"targetId": "T_OOPIF", "type": "page"},
		},
	}, dsExtension)

	waitFocusCommand(t, fd, "E4")
	ev := readEvent(t, upRx)
	if ev["method"] != "Target.attachedToTarget" {
		t.Fatalf("上游应收到嵌套 attachedToTarget，实际 %v", ev)
	}
}

func TestVirtualFocus_BringToFrontWithoutSessionIDDoesNotSend(t *testing.T) {
	p, name, upRx, cleanup := newTestProxyWithUpstream(t, dsExtension)
	defer cleanup()
	fd := attachFakeDownstream(t, p, dsExtension)
	sess := p.st.FindByName(name)

	p.onUpstreamMessage(sess, []byte(`{"id":9,"method":"Page.bringToFront","params":{}}`))

	ev := readEvent(t, upRx)
	if ev["id"] != float64(9) {
		t.Fatalf("上游应收到原始 id=9 的假成功响应，实际 %v", ev)
	}
	assertNoDownstreamMessage(t, fd, 150*time.Millisecond)
}

func TestVirtualFocus_BareIDResponseDroppedWithoutCrosstalk(t *testing.T) {
	p, name, upRx, cleanup := newTestProxyWithUpstream(t, dsExtension)
	defer cleanup()
	fd := attachFakeDownstream(t, p, dsExtension)
	sess := p.st.FindByName(name)
	p.st.BindDsSession(sess, "E1", "T1")

	p.onUpstreamMessage(sess, []byte(`{"id":7,"sessionId":"E1","method":"Page.bringToFront","params":{}}`))
	focusID := waitFocusCommand(t, fd, "E1")
	_ = readEvent(t, upRx)

	// 裸 id 的响应到达不应报错、不回传上游，也不影响其他 pending 关联。
	p.onDownstreamMessage([]byte(fmt.Sprintf(`{"id":%d,"result":{}}`, int64(focusID))), dsExtension)
	assertNoDownstreamMessage(t, fd, 100*time.Millisecond)

	dsID := p.st.NextDsID(sess, 11, true, "", "Runtime.evaluate")
	p.onDsResponse(map[string]any{"id": float64(dsID), "result": map[string]any{"result": map[string]any{"value": 1}}})
	ev := readEvent(t, upRx)
	if ev["id"] != float64(11) {
		t.Fatalf("正常 pending 响应应回传原始 id=11，实际 %v", ev)
	}
}

func TestVirtualFocus_UsesSessionBoundDownstreamLink(t *testing.T) {
	p, name, upRx, cleanup := newTestProxyWithUpstream(t, dsStandalone)
	defer cleanup()
	extFD := attachFakeDownstream(t, p, dsExtension)
	saFD := attachFakeDownstream(t, p, dsStandalone)
	sess := p.st.FindByName(name)
	p.st.OwnTarget(sess, "T1")
	p.st.BindDsSession(sess, "S1", "T1")

	p.onUpstreamMessage(sess, []byte(`{"id":3,"sessionId":"S1","method":"Page.bringToFront","params":{}}`))

	waitFocusCommand(t, saFD, "S1")
	assertNoDownstreamMessage(t, extFD, 100*time.Millisecond)
	ev := readEvent(t, upRx)
	if ev["id"] != float64(3) {
		t.Fatalf("上游应收到原始 id=3 的假成功响应，实际 %v", ev)
	}
}

func TestVirtualFocus_BareIDErrorResponseDroppedSilently(t *testing.T) {
	p, name, upRx, cleanup := newTestProxyWithUpstream(t, dsExtension)
	defer cleanup()
	fd := attachFakeDownstream(t, p, dsExtension)
	var logBuf bytes.Buffer
	p.log = slog.New(slog.NewTextHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelDebug}))
	sess := p.st.FindByName(name)
	p.st.BindDsSession(sess, "E1", "T1")

	p.onUpstreamMessage(sess, []byte(`{"id":7,"sessionId":"E1","method":"Page.bringToFront","params":{}}`))
	focusID := waitFocusCommand(t, fd, "E1")
	_ = readEvent(t, upRx)
	logBuf.Reset()

	p.onDownstreamMessage([]byte(fmt.Sprintf(`{"id":%d,"error":{"code":-32000,"message":"boom"}}`, int64(focusID))), dsExtension)
	select {
	case ev := <-upRx:
		t.Fatalf("裸 id 错误响应不应回传上游，实际 %v", ev)
	case <-time.After(150 * time.Millisecond):
	}
	if logBuf.Len() != 0 {
		t.Fatalf("裸 id 错误响应不应打日志，实际 %q", logBuf.String())
	}
}

func TestVirtualFocus_NonPageAttachedToTargetDoesNotSend(t *testing.T) {
	for _, typ := range []string{"iframe", "worker"} {
		t.Run("root-"+typ, func(t *testing.T) {
			p, name, upRx, cleanup := newTestProxyWithUpstream(t, dsExtension)
			defer cleanup()
			fd := attachFakeDownstream(t, p, dsExtension)
			sess := p.st.FindByName(name)
			p.st.OwnTarget(sess, "T_ROOT")

			p.onDsEvent(map[string]any{
				"method": "Target.attachedToTarget",
				"params": map[string]any{
					"sessionId":  "E_ROOT",
					"targetInfo": map[string]any{"targetId": "T_ROOT", "type": typ},
				},
			}, dsExtension)
			ev := readEvent(t, upRx)
			if ev["method"] != "Target.attachedToTarget" {
				t.Fatalf("上游应收到 attachedToTarget，实际 %v", ev)
			}
			assertNoDownstreamMessage(t, fd, 100*time.Millisecond)
		})
		t.Run("nested-"+typ, func(t *testing.T) {
			p, name, upRx, cleanup := newTestProxyWithUpstream(t, dsExtension)
			defer cleanup()
			fd := attachFakeDownstream(t, p, dsExtension)
			sess := p.st.FindByName(name)
			p.st.OwnTarget(sess, "T_PARENT")
			p.st.BindDsSession(sess, "E_PARENT", "T_PARENT")

			p.onDsEvent(map[string]any{
				"sessionId": "E_PARENT",
				"method":    "Target.attachedToTarget",
				"params": map[string]any{
					"sessionId":  "E_CHILD",
					"targetInfo": map[string]any{"targetId": "T_CHILD", "type": typ},
				},
			}, dsExtension)
			ev := readEvent(t, upRx)
			if ev["method"] != "Target.attachedToTarget" {
				t.Fatalf("上游应收到嵌套 attachedToTarget，实际 %v", ev)
			}
			assertNoDownstreamMessage(t, fd, 100*time.Millisecond)
		})
	}
}

func TestVirtualFocus_BringToFrontWithOtherSessionIDDoesNotSend(t *testing.T) {
	p, name, upRx, cleanup := newTestProxyWithUpstream(t, dsExtension)
	defer cleanup()
	fd := attachFakeDownstream(t, p, dsExtension)
	s1 := p.st.FindByName(name)
	s2, _ := p.st.Alloc("s2", "tok2", dsExtension)
	p.st.OwnTarget(s2, "T_OTHER")
	p.st.BindDsSession(s2, "E2", "T_OTHER")

	p.onUpstreamMessage(s1, []byte(`{"id":8,"sessionId":"E2","method":"Page.bringToFront","params":{}}`))

	ev := readEvent(t, upRx)
	if ev["id"] != float64(8) {
		t.Fatalf("上游应收到原始 id=8 的假成功响应，实际 %v", ev)
	}
	assertNoDownstreamMessage(t, fd, 150*time.Millisecond)
}
