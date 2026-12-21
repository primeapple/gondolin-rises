# Spec

## General

pi extension providing configurable pi sandbox via Gondolin.

Requires Node.js 24 or newer.

Only runtime dependency: Gondolin. pi supplies extension API.

## Configuration

### Build config

Optional `gondolin-build-config.json` in pi config directory uses upstream Gondolin build-config format, defaults, and validation. Resolve relative paths against config file directory. Never create or rewrite config.

- Missing build config uses Gondolin default image, including environment overrides, without custom-image warning. Leave existing cache untouched.
- Pi startup never builds custom images or repairs cache. Custom images live in `$XDG_CACHE_HOME/gondolin-rises/images`, falling back to `~/.cache/gondolin-rises/images`. Use image named by active cache pointer; do not discover or promote cached images. Valid custom image takes precedence over `GONDOLIN_GUEST_DIR`.
- Invalid or unreadable build config during normal startup shows warning. Use valid active custom image if available; otherwise use Gondolin default image.
- Missing active image or pointer uses Gondolin default image. Invalid or unreadable pointer, or active image with missing or invalid manifest or assets, shows actionable error and counts as no custom image; use default. Leave cache untouched. Startup never rehashes image assets.
- With valid build config, missing or outdated custom image warns on every startup: "Warning: Custom Gondolin image is outdated. Run `pi --update-gondolin-image --print` to rebuild it." Keep using valid outdated image; use default if none exists.
- Freshness compares parsed config and Gondolin version. Ignore file timestamps, formatting, and changes to files referenced by config.
- `pi --update-gondolin-image --print` without build config reports nothing to build. Invalid or unreadable build config fails update without changing active image. Valid build config always rebuilds, even when active image matches.
- Before rebuild, use Gondolin `listSessions()`. Any live Gondolin session blocks rebuild with actionable error, regardless of image or owning tool. Session-query failure blocks rebuild. No extension-owned usage tracking or locking; sessions starting after check are accepted race.
- Before build, check host requirements for selected config and report all missing dependencies with install guidance; do not start build if any are missing.
- Build into temporary directory while retaining old image. Validate completed image, including asset checksums, before switching active pointer; delete replaced image only after switch. Failed build retains old active image and removes temporary build output. Pointer switch commits update. Cleanup failure afterward reports warning with old image path and error; new image stays active and update reports success. Retain only one completed custom image after successful cleanup. No automatic cleanup of legacy cache entries.
- Before starting VM, check required host runtime dependencies for selected image and report all missing dependencies with install guidance. Copy-on-write root disk needs `qemu-img`; QEMU backend also needs architecture-matched `qemu-system-*`. `GONDOLIN_VMM=krun` does not require QEMU system emulator.

### User config

Optional `gondolin-rises.json` in pi config directory controls extra host mounts, separate from image build config. Never create or rewrite config. Missing file means no extra mounts. Require `_version: 0` and `mounts` array of relative directory paths. Resolve each path against config file directory; reject absolute paths and missing/non-directory paths. Allow symlinks only when mount root resolves inside user's home directory or host temp directory, including either directory itself. Mount each resolved host directory at same absolute guest path. No symlink warnings or recursive symlink scan. Invalid or unreadable config fails sandbox startup with actionable error; never start VM with partial mount list.

Optional `secrets` object maps guest environment variable names, except reserved `HOME`, to `{ hostEnv, hosts? }`. Guest names must match `[A-Za-z_][A-Za-z0-9_]*`; reject invalid names during config loading. `hostEnv` names host environment variable holding secret value; never store secret values in config. Optional `hosts` lists host patterns where Gondolin may substitute that secret; when omitted, substitute on every host. Read host values at sandbox startup; unset or empty values warn and skip those secrets without blocking sandbox startup. Use `createHttpHooks` for available definitions and pass both returned `env` placeholders and `httpHooks` to VM. Never pass real secret values into guest environment. Do not configure global `allowedHosts` or other `createHttpHooks` options. Per-secret `hosts` limits secret substitution only; it does not restrict general network access. Invalid or unreadable config fails sandbox startup with actionable error.

### Sandbox instructions

Optional `sandboxAgentsFile` in `gondolin-rises.json` names relative Markdown file; resolve against config directory. Configured missing, non-file, or unreadable target fails sandbox startup with actionable error. Unset field preserves normal global instructions. Never create or rewrite instruction files; no guest mount or image rebuild required.

Read replacement at extension startup. Replace normal global instruction entry from pi config directory; never append or supply original global contents alongside replacement. Keep all project and ancestor instruction entries unchanged. Empty replacement suppresses normal global instructions too. Instruction selection stays fixed across `/sandbox` toggles; toggling changes execution only, not instructions.

## Feature: Guest-only directories

