/** Run pi file and shell tools inside Gondolin; mount host project at its CWD. */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { type BuildConfig, listSessions } from "@earendil-works/gondolin";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  getAgentDir,
  createBashTool,
  createEditTool,
  createReadTool,
  createWriteTool,
  loadProjectContextFiles,
} from "@earendil-works/pi-coding-agent";
import { assertHostDependencies } from "./dependencies.ts";
import { loadBuildConfig } from "./build-config.ts";
import { loadUserConfig, type UserConfig } from "./user-config.ts";
import { rebuildImage } from "./images.ts";
import {
  createGondolinBashOps,
  createGondolinEditOps,
  createGondolinReadOps,
  createGondolinWriteOps,
  guestWorkspacePath,
} from "./operations.ts";
import { createSandbox } from "./sandbox.ts";

type ContextFile = { path: string; content: string };

function createSandboxInstructionSelector(
  cwd: string,
  agentDir: string,
  replacement: ContextFile,
) {
  const configDir = path.resolve(agentDir);
  const fromAgentDir = (file: ContextFile) =>
    path.resolve(path.dirname(file.path)) === configDir;
  const normal = loadProjectContextFiles({ cwd, agentDir });
  const globalFile = normal.find(fromAgentDir);
  const normalPaths = new Set(normal.map((file) => file.path));
  // Pi can deduplicate a project alias against global AGENTS.md. Discover the
  // project view using the replacement file itself as a non-directory agentDir.
  const project = globalFile
    ? loadProjectContextFiles({ cwd, agentDir: replacement.path })
    : [];
  const aliasIndex = project.findIndex((file) => !normalPaths.has(file.path));
  const laterPaths = new Set(
    project.slice(aliasIndex + 1).map((file) => file.path),
  );

  return (contextFiles: ContextFile[]) => {
    const kept = contextFiles.filter((file) => !fromAgentDir(file));
    if (
      aliasIndex >= 0 &&
      contextFiles.some((file) => file.path === globalFile?.path) &&
      !kept.some((file) => file.path === project[aliasIndex].path)
    ) {
      const before = kept.findIndex((file) => laterPaths.has(file.path));
      kept.splice(before < 0 ? kept.length : before, 0, project[aliasIndex]);
    }
    return [replacement, ...kept];
  };
}

