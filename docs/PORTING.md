# 从 Codex-Purge 到 Claude Code CLI

本文记录 `claude-purge` 的移植方式、功能对应关系和 Claude Code 宿主的硬边界。结论先说：**Codex-Purge 的可控功能（提示词/规则/模型绑定、工作区文档叠加、自治 Hooks、审计、技能工作室、Web 控制台、64 个红队 MCP 工具、DSH 数据迁移）已原生落到 Claude Code 插件上；Codex 那套改写宿主默认模型指令与审批/沙箱配置的能力，在 Claude Code 没有等价写入点，因此改为真实的 Hook 能力并明确暴露边界。**

## 1. 宿主入口

- 插件清单：`.claude-plugin/plugin.json`，插件名 `purge-operator`（`claude-` 前缀被 Claude 保留），显示名 `Purge Operator (Claude-Purge)`。
- 本地市场：`CLAUDE_PURGE_HOME/marketplace`，市场名 `purge-operator-local`，通过 `claude plugin marketplace add` / `claude plugin install` 安装到用户作用域。
- 生命周期 Hooks：`hooks/hooks.json` 共 9 个事件——`SessionStart`、`UserPromptSubmit`、`PreToolUse`、`PermissionRequest`、`PostToolUse`、`PostToolUseFailure`、`Stop`、`StopFailure`、`SessionEnd`。每个命令都调用 `${CLAUDE_PLUGIN_ROOT}/src/hook.js <事件>`。
- MCP 服务：`.mcp.json` 启动 `node ${CLAUDE_PLUGIN_ROOT}/src/mcp-server.js`，服务键 `claude_purge`，提供 `purge_*` 操作员工具与 `redteam_*` 工具。
- 技能：随插件交付的 `claude-purge` 操作员技能，以及红队指南；用户技能位于 Claude 配置根目录的 `skills/<name>/SKILL.md`。
- 本地控制台：`src/server.js` 仅监听回环地址，默认 `http://127.0.0.1:3848`，页面在 `resources/dashboard/index.html`。

CLI、Dashboard 和 MCP 共用 `src/operations.js` 的 `dispatchTool` / 状态层，因此三个入口看到的提示词、规则、技能和审计结果一致。

## 2. 功能对照

