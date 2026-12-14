"""cdproxy 宿主 L3 契约技能注册模块与 Admin 前端单一源同步执行体。

**定位与边界**：
本模块作为 ``skills/cdproxy-contracts/HARNESS.md`` 的显式 Python 注册入口（``MODULE``），
向 ``dev-harness`` 引擎暴露唯一自定义规则执行体 ``cdproxy-contracts.admin_sync``。
同技能下的另外两条规则（``cdproxy-arch-dag`` 与 ``cdproxy-safety-rules``）完全由框架内置的
``checkpoints`` 原语（``import_dag`` 与 ``pattern_absent``）声明式执行，不在此处重复造轮子。

**为什么 ``cdproxy-admin-sync`` 需要独立执行体而非纯原语**：
Admin 前端采用单一源架构：``static/admin/`` 是人类与 Web 端共同编辑的权威源文件，
而 ``desktop/frontend/`` 下的同步拷贝与注入 Wails 引导脚本的 ``index.html`` 属于被 ``.gitignore``
忽略的派生构建物（仅在开发者本地运行同步脚本或打包 Wails 桌面端后才存在）。
声明式文件原语无法表达"仅当被忽略的派生文件 ``desktop/frontend/index.html`` 在磁盘存在时才调脚本比对
字节与注入模板一致性，否则跳过放行"的条件执行语义，因此收敛为本轻量执行体。

**数据流与三态契约**：

.. code-block:: text

    dev-harness check --fast / cdproxy-admin-sync
        └─▶ AdminSyncExecutor.__call__(root, _config, params)
              ├─ desktop/frontend/index.html 不存在 ──▶ PASS（全新克隆/纯 CLI 开发跳过）
              ├─ scripts/sync_admin_frontend.py 缺失 ──▶ FAIL（cdproxy-admin-sync.script-missing）
              ├─ proc.run([sys.executable, script, "--check"], timeout=30s)
              │     ├─ RuntimeError / TimeoutExpired ──▶ ERROR（环境故障或子进程挂起）
              │     ├─ returncode != 0               ──▶ FAIL（cdproxy-admin-sync.drift）
              │     └─ returncode == 0               ──▶ PASS（派生前端与单一源一致）

**安全与架构纪律**：
- **进程出口唯一**：所有子进程调用一律经 :func:`dev_harness.runtime.proc.run`（``shell=False`` + 显式超时），
  严禁直接导入标准库 ``subprocess``，严禁在执行体内调用 ``print`` 破坏引擎报告格式；
- **严封闭参数模型**：:class:`AdminSyncParams` 显式声明 ``ConfigDict(extra="forbid")``，杜绝 ``HARNESS.md``
  拼错字段被静默吞掉；
- **单向依赖边界**：仅导入标准库、``pydantic``、``dev_harness.protocol`` 与 ``dev_harness.runtime.proc``，
  不反向导入引擎 ``rules`` / ``registry`` / ``cli`` / ``hooks`` 内部实现。

**跨场景边界对照**：
- **全新克隆 / 纯 Go CLI 开发**：``desktop/frontend/index.html`` 尚未经同步脚本生成 → 跳过并直接 ``PASS``；
- **修改 ``static/admin/`` 后漏同步**：``sync_admin_frontend.py --check`` 非零退出 → 报 ``cdproxy-admin-sync.drift`` 阻断；
- **同步脚本意外丢失或删除**：报 ``cdproxy-admin-sync.script-missing`` 阻断，防止门禁退化为空转；
- **解释器异常或子进程超时**：转 ``ERROR`` 态（exit 2）而非假 FAIL，避免把环境故障误诊为前端漂移；
- **并发与可重入性**：不写入任何工作区或临时文件，多个并行规则检查在同一仓库上共享执行零竞争；
- **声明与指引入口**：规则触发与检查点详见同目录 ``HARNESS.md``，人工排障与修复流程详见 ``SKILL.md``。
"""

from __future__ import annotations

import sys
from typing import TYPE_CHECKING, override

from pydantic import BaseModel, ConfigDict, Field

from dev_harness.protocol import RuleResult, SkillModule, Violation
from dev_harness.runtime.proc import TimeoutExpired, run

if TYPE_CHECKING:
    from pathlib import Path

    from dev_harness.protocol import RuleExecutor

_SYNC_SCRIPT_REL = "scripts/sync_admin_frontend.py"
_DESKTOP_INDEX_REL = "desktop/frontend/index.html"
_REPRO_CMD = "python3 scripts/sync_admin_frontend.py --check"


class AdminSyncParams(BaseModel):
    """Admin 前端单一源同步检查的声明参数契约。

    字段契约与边界：显式声明 ``ConfigDict(extra="forbid")`` 拒绝未知键，
    ``HARNESS.md`` 传入空字典 ``params: {}`` 时采用 30 秒默认超时；
    若需在慢速 CI 机器上调整预算，仅允许覆盖正数 ``timeout_seconds``。

    调用时机：在技能装配期作为 :attr:`AdminSyncExecutor.input_schema` 校验声明参数，
    并在执行体入口经 ``model_validate`` 还原强类型参数对象，零隐式字典下标访问。

    Attributes:
        timeout_seconds: ``sync_admin_frontend.py --check`` 子进程超时上限（秒，须严格大于 0）。
    """

    model_config = ConfigDict(extra="forbid")

    timeout_seconds: float = Field(default=30.0, gt=0.0, description="同步校验子进程超时秒数")


