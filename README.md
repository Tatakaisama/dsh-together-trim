# dsh-together-trim

面向 `dsh-harness-together`（支持 `v0.1.9+`）的**零侵入本地 Cordis 伴生插件**。无需修改 `node_modules/dsh-harness-together` 内的任何文件，插件升级后自动继续生效。

## 默认保留与精简内容

**默认保留**：
- `settings.json` 中显式开启为 `true` 的 `sharedTools`；
- `dsh_tool_present` 与 `dsh_tool_exit_plan_mode`（Codex Plan 模式及其配套的退出提示）；
- `remoteMcp`（`remote_*` 远程工作区工具，原样透传）；
- 所有用户可开关的提示词：`systemPromptAppend`、`harnessSystemPrompts`、`dshPromptSections`。

**默认精简**：
1. **内置 MCP 工具（11 个全部裁掉，含 `dsh_open_file`）**：
   - 裁掉：`dsh_context_read`、`dsh_notes_read`、`dsh_notes_write`、`dsh_notes_append`、`dsh_open_file`、`dsh_session_query`、`dsh_skill_read`、`dsh_job_run`、`dsh_job_output`、`dsh_job_kill`、`dsh_goal_update`。
   - 默认 `keepSharedMcpBridge: true`：当 `keepBuiltInTools: []` 时，通过哨兵 `--tools` 参数让 `dsh-federated` MCP 进程**暴露 0 个内置工具**，但仍保持运行以提供 `shared-tools.json` 共享工具；若将 `keepSharedMcpBridge` 设为 `false` 且 `keepBuiltInTools: []`，才会彻底不启动 `dsh-federated` MCP。
2. **共享工具严格白名单（`onlySettingsSharedTools: true`）**：
   - 仅保留 `keepSharedTools`（默认 `dsh_tool_present`、`dsh_tool_exit_plan_mode`）以及你在 `settings.json` 的 `sharedTools` 中设为 `true` 的工具；自动裁掉所有未开启的自动桥接团队/任务工具（`dsh_tool_get_team_member_template`、`dsh_tool_manage_team_member_template`、`dsh_tool_interrupt_team_member`、`dsh_tool_list_team_members`、`dsh_tool_spawn_team_member`、`dsh_tool_get_team_member_output`、`dsh_tool_list_agents`、`dsh_tool_send_message`、`dsh_tool_wait_agent`、`dsh_tool_interrupt_agent`、`dsh_tool_team_task_*` 等），并同步更新 `lease.publishedTools` 与 `sharedToolsSignature`。
3. **不可开关的硬编码提示词（外部与原生 DSH 双端剥离，保留所有可开关提示词）**：
   - 移除外部回合的 `unifiedPrompt`（`notesMechanismPrompt()` / `unifiedHandoffPrompt()`）。
   - 移除 `v0.1.9+` 强制注入的内置协作提示词 `COLLABORATION_SYSTEM_PROMPT`（同时剥离外部 `customSystemPrompt` 及原生 DSH 的 `federated-harness:user-system-prompt` / `federated-member` 段；若外部 `customSystemPrompt` 剥离后为空则删除该字段，避免 ACP 创建临时 `dsh-acp-rules-*` 目录）。
   - 移除宿主自动注入的 `genuiAnswerPresentation.guidance`（`stripHostGuidance: true`）。
   - 完整保留 `settings.json` 中的 `systemPromptAppend`、`harnessSystemPrompts` 与 `dshPromptSections`。
4. **原生 DSH 额外工具 & 托管技能**：
   - `stripNativeTogetherTools: true`：在活跃回合中隐藏 `dsh-harness-together` 注册的 10 个原生工具（`dsh_notes_read/write/append`、`dsh_session_query`、6 个团队成员工具），除非已在 `settings.json` `sharedTools` 中显式开启；设置页全局工具目录不受影响。
   - 通过 `cordis.patch.yml` 关闭 `lightweightSessionReferences`、`handoff.injectNotesSkill`、`handoff.injectUnifiedSkill`，并将 `handoff.mode` 设为 `minimal`。
   - 启动时清理 `~/.agents/skills/`、`~/.claude/skills/`、`~/.codex/skills/` 下带有 DSH 托管标记的技能目录，并隐藏内存注册的托管工作流技能（如 `dsh-team-members`，不碰用户自建技能）。

