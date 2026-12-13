import { execFile } from "node:child_process"
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { expect, test } from "bun:test"
import { readGitDiff } from "../index.js"
import { MAX_DIFF_BYTES } from "../rpc.js"

const run = promisify(execFile)
const linuxTest = test.skipIf(process.platform !== "linux")

async function fixture(check: (root: string, git: (...args: string[]) => Promise<unknown>) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "jay-file-browser-diff-"))
  const git = (...args: string[]) => run("git", [
    "-c", "user.name=Diff Test", "-c", "user.email=diff@example.test",
    "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
    ...args,
  ], { cwd: root, timeout: 3000 })
  try {
    await check(root, git)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

linuxTest("compares HEAD to the working file with full context, even for a literal path in a subdirectory", async () => {
  await fixture(async (root, git) => {
    await git("init", "-q")
    const dir = join(root, "src")
    await mkdir(dir)
    const path = ":(glob)*.txt"
    const file = join(dir, path)
    const contents = (staged: string, overlap: string) => [
      "unchanged first line", ...Array(6).fill("leading context"), "", staged,
      ...Array(8).fill("middle context"), overlap, ...Array(6).fill("trailing context"), "unchanged last line", "",
    ].join("\n")
    await writeFile(file, contents("original staged", "original overlap"))
    await writeFile(join(dir, "other.txt"), "other\n")
    await writeFile(join(root, ".gitattributes"), "*.txt diff=custom\n")
    await git("add", ".")
    await git("commit", "-qm", "Baseline")
    await git("config", "diff.external", "false")
    await git("config", "diff.custom.textconv", "false")
    await git("config", "diff.suppressBlankEmpty", "true")
    expect(await readGitDiff(dir, "src", path)).toEqual({ kind: "empty" })

    await writeFile(file, contents("staged value", "intermediate value"))
    await git("--literal-pathspecs", "add", "--", `src/${path}`)
    await writeFile(file, contents("staged value", "working value"))
    await writeFile(join(dir, "other.txt"), "not requested\n")

    const result = await readGitDiff(dir, "src", path)
    expect(result.kind).toBe("diff")
    if (result.kind !== "diff") return
    expect(result.patch.match(/^@@ /gm)).toHaveLength(1)
    expect(result.patch).toContain("\n unchanged first line\n")
    expect(result.patch).toContain("\n \n-original staged\n+staged value\n")
    expect(result.patch).toContain("\n-original overlap\n+working value\n")
    expect(result.patch).toContain("\n unchanged last line\n")
    expect(result.patch).not.toContain("intermediate value")
    expect(result.patch).not.toContain("not requested")

    // The index still has changes, but the current file now matches HEAD.
    await writeFile(file, contents("original staged", "original overlap"))
    expect(await readGitDiff(dir, "src", path)).toEqual({ kind: "empty" })
  })
})

linuxTest("renders untracked text as added lines and leaves ignored and non-Git files in file view", async () => {
  await fixture(async (root, git) => {
    const path = "new.txt"
    await writeFile(join(root, path), "first line\nno final newline")
    expect(await readGitDiff(root, undefined, path)).toEqual({ kind: "empty" })
    await git("init", "-q")
    expect(await readGitDiff(root, undefined, path)).toEqual({
      kind: "diff",
      patch: expect.stringContaining("\n+first line\n+no final newline\n\\ No newline at end of file\n"),
    })
    await writeFile(join(root, ".gitignore"), "new.txt\n")
    expect(await readGitDiff(root, undefined, path)).toEqual({ kind: "empty" })
  })
})

linuxTest("shows current additions before the first commit, not the staged intermediate", async () => {
  await fixture(async (root, git) => {
    await git("init", "-q")
    const path = "first.txt"
    await writeFile(join(root, path), "in the index\n")
    await git("add", path)
    await writeFile(join(root, path), "in the working file\n")
    expect(await readGitDiff(root, undefined, path)).toEqual({
      kind: "diff",
      patch: expect.stringContaining("@@ -0,0 +1,1 @@\n+in the working file\n"),
    })
  })
})

linuxTest("accepts complete context when Git normalizes CRLF and the last line has no newline", async () => {
  await fixture(async (root, git) => {
    await git("init", "-q")
    const path = "windows.txt"
    await writeFile(join(root, ".gitattributes"), "*.txt text eol=crlf\n")
    await writeFile(join(root, path), "first\r\nold value\r\nlast")
    await git("add", ".")
    await git("commit", "-qm", "Baseline")
    await writeFile(join(root, path), "first\r\nnew value\r\nlast")
    expect(await readGitDiff(root, undefined, path)).toEqual({
      kind: "diff",
      patch: expect.stringContaining("\n first\n-old value\n+new value\n last\n\\ No newline at end of file\n"),
    })
  })
})

linuxTest("does not expose diffs outside the session directory or through a symlink", async () => {
  await fixture(async (root, git) => {
    await git("init", "-q")
    const dir = join(root, "src")
    await mkdir(dir)
    await writeFile(join(root, "outside.txt"), "root content\n")
    await symlink("../outside.txt", join(dir, "link.txt"))
    expect((await readGitDiff(dir, "src", "../outside.txt")).kind).toBe("error")
    expect((await readGitDiff(dir, "src", join(root, "outside.txt"))).kind).toBe("error")
    expect(await readGitDiff(dir, "src", "link.txt")).toEqual({ kind: "empty" })
    expect(await readGitDiff(root, undefined, "src")).toEqual({ kind: "empty" })
  })
})

linuxTest("keeps the removal diff available after an open file is deleted", async () => {
  await fixture(async (root, git) => {
    await git("init", "-q")
    const path = "removed.txt"
    const file = join(root, path)
    await writeFile(file, "removed line\n")
    await git("add", path)
    await git("commit", "-qm", "Baseline")
    await rm(file)
    expect(await readGitDiff(root, undefined, path)).toEqual({
      kind: "diff",
      patch: expect.stringContaining("\n-removed line\n"),
    })
  })
})

linuxTest("limits oversized patches instead of returning partial diff text", async () => {
  await fixture(async (root, git) => {
    await git("init", "-q")
    const path = "large.txt"
    const file = join(root, path)
    await writeFile(file, "old content\n".repeat(MAX_DIFF_BYTES / 4))
    await git("add", path)
    await git("commit", "-qm", "Baseline")
    await writeFile(file, "small\n")
    expect(await readGitDiff(root, undefined, path)).toEqual({ kind: "error", message: `This diff is larger than ${MAX_DIFF_BYTES / 1024} KB.` })
  })
})
