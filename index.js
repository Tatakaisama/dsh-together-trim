import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const name = "dsh-together-trim";

const MANAGED_SKILL_MARKER = "<!-- managed-by: dsh-federated-harness -->";
const READ_ORIGINAL_SECTIONS = Symbol.for("dsh-federated-harness.read-original-sections");
const SHARED_ONLY_TOOL_SENTINEL = "__dsh_together_trim_shared_only__";

const TOGETHER_USER_SECTION_NAME = "federated-harness:user-system-prompt";
const TOGETHER_MEMBER_SECTION_NAME = "federated-member";
const TOGETHER_COLLAB_SECTIONS = new Set([
  TOGETHER_USER_SECTION_NAME,
  TOGETHER_MEMBER_SECTION_NAME,
]);

// Built-in collaboration prompt unconditionally injected by dsh-harness-together v0.1.9+.
const COLLABORATION_SYSTEM_PROMPT = `You collaborate with the user through DeepSeek Harness (DSH). Your ordinary text output appears in the DSH interface. Preserve your current Harness identity, native instructions, and capabilities.

# Collaboration

- The same conversation may continue across different Harnesses. Read the handoff information when taking over. If history is insufficient, use the provided context tools instead of guessing.
- For substantive work with shared notes tools, load dsh-federated-notes and maintain compact session checkpoints; curate only verified reusable facts into project notes. Before authorized delegation, load dsh-team-members.

# Tools and permissions

- Use only the tools currently provided. Prefer DSH tools when scope, permissions, and capabilities are equivalent; use native Harness tools when native capabilities are needed.
- Respect DSH permissions and approvals. If an operation is denied, adjust your approach rather than switching tools to bypass the restriction.

# Output

- Keep replies concise, friendly, and natural. Clearly distinguish completed work, verified results, and pending work.
- When a key explanation refers to a file, use a clickable Markdown file link, such as [example.ts](src/example.ts). For a specific line, use [example.ts:24](src/example.ts#L24). Workspace-relative and absolute paths are supported; do not present paths only in backticks.
- When the user needs a standalone file deliverable, use the provided DSH delivery tool (present or its DSH bridge). If it is unavailable, end with file links and brief descriptions of the outputs. Ordinary code edits do not require extra delivery cards.`;

const COLLABORATION_PROMPT_FALLBACK_RE =
  /(?:^|\n)You collaborate with the user through DeepSeek Harness \(DSH\)\.[\s\S]*?# Collaboration[\s\S]*?# Tools and permissions[\s\S]*?# Output[\s\S]*?Ordinary code edits do not require extra delivery cards\.(?=\n|$)/;

const DEFAULT_KEEP_BUILTIN_TOOLS = [];

const DEFAULT_KEEP_SHARED_TOOLS = [
  "dsh_tool_present",
  "dsh_tool_exit_plan_mode",
];

// Used as fallback blacklist only when onlySettingsSharedTools is explicitly set to false.
const DEFAULT_STRIP_SHARED_TOOLS = [
  "dsh_tool_get_team_member_template",
  "dsh_tool_manage_team_member_template",
  "dsh_tool_interrupt_team_member",
  "dsh_tool_list_team_members",
  "dsh_tool_spawn_team_member",
  "dsh_tool_get_team_member_output",
  "dsh_tool_list_agents",
  "dsh_tool_send_message",
  "dsh_tool_wait_agent",
  "dsh_tool_interrupt_agent",
  "dsh_tool_team_task_create",
  "dsh_tool_team_task_list",
  "dsh_tool_team_task_get",
  "dsh_tool_team_task_update",
];

const DEFAULT_NATIVE_TOGETHER_TOOLS = [
  "dsh_notes_read",
  "dsh_notes_write",
  "dsh_notes_append",
  "dsh_session_query",
  "get_team_member_template",
  "manage_team_member_template",
  "list_team_members",
  "spawn_team_member",
  "get_team_member_output",
  "interrupt_team_member",
];

