import assert from "node:assert/strict";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import type { ReadOperations } from "@earendil-works/pi-coding-agent";
import { setup, state } from "./test-fixtures.ts";

async function linkedWorktree(
  relative = false,
  main = path.join(path.dirname(process.cwd()), "main checkout"),
) {
  const cwd = process.cwd();
  const common = path.join(main, ".git");
  const registration = path.join(common, "worktrees", "project");
  const marker = path.join(cwd, ".git");
  await mkdir(registration, { recursive: true });
  await mkdir(path.join(common, "objects"));
  await mkdir(path.join(common, "refs"));
  await writeFile(
    marker,
    `gitdir: ${relative ? path.relative(cwd, registration) : registration}\n`,
  );
  await writeFile(path.join(registration, "commondir"), "../..\n");
  await writeFile(
    path.join(registration, "gitdir"),
    `${relative ? path.relative(registration, marker) : marker}\n`,
  );
  await writeFile(path.join(registration, "HEAD"), "ref: refs/heads/topic\n");
  return { cwd, common, marker, registration };
}

async function configure(
  mountGitWorktreeMetadata: unknown,
  guestOnlyDirectories: string[] = [],
) {
  const file = path.join(state.configDir, "gondolin-rises.json");
  await writeFile(
    file,
    JSON.stringify({
      _version: 0,
      mounts: [],
      mountGitWorktreeMetadata,
      guestOnlyDirectories,
    }),
  );
}

for (const relative of [false, true]) {
  test(`linked worktree opt-in shares writable Git metadata with ${relative ? "relative" : "absolute"} Git pointers`, async () => {
    const { cwd, common, registration } = await linkedWorktree(relative);
    await configure(true, ["node_modules"]);
    const h = await setup();
    await h.emit("session_start");

    const mounts = state.vmOptions[0].vfs?.mounts;
    assert.deepEqual(Object.keys(mounts ?? {}), [cwd, common]);
    const metadata = mounts?.[common];
    assert.ok(metadata?.readFile && metadata.writeFile);
    const head = "/worktrees/project/HEAD";
    await metadata.writeFile(`${head}.lock`, "ref: refs/heads/updated\n");
    await metadata.rename(`${head}.lock`, head);
    const hostHead = path.join(registration, "HEAD");
    assert.equal(await readFile(hostHead, "utf8"), "ref: refs/heads/updated\n");

    // Route Pi's file tools through the same mounted provider as guest Git.
    const readFileInVm = (guestPath: string) =>
      metadata.readFile?.(guestPath.slice(common.length));
    Object.assign(state.vm.fs, { readFile: readFileInVm });
    const read = h.tools.get("read");
    assert.ok(read);
    const result = await read.execute(
      "id",
      { path: hostHead },
      undefined,
      undefined,
      h.ctx,
    );
    assert.equal(
      (
        await (result.operations as ReadOperations).readFile(hostHead)
      ).toString(),
      "ref: refs/heads/updated\n",
    );
    await h.emit("session_shutdown");
  });
}

for (const enabled of [undefined, false]) {
  test(`linked worktree does not gain mounts with option ${enabled === undefined ? "omitted" : "false"}`, async () => {
    const { cwd } = await linkedWorktree();
    await configure(enabled);
    const h = await setup();
    await h.emit("session_start");
    assert.deepEqual(Object.keys(state.vmOptions[0].vfs?.mounts ?? {}), [cwd]);
    await h.emit("session_shutdown");
  });
}

test("linked worktree opt-in does not look up from a subdirectory", async () => {
  const { cwd } = await linkedWorktree();
  const subdirectory = path.join(cwd, "src");
  await mkdir(subdirectory);
  process.chdir(subdirectory);
  await configure(true);
  const h = await setup();
  await h.emit("session_start");
  assert.deepEqual(Object.keys(state.vmOptions[0].vfs?.mounts ?? {}), [
    subdirectory,
  ]);
  await h.emit("session_shutdown");
});

test("linked worktree opt-in does not mount submodule metadata", async () => {
  const cwd = process.cwd();
  await writeFile(
    path.join(cwd, ".git"),
    "gitdir: ../main/.git/modules/project\n",
  );
  await configure(true);
  const h = await setup();
  await h.emit("session_start");
  assert.deepEqual(Object.keys(state.vmOptions[0].vfs?.mounts ?? {}), [cwd]);
  await h.emit("session_shutdown");
});

test("rejects invalid mountGitWorktreeMetadata values before VM start", async () => {
  await configure("true");
  const h = await setup();
  await assert.rejects(
    h.emit("session_start"),
    /mountGitWorktreeMetadata must be a boolean/,
  );
  assert.equal(state.starts, 0);
});

test("refuses stale or missing worktree registration", async () => {
  const { registration } = await linkedWorktree();
  await configure(true);
  const h = await setup();
  await writeFile(path.join(registration, "gitdir"), "/other/checkout/.git\n");
  await assert.rejects(
    h.emit("session_start"),
    /Git registration.*does not link.*disable mountGitWorktreeMetadata/s,
  );
  await rm(registration, { recursive: true });
  await assert.rejects(
    h.emit("session_start"),
    /Cannot mount Git worktree metadata:.*ENOENT.*disable mountGitWorktreeMetadata/s,
  );
  assert.equal(state.starts, 0);
  await h.emit("session_shutdown");
});

test("refuses worktree metadata resolving outside allowed roots", async () => {
  const outside = path.join(state.testDir, "outside");
  await mkdir(outside);
  const alias = path.join(state.homeDir, "main-link");
  await symlink(outside, alias);
  await linkedWorktree(false, alias);
  await configure(true);
  const h = await setup();
  await assert.rejects(
    h.emit("session_start"),
    /outside user home and temp directory/,
  );
  assert.equal(state.starts, 0);
});

test("refuses worktree with missing shared Git metadata", async () => {
  const { common } = await linkedWorktree();
  await rm(path.join(common, "objects"), { recursive: true });
  await configure(true);
  const h = await setup();
  await assert.rejects(
    h.emit("session_start"),
    /Cannot mount Git worktree metadata:.*objects.*disable mountGitWorktreeMetadata/s,
  );
  assert.equal(state.starts, 0);
});

for (const name of ["worktrees", "objects"]) {
  test(`refuses worktree metadata hidden by guest-only rule ${name}`, async () => {
    await linkedWorktree();
    await configure(true, [name]);
    const h = await setup();
    await assert.rejects(
      h.emit("session_start"),
      /Cannot mount Git worktree metadata:.*guestOnlyDirectories/s,
    );
    assert.equal(state.starts, 0);
  });
}