class AdminSyncExecutor:
    """Admin 前端单一源（``static/admin/`` → ``desktop/frontend/``）同步一致性执行体。

    职责与不变式：
    - 仅在派生入口 ``desktop/frontend/index.html`` 真实存在于工作区时触发一致性核验，
      保证纯 CLI 开发或未构建桌面端的新克隆环境零误报；
    - 产出违规的 ``Violation.rule`` 统一归属 ``cdproxy-admin-sync.<子因>``，
      使引擎行内压制与报告分组按规则名稳定路由；
    - 本执行体全程只读无副作用，绝不擅自改写 ``desktop/frontend/`` 产物，
      检测到漂移时仅在违规消息中指明修复命令 ``python3 scripts/sync_admin_frontend.py``。

    异常策略：子进程启动失败或超时统一捕获并写入 ``RuleResult.error`` 转为 ``ERROR`` 态（exit 2），
    与内容漂移导致的 ``FAIL`` 态（exit 1）严格区分。
    """

    name = "admin_sync"
    description = "校验 static/admin 与 desktop/frontend 同步一致性"
    input_schema = AdminSyncParams

    def __call__(self, root: Path, _config: BaseModel, params: BaseModel) -> RuleResult:
        """执行 Admin 前端同步一致性检查并返回三态判定结果。

        先检查派生文件与同步脚本存在性，再以当前解释器调用 ``scripts/sync_admin_frontend.py --check``；
        依据退出码与异常类型精确映射 PASS / FAIL / ERROR 三态结果。

        Args:
            root: 受检仓库根目录。
            _config: 技能配置模型（本技能无独立配置文件，按协议占位忽略）。
            params: 已按 ``AdminSyncParams`` 校验的声明参数对象。

        Returns:
            RuleResult: 派生文件未生成或一致时 ``passed=True``；脚本缺失或漂移时携带违规判 FAIL；
            子进程无法启动或超时时携带 ``error`` 判 ERROR。
        """
        spec = AdminSyncParams.model_validate(params.model_dump())
        desktop_index = root / _DESKTOP_INDEX_REL
        if not desktop_index.is_file():
            return RuleResult(
                rule="cdproxy-admin-sync",
                passed=True,
                details=f"{_DESKTOP_INDEX_REL} 未生成（跳过同步校验）",
                repro=_REPRO_CMD,
            )
        script_path = root / _SYNC_SCRIPT_REL
        if not script_path.is_file():
            return RuleResult(
                rule="cdproxy-admin-sync",
                passed=False,
                details="同步脚本缺失",
                violations=[
                    Violation(
                        rule="cdproxy-admin-sync.script-missing",
                        path=_SYNC_SCRIPT_REL,
                        message=f"未找到 Admin 同步脚本 {_SYNC_SCRIPT_REL}",
                    )
                ],
                repro=_REPRO_CMD,
            )
        try:
            proc = run(
                [sys.executable, _SYNC_SCRIPT_REL, "--check"],
                cwd=root,
                timeout=spec.timeout_seconds,
            )
        except (RuntimeError, TimeoutExpired) as exc:
            return RuleResult(
                rule="cdproxy-admin-sync",
                passed=False,
                details="Admin 同步校验执行异常",
                error=str(exc),
                repro=_REPRO_CMD,
            )
        if proc.returncode != 0:
            detail = (proc.stderr.strip() or proc.stdout.strip() or f"exit {proc.returncode}")[:300]
            return RuleResult(
                rule="cdproxy-admin-sync",
                passed=False,
                details="Admin 前端派生副本与 static/admin 不一致",
                violations=[
                    Violation(
                        rule="cdproxy-admin-sync.drift",
                        path="static/admin",
                        message=f"同步检查失败（{detail}），请运行 python3 scripts/sync_admin_frontend.py 重新同步",
                    )
                ],
                repro=_REPRO_CMD,
            )
        return RuleResult(
            rule="cdproxy-admin-sync",
            passed=True,
            details="static/admin 与 desktop/frontend 同步一致",
            repro=_REPRO_CMD,
        )


class CdproxyContractsModule(SkillModule):
    """``cdproxy-contracts`` 宿主技能注册清单。

    继承 :class:`~dev_harness.protocol.SkillModule` 并保持默认 ``stacks() -> None``（跨栈通用），
    确保无论当前命令仅运行单栈还是全栈门禁，本仓内生架构与同步契约均稳定装配生效。

    状态与生命周期：本类无可变实例状态，模块级单例 ``MODULE`` 在 ``load_skills`` 加载期
    由引擎反射读取并调用 :meth:`executors` 收集执行体清单。
    """

    @override
    def executors(self) -> list[RuleExecutor]:
        """返回本技能提供的自定义执行体实例列表。

        ``cdproxy-arch-dag`` 与 ``cdproxy-safety-rules`` 直接绑定框架内置 ``checkpoints``，
        此处仅需注册无法由静态声明原语表达的 :class:`AdminSyncExecutor`。

        Returns:
            list[RuleExecutor]: 单元素 ``AdminSyncExecutor`` 实例列表。
        """
        return [AdminSyncExecutor()]


MODULE = CdproxyContractsModule()