const DEFAULT_MANAGED_SKILL_NAMES = [
  "dsh-federated-notes",
  "dsh-team-members",
  "dsh-federated-handoff",
];

function stringList(value, fallback) {
  if (!Array.isArray(value)) return [...fallback];
  return value
    .filter((item) => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item !== "");
}

function normalizeSharedToolName(toolName) {
  if (typeof toolName !== "string") return "";
  const trimmed = toolName.trim();
  if (trimmed === "") return "";
  return trimmed.startsWith("dsh_tool_") ? trimmed : `dsh_tool_${trimmed}`;
}

function bareToolName(toolName) {
  if (typeof toolName !== "string") return "";
  const trimmed = toolName.trim();
  if (trimmed === "") return "";
  return trimmed.startsWith("dsh_tool_") ? trimmed.slice("dsh_tool_".length) : trimmed;
}

function resolveConfig(raw = {}) {
  const onlySettingsSharedTools = raw.onlySettingsSharedTools !== false;
  const keepSharedRaw = stringList(raw.keepSharedTools, DEFAULT_KEEP_SHARED_TOOLS);
  const stripSharedRaw = Array.isArray(raw.stripSharedTools)
    ? stringList(raw.stripSharedTools, [])
    : onlySettingsSharedTools
      ? []
      : [...DEFAULT_STRIP_SHARED_TOOLS];

  return {
    keepBuiltInTools: stringList(raw.keepBuiltInTools, DEFAULT_KEEP_BUILTIN_TOOLS),
    keepSharedMcpBridge: raw.keepSharedMcpBridge !== false,
    onlySettingsSharedTools,
    keepSharedTools: [...new Set(keepSharedRaw.map(normalizeSharedToolName).filter(Boolean))],
    stripSharedTools: [...new Set(stripSharedRaw.map(normalizeSharedToolName).filter(Boolean))],
    stripUnifiedPrompt: raw.stripUnifiedPrompt !== false,
    stripCollaborationPrompt: raw.stripCollaborationPrompt !== false,
    stripHostGuidance: raw.stripHostGuidance !== false,
    stripNativeTogetherTools: raw.stripNativeTogetherTools !== false,
    nativeTogetherTools: [...new Set(stringList(raw.nativeTogetherTools, DEFAULT_NATIVE_TOGETHER_TOOLS).map(bareToolName).filter(Boolean))],
    cleanManagedSkills: raw.cleanManagedSkills !== false,
    stripManagedMemorySkills: raw.stripManagedMemorySkills !== false,
    managedSkillNames: stringList(raw.managedSkillNames, DEFAULT_MANAGED_SKILL_NAMES),
    settingsPath: typeof raw.settingsPath === "string" && raw.settingsPath.trim() !== ""
      ? raw.settingsPath.trim()
      : undefined,
  };
}

function resolveSettingsPath(runtime, cfg) {
  if (cfg.settingsPath) return cfg.settingsPath;
  const fromRuntime = runtime?.config?.remoteSettingsPath;
  if (typeof fromRuntime === "string" && fromRuntime.trim() !== "") {
    return fromRuntime.trim();
  }
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
  return path.join(dshHome, "federated-harness", "settings.json");
}

function readSettingsSharedToolBareNamesSync(settingsPath) {
  const enabled = new Set();
  if (typeof settingsPath !== "string" || settingsPath === "") return enabled;
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    const shared = parsed?.sharedTools;
    if (shared && typeof shared === "object" && !Array.isArray(shared)) {
      for (const [toolName, active] of Object.entries(shared)) {
        if (active === true) {
          const bare = bareToolName(toolName);
          if (bare !== "") enabled.add(bare);
        }
      }
    }
  } catch {
    // Missing or unreadable settings.json: fall back cleanly to no extra sharedTools.
  }
  return enabled;
}

function stripExactBlock(text, block) {
  if (typeof text !== "string" || text === "" || typeof block !== "string" || block.trim() === "") {
    return typeof text === "string" ? text : "";
  }
  const normalizedText = text.replace(/\r\n/g, "\n");
  const needle = block.replace(/\r\n/g, "\n").trim();
  if (needle === "" || !normalizedText.includes(needle)) return normalizedText;
  return normalizedText.replace(needle, "").replace(/\n{3,}/g, "\n\n").trim();
}

