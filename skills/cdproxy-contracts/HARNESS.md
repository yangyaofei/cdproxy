---
skill: cdproxy-contracts
registry: registry_cdproxy_contracts.py
description: cdproxy 宿主内生架构分层 DAG、安全禁则与 Admin 单一源同步契约
rules:
  - name: cdproxy-arch-dag
    description: 核心模块单向 DAG 依赖、internal/state 零 IO 红线与扩展脚本无环契约
    tier: fast
    docs: SKILL.md
    trigger:
      executor: checkpoints
      params:
        checkpoints:
          - id: state-no-io
            target: internal/state/
            condition: internal/state 严禁导入 IO/网络/进程标准库（os/io/net/net.http/os.exec/path.filepath）
            description: 检查：internal/state 零 IO 边界
            executor: import_dag
            params:
              scope: internal/state
              suffixes: [".go"]
              forbidden:
                "**":
                  - os
                  - io
                  - net
                  - net.http
                  - os.exec
                  - path.filepath
              check_cycles: true
          - id: internal-layer-dag
            target: internal/
            condition: internal 不得反向导入 cmd/desktop；核心分层（core -> control -> proxy -> state）与叶包单向依赖
            description: 检查：internal 模块分层单向 DAG 与叶包隔离
            executor: import_dag
            params:
              scope: internal
              package: github.com.yangyaofei.cdproxy.internal
              suffixes: [".go"]
              layers:
                - github.com.yangyaofei.cdproxy.internal.core
                - github.com.yangyaofei.cdproxy.internal.control
                - github.com.yangyaofei.cdproxy.internal.proxy
                - github.com.yangyaofei.cdproxy.internal.state
              forbidden:
                "**":
                  - github.com.yangyaofei.cdproxy.cmd
                  - github.com.yangyaofei.cdproxy.desktop
                "internal/state/**":
                  - github.com.yangyaofei.cdproxy.internal.core
                  - github.com.yangyaofei.cdproxy.internal.control
                  - github.com.yangyaofei.cdproxy.internal.proxy
                "internal/settings/**":
                  - github.com.yangyaofei.cdproxy.internal.core
                  - github.com.yangyaofei.cdproxy.internal.control
                  - github.com.yangyaofei.cdproxy.internal.proxy
                "internal/httputil/**":
                  - github.com.yangyaofei.cdproxy.internal.core
                  - github.com.yangyaofei.cdproxy.internal.control
                  - github.com.yangyaofei.cdproxy.internal.proxy
                "internal/datadir/**":
                  - github.com.yangyaofei.cdproxy.internal.core
                  - github.com.yangyaofei.cdproxy.internal.control
                  - github.com.yangyaofei.cdproxy.internal.proxy
              check_cycles: true
          - id: ext-acyclic
            target: ext/cdp-ext/
            condition: Chrome 扩展 JS 模块无静态循环依赖
            description: 检查：ext/cdp-ext JS 无环依赖
            executor: import_dag
            params:
              scope: ext/cdp-ext
              suffixes: [".js"]
              check_cycles: true
  - name: cdproxy-safety-rules
    description: 禁止无差别杀进程（killall/pkill/kill -9）与硬编码写入系统 /tmp
    tier: fast
    docs: SKILL.md
    trigger:
      executor: checkpoints
      params:
        checkpoints:
          - id: kill-internal
            target: internal/
            condition: internal Go 代码禁止出现 killall / pkill / kill -9
            description: 检查：internal 无无差别杀进程调用
            executor: pattern_absent
            params:
              scope: internal
              suffixes: [".go"]
              pattern: '(?i)\b(?:killall|pkill)\b|kill\s+-9'
          - id: kill-cmd
            target: cmd/
            condition: cmd Go 代码禁止出现 killall / pkill / kill -9
            description: 检查：cmd 无无差别杀进程调用
            executor: pattern_absent
            params:
              scope: cmd
              suffixes: [".go"]
              pattern: '(?i)\b(?:killall|pkill)\b|kill\s+-9'
          - id: kill-desktop
            target: desktop/
            condition: desktop Go 代码禁止出现 killall / pkill / kill -9
            description: 检查：desktop 无无差别杀进程调用
            executor: pattern_absent
            params:
              scope: desktop
              suffixes: [".go"]
              pattern: '(?i)\b(?:killall|pkill)\b|kill\s+-9'
          - id: tmp-internal
            target: internal/
            condition: internal Go 代码禁止硬编码 "/tmp" 或写入 /tmp/
            description: 检查：internal 无硬编码 /tmp 写入
            executor: pattern_absent
            params:
              scope: internal
              suffixes: [".go"]
              pattern: '(?:"/tmp"|os\.(?:Create|WriteFile|Mkdir|MkdirAll|OpenFile)\s*\(\s*"/tmp/)'
          - id: tmp-cmd
            target: cmd/
            condition: cmd Go 代码禁止硬编码 "/tmp" 或写入 /tmp/
            description: 检查：cmd 无硬编码 /tmp 写入
            executor: pattern_absent
            params:
              scope: cmd
              suffixes: [".go"]
              pattern: '(?:"/tmp"|os\.(?:Create|WriteFile|Mkdir|MkdirAll|OpenFile)\s*\(\s*"/tmp/)'
          - id: tmp-desktop
            target: desktop/
            condition: desktop Go 代码禁止硬编码 "/tmp" 或写入 /tmp/
            description: 检查：desktop 无硬编码 /tmp 写入
            executor: pattern_absent
            params:
              scope: desktop
              suffixes: [".go"]
              pattern: '(?:"/tmp"|os\.(?:Create|WriteFile|Mkdir|MkdirAll|OpenFile)\s*\(\s*"/tmp/)'
  - name: cdproxy-admin-sync
    description: Admin 前端单一源同步一致性检查（static/admin -> desktop/frontend）
    tier: fast
    docs: SKILL.md
    trigger:
      executor: cdproxy-contracts.admin_sync
      params: {}
---

# cdproxy-contracts：宿主内生契约声明

本声明向 `dev-harness` 注册 `cdproxy` 仓专属的三条 `fast` 契约门禁：

1. `cdproxy-arch-dag`：守卫 `internal/state` 零 IO 边界、`internal/` 分层单向 DAG、叶包隔离与 `ext/cdp-ext/` JS 无环性；
2. `cdproxy-safety-rules`：守卫 Go 源码中禁止无差别杀进程（`killall`/`pkill`/`kill -9`）与硬编码系统 `/tmp` 写入；
3. `cdproxy-admin-sync`：当桌面端派生目录 `desktop/frontend/index.html` 存在时，核验其与单一源 `static/admin/` 同步一致。

违规修复步骤见 [SKILL.md](SKILL.md)。
