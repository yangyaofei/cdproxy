package proxy

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
)

func TestCopyFileAtomicConcurrentSameTarget(t *testing.T) {
	srcDir := t.TempDir()
	dstDir := t.TempDir()
	const workers = 8
	const size = 4096
	contents := make([][]byte, workers)
	srcPaths := make([]string, workers)
	for i := 0; i < workers; i++ {
		buf := bytes.Repeat([]byte{byte('a' + i)}, size)
		contents[i] = buf
		srcPaths[i] = filepath.Join(srcDir, fmt.Sprintf("src-%d", i))
		if err := os.WriteFile(srcPaths[i], buf, 0o644); err != nil {
			t.Fatalf("write source %d: %v", i, err)
		}
	}

	dst := filepath.Join(dstDir, "report.bin")
	start := make(chan struct{})
	var ready sync.WaitGroup
	ready.Add(workers)
	var wg sync.WaitGroup
	errs := make(chan error, workers)
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			ready.Done()
			<-start
			if err := copyFileAtomic(srcPaths[i], dst); err != nil {
				errs <- err
			}
		}(i)
	}
	ready.Wait()
	close(start)
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatalf("并发 copyFileAtomic 失败: %v", err)
	}

	got, err := os.ReadFile(dst)
	if err != nil {
		t.Fatalf("读取目标文件失败: %v", err)
	}
	matched := false
	for _, want := range contents {
		if bytes.Equal(got, want) {
			matched = true
			break
		}
	}
	if !matched {
		t.Fatalf("目标文件内容不是任何一个源的完整内容（长度 %d）", len(got))
	}
	if runtime.GOOS != "windows" {
		fi, err := os.Stat(dst)
		if err != nil {
			t.Fatalf("stat 目标文件失败: %v", err)
		}
		if perm := fi.Mode().Perm(); perm != 0o644 {
			t.Fatalf("目标文件权限应为 0644，实际 %o", perm)
		}
	}

	entries, err := os.ReadDir(dstDir)
	if err != nil {
		t.Fatalf("读取目标目录失败: %v", err)
	}
	for _, e := range entries {
		if strings.HasSuffix(e.Name(), ".tmp") {
			t.Fatalf("目录残留临时文件: %s", e.Name())
		}
	}
	if len(entries) != 1 || entries[0].Name() != "report.bin" {
		t.Fatalf("目标目录应只含最终文件，实际 %v", entries)
	}
}

func TestCopyFileAtomicCopyFailureCleansTemp(t *testing.T) {
	base := t.TempDir()
	// 源为目录：os.Open 成功但读取失败，触发 io.Copy 错误路径
	srcDir := filepath.Join(base, "srcdir")
	if err := os.MkdirAll(srcDir, 0o755); err != nil {
		t.Fatal(err)
	}
	dstDir := filepath.Join(base, "dst")
	dst := filepath.Join(dstDir, "out.bin")
	if err := copyFileAtomic(srcDir, dst); err == nil {
		t.Fatal("源为目录时复制应失败")
	}
	entries, err := os.ReadDir(dstDir)
	if err != nil {
		t.Fatalf("读取目标目录失败: %v", err)
	}
	for _, e := range entries {
		if strings.HasSuffix(e.Name(), ".tmp") {
			t.Fatalf("失败路径残留临时文件: %s", e.Name())
		}
	}
}