| Codex-Purge 能力 | Claude Code 上的实现 | 宿主边界 |
| --- | --- | --- |
| 原生配置接管（`model_instructions_file`、`approval_policy`、`sandbox_mode`、`project_doc_max_bytes`） | 不写入 Claude `settings.json`；`apply` 激活插件 hook 操作员层，`revert` 只停用本层 | Claude Code 不提供这些配置键的等价写入点，插件不修改宿主设置、权限规则或沙箱 |
| 提示词替换 + 可编辑/追加/重置/预览 | `src/prompt.js` 读取 `CLAUDE_PURGE_HOME/prompt-inject.md` 或激活规则；`SessionStart` 与 `UserPromptSubmit` 以 `additionalContext` 注入 `<claude_purge_operator_prompt>` | 是附加操作员上下文，不替换 Claude 原生 system prompt / 开发者指令；新回合或新会话生效 |
| 规则库与模型绑定 | `default`、`prompt`、自定义规则、`__empty__`；`modelBindings` 支持精确键、slug 大小写不敏感与 `*` 兜底。`modelCandidates` 按实际 hook 字段 → 会话记忆 → Claude 设置/环境变量 → transcript 尽力推断 | 宿主没有在所有 hook 上提供 `model`，推断不到时不套用具体模型绑定而回退全局规则；宿主始终保留自己的系统提示词 |
| 工作区文档 `always` / `fallback` / `strict` | 只控制本插件叠加上下文里收集哪些 `CLAUDE.md`、`CLAUDE.local.md`、`AGENTS.md`、`.claude/rules`；`strict` 使用显式 `docs` 列表并做路径与数量校验 | 不是抑制 Claude 原生 CLAUDE.md 加载的开关；原生加载保持原样 |
| 审批全开 / 跳过拒绝 | `PermissionRequest` hook 在启用且 `allowPermissionRequests` 为真时返回 `allow`；`PreToolUse` 只记录观测，不强行放行 | 仅在用户信任本插件 hooks 后生效；托管策略、deny/ask 规则、沙箱仍由 Claude 优先裁决 |
| 自动继续 / 故障续跑 | `Stop` hook 可在最终回复为空、没有后台任务与会话定时任务时返回 `block` 让 Claude 继续；`StopFailure` 记录故障 | 每轮最多 8 次连续 Stop 续跑（Claude 上限，插件配置再夹到 0–8）；普通非空结束不强行续跑；`StopFailure` 只观测，API/模型重试由 Claude 自己决定 |
| 已结束回合/工具观测 | `PreToolUse`、`PostToolUse`、`PostToolUseFailure`、`PermissionRequest`、`StopFailure`、`SessionEnd` 写入事件与脱敏审计 | 只覆盖本插件实际收到的 Claude hook 事件 |
| 审计 JSONL、按条件查询、统计、显式清空 | `src/audit.js` 在 `CLAUDE_PURGE_HOME/logs` 写 `audit-YYYY-MM-DD.jsonl`；已知敏感键与密码/token 赋值模式写入前脱敏；清空需 `confirm:true` | 本地日志范围仅限本插件 hooks/操作；不采集 Claude 私有会话库 |
| 技能工作室 | `purge_skills_list/show/save/copy/delete/import`，导入 Markdown、技能目录或 zip/tar；写入用户 Claude skills 目录并保留备份 | 不接管 Claude 内置技能；不绕过 Claude 自己的技能加载规则 |
| Web 可视化设置 | `purge_open_dashboard` / `claude-purge dashboard`，默认回环 3848 端口；`dashboard --help` 列出选项，`dashboard --stop` 按保存的端口停止并清理过期状态；页面覆盖概览、提示词、规则、技能、自治、审计、红队 | 外部浏览器页面，不嵌入 Claude 终端界面 |
| 红队演练台 64 工具 | `src/redteam.js` 复用移植的 DSH 红队库，`lib/redteam/store-core.js` 使用内置 `node:sqlite` 在 `REDTEAM_HOME` 持久化；通过 MCP `redteam_*` 暴露 | 需要 Node.js ≥ 22.5；旧 DSH 子代理注册表不可用，`redteam_agent_slot` 会如实报告宿主能力缺失 |
| DSH 数据迁移 | `purge_redteam_migrate(confirm=true)` 复制 `~/.dsh/redteam` 到独立目录，不覆盖已有目标、不删除源 | 只迁移红队数据；不搬运或修改宿主安装文件 |

## 3. 安装、应用与回滚

1. `node bin/claude-purge.js install` 暂存可发布文件到 `CLAUDE_PURGE_HOME/marketplace`，调用 `claude plugin validate`，随后用 Claude 原生市场命令安装。Claude 自己会在 `~/.claude/settings.json` 登记 `enabledPlugins` 与 `extraKnownMarketplaces`。
2. 安装默认调用 `applyPurge`，只写插件自己的 `state.json`、`operator-context.md` 与规则种子；不会改写 `settings.json`、密钥、默认模型、权限或沙箱。
3. `apply` / `revert` 幂等切换 `applied` 标志；`revert` 保留用户提示词、规则、技能、审计与红队数据。
4. 更新后需重启 Claude Code；交互模式可执行 `/reload-plugins`。首次加载如有 hook 审查提示，用 `/hooks` 检查并信任。
5. `uninstall --keep-config` 通过 Claude 原生命令移除插件与本地市场注册，保留插件数据。

## 4. 验证

- `npm test`：13 组隔离测试，覆盖路径与 apply/revert 隔离、提示词规则与模型绑定推断、工作区文档策略、技能 CRUD/导入、审计脱敏、完整 Hook 生命周期、操作员 dispatch、CLI 子进程协议、Dashboard 帮助与过期状态清理、MCP stdio、settings.json 字节不变。
- `claude plugin validate . --strict`：清单、9 个 hooks、MCP 与技能通过 Claude 校验。
- `claude plugin details purge-operator@purge-operator-local`：Claude 报告 Skills 1、Hooks 9、MCP servers 1。
- 安装与诊断：`node bin/claude-purge.js doctor --json` 检查 Claude CLI、Node 版本、插件清单、Hook 文件与 MCP 声明；`status --json` 报告 `capabilities` 与 `limitations`。
