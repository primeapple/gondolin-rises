import { realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type BuildConfig,
  type HttpHooks,
  RealFSProvider,
  ShadowProvider,
  type VirtualProvider,
  VM,
  createHttpHooks,
  getDefaultBuildConfig,
  loadAssetManifest,
} from "@earendil-works/gondolin";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { assertHostDependencies } from "./dependencies.ts";
import { findLinkedWorktree, verifyLinkedWorktree } from "./git-worktree.ts";
import { getStartupImage } from "./images.ts";
import { guestWorkspacePath } from "./operations.ts";
import { createOwnershipProvider } from "./ownership-provider.ts";
import type { UserSecret } from "./user-config.ts";

export function createSandbox(
  localCwd: string,
  config: BuildConfig | null,
  configuredMounts: readonly string[],
  configError?: string,
  mountsError?: string,
  configuredSecrets: Readonly<Record<string, UserSecret>> = {},
  guestOnlyDirectories: readonly string[] = [],
  mountGitWorktreeMetadata = false,
) {
  const hostUid = process.geteuid?.();
  const hostGid = process.getegid?.();
  type RunningSandbox = { vm: VM; mountRoots: readonly string[] };
  let running: RunningSandbox | null = null;
  let vmStarting: Promise<RunningSandbox> | null = null;
  const imageNoticesShown = new Set<string>();
  let stopped = false;
  let closing: Promise<void> | null = null;

  async function ensureVm(ctx?: ExtensionContext) {
    if (stopped) throw new Error("Gondolin sandbox shut down");
    if (running) return running;
    if (vmStarting) return vmStarting;

    vmStarting = (async () => {
      if (mountsError) {
        ctx?.ui.notify(mountsError, "error");
        throw new Error(mountsError);
      }
      let secretEnv: Record<string, string> = {};
      let httpHooks: HttpHooks | undefined;
      const secrets: Record<string, { value: string; hosts: string[] }> = {};
      for (const [name, { hostEnv, hosts }] of Object.entries(
        configuredSecrets,
      )) {
        const value = process.env[hostEnv];
        if (!value) {
          ctx?.ui.notify(
            `Missing secret environment variable ${hostEnv} (configured for ${name})`,
            "warning",
          );
          continue;
        }
        secrets[name] = { value, hosts: [...(hosts ?? ["*"])] };
      }
      if (Object.keys(secrets).length > 0) {
        try {
          const hooks = createHttpHooks({ secrets });
          secretEnv = hooks.env;
          httpHooks = hooks.httpHooks;
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          ctx?.ui.notify(message, "error");
          throw error;
        }
      }
      const mountPath = guestWorkspacePath(localCwd);
      ctx?.ui.setStatus(
        "gondolin",
        ctx.ui.theme.fg("accent", `Gondolin: starting (mount ${mountPath})`),
      );

      const imagePath = await getStartupImage(
        config,
        (message, level) => {
          if (imageNoticesShown.has(message)) return;
          imageNoticesShown.add(message);
          ctx?.ui.notify(message, level);
        },
        configError,
      );
      const runtimeImagePath = imagePath ?? process.env.GONDOLIN_GUEST_DIR;
      const manifest = runtimeImagePath
        ? loadAssetManifest(runtimeImagePath)
        : null;
      try {
        await assertHostDependencies({
          arch: manifest?.config.arch ?? getDefaultBuildConfig().arch,
          rootfsMode: manifest?.runtimeDefaults?.rootfsMode,
          vmm: process.env.GONDOLIN_VMM,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        ctx?.ui.notify(message, "error");
        throw error;
      }

      if (stopped) throw new Error("Gondolin sandbox shut down");
      let mounts: Record<string, VirtualProvider>;
      const mountRoots = [...configuredMounts];
      try {
        if (
          hostUid === undefined ||
          hostGid === undefined ||
          !Number.isSafeInteger(hostUid) ||
          !Number.isSafeInteger(hostGid) ||
          hostUid < 0 ||
          hostGid < 0
        ) {
          throw new Error(
            "Cannot translate mounted ownership: host effective UID/GID unavailable or invalid. Run pi on a host with process.geteuid() and process.getegid() support.",
          );
        }
        const allowedRoots = [os.homedir(), os.tmpdir()].map((root) =>
          realpathSync(root),
        );
        const names = new Set(guestOnlyDirectories);
        const createMount = (hostPath: string) => {
          const provider = new RealFSProvider(hostPath);
          const allowed = allowedRoots.some((root) => {
            const relative = path.relative(root, provider.rootPath);
            return (
              relative !== ".." &&
              !relative.startsWith(`..${path.sep}`) &&
              !path.isAbsolute(relative)
            );
          });
          if (!allowed) {
            throw new Error(
              `Cannot mount ${hostPath}: resolves outside user home and temp directory (${allowedRoots.join(", ")}). Use a directory inside home or temp.`,
            );
          }
          const rootShadowed = [hostPath, provider.rootPath].some((root) =>
            root.split(path.sep).some((part) => names.has(part)),
          );
          return {
            rootPath: provider.rootPath,
            mounted: createOwnershipProvider(
              names.size === 0
                ? provider
                : new ShadowProvider(provider, {
                    writeMode: "tmpfs",
                    shouldShadow: ({ path: entryPath }) =>
                      rootShadowed ||
                      entryPath.split("/").some((part) => names.has(part)),
                  }),
              hostUid,
              hostGid,
            ),
          };
        };
        mounts = Object.fromEntries(
          [localCwd, ...mountRoots].map((hostPath) => [
            guestWorkspacePath(hostPath),
            createMount(hostPath).mounted,
          ]),
        );
        if (mountGitWorktreeMetadata) {
          try {
            const worktree = await findLinkedWorktree(localCwd);
            if (worktree) {
              const { rootPath, mounted } = createMount(worktree.commonDir);
              await verifyLinkedWorktree(
                localCwd,
                worktree,
                rootPath,
                mounts[mountPath],
                mounted,
              );
              mounts[guestWorkspacePath(worktree.commonDir)] = mounted;
              if (!mountRoots.includes(worktree.commonDir))
                mountRoots.push(worktree.commonDir);
            }
          } catch (error) {
            const detail =
              error instanceof Error ? error.message : String(error);
            throw new Error(
              `Cannot mount Git worktree metadata: ${detail}
Repair the worktree, check guestOnlyDirectories, or disable mountGitWorktreeMetadata.`,
              { cause: error },
            );
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        ctx?.ui.notify(message, "error");
        throw error;
      }
      if (stopped) throw new Error("Gondolin sandbox shut down");
      const homePath = guestWorkspacePath(os.homedir());
      const created = await VM.create({
        ...(imagePath ? { sandbox: { imagePath } } : {}),
        ...(httpHooks ? { httpHooks } : {}),
        env: { ...secretEnv, HOME: homePath },
        vfs: { mounts },
      });

      try {
        await created.fs.mkdir(homePath, { recursive: true });
      } catch (error) {
        await created.close();
        throw error;
      }
      running = { vm: created, mountRoots };
      if (stopped) throw new Error("Gondolin sandbox shut down");
      ctx?.ui.setStatus(
        "gondolin",
        ctx.ui.theme.fg("accent", `Gondolin: on (mount ${mountPath})`),
      );
      ctx?.ui.notify(
        `Gondolin VM ready. Host CWD mounted at same guest path: ${mountPath}`,
        "info",
      );
      return running;
    })();

    try {
      return await vmStarting;
    } finally {
      vmStarting = null;
    }
  }

  function close(ctx?: ExtensionContext): Promise<void> {
    stopped = true;
    closing ??= (async () => {
      ctx?.ui.setStatus(
        "gondolin",
        ctx.ui.theme.fg("muted", "Gondolin: stopping"),
      );
      // Startup errors belong to the caller; any created VM still needs cleanup.
      await vmStarting?.catch(() => {});
      const active = running;
      running = null;
      await active?.vm.close();
    })();
    return closing;
  }

  return { ensureVm, close };
}