> **说明**：Codex 桌面端附着（`attachedOwner`）若回退到静态 `config.toml`（`--sessions-root` 模式），其内置工具列表硬编码在 `federated-mcp.mjs` 中；普通受管 Codex 回合通过命令行 `-c mcp_servers.dsh_federated.args=...` 覆盖，不受影响。

## 在新 DSH 环境中的安装与配置步骤

### 1. 复制插件并安装到 DSH Profile
将整个 `dsh-together-trim` 文件夹放到目标机器（例如 `~/.dsh/local-plugins/dsh-together-trim`），然后在你的 DSH profile 目录（如 `~/.dsh/profiles/desktop`）执行：

```bash
pnpm add file:../../local-plugins/dsh-together-trim
```

### 2. 在 profile 的 `package.json` 中启用为 bundle（方式 A，推荐）
编辑 `~/.dsh/profiles/desktop/package.json`，把 `"dsh-together-trim"` 追加到 `dsh.profile.bundles` 末尾（确保在 `"dsh-harness-together"` 之后）：

```json
"bundles": [
  "...",
  "dsh-harness-together",
  "dsh-together-trim"
]
```

> **或者方式 B（不改 `package.json` 的 `bundles`）**：直接在 `~/.dsh/profiles/desktop/cordis.patch.yml` 末尾手动加入 `dsh-harness-together` 与 `dsh-together-trim` 配置块（见下方示例）。

### 3. 在 `cordis.patch.yml` 中按需微调配置
`~/.dsh/profiles/desktop/cordis.patch.yml`（会覆盖 bundle 默认值，且跨更新持久保留）：

```yaml
- id: dsh-harness-together
  name: dsh-harness-together
  config:
    lightweightSessionReferences: false
    handoff:
      mode: minimal
      injectUnifiedSkill: false
      injectNotesSkill: false
    # 可选：把不用的外部 CLI 关掉
    # zcode: { enabled: false }
    # copilot: { enabled: false }
    # opencode: { enabled: false }
    # cursor: { enabled: false }
    # grok: { enabled: false }

- id: dsh-together-trim
  name: dsh-together-trim
  config:
    # 只保留需要的内置 MCP 工具；设为 [] 裁掉全部 11 个内置工具（含 dsh_open_file）
    keepBuiltInTools: []
    # true：仍启动 dsh-federated MCP 仅承载 shared-tools.json；设为 false 且 keepBuiltInTools: [] 时彻底不启动
    keepSharedMcpBridge: true
    # 白名单模式：仅保留 keepSharedTools + settings.json 中开启的 sharedTools
    onlySettingsSharedTools: true
    keepSharedTools:
      - dsh_tool_present
      - dsh_tool_exit_plan_mode
    # 仅剥离不可开关的硬编码提示词，保留可开关的 systemPromptAppend / harnessSystemPrompts / dshPromptSections
    stripUnifiedPrompt: true
    stripCollaborationPrompt: true
    stripHostGuidance: true
    stripNativeTogetherTools: true
    cleanManagedSkills: true
    stripManagedMemorySkills: true
```

### 4. 配置 `~/.dsh/federated-harness/settings.json`

```json
{
  "dshRemoteMode": "native",
  "systemPromptAppend": {
    "enabled": false,
    "text": ""
  },
  "handoff": {
    "mode": "minimal"
  },
  "sharedTools": {}
}
```

- 需要自己写通用系统提示词时，把 `systemPromptAppend.enabled` 改为 `true` 并填写 `text`；或添加 `harnessSystemPrompts` 按 CLI 单独配置。
- 需要 `todo_write` / `ask_user_question` / `get_goal` / `create_goal` / `update_goal` 时，在 `sharedTools` 中按需设为 `true` 即可。

### 5. 重启 DSH 验证
重启 DSH 后，向外部 CLI 发一条消息即可确认：
- `~/.agents/skills/`、`~/.claude/skills/`、`~/.codex/skills/` 下不再有 `dsh-federated-notes` 和 `dsh-team-members`；
- 外部 CLI 看到的 `dsh-federated` MCP 工具仅剩 `dsh_tool_present`、`dsh_tool_exit_plan_mode`（Codex Plan 模式）以及你在 `sharedTools` 里开启的工具；远程工作区仍保留 `remote_*`；
- 提示词中不再注入内置只读协作协议与 `unifiedPrompt`，仅保留你在设置中开启的提示词。