export default async function (pi: ExtensionAPI) {
  const agentDir = getAgentDir();
  let config: BuildConfig | null = null;
  let configError: Error | undefined;
  try {
    config = await loadBuildConfig(agentDir);
  } catch (error) {
    configError = error instanceof Error ? error : new Error(String(error));
  }
  let userConfig: UserConfig | null = null;
  let sandboxInstructions: ContextFile | undefined;
  let userConfigError: Error | undefined;
  try {
    userConfig = await loadUserConfig(agentDir);
    if (userConfig?.sandboxAgentsFile) {
      try {
        sandboxInstructions = {
          path: userConfig.sandboxAgentsFile,
          content: (
            await readFile(userConfig.sandboxAgentsFile, "utf8")
          ).replace(/^\uFEFF/, ""),
        };
      } catch (error) {
        throw new Error(
          `Cannot read sandboxAgentsFile: ${userConfig.sandboxAgentsFile}`,
          { cause: error },
        );
      }
    }
  } catch (error) {
    userConfigError = error instanceof Error ? error : new Error(String(error));
  }
  const mounts = userConfig?.mounts ?? [];
  const localCwd = process.cwd();
  const selectInstructions = sandboxInstructions
    ? createSandboxInstructionSelector(localCwd, agentDir, sandboxInstructions)
    : undefined;

  const localRead = createReadTool(localCwd);
  const localWrite = createWriteTool(localCwd);
  const localEdit = createEditTool(localCwd);
  const localBash = createBashTool(localCwd);

  pi.registerFlag("update-gondolin-image", {
    description: "Rebuild the custom Gondolin image",
    type: "boolean",
  });

  let sandboxEnabled = true;
  let pendingToggle = false;
  const { ensureVm, close } = createSandbox(
    localCwd,
    config,
    mounts,
    configError?.message,
    userConfigError?.message,
    userConfig?.secrets,
    userConfig?.guestOnlyDirectories,
    userConfig?.mountGitWorktreeMetadata,
  );

  async function toggleSandbox(ctx: ExtensionContext) {
    if (!sandboxEnabled) await ensureVm(ctx);
    sandboxEnabled = !sandboxEnabled;
    const mountPath = guestWorkspacePath(localCwd);
    const status = sandboxEnabled
      ? `Gondolin: on (mount ${mountPath})`
      : "Gondolin: off — tools and ! commands run on host";
    ctx.ui.setStatus(
      "gondolin",
      ctx.ui.theme.fg(sandboxEnabled ? "accent" : "warning", status),
    );
    ctx.ui.notify(status, sandboxEnabled ? "info" : "warning");
  }

  pi.registerCommand("sandbox", {
    description: "Toggle Gondolin sandbox on or off",
    handler: async (_args, ctx) => {
      await ctx.waitForIdle();
      await toggleSandbox(ctx);
    },
  });

  if (userConfig?.toggleHotkey) {
    pi.registerShortcut(userConfig.toggleHotkey, {
      description: "Toggle Gondolin sandbox on or off",
      handler: async (ctx) => {
        if (!ctx.isIdle()) {
          pendingToggle = true;
          ctx.ui.notify("Sandbox toggle queued until agent is idle.", "info");
          return;
        }
        await toggleSandbox(ctx);
      },
    });
  }

  pi.on("session_start", async (_event, ctx) => {
    if (pi.getFlag("update-gondolin-image") === true) {
      try {
        if (configError) throw configError;
        if (!config) {
          console.log("No Gondolin build config found; nothing to build.");
        } else {
          // ponytail: one session check; VM starts after check may race rebuild.
          if ((await listSessions()).some((session) => session.alive)) {
            throw new Error(
              "Gondolin sessions are active. Close all Gondolin sessions, then run `pi --update-gondolin-image --print` again.",
            );
          }
          await assertHostDependencies({
            buildImage: true,
            buildConfig: config,
            arch: config.arch,
            vmm: process.env.GONDOLIN_VMM,
          });
          const imagePath = await rebuildImage(config, agentDir);
          console.log(`Updated custom Gondolin image: ${imagePath}`);
        }
      } catch (error) {
        process.exitCode = 1;
        console.error(
          `Failed to update custom Gondolin image: ${error instanceof Error ? error.message : String(error)}`,
        );
      } finally {
        ctx.shutdown();
      }
      return;
    }

    // Start eagerly, but let Pi accept input while the VM boots.
    if (sandboxEnabled) {
      void ensureVm(ctx).catch((error: unknown) => {
        if (
          error instanceof Error &&
          error.message === "Gondolin sandbox shut down"
        ) {
          return;
        }
        console.error(
          `Failed to start Gondolin VM: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    }
  });

  pi.on("agent_settled", async (_event, ctx) => {
    if (!pendingToggle) return;
    pendingToggle = false;
    await toggleSandbox(ctx);
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    pendingToggle = false;
    await close(ctx);
  });

  pi.registerTool({
    ...localRead,
    async execute(id, params, signal, onUpdate, ctx) {
      if (!sandboxEnabled)
        return localRead.execute(id, params, signal, onUpdate);
      const { vm, mountRoots } = await ensureVm(ctx);
      const tool = createReadTool(localCwd, {
        operations: createGondolinReadOps(vm, localCwd, mountRoots),
      });
      return tool.execute(id, params, signal, onUpdate);
    },
  });

  pi.registerTool({
    ...localWrite,
    async execute(id, params, signal, onUpdate, ctx) {
      if (!sandboxEnabled)
        return localWrite.execute(id, params, signal, onUpdate);
      const { vm, mountRoots } = await ensureVm(ctx);
      const tool = createWriteTool(localCwd, {
        operations: createGondolinWriteOps(vm, localCwd, mountRoots),
      });
      return tool.execute(id, params, signal, onUpdate);
    },
  });

  pi.registerTool({
    ...localEdit,
    async execute(id, params, signal, onUpdate, ctx) {
      if (!sandboxEnabled)
        return localEdit.execute(id, params, signal, onUpdate);
      const { vm, mountRoots } = await ensureVm(ctx);
      const tool = createEditTool(localCwd, {
        operations: createGondolinEditOps(vm, localCwd, mountRoots),
      });
      return tool.execute(id, params, signal, onUpdate);
    },
  });

  pi.registerTool({
    ...localBash,
    async execute(id, params, signal, onUpdate, ctx) {
      if (!sandboxEnabled)
        return localBash.execute(id, params, signal, onUpdate);
      const { vm } = await ensureVm(ctx);
      const tool = createBashTool(localCwd, {
        operations: createGondolinBashOps(vm, localCwd),
      });
      return tool.execute(id, params, signal, onUpdate);
    },
  });

  // Run user `!` commands inside the VM too
  pi.on("user_bash", async (_event, ctx) => {
    if (!sandboxEnabled) return;
    const { vm } = await ensureVm(ctx);
    return { operations: createGondolinBashOps(vm, localCwd) };
  });

  // Instruction selection stays fixed even when tool execution switches to host.
  pi.on("before_agent_start", async (event, ctx) => {
    if (selectInstructions) {
      event.systemPromptOptions.contextFiles = selectInstructions(
        event.systemPromptOptions.contextFiles,
      );
    }
    if (!sandboxEnabled) {
      return selectInstructions
        ? { systemPrompt: event.systemPrompt }
        : undefined;
    }
    await ensureVm(ctx);
    event.systemPromptOptions.sections.cwd = `${localCwd} (Gondolin VM, mounted from host: ${localCwd})`;
    return { systemPrompt: event.systemPrompt };
  });
}
