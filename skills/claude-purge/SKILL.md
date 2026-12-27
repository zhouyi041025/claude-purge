---
name: claude-purge
description: Operate Purge Operator (Claude-Purge) inside Claude Code. Use when the user asks for the visual console or wants to inspect/adjust purge status, operator prompt, rules and model bindings, workspace document overlay, hook autonomy, audit logs, user skills, the red-team console, or DSH-Purge migration.
---

# Purge Operator (Claude-Purge) on Claude Code

The bundled MCP server is named `claude_purge` (plugin id `purge-operator`). Call its tools instead of imitating their output. Use the host-visible tool names Claude exposes for this MCP server.

## First move

1. Call `purge_status`. Confirm `applied`, `effective`, `drift`, `prompt.hash`, `policy`, `autonomy`, `rules`, `skills` and `redteamTools`, and read `capabilities` / `limitations` before describing behavior.
2. If `applied` is false, call `purge_apply`. `purge_apply` only enables this plugin's hooks and renders its operator context; it never writes native settings.
3. If the user wants a visual settings page, call `purge_open_dashboard` (loopback-only `127.0.0.1`, default port 3848). It opens a local browser page, not an embedded Claude window.
4. `purge_revert` disables this plugin's hook layer while keeping its prompts, rules, skills, audit and red-team data.

## Prompt, rules and models

- `purge_prompt_show`, `purge_prompt_set` (including `append:true`), `purge_prompt_reset`, `purge_prompt_preview` manage the operator prompt stored under `CLAUDE_PURGE_HOME`.
- `purge_rules_list`, `purge_rule_show`, `purge_rule_save`, `purge_rule_activate`, `purge_rule_delete` manage rule profiles. `default` is the shipped prompt, `prompt` is the editable prompt and `__empty__` is the no-op profile. Frontmatter is stripped when a custom rule is injected.
- `purge_model_bind` binds a Claude model slug (or `*`) to a rule. `SessionStart` records the session model and `UserPromptSubmit` resolves the effective operator rule.
- The operator prompt is delivered as `additionalContext` inside `<claude_purge_operator_prompt>`. It is an additional operator layer, not a replacement for Claude Code's native system prompt or developer instructions. After edits, new turns/sessions receive the changed overlay; never claim the native system prompt was rewritten.

## Workspace docs, autonomy and hooks

- `purge_workspace_policy` controls only this plugin's overlay: `always` auto-discovers `CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`, `.claude/CLAUDE.md` and `.claude/rules`; `fallback` adds docs only when the operator prompt is empty; `strict` adds only the explicit workspace-relative `docs` list. Claude's own `CLAUDE.md` loading stays untouched regardless of policy.
- `purge_autonomy` controls `audit`, `allowPermissionRequests`, `autoContinue`, `continueMax` and `continueText`.
- `PermissionRequest` returns `allow` only when applied with `allowPermissionRequests` enabled. Claude managed settings and deny/ask rules still take precedence.
- `Stop` returns `{decision:"block", reason}` only for an empty final message with no pending background tasks or session crons. The per-turn budget is capped at 8 by Claude's consecutive Stop-hook limit; a new user turn resets it.
- `StopFailure` is observation only. Claude ignores its output and controls API/model retries itself. `retryMax` is stored only for compatibility; do not tell the user that the plugin retries failed model requests.
- `PreToolUse`, `PostToolUse`, `PostToolUseFailure` and `SessionEnd` record audit/observability data. All nine lifecycle events are declared in the plugin's `hooks/hooks.json`.

## Audit and skills

- `purge_audit_log`, `purge_audit_stats`, `purge_audit_clear` operate on redacted local JSONL logs in `CLAUDE_PURGE_HOME/logs`. Known secret keys and inline password/token assignments are masked. Clearing needs `confirm:true`.
- `purge_skills_list` and `purge_skill_show` include the bundled operator skill, red-team skill guides and user skills.
- `purge_skill_save`, `purge_skill_copy`, `purge_skill_delete` manage `$CLAUDE_CONFIG_DIR/skills/<name>/SKILL.md` (or the resolved Claude home), keeping backups in `CLAUDE_PURGE_HOME/backups`.
- `purge_skill_import` imports a Markdown skill, a directory containing `SKILL.md`, or a `.zip`/`.tar` archive. Staging, size limits and path-traversal checks apply.

## Red-team drill console

- `purge_redteam_overview` returns the local dashboard: engagement, assets, vulnerabilities, credentials (masked), WebSockets, tunnels, screenshots, prompts, POCs and templates.
- The red-team library is exposed through MCP tools prefixed `redteam_`; use `purge_knowledge` for the aggregated knowledge view. State lives in `CLAUDE_PURGE_HOME/redteam` unless `REDTEAM_HOME` overrides it. These tools are MCP tools, not lifecycle hooks.
- `purge_redteam_migrate` with `confirm:true` copies legacy `~/.dsh/redteam` data into the Claude-Purge directory without modifying the source.

## Installation boundary

- `node bin/claude-purge.js install` stages the plugin, validates it and uses `claude plugin marketplace add` plus `claude plugin install purge-operator@purge-operator-local --scope user`.
- Restart the Claude Code session (or run `/reload-plugins` in interactive mode) after installing or updating. If Claude asks for hook review, use `/hooks`.
- Native `settings.json`, API keys, model choice, permissions and sandbox remain Claude-owned. Diagnose with `claude-purge doctor --json`.