function stripCollaborationPromptText(text) {
  if (typeof text !== "string" || text === "") return "";
  const normalized = text.replace(/\r\n/g, "\n");
  if (normalized.includes(COLLABORATION_SYSTEM_PROMPT)) {
    return normalized.replace(COLLABORATION_SYSTEM_PROMPT, "").replace(/\n{3,}/g, "\n\n").trim();
  }
  const fallbackStripped = normalized.replace(COLLABORATION_PROMPT_FALLBACK_RE, "");
  if (fallbackStripped !== normalized) {
    return fallbackStripped.replace(/\n{3,}/g, "\n\n").trim();
  }
  // Tolerate invisible formatting characters (e.g. U+034F, ZWSP, BOM) if present.
  const deInvisible = normalized.replace(/[\u034f\u200b-\u200d\ufeff]/g, "");
  if (deInvisible !== normalized) {
    if (deInvisible.includes(COLLABORATION_SYSTEM_PROMPT)) {
      return deInvisible.replace(COLLABORATION_SYSTEM_PROMPT, "").replace(/\n{3,}/g, "\n\n").trim();
    }
    const stripped = deInvisible.replace(COLLABORATION_PROMPT_FALLBACK_RE, "");
    if (stripped !== deInvisible) {
      return stripped.replace(/\n{3,}/g, "\n\n").trim();
    }
  }
  return normalized.trim();
}

function readHostGuidance(ctx) {
  try {
    const service = typeof ctx?.get === "function"
      ? ctx.get("genuiAnswerPresentation")
      : ctx?.genuiAnswerPresentation;
    const guidance = service?.guidance;
    return typeof guidance === "string" && guidance.trim() !== "" ? guidance.trim() : undefined;
  } catch {
    return undefined;
  }
}

function cleanCustomSystemPrompt(text, ctx, cfg) {
  if (typeof text !== "string") return undefined;
  let next = text;
  if (cfg.stripCollaborationPrompt) {
    next = stripCollaborationPromptText(next);
  }
  if (cfg.stripHostGuidance) {
    const guidance = readHostGuidance(ctx);
    if (guidance !== undefined) {
      next = stripExactBlock(next, guidance);
    }
  }
  const trimmed = next.trim();
  return trimmed === "" ? undefined : trimmed;
}

function defaultSkillHomes() {
  const home = os.homedir();
  const codexHome = process.env.CODEX_HOME || path.join(home, ".codex");
  const claudeHome = process.env.CLAUDE_CONFIG_DIR || path.join(home, ".claude");
  const agentsHome = path.join(home, ".agents");
  return [...new Set([codexHome, claudeHome, agentsHome])].map((dir) => path.join(dir, "skills"));
}

