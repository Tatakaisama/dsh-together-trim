import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const name = "dsh-together-trim";

const MANAGED_SKILL_MARKER = "<!-- managed-by: dsh-federated-harness -->";

const DEFAULT_KEEP_BUILTIN_TOOLS = ["dsh_open_file"];

const DEFAULT_STRIP_SHARED_TOOLS = [
  "dsh_tool_get_team_member_template",
  "dsh_tool_manage_team_member_template",
  "dsh_tool_interrupt_team_member",
];

const DEFAULT_MANAGED_SKILL_NAMES = [
  "dsh-federated-notes",
  "dsh-team-members",
  "dsh-federated-handoff",
];

function resolveConfig(raw = {}) {
  return {
    keepBuiltInTools: Array.isArray(raw.keepBuiltInTools)
      ? raw.keepBuiltInTools.filter((item) => typeof item === "string" && item.trim() !== "")
      : DEFAULT_KEEP_BUILTIN_TOOLS,
    stripSharedTools: Array.isArray(raw.stripSharedTools)
      ? raw.stripSharedTools.filter((item) => typeof item === "string" && item.trim() !== "")
      : DEFAULT_STRIP_SHARED_TOOLS,
    stripUnifiedPrompt: raw.stripUnifiedPrompt !== false,
    cleanManagedSkills: raw.cleanManagedSkills !== false,
    managedSkillNames: Array.isArray(raw.managedSkillNames)
      ? raw.managedSkillNames.filter((item) => typeof item === "string" && item.trim() !== "")
      : DEFAULT_MANAGED_SKILL_NAMES,
  };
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

export function apply(ctx, rawConfig = {}) {
  const cfg = resolveConfig(rawConfig);
  const stripSharedSet = new Set(cfg.stripSharedTools);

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

  ctx.inject(["federatedHarness"], (innerCtx) => {
    innerCtx.effect(() => {
      const runtime = innerCtx.federatedHarness;
      if (!runtime) return;

      const restorers = [];

      // 1. Trim built-in federated MCP tool ids (keeps only keepBuiltInTools; [] skips MCP launch completely).
      if (typeof runtime.federatedToolIds === "function") {
        const origFederatedToolIds = runtime.federatedToolIds;
        const keepSet = new Set(cfg.keepBuiltInTools);
        runtime.federatedToolIds = function patchedFederatedToolIds(...args) {
          const base = origFederatedToolIds.apply(this, args);
          return Array.isArray(base) ? base.filter((id) => keepSet.has(id)) : [...cfg.keepBuiltInTools];
        };
        restorers.push(() => {
          runtime.federatedToolIds = origFederatedToolIds;
        });
      }

      // 2. Strip hardcoded team template/interrupt tools from shared-tools.json right after it is written.
      if (typeof runtime.writeSharedToolsManifest === "function" && stripSharedSet.size > 0) {
        const origWriteManifest = runtime.writeSharedToolsManifest;
        runtime.writeSharedToolsManifest = async function patchedWriteSharedToolsManifest(directory, ...rest) {
          await origWriteManifest.call(this, directory, ...rest);
          if (typeof directory !== "string" || directory === "") return;
          const manifestPath = path.join(directory, "shared-tools.json");
          try {
            const parsed = JSON.parse(await fsp.readFile(manifestPath, "utf8"));
            if (!Array.isArray(parsed?.tools)) return;
            const filtered = parsed.tools.filter((entry) => !stripSharedSet.has(entry?.name));
            if (filtered.length !== parsed.tools.length) {
              await fsp.writeFile(manifestPath, `${JSON.stringify({ ...parsed, tools: filtered }, null, 2)}\n`, "utf8");
            }
          } catch (error) {
            innerCtx.logger?.warn(
              "dsh-together-trim: could not filter %s: %s",
              manifestPath,
              error instanceof Error ? error.message : String(error),
            );
          }
        };
        restorers.push(() => {
          runtime.writeSharedToolsManifest = origWriteManifest;
        });
      }

      // 3. Strip hardcoded unifiedPrompt (notesMechanismPrompt / unifiedHandoffPrompt) while preserving customSystemPrompt.
      if (cfg.stripUnifiedPrompt) {
        const wrappedProviders = new WeakSet();
        const wrapProvider = (provider) => {
          if (!provider || typeof provider.runTurn !== "function" || wrappedProviders.has(provider)) return;
          const origRunTurn = provider.runTurn;
          wrappedProviders.add(provider);
          provider.runTurn = function patchedRunTurn(request, ...rest) {
            if (request && typeof request === "object" && "unifiedPrompt" in request) {
              const nextRequest = { ...request };
              delete nextRequest.unifiedPrompt;
              return origRunTurn.call(this, nextRequest, ...rest);
            }
            return origRunTurn.call(this, request, ...rest);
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

        if (typeof runtime.register === "function") {
          const origRegister = runtime.register;
          runtime.register = function patchedRegister(provider, ...rest) {
            wrapProvider(provider);
            return origRegister.call(this, provider, ...rest);
          };
          restorers.push(() => {
            runtime.register = origRegister;
          });
        }
      }

      innerCtx.logger?.info(
        "dsh-together-trim: active (keepBuiltInTools=%s, stripSharedTools=%d, stripUnifiedPrompt=%s)",
        cfg.keepBuiltInTools.join(",") || "(none)",
        cfg.stripSharedTools.length,
        String(cfg.stripUnifiedPrompt),
      );

      return () => {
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
