package proxy

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/yangyaofei/cdproxy/internal/interlog"
	"github.com/yangyaofei/cdproxy/internal/keeper"
	"github.com/yangyaofei/cdproxy/internal/settings"
)

type preopenDownstream struct {
	rx chan map[string]any
}

// attachPreopenDownstream 挂一条可应答 createTarget 的 extension 假下游：
// 命令进入 rx，Target.createTarget 自动回固定 targetId。
func attachPreopenDownstream(t *testing.T, p *Proxy) *preopenDownstream {
	t.Helper()
	rx := make(chan map[string]any, 16)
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
			if json.Unmarshal(data, &m) != nil {
				continue
			}
			rx <- m
			if m["method"] == "Target.createTarget" {
				resp, _ := json.Marshal(map[string]any{
					"id":     m["id"],
					"result": map[string]any{"targetId": "PREOPEN-T1"},
				})
				_ = conn.Write(r.Context(), websocket.MessageText, resp)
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
		t.Fatalf("dial fake extension downstream: %v", err)
	}
	link := &dsLink{kind: dsExtension, ident: "fake-ext", conn: conn}
	p.mu.Lock()
	p.ext = link
	p.mu.Unlock()
	go func() {
		for {
			_, data, err := conn.Read(context.Background())
			if err != nil {
				return
			}
			p.onDownstreamMessage(data, dsExtension)
		}
	}()
	t.Cleanup(func() {
		_ = conn.Close(websocket.StatusNormalClosure, "test done")
		srv.Close()
	})
	return &preopenDownstream{rx: rx}
}

func newPreopenTestProxy(t *testing.T, preopen bool) *Proxy {
	t.Helper()
	dir := t.TempDir()
	store := settings.NewStore(filepath.Join(dir, "settings.json"))
	if _, err := store.Update(map[string]any{"preopen_blank_tab": preopen, "alloc_reap_seconds": 5.0}); err != nil {
		t.Fatalf("update settings: %v", err)
	}
	ilog := interlog.New(filepath.Join(dir, "logs"))
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	return New(keeper.Config{}, 0, store, ilog, logger)
}

func TestAllocSession_ExtensionPreopenDisabledSendsNothing(t *testing.T) {
	p := newPreopenTestProxy(t, false)
	fd := attachPreopenDownstream(t, p)
	url, err := p.AllocSession("ext-a", "extension")
	if err != nil {
		t.Fatalf("AllocSession 失败: %v", err)
	}
	if url == "" {
		t.Fatal("AllocSession 应返回上游连接地址")
	}
	sess := p.st.FindByName("ext-a")
	if sess == nil {
		t.Fatal("会话应已登记")
	}
	if own := sess.OwnedTargets(); len(own) != 0 {
		t.Fatalf("关闭预开后应无归属 target，实际 %v", own)
	}
	select {
	case msg := <-fd.rx:
		t.Fatalf("关闭预开后不应向下游发送任何消息，实际收到 %v", msg)
	case <-time.After(150 * time.Millisecond):
	}
}

func TestAllocSession_ExtensionPreopenDisabledStillClaimsPendingGroup(t *testing.T) {
	p := newPreopenTestProxy(t, false)
	fd := attachPreopenDownstream(t, p)
	p.st.SetPendingGroup("ext-a", []string{"CLAIM-1", "CLAIM-2"})

	if _, err := p.AllocSession("ext-a", "extension"); err != nil {
		t.Fatalf("AllocSession 失败: %v", err)
	}
	sess := p.st.FindByName("ext-a")
	if sess == nil {
		t.Fatal("会话应已登记")
	}
	own := sess.OwnedTargets()
	if len(own) != 2 {
		t.Fatalf("关闭预开后仍应认领既有组，实际 OwnedTargets=%v", own)
	}
	seen := map[string]bool{}
	for _, tid := range own {
		seen[tid] = true
	}
	if !seen["CLAIM-1"] || !seen["CLAIM-2"] {
		t.Fatalf("认领的组成员不符: %v", own)
	}
	select {
	case msg := <-fd.rx:
		t.Fatalf("关闭预开后认领既有组不应向下游发送消息，实际收到 %v", msg)
	case <-time.After(150 * time.Millisecond):
	}
}