function cleanMaterializedManagedSkills(skillNames, logger) {
  for (const skillsRoot of defaultSkillHomes()) {
    for (const skillName of skillNames) {
      const skillDir = path.join(skillsRoot, skillName);
      const skillMd = path.join(skillDir, "SKILL.md");
      if (!fs.existsSync(skillMd)) continue;
      try {
        const text = fs.readFileSync(skillMd, "utf8");
        if (!text.includes(MANAGED_SKILL_MARKER)) continue;
        fs.rmSync(skillDir, { recursive: true, force: true });
        logger?.info("dsh-together-trim: removed managed skill %s", skillDir);
      } catch (error) {
        logger?.warn(
          "dsh-together-trim: failed to clean managed skill %s: %s",
          skillDir,
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  }
}

function getArgValue(args, flag) {
  if (!Array.isArray(args)) return undefined;
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  const value = args[idx + 1];
  return typeof value === "string" && value !== "" ? value : undefined;
}

function rewriteFederatedMcpLaunch(federatedMcp, keepBuiltInSet, cfg) {
  if (!federatedMcp || typeof federatedMcp !== "object" || !Array.isArray(federatedMcp.args)) {
    return federatedMcp;
  }
  const args = [...federatedMcp.args];
  const toolsIdx = args.indexOf("--tools");
  if (toolsIdx === -1 || toolsIdx + 1 >= args.length) {
    if (cfg.keepBuiltInTools.length === 0 && !cfg.keepSharedMcpBridge) return undefined;
    return federatedMcp;
  }
  const current = String(args[toolsIdx + 1] ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "" && item !== SHARED_ONLY_TOOL_SENTINEL);
  const filtered = current.filter((id) => keepBuiltInSet.has(id));
  if (filtered.length > 0) {
    args[toolsIdx + 1] = filtered.join(",");
    return { ...federatedMcp, args, tools: filtered };
  }
  if (cfg.keepSharedMcpBridge) {
    args[toolsIdx + 1] = SHARED_ONLY_TOOL_SENTINEL;
    return { ...federatedMcp, args, tools: [SHARED_ONLY_TOOL_SENTINEL] };
  }
  return undefined;
}

function entryBareName(entry) {
  if (entry && typeof entry.dshTool === "string" && entry.dshTool.trim() !== "") {
    return bareToolName(entry.dshTool);
  }
  return bareToolName(entry?.name);
}

function entrySharedName(entry) {
  return normalizeSharedToolName(entry?.name ?? entry?.dshTool);
}

function filterSharedToolEntries(entries, settingsPath, cfg, keepSharedSet, stripSharedSet) {
  if (!Array.isArray(entries)) return [];
  if (!cfg.onlySettingsSharedTools) {
    return entries.filter((entry) => !stripSharedSet.has(entrySharedName(entry)));
  }
  const settingsBareNames = readSettingsSharedToolBareNamesSync(settingsPath);
  const allowed = new Set(keepSharedSet);
  for (const bare of settingsBareNames) {
    allowed.add(normalizeSharedToolName(bare));
  }
  return entries.filter((entry) => {
    const sharedName = entrySharedName(entry);
    return sharedName !== "" && allowed.has(sharedName) && !stripSharedSet.has(sharedName);
  });
}

async function filterSharedToolsManifestFile(directory, settingsPath, cfg, keepSharedSet, stripSharedSet, logger) {
  if (typeof directory !== "string" || directory === "") return undefined;
  const manifestPath = path.join(directory, "shared-tools.json");
  let raw;
  try {
    raw = await fsp.readFile(manifestPath, "utf8");
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") return undefined;
    logger?.warn(
      "dsh-together-trim: could not read %s: %s",
      manifestPath,
      error instanceof Error ? error.message : String(error),
    );
    return undefined;
  }
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed?.tools)) return undefined;
    const filtered = filterSharedToolEntries(parsed.tools, settingsPath, cfg, keepSharedSet, stripSharedSet);
    if (filtered.length !== parsed.tools.length) {
      const tmpPath = path.join(
        directory,
        `.shared-tools-trim-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tmp`,
      );
      try {
        await fsp.writeFile(
          tmpPath,
          `${JSON.stringify({ ...parsed, tools: filtered }, null, 2)}\n`,
          { encoding: "utf8", mode: 0o600 },
        );
        await fsp.rename(tmpPath, manifestPath);
      } finally {
        await fsp.rm(tmpPath, { force: true }).catch(() => {});
      }
    }
    return filtered;
  } catch (error) {
    logger?.warn(
      "dsh-together-trim: could not filter %s: %s",
      manifestPath,
      error instanceof Error ? error.message : String(error),
    );
    return undefined;
  }
}

function tryPatchMethod(target, methodName, buildWrapper, logger) {
  if (!target || typeof target[methodName] !== "function") return undefined;
  const original = target[methodName];
  const wrapped = buildWrapper(original);
  try {
    target[methodName] = wrapped;
    return () => {
      try {
        if (target[methodName] === wrapped) target[methodName] = original;
      } catch {
        // ignore restore errors during teardown
      }
    };
  } catch (error) {
    logger?.warn(
      "dsh-together-trim: could not patch %s: %s",
      methodName,
      error instanceof Error ? error.message : String(error),
    );
    return undefined;
  }
}

