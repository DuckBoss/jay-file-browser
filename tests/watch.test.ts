import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readdir, readlink, realpath, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { expect, test } from "bun:test"
import type { WatchInvalidation } from "../rpc.js"
import { createWatchManager } from "../watch.js"

const linuxTest = test.skipIf(process.platform !== "linux")
const key = { sessionID: "test-session", watchID: "test-browser" }
const run = promisify(execFile)

type Change = (
  action: () => Promise<unknown>,
  matches: (event: WatchInvalidation) => boolean,
) => Promise<WatchInvalidation>

async function git(cwd: string, ...args: string[]) {
  const { stdout } = await run("git", [
    "-c", "user.name=Watch Test", "-c", "user.email=watch@example.test",
    "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
    ...args,
  ], { cwd, encoding: "utf8", timeout: 3_000 })
  return stdout.trim()
}

async function fixture(check: (root: string, watches: ReturnType<typeof createWatchManager>, change: Change) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "jay-file-browser-test-"))
  const listeners = new Set<(event: WatchInvalidation) => void>()
  const watches = createWatchManager({
    expectedDirectory: root,
    getSession: async () => ({ location: { directory: root } }),
    emit: (event) => { for (const listener of listeners) listener(event) },
  })

  const change: Change = async (action, matches) => {
    let cleanup = () => {}
    const notification = new Promise<WatchInvalidation>((resolve, reject) => {
      const listener = (event: WatchInvalidation) => { if (matches(event)) resolve(event) }
      listeners.add(listener)
      const timeout = setTimeout(() => reject(new Error("Expected a filesystem invalidation")), 4_000)
      cleanup = () => {
        clearTimeout(timeout)
        listeners.delete(listener)
      }
    })
    try {
      const [, event] = await Promise.all([Promise.resolve().then(action), notification])
      return event
    } finally {
      cleanup()
    }
  }

  try {
    await check(root, watches, change)
  } finally {
    await watches.dispose()
    await rm(root, { recursive: true, force: true })
  }
}

linuxTest("invalidates the expanded directory and preview on an atomic save", async () => {
  await fixture(async (root, watches, change) => {
    const dir = join(root, "src")
    const path = join(dir, "main.ts")
    const replacement = join(root, "incoming.ts")
    await mkdir(dir)
    await writeFile(path, "old content\n")
    await writeFile(replacement, "new content\n")
    const status = await watches.setWatch({ ...key, directories: ["src"], previewPath: "src/main.ts" })
    expect(status).toEqual({ watching: true, live: true })

    const event = await change(() => rename(replacement, path), (event) => event.preview && event.directories.includes("src"))
    expect(event.watchID).toBe(key.watchID)
    expect(JSON.stringify(event)).not.toContain("main.ts")

    await watches.stopWatch(key)
    expect(await watches.setWatch(key)).toEqual({ watching: false, live: false })
  })
}, 10_000)

linuxTest("releases pinned directory handles after concurrent setup of one watch", async () => {
  await fixture(async (root, watches) => {
    const setup = { ...key, directories: [] }
    const results = await Promise.all([watches.setWatch(setup), watches.setWatch(setup)])
    expect(results.every((status) => status.live)).toBe(true)
    await watches.stopWatch(key)

    const pinnedRoot = await realpath(root)
    const descriptors = await readdir("/proc/self/fd")
    const targets = await Promise.all(descriptors.map((fd) => readlink(join("/proc/self/fd", fd)).catch(() => "")))
    expect(targets).not.toContain(pinnedRoot)
  })
}, 10_000)

linuxTest("starts watching Git when the open session directory becomes a checkout", async () => {
  await fixture(async (root, watches, change) => {
    const dir = join(root, "src")
    const file = join(dir, "main.ts")
    await mkdir(dir)
    await writeFile(file, "old content\n")
    expect((await watches.setWatch({ ...key, directories: ["src"] })).live).toBe(true)

    const inSrc = (event: WatchInvalidation) => event.directories.includes("src")
    const beforeGit = await change(() => writeFile(file, "original\n"), inSrc)
    expect(beforeGit.git).toBe(false)

    await change(() => git(root, "init", "-q", "--initial-branch=main"), (event) => event.git)
    await change(() => git(root, "add", "src/main.ts"), (event) => event.git && event.directories.length === 0)

    const afterGit = await change(() => writeFile(file, "updated\n"), inSrc)
    expect(afterGit.git).toBe(true)
  })
}, 15_000)

for (const source of ["index", "active ref"] as const) {
  linuxTest(`invalidates Git status when only the ${source} changes`, async () => {
    await fixture(async (root, watches, change) => {
      await git(root, "init", "-q", "--initial-branch=main", "--object-format=sha256")
      const file = join(root, "file.txt")
      await writeFile(file, "original\n")
      await git(root, "add", "file.txt")
      await git(root, "commit", "-qm", "Initial tree")

      let update: () => Promise<string>
      if (source === "index") {
        await writeFile(file, "updated\n")
        update = () => git(root, "add", "file.txt")
      } else {
        const tree = await git(root, "rev-parse", "HEAD^{tree}")
        const commit = await git(root, "commit-tree", tree, "-p", "HEAD", "-m", "Advance active branch")
        update = () => git(root, "update-ref", "HEAD", commit)
      }

      expect((await watches.setWatch({ ...key, directories: [] })).live).toBe(true)
      await change(update, (event) => event.git && event.directories.length === 0)
    })
  }, 10_000)
}
