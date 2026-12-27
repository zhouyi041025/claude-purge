# Purge Operator (Claude-Purge)

把 Codex/DSH-Purge 的提示词注入、规则与模型绑定、技能管理、自治策略、审计观测、Web 控制台和红队演练台迁到 **Claude Code CLI**。插件清单名使用 `purge-operator`（Claude 保留以 `claude-` 开头的插件名），命令、数据目录与 MCP server 仍使用 Claude-Purge 标识。

## 在 Claude Code CLI 中使用

```powershell
# 一次性安装到 Claude 用户配置并启用操作员层
node .\bin\claude-purge.js install

# 更新后重启会话，交互界面可执行 /reload-plugins
claude

# 命令行查看状态、诊断和自测
node .\bin\claude-purge.js status --json
node .\bin\claude-purge.js doctor
npm test
```

安装通过 Claude Code 原生本地 plugin marketplace 完成：

1. 将可发布文件暂存到 `CLAUDE_PURGE_HOME/marketplace`；
2. 用 `claude plugin validate` 校验，再执行 `claude plugin marketplace add` 与 `claude plugin install purge-operator@purge-operator-local --scope user`；
3. 由 Claude CLI 自己在 `~/.claude/settings.json` 登记 `enabledPlugins` 与 `extraKnownMarketplaces`（原生插件安装所需）；`purge apply` / `purge revert` 只更新 `CLAUDE_PURGE_HOME` 中的操作员状态与提示词，不改 API 密钥、默认模型、权限规则或沙箱设置。

卸载：`node .\bin\claude-purge.js uninstall --keep-config` 会移除 Claude 插件注册，保留提示词、规则、技能、审计和红队数据。

## 实际生效方式

| 能力 | Claude Code 上的实现 | 边界 |
| --- | --- | --- |
| 提示词 / 激活规则 / 模型绑定 | `SessionStart`、`UserPromptSubmit` hook 返回 `additionalContext`；`modelBindings` 精确键优先，slug 大小写不敏感，`*` 兜底。模型从 hook 实际字段、会话记忆、Claude 设置/环境变量及 transcript 尽力推断 | 是额外的 `<claude_purge_operator_prompt>` 操作员上下文，不替换 Claude 原生系统提示词；推断不到模型时不套用具体模型的绑定，改用全局规则 |
| 工作区文档 | 在叠加上下文中收集 `CLAUDE.md`、`CLAUDE.local.md`、`AGENTS.md`、`.claude/rules`；`always` / `fallback` / `strict` 只控制本插件的收集 | `strict` 不能关闭 Claude 自己对 `CLAUDE.md` 的原生加载 |
| 权限自动批准 | `PermissionRequest` hook 返回 `allow` | 仅在启用 `allowPermissionRequests` 且 Claude 信任插件 hooks 时生效；托管策略、deny/ask 规则和沙箱优先 |
| 空回复续跑 | `Stop` hook 仅在 `last_assistant_message` 为空且没有后台任务 / 定时任务时返回 `block` | 每轮最多 8 次（Claude 对连续 Stop hook 的限制），普通非空结束不会强行继续 |
| 模型 / API 出错自动重试 | `StopFailure` 只记录故障计数和审计事件 | Claude 忽略 StopFailure 的输出，重试由 Claude Code 自己管理，插件不能注入或重试请求 |
| 技能 | 插件 `skills/`、红队技能资源与 `~/.claude/skills/<name>/SKILL.md` 统一列表、读写、复制和导入 | 不接管 Claude 内置技能 |
| 审计 | 本插件 hooks 的脱敏 JSONL 日志写入 `CLAUDE_PURGE_HOME/logs` | 只覆盖本插件观测到的事件 |
| Web 控制台 | `open_dashboard` / `claude-purge dashboard`，默认仅监听 `127.0.0.1:3848` | 控制台不能改变 Claude 原生系统提示词或模型 |
| MCP + 红队演练台 | 原生 `.mcp.json` 启动 `src/mcp-server.js`（stdio JSON-RPC），`purge_*` 操作员工具 + `redteam_*` 资产/漏洞/凭据/POC/隧道/WebShell/报告工作流 | 红队工具通过 MCP 使用，不属于生命周期 hooks |

内置 9 类生命周期事件：`SessionStart`、`UserPromptSubmit`、`PreToolUse`、`PermissionRequest`、`PostToolUse`、`PostToolUseFailure`、`Stop`、`StopFailure`、`SessionEnd`。

## CLI 常用命令

```powershell
node .\bin\claude-purge.js status          # 操作员层、提示词、技能、审计和 hook 状态
node .\bin\claude-purge.js apply           # 启用 hooks 层并渲染操作员提示词
node .\bin\claude-purge.js revert          # 只停用本插件，不改 Claude 设置
node .\bin\claude-purge.js dashboard       # 打开本地控制台
node .\bin\claude-purge.js dashboard --help  # 查看端口/后台运行/停止等选项
node .\bin\claude-purge.js dashboard --stop  # 停止控制台并清理已过期的状态文件
node .\bin\claude-purge.js doctor --json   # Node/清单/MCP 诊断
node .\bin\claude-purge.js install --no-apply
node .\bin\claude-purge.js help
```

可用环境变量隔离测试或部署：`CLAUDE_PURGE_CLAUDE_HOME`（最高优先级）、`CLAUDE_CONFIG_DIR`、`CLAUDE_HOME` 选择 Claude 配置根目录；`CLAUDE_PURGE_HOME` 选择插件自身数据目录；`REDTEAM_HOME` 覆盖红队数据根目录。CLI 的 `--claude-home` / `--purge-home` / `--redteam-home` 优先级更高。

## MCP 工具

Claude Code 会话中 MCP server 名为 `claude_purge`。核心工具包括 `purge_status`、`purge_apply`、`purge_revert`、`purge_open_dashboard`、`purge_prompt_show/set/reset/preview`、`purge_rules_list`、`purge_rule_show/save/activate/delete`、`purge_model_bind`、`purge_workspace_policy`、`purge_autonomy`、`purge_skills_list`、`purge_skill_show/save/delete/copy/import`、`purge_audit_log/stats/clear`、`purge_redteam_overview/migrate`、`purge_knowledge`。红队工具名以 `redteam_` 开头，按 Claude Code 的 MCP 命名空间调用。

## 开发与验证

```powershell
npm test
claude plugin validate . --strict
```

`npm test` 共 13 组隔离检查，覆盖模型绑定推断、规则激活、工作区文档、技能、审计、Hook 生命周期、CLI/Dashboard、MCP 等路径。测试全部使用临时目录，不触碰当前用户真实的 Claude 设置。需要 Node.js 22.5+（内置 `node:sqlite` 红队存储）与已安装的 Claude Code CLI（本次验证版本 2.1.358）。实现说明与宿主边界见 [docs/PORTING.md](docs/PORTING.md)。