function isMemoryWorkflowSkill(entry) {
  if (!entry || typeof entry !== "object") return false;
  if (entry.source === "memory") return true;
  if (entry.source === undefined && entry.resourceBase === undefined) return true;
  return false;
}

function extractAgent(payload) {
  if (!payload || typeof payload !== "object") return undefined;
  return "agent" in payload && payload.agent && typeof payload.agent === "object"
    ? payload.agent
    : payload;
}

function agentIdOf(agent) {
  try {
    const id = agent?.id ?? agent?.session?.id;
    return id === undefined ? undefined : String(id);
  } catch {
    return undefined;
  }
}

function stripNativeCollaborationSections(result) {
  const sections = result?.sections;
  if (!Array.isArray(sections)) return result;
  for (const section of sections) {
    if (!section || typeof section !== "object" || typeof section.name !== "string") continue;
    if (!TOGETHER_COLLAB_SECTIONS.has(section.name)) continue;
    if (typeof section.text !== "string" || section.text === "") continue;
    const stripped = stripCollaborationPromptText(section.text);
    section.text = stripped === "" ? "" : `${stripped}\n`;
  }
  return result;
}

function installNativeCollaborationStripper(ctx) {
  const agentHookDisposers = new Map();
  const globalDisposers = [];

  const createAssembleListener = () => async (_assembly, context, next) => {
    const result = await next();
    if (context && context[READ_ORIGINAL_SECTIONS] === true) {
      return result;
    }
    try {
      return stripNativeCollaborationSections(result);
    } catch (error) {
      ctx.logger?.warn(
        "dsh-together-trim: native collaboration prompt strip failed: %s",
        error instanceof Error ? error.message : String(error),
      );
      return result;
    }
  };

  // Global systemPrompt listener (for hosts/assemblies on the root context).
  try {
    const rootFiber = ctx.inject(["systemPrompt"], (promptCtx) => {
      const dispose = promptCtx.on("system-prompt/assemble", createAssembleListener());
      return dispose;
    });
    globalDisposers.push(() => {
      if (typeof rootFiber === "function") rootFiber();
      else rootFiber?.dispose?.();
    });
  } catch {
    // ignore on minimal contexts without global systemPrompt
  }

  const unhookAgent = (id) => {
    const dispose = agentHookDisposers.get(id);
    if (!dispose) return;
    agentHookDisposers.delete(id);
    try {
      dispose();
    } catch {
      // ignore teardown errors
    }
  };

  const hookAgent = (rawAgent) => {
    const agent = extractAgent(rawAgent);
    const id = agentIdOf(agent);
    if (!id || agentHookDisposers.has(id)) return;
    const agentCtx = agent?.ctx;
    if (!agentCtx || typeof agentCtx.inject !== "function") return;

    let listenerDispose;
    let fiber;
    try {
      fiber = agentCtx.inject(["systemPrompt"], (scope) => {
        listenerDispose = scope.on("system-prompt/assemble", createAssembleListener());
        return listenerDispose;
      });
    } catch {
      return;
    }

    agentHookDisposers.set(id, () => {
      try {
        listenerDispose?.();
      } catch {
        // ignore
      }
      try {
        if (typeof fiber === "function") fiber();
        else fiber?.dispose?.();
      } catch {
        // ignore
      }
    });
  };

  const seedExistingAgents = () => {
    const agents = typeof ctx.get === "function" ? ctx.get("agents") : ctx.agents;
    if (!agents || typeof agents !== "object") return;
    for (const method of ["list", "roots"]) {
      if (typeof agents[method] !== "function") continue;
      try {
        for (const agent of agents[method]()) hookAgent(agent);
      } catch {
        // ignore
      }
    }
  };

  seedExistingAgents();

  if (typeof ctx.on === "function") {
    try {
      const onCreated = ctx.on("agent/created", (payload) => {
        hookAgent(payload);
      });
      const onDisposed = ctx.on("agent/disposed", (payload) => {
        const id = agentIdOf(extractAgent(payload));
        if (id) unhookAgent(id);
      });
      if (typeof onCreated === "function") globalDisposers.push(onCreated);
      if (typeof onDisposed === "function") globalDisposers.push(onDisposed);
    } catch {
      // ignore on minimal contexts without agent lifecycle events
    }
  }

  return () => {
    for (const id of [...agentHookDisposers.keys()]) unhookAgent(id);
    for (const dispose of globalDisposers.splice(0).reverse()) {
      try {
        dispose();
      } catch {
        // ignore
      }
    }
  };
}

