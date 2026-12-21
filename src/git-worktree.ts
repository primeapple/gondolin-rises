import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import type { VirtualProvider } from "@earendil-works/gondolin";

// Git limits gitfiles to 1 MiB. Don't follow links or block on special files.
async function readGitPointer(file: string): Promise<string> {
  const handle = await open(file, constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > 1024 * 1024) {
      throw new Error(`Not a regular Git pointer file: ${file}`);
    }
    const buffer = Buffer.alloc(info.size);
    const { bytesRead } = await handle.read(buffer);
    return buffer.toString("utf8", 0, bytesRead).replace(/[\r\n]+$/, "");
  } finally {
    await handle.close();
  }
}

export async function findLinkedWorktree(cwd: string) {
  const marker = path.join(cwd, ".git");
  try {
    if (!(await lstat(marker)).isFile()) return;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return;
    throw error;
  }
  const pointer = await readGitPointer(marker);
  if (!pointer.startsWith("gitdir: ") || pointer.includes("\0")) return;
  const registration = path.resolve(cwd, pointer.slice("gitdir: ".length));
  const worktrees = path.dirname(registration);
  const commonDir = path.dirname(worktrees);
  if (
    path.basename(worktrees) !== "worktrees" ||
    path.basename(commonDir) !== ".git"
  )
    return;
  return { commonDir, registration, id: path.basename(registration) };
}

type LinkedWorktree = NonNullable<
  Awaited<ReturnType<typeof findLinkedWorktree>>
>;

export async function verifyLinkedWorktree(
  cwd: string,
  { commonDir, registration, id }: LinkedWorktree,
  canonicalCommonDir: string,
  checkout: VirtualProvider,
  metadata: VirtualProvider,
) {
  const canonicalRegistration = path.join(canonicalCommonDir, "worktrees", id);
  if (
    path.basename(canonicalCommonDir) !== ".git" ||
    (await realpath(registration)) !== canonicalRegistration
  ) {
    throw new Error(`Unexpected Git metadata location: ${registration}`);
  }
  const common = await readGitPointer(
    path.join(canonicalRegistration, "commondir"),
  );
  const backlink = await readGitPointer(
    path.join(canonicalRegistration, "gitdir"),
  );
  if (
    !common ||
    path.resolve(registration, common) !== commonDir ||
    path.resolve(registration, backlink) !== path.join(cwd, ".git")
  ) {
    throw new Error(
      `Git registration ${registration} does not link ${commonDir} and ${cwd}`,
    );
  }

  const entry = `/worktrees/${id}`;
  const [head, objects, refs] = await Promise.all([
    metadata.stat(`${entry}/HEAD`),
    metadata.stat("/objects"),
    metadata.stat("/refs"),
    metadata.stat(`${entry}/gitdir`),
    metadata.stat(`${entry}/commondir`),
    checkout.stat("/.git"),
  ]);
  if (!head.isFile() || !objects.isDirectory() || !refs.isDirectory()) {
    throw new Error(
      `Invalid HEAD, objects, or refs in Git metadata at ${commonDir}`,
    );
  }
}