Optional `guestOnlyDirectories` in `gondolin-rises.json` lists literal, case-sensitive directory names. Missing field or empty array preserves current mount behavior. Require array of nonblank strings. Reject names equal to `.` or `..`, or containing `/`, `\`, or NUL. Never interpret entries as paths, globs, or regex. Invalid values fail sandbox startup before VM creation; never rewrite config.

- Load rules at extension startup; apply before VM starts. No image rebuild required.
- Match whole path components at any depth in host mounts, including mounts rooted inside matching directories. No recursive discovery or startup directory walk.
- Hide matching host entries and descendants from sandbox reads and listings. Guest may create separate writable contents at same paths. Never expose matching host contents. Operations targeting matching paths or symlink aliases must not modify, delete, or rename matching host entries. Renaming shared ancestor directories may move hidden host descendants; no guard or recursive scan required.
- Symlink aliases and additional mounts must not bypass isolation. Existing mount-root validation and symlink containment remain unchanged.
- `read`, `write`, `edit`, `bash`, and user `!` commands share isolated view. Paths outside matching subtrees retain existing behavior; guest filesystem outside host mounts stays unchanged.
- Fresh VM starts with empty isolated contents. Keep guest-created contents while VM is reused across `/sandbox` toggles; discard on VM shutdown. Sandbox-off operations use ordinary host view.
- No automatic dependency installation or persistent dependency cache. Source and lockfiles outside matching subtrees remain shared and writable.

## Feature: Linked Git worktrees

Optional boolean `mountGitWorktreeMetadata` in `gondolin-rises.json`. Omitted or `false` preserves existing behavior. Invalid value blocks sandbox startup.

- When enabled, inspect session CWD only. Support linked worktree root with metadata in `.git/worktrees/<id>` and absolute or relative Git pointers. Verify worktree registration points back to CWD. No ancestor lookup or extra mounts for normal checkouts or submodules.
- Mount shared `.git` directory, including worktree registration, writable at original absolute guest path. Never mount another checkout's source automatically. Use normal tool routing, mount validation, ownership translation, and guest-only isolation. No Git command filtering, host Git dependency, or image changes.
- Fail startup with actionable error if linked metadata is missing, invalid, outside allowed roots, or guest-only rules hide Git pointers or metadata roots. Never start with partial mounts.

## Feature: Mounted ownership

On host mounts, report host process effective UID as guest root UID `0`. Report matching effective GID as guest root GID `0`. Translate fields independently; preserve unmatched IDs. Apply to shared entries and guest-created isolated entries.

- Path, symlink, and open-file metadata report same ownership. Preserve other metadata and file-type behavior. Translation never changes host data, ownership, or permission bits.
- Keep guest command identity, root privileges, host access checks, mount containment, and symlink restrictions unchanged. Guest-local files outside host mounts and Gondolin internal mounts remain unchanged. Sandbox off keeps ordinary host view.
- Enabled by default. No new config, guest packages, image rebuild, or build-process change. Never add Git trust exceptions. No startup directory scan or extra per-file filesystem lookup. No matching host/guest permission-model guarantee.

## Feature: Home path

Guest `HOME` matches host `os.homedir()`. Guest home directory exists. Sandbox shell startup preserves this value, so bare `~` resolves to same absolute path as on host. Applies to default and custom images; no build-config change or image rebuild required.

Home path matching does not change guest username, UID, or GID. Never mount host home automatically. Only host mounts expose host files; unmounted home paths remain guest-local. Existing tool path restrictions and mount containment stay unchanged. Never forward full host environment.

## Feature: Toggle

Sandbox starts on. Start VM in background without blocking Pi input readiness. Agent start and sandbox operations wait for VM readiness. Startup errors remain visible. `/sandbox` toggles on or off after agent becomes idle.

Optional `toggleHotkey` in `gondolin-rises.json` registers sandbox toggle shortcut. Unset by default; no shortcut without field. Require valid pi key identifier; invalid value fails sandbox startup with actionable error. Recommended opt-in: `ctrl+alt+g`, unbound in pi defaults. Config never rewritten. Shortcut uses same state, routing, VM reuse, and warnings as `/sandbox`. Busy shortcut queues one toggle until agent settles; repeated presses while busy keep one pending toggle. Shutdown discards pending toggle.

On: `read`, `write`, `edit`, `bash`, and user `!` commands run inside Gondolin. Mount host session CWD at same absolute guest path; also mount configured directories and opted-in Git metadata at same absolute guest paths. Host mounts must have actual provider roots inside canonical user home or host temp directory, including either directory itself; validate before VM starts. Outside roots fail startup with actionable error; never start VM with partial mount list. All tools may read and write through host mounts. Gondolin enforces per-mount host symlink containment on access; symlinks escaping mount root cannot access host targets, even within home. Guest filesystem outside home remains accessible. Model prompt identifies VM and says host CWD is mounted there.

Off: those tools and commands run on host. Model prompt stays unchanged. Status and notification show sandbox state, with host execution warning when off. When on, both show current CWD mount path.

Keep VM while off; reuse when on. Close on session shutdown, including pending startup. Concurrent shutdown closes once. Shutdown prevents later VM startup and publication. Failed VM startup must not fall back to host; allow retry before shutdown.

Canceled bash commands must not start when signal already aborted. Forward later cancellation and timeout to VM execution.