func TestAllocSession_StandalonePreopenUnaffectedBySetting(t *testing.T) {
	dir := t.TempDir()
	store := settings.NewStore(filepath.Join(dir, "settings.json"))
	if _, err := store.Update(map[string]any{"preopen_blank_tab": false, "alloc_reap_seconds": 5.0}); err != nil {
		t.Fatalf("update settings: %v", err)
	}
	ilog := interlog.New(filepath.Join(dir, "logs"))
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	p := New(keeper.Config{}, 0, store, ilog, logger)

	rx := make(chan map[string]any, 16)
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
			if json.Unmarshal(data, &m) != nil {
				continue
			}
			rx <- m
			if m["method"] == "Target.createTarget" {
				resp, _ := json.Marshal(map[string]any{
					"id":     m["id"],
					"result": map[string]any{"targetId": "SA-PREOPEN-T1"},
				})
				_ = conn.Write(r.Context(), websocket.MessageText, resp)
			}
		}
	}))
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/devtools/browser/fake"
	script := filepath.Join(dir, "fake-ab")
	if err := os.WriteFile(script, []byte("#!/bin/sh\necho \""+wsURL+"\"\n"), 0o755); err != nil {
		t.Fatalf("write fake agent-browser: %v", err)
	}
	p.cfg = keeper.Config{
		AgentBrowser: script,
		Session:      "ab-keeper-test",
		ConfigPath:   filepath.Join(dir, "runtime", "keeper-config.json"),
		ProfileDir:   filepath.Join(dir, "profile"),
	}
	t.Cleanup(func() {
		p.Stop()
		srv.Close()
	})

	if _, err := p.AllocSession("sa-a", "standalone"); err != nil {
		t.Fatalf("AllocSession 失败: %v", err)
	}
	select {
	case msg := <-rx:
		if msg["method"] != "Target.createTarget" {
			t.Fatalf("期望 standalone 预开 Target.createTarget，实际 %v", msg)
		}
		params, _ := msg["params"].(map[string]any)
		if params["url"] != "about:blank" || params["background"] != true {
			t.Fatalf("standalone 预开参数不符合预期: %v", params)
		}
		if _, has := params["abSession"]; has {
			t.Fatalf("standalone 预开不应携带 abSession: %v", params)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("等待 standalone 预开 createTarget 超时")
	}
	if p.st.FindByName("sa-a") == nil {
		t.Fatal("会话应已登记")
	}
}

func TestAllocSession_ExtensionPreopenEnabledStillSends(t *testing.T) {
	p := newPreopenTestProxy(t, true)
	fd := attachPreopenDownstream(t, p)
	if _, err := p.AllocSession("ext-a", "extension"); err != nil {
		t.Fatalf("AllocSession 失败: %v", err)
	}
	sess := p.st.FindByName("ext-a")
	if sess == nil {
		t.Fatal("会话应已登记")
	}
	own := sess.OwnedTargets()
	if len(own) != 1 || own[0] != "PREOPEN-T1" {
		t.Fatalf("开启预开后应归属预开 target，实际 %v", own)
	}
	select {
	case msg := <-fd.rx:
		if msg["method"] != "Target.createTarget" {
			t.Fatalf("期望预开 Target.createTarget，实际 %v", msg)
		}
		params, _ := msg["params"].(map[string]any)
		if params["url"] != "about:blank" || params["background"] != true || params["abSession"] != "ext-a" {
			t.Fatalf("预开参数不符合预期: %v", params)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("等待预开 createTarget 超时")
	}
}
