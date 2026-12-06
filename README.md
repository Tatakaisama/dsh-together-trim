# dsh-together-trim

面向 `dsh-harness-together` 的**零侵入本地 Cordis 伴生插件**。无需修改 `node_modules/dsh-harness-together` 内的任何文件，插件升级后自动继续生效。

## 默认精简内容

1. **内置 MCP 工具（11 个裁掉 10 个，仅保留 `dsh_open_file`）**：
   - 裁掉：`dsh_context_read`、`dsh_notes_read`、`dsh_notes_write`、`dsh_notes_append`、`dsh_session_query`、`dsh_skill_read`、`dsh_job_run`、`dsh_job_output`、`dsh_job_kill`、`dsh_goal_update`
   - 若把 `keepBuiltInTools` 设为 `[]`，则会直接跳过启动整个 `dsh-federated` MCP 服务。
2. **硬编码共享团队工具（3 个全部裁掉）**：
   - 裁掉：`dsh_tool_get_team_member_template`、`dsh_tool_manage_team_member_template`、`dsh_tool_interrupt_team_member`
   - 保留 `dsh_tool_present` 以及你在 `settings.json` 中自行开启的 `sharedTools`。
3. **硬编码提示词（全部置空，保留可配置提示词）**：
   - 拦截并移除 `unifiedPrompt`（即 `notesMechanismPrompt()` 与 `unifiedHandoffPrompt()`）。
   - 完整保留 `settings.json` 中的 `systemPromptAppend` 与 `harnessSystemPrompts`。
4. **托管技能 & 交接配置**：
   - 通过 `cordis.patch.yml` 关闭 `lightweightSessionReferences`、`handoff.injectNotesSkill`、`handoff.injectUnifiedSkill`，并将 `handoff.mode` 设为 `minimal`。
   - 启动时自动清理 `~/.agents/skills/`、`~/.claude/skills/`、`~/.codex/skills/` 下带有 DSH 托管标记的技能目录（不碰用户自建技能）。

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
    # 只保留需要的内置 MCP 工具；设为 [] 可彻底不启动 dsh-federated MCP
    keepBuiltInTools:
      - dsh_open_file
    stripSharedTools:
      - dsh_tool_get_team_member_template
      - dsh_tool_manage_team_member_template
      - dsh_tool_interrupt_team_member
    stripUnifiedPrompt: true
    cleanManagedSkills: true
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
- 外部 CLI 看到的 `dsh-federated` MCP 工具仅剩 `dsh_open_file` + `dsh_tool_present` + 你在 `sharedTools` 里开启的工具。
