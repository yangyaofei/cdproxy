---
title: cdproxy 接入 dev-harness 存量棘轮初始基线冻结
rule: ratchet
scope:
  - ext/**
  - internal/**
  - static/**
  - scripts
  - .harness/ratchet.toml
approved: true
approved_by: yangyaofei
approved_at: 2026-12-13
suppressions:
  - file: internal/control/control.go
    ceiling: 517
    reason: 存量 HTTP 控制面路由与处理器聚合文件，后续按资源子文件拆减
  - file: internal/control/versions.go
    ceiling: 524
    reason: 存量版本查询与在线升级逻辑，后续拆离下载校验子模块
  - file: internal/proxy/proxy.go
    ceiling: 1537
    reason: 存量双源 CDP 转发核心状态机，随上下游编解码拆离单向收敛
  - file: internal/settings/settings.go
    ceiling: 686
    reason: 存量运行时配置结构与持久化迁移逻辑，后续按配置域拆减
  - file: static/admin/app.js
    ceiling: 2187
    reason: 存量零构建 Admin 前端主逻辑，后续按视图拆分为多脚本文件
  - file: static/admin/i18n.js
    ceiling: 1286
    reason: 存量中英双语词典文件，后续按页签分拆词表
  - file: static/admin/index.html
    ceiling: 1815
    reason: 存量单页 Admin 模板，后续拆离局部片段
  - file: scripts
    ceiling: 14
    reason: 存量冒烟、E2E 与构建脚本平铺目录，后续按用途划分子目录
  - file: .harness/ratchet.toml
    ceiling: 43
    reason: 存量 Go 测试语句覆盖率初始基线下限（43%），只升不降直至达标 80%
---

# ADR-0001：cdproxy 接入 dev-harness 存量棘轮初始基线冻结

## 背景与决策

`cdproxy` 为既有 Go + JS/HTML 混合存量仓库，首次接入 `dev-harness` 严格预设（`preset = "strict"`）时，存在 7 个历史超长源码文件（原 `ext/cdp-ext/sw.js` 已拆分为零构建 ES 模块归零）、`scripts/` 平铺测试脚本目录（14 个直接文件）以及当前 Go 单元测试覆盖率基线（42%）。

为避免接入阶段大规模高风险重构，同时保证增量代码 100% 遵守单向收敛红线，在 `.harness/ratchet.toml` 中精确冻结上述存量实测水位：

1. **只降不升（上限类）**：7 个存量文件与 `scripts/` 目录仅允许保持或下降，任意新增代码行或直接文件将立即被门禁拦截；
2. **只升不降（覆盖率下限）**：`coverage_min_percent = 42` 随新增测试单向上调，直至达到全局覆盖率标准后移除本条目；
3. **清理条件**：任意文件拆减至标准阈值以内或覆盖率达标后，直接从 `.harness/ratchet.toml` 收紧或删除（单向收紧免新 ADR）。