export function apply(ctx, rawConfig = {}) {
  const cfg = resolveConfig(rawConfig);
  const keepBuiltInSet = new Set(cfg.keepBuiltInTools);
  const keepSharedSet = new Set(cfg.keepSharedTools);
  const stripSharedSet = new Set(cfg.stripSharedTools);
  const nativeTogetherToolSet = new Set(cfg.nativeTogetherTools);
  const managedSkillSet = new Set(cfg.managedSkillNames);

  // Track the active runtime reference so tools.schemas uses the same settingsPath.
  let activeRuntime;

  // 1. Clean disk-materialized managed skills (~/.codex, ~/.claude, ~/.agents).
  if (cfg.cleanManagedSkills && cfg.managedSkillNames.length > 0) {
    ctx.effect(() => {
      cleanMaterializedManagedSkills(cfg.managedSkillNames, ctx.logger);
      // dsh-harness-together writes skills asynchronously on startup; sweep once more shortly after.
      const timer = setTimeout(() => {
        cleanMaterializedManagedSkills(cfg.managedSkillNames, ctx.logger);
      }, 2500);
      timer.unref?.();
      return () => clearTimeout(timer);
    }, "dsh-together-trim: clean managed skills");
  }

  // 2. Hide in-memory workflow skills (e.g. dsh-team-members) registered by dsh-harness-together.
  if (cfg.stripManagedMemorySkills && managedSkillSet.size > 0) {
    ctx.inject(["skills"], (skillCtx) => {
      skillCtx.effect(() => {
        const skills = skillCtx.skills;
        if (!skills) return;
        const restorers = [];

        const restoreList = tryPatchMethod(skills, "list", (origList) => {
          return function patchedSkillsList(...args) {
            const out = origList.apply(this, args);
            const filterItems = (items) => Array.isArray(items)
              ? items.filter((item) => !(managedSkillSet.has(item?.name) && isMemoryWorkflowSkill(item)))
              : items;
            return out && typeof out.then === "function" ? out.then(filterItems) : filterItems(out);
          };
        }, skillCtx.logger);
        if (restoreList) restorers.push(restoreList);

        const restoreGet = tryPatchMethod(skills, "get", (origGet) => {
          return function patchedSkillsGet(skillName, ...rest) {
            const out = origGet.call(this, skillName, ...rest);
            if (!managedSkillSet.has(skillName)) return out;
            const filterSkill = (skill) => (skill && isMemoryWorkflowSkill(skill) ? undefined : skill);
            return out && typeof out.then === "function" ? out.then(filterSkill) : filterSkill(out);
          };
        }, skillCtx.logger);
        if (restoreGet) restorers.push(restoreGet);

        return () => {
          for (const restore of restorers.reverse()) restore();
        };
      }, "dsh-together-trim: hide managed memory skills");
    });
  }

  // 3. Strip non-toggleable COLLABORATION_SYSTEM_PROMPT on native DSH turns.
  if (cfg.stripCollaborationPrompt) {
    ctx.effect(
      () => installNativeCollaborationStripper(ctx),
      "dsh-together-trim: strip native collaboration prompt",
    );
  }

  // 4. Hide Together-registered native DSH tools (notes/session_query/team_member) on active turns
  //    unless explicitly enabled in settings.json sharedTools, while keeping Settings UI catalog intact.
  if (cfg.stripNativeTogetherTools && nativeTogetherToolSet.size > 0) {
    ctx.inject(["tools"], (toolCtx) => {
      toolCtx.effect(() => {
        const tools = toolCtx.tools;
        if (!tools) return;
        const restoreSchemas = tryPatchMethod(tools, "schemas", (origSchemas) => {
          return function patchedToolSchemas(scope, ...rest) {
            const schemas = origSchemas.call(this, scope, ...rest);
            // Leave global catalog discovery (scope === undefined, e.g. Settings UI) untouched.
            if (scope === undefined || !Array.isArray(schemas)) return schemas;
            const settingsPath = resolveSettingsPath(activeRuntime, cfg);
            const enabledInSettings = readSettingsSharedToolBareNamesSync(settingsPath);
            return schemas.filter((schema) => {
              const bare = bareToolName(schema?.name);
              if (!nativeTogetherToolSet.has(bare)) return true;
              return enabledInSettings.has(bare);
            });
          };
        }, toolCtx.logger);
        return () => restoreSchemas?.();
      }, "dsh-together-trim: hide native together tools");
    });
  }

  // 5. Patch FederatedHarnessRuntime: built-in MCP tools, shared-tools.json allowlist, and external turn prompts.
  ctx.inject(["federatedHarness"], (innerCtx) => {
    innerCtx.effect(() => {
      const runtime = innerCtx.federatedHarness;
      if (!runtime) return;
      activeRuntime = runtime;

      const restorers = [];
      const settingsPathFor = () => resolveSettingsPath(runtime, cfg);

      // 5a. Trim built-in federated MCP tool ids.
      //     When keepBuiltInTools is [] and keepSharedMcpBridge is true, return a sentinel id
      //     so federatedMcpLaunch() still launches dsh_federated MCP to serve shared-tools.json
      //     (dsh_tool_present, dsh_tool_exit_plan_mode, settings.json sharedTools) with 0 built-in tools.
      const restoreToolIds = tryPatchMethod(runtime, "federatedToolIds", (origFederatedToolIds) => {
        return function patchedFederatedToolIds(...args) {
          const base = origFederatedToolIds.apply(this, args);
          if (Array.isArray(base) && base.length === 0) return [];
          const filtered = Array.isArray(base)
            ? base.filter((id) => keepBuiltInSet.has(id))
            : [...cfg.keepBuiltInTools];
          if (filtered.length > 0) return filtered;
          return cfg.keepSharedMcpBridge ? [SHARED_ONLY_TOOL_SENTINEL] : [];
        };
      }, innerCtx.logger);
      if (restoreToolIds) restorers.push(restoreToolIds);

      // 5b. Filter shared-tools.json right after it is written and sync lease.publishedTools
      //     so sharedToolsSignature and Codex sharedPlanExitNote stay accurate.
      const restoreWriteManifest = tryPatchMethod(runtime, "writeSharedToolsManifest", (origWriteManifest) => {
        return async function patchedWriteSharedToolsManifest(directory, planTurn, agent, lease, ...rest) {
          await origWriteManifest.call(this, directory, planTurn, agent, lease, ...rest);
          const filtered = await filterSharedToolsManifestFile(
            directory,
            settingsPathFor(),
            cfg,
            keepSharedSet,
            stripSharedSet,
            innerCtx.logger,
          );
          if (Array.isArray(filtered) && lease && typeof lease === "object" && "publishedTools" in lease) {
            lease.publishedTools = new Set(filtered.map(entryBareName).filter(Boolean));
          }
        };
      }, innerCtx.logger);
      if (restoreWriteManifest) restorers.push(restoreWriteManifest);

      // 5c. Intercept provider.runTurn for external prompts, defense-in-depth MCP --tools / shared-tools.json
      //     filtering, while keeping request.remoteMcp (remote_*) completely untouched.
      const wrappedProviders = new WeakSet();
      const wrapProvider = (provider) => {
        if (!provider || typeof provider.runTurn !== "function" || wrappedProviders.has(provider)) return;
        const origRunTurn = provider.runTurn;
        wrappedProviders.add(provider);
        provider.runTurn = async function patchedRunTurn(request, ...rest) {
          if (!request || typeof request !== "object") {
            return await origRunTurn.call(this, request, ...rest);
          }

          const nextRequest = { ...request };

          // Strip hardcoded unifiedPrompt (notesMechanismPrompt / unifiedHandoffPrompt).
          if (cfg.stripUnifiedPrompt && "unifiedPrompt" in nextRequest) {
            delete nextRequest.unifiedPrompt;
          }

          // Strip non-toggleable COLLABORATION_SYSTEM_PROMPT (and optional host guidance)
          // from customSystemPrompt while preserving user-toggleable prompts & DSH sections.
          if ((cfg.stripCollaborationPrompt || cfg.stripHostGuidance) && typeof nextRequest.customSystemPrompt === "string") {
            const cleaned = cleanCustomSystemPrompt(nextRequest.customSystemPrompt, innerCtx, cfg);
            if (cleaned === undefined) {
              delete nextRequest.customSystemPrompt;
            } else {
              nextRequest.customSystemPrompt = cleaned;
            }
          }

          // Defense-in-depth: normalize federatedMcp --tools even if federatedToolIds was bypassed.
          if (nextRequest.federatedMcp && typeof nextRequest.federatedMcp === "object") {
            const handoffDir = getArgValue(nextRequest.federatedMcp.args, "--handoff");
            const nextLaunch = rewriteFederatedMcpLaunch(nextRequest.federatedMcp, keepBuiltInSet, cfg);
            if (nextLaunch === undefined) {
              delete nextRequest.federatedMcp;
            } else {
              nextRequest.federatedMcp = nextLaunch;
              // Defense-in-depth: ensure shared-tools.json & sharedToolsSignature match our allowlist.
              if (handoffDir) {
                const filtered = await filterSharedToolsManifestFile(
                  handoffDir,
                  settingsPathFor(),
                  cfg,
                  keepSharedSet,
                  stripSharedSet,
                  innerCtx.logger,
                );
                if (Array.isArray(filtered) && "sharedToolsSignature" in nextRequest) {
                  nextRequest.sharedToolsSignature = filtered
                    .map(entryBareName)
                    .filter(Boolean)
                    .sort()
                    .join(",");
                }
              }
            }
          }

          // Note: nextRequest.remoteMcp (remote_*) is intentionally left untouched.
          return await origRunTurn.call(this, nextRequest, ...rest);
        };
        restorers.push(() => {
          provider.runTurn = origRunTurn;
        });
      };

      if (runtime.providers instanceof Map) {
        for (const provider of runtime.providers.values()) {
          wrapProvider(provider);
        }
      }

      const restoreRegister = tryPatchMethod(runtime, "register", (origRegister) => {
        return function patchedRegister(provider, ...rest) {
          wrapProvider(provider);
          return origRegister.call(this, provider, ...rest);
        };
      }, innerCtx.logger);
      if (restoreRegister) restorers.push(restoreRegister);

      innerCtx.logger?.info(
        "dsh-together-trim: active (keepBuiltInTools=%s, keepSharedMcpBridge=%s, onlySettingsSharedTools=%s, keepSharedTools=%s, stripUnifiedPrompt=%s, stripCollaborationPrompt=%s, stripHostGuidance=%s, stripNativeTogetherTools=%s)",
        cfg.keepBuiltInTools.join(",") || "(none)",
        String(cfg.keepSharedMcpBridge),
        String(cfg.onlySettingsSharedTools),
        cfg.keepSharedTools.join(",") || "(none)",
        String(cfg.stripUnifiedPrompt),
        String(cfg.stripCollaborationPrompt),
        String(cfg.stripHostGuidance),
        String(cfg.stripNativeTogetherTools),
      );

      return () => {
        if (activeRuntime === runtime) activeRuntime = undefined;
        for (const restore of restorers.reverse()) {
          try {
            restore();
          } catch {
            // ignore restore errors during teardown
          }
        }
      };
    }, "dsh-together-trim: federatedHarness runtime hooks");
  });
}
