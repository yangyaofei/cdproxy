---
name: cdproxy-contracts
description: cdproxy 宿主内生架构边界、安全禁则与 Admin 单一源同步门禁修复指引
---

# cdproxy-contracts：宿主内生契约修复指引

本技能将 `cdproxy` 的三条仓内不变量固化为自动执行的 `fast` 门禁（规则声明见 [HARNESS.md](HARNESS.md)）。

## 1. `cdproxy-arch-dag`（架构分层与单向 DAG）

- **`state-no-io`**：`internal/state/` 仅维护内存归属表、会话表与 pending 组，严禁导入 `os`、`io`、`net`、`net/http`、`os/exec`、`path/filepath`。需执行 IO 时将接口下沉或上移到 `internal/proxy` / `internal/keeper`。
- **`internal-layer-dag`**：
  - `internal/**` 不得反向导入 `cmd/` 或 `desktop/`；
  - 核心链路严格单向 `internal/core -> internal/control -> internal/proxy -> internal/state`；
  - 底层叶包（`internal/state`、`internal/settings`、`internal/httputil`、`internal/datadir`）不得反向导入 `core` / `control` / `proxy`。
- **`ext-acyclic`**：`ext/cdp-ext/` 下扩展脚本不得存在模块循环导入。

## 2. `cdproxy-safety-rules`（进程与临时目录安全禁则）

- **禁止无差别杀进程**：`internal/`、`cmd/`、`desktop/` 的 Go 代码严禁出现 `killall`、`pkill` 或 `kill -9`。停止共享 Chrome 必须走 `internal/keeper` 的精确 PID 停止链路。
- **禁止硬编码写系统 `/tmp`**：运行数据与临时产物统一落在仓库 `var/` 或数据目录 `datadir`，严禁硬编码 `"/tmp"` 或向 `/tmp/` 写文件。

## 3. `cdproxy-admin-sync`（Admin 前端单一源同步）

修改 `static/admin/` 下任意文件后，若本地存在 Wails 派生前端 `desktop/frontend/index.html`，必须同步并验证一致：

```bash
python3 scripts/sync_admin_frontend.py && python3 scripts/sync_admin_frontend.py --check
```

若 `desktop/frontend/index.html` 尚未生成（例如全新克隆且未构建桌面端），本门禁自动跳过并放行。
