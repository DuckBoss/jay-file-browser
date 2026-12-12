import { execFile } from "node:child_process"
import { constants, watch, type FSWatcher } from "node:fs"
import { lstat, open, readlink, realpath, stat, type FileHandle } from "node:fs/promises"
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path"
import { promisify } from "node:util"
import {
  MAX_WATCH_DIRECTORIES,
  WATCH_RENEW_MS,
  type SetWatchInput,
  type WatchInvalidation,
  type WatchKey,
  type WatchStatus,
} from "./rpc.js"

// Linux O_PATH pins the directory without opening it for I/O or following a
// final symlink. fs.watch then watches through /proc/self/fd so a path swapped
// after verification cannot redirect the watch outside the session root.
const O_PATH = 1 << 21
const runGit = promisify(execFile)

const GIT_TIMEOUT_MS = 2_500
const GIT_MAX_BUFFER = 256 * 1024
const GIT_METADATA_RETRY_MS = 5_000
const BATCH_DELAY_MS = 120
const BATCH_MAX_DELAY_MS = 500
const VERIFY_DELAY_MS = 60
const REARM_DELAY_MS = 50
const LOCK_CHECK_DELAY_MS = 150
const LOCK_CHECK_ATTEMPTS = 20

export const MAX_ACTIVE_WATCHES = 32

const gitOptions = ["--no-optional-locks", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"] as const

type SessionInfo = { readonly location: { readonly directory: string } }

export interface WatchManagerOptions {
  readonly expectedDirectory: string
  readonly getSession: (sessionID: string) => Promise<SessionInfo>
  readonly emit: (event: WatchInvalidation) => Promise<void> | void
  /** Tests can shorten the lease; production always uses three WATCH_RENEW_MS intervals. */
  readonly renewMs?: number
  readonly maxLeases?: number
}

export interface WatchManager {
  readonly setWatch: (input: SetWatchInput) => Promise<WatchStatus>
  readonly stopWatch: (input: WatchKey) => Promise<void>
  readonly dispose: () => Promise<void>
}

type Pinned = {
  readonly canonical: string
  readonly handle: FileHandle
}

type TreeWatch = Pinned & {
  readonly relative: string
  readonly watcher: FSWatcher
}

type MetaRule = {
  readonly match: (name: string) => boolean
  readonly target?: string
  readonly lock?: string
  readonly lockPath?: string
  readonly head?: boolean
  readonly rearm?: boolean
  stamp?: FileStamp | null
}

type FileStamp = {
  readonly dev: bigint
  readonly ino: bigint
  readonly size: bigint
  readonly mtime: bigint
  readonly ctime: bigint
}

type LockCheck = {
  readonly rule: MetaRule
  attempts: number
}

type MetaWatch = Pinned & {
  watcher: FSWatcher
  readonly key: string
  rules: MetaRule[]
}

type Preview = {
  readonly path: string
  readonly parent: string
  readonly parts: readonly string[]
}

type Pending = {
  readonly directories: Set<string>
  git: boolean
  preview: boolean
  since: number
}

type GitState = {
  readonly worktree: string
  readonly gitDir: string
  readonly commonDir: string
  readonly headPath: string
  readonly indexPath: string
  readonly packedRefsPath: string
  readonly reftablePath: string
  readonly refFormat: "files" | "reftable"
  refName?: string
  refPath?: string
  readonly metadata: Map<string, MetaWatch>
  rearmTimer?: ReturnType<typeof setTimeout>
}

type Lease = {
  readonly key: string
  readonly sessionID: string
  readonly watchID: string
  readonly sessionDirectory: string
  readonly root: string
  closed: boolean
  closing?: Promise<void>
  touchedAt: number
  readonly watchers: Map<string, TreeWatch>
  desiredDirectories: Set<string>
  reportDirectories: Set<string>
  preview?: Preview
  pending: Pending
  flushTimer?: ReturnType<typeof setTimeout>
  expiryTimer?: ReturnType<typeof setTimeout>
  verifyTimer?: ReturnType<typeof setTimeout>
  lockTimer?: ReturnType<typeof setTimeout>
  readonly lockChecks: Map<MetaRule, LockCheck>
  git?: GitState
  gitCheckedAt: number
  gitDiscoveryPending?: boolean
  tail: Promise<void>
}

type HeadRead = { readonly ok: true; readonly refName?: string } | { readonly ok: false }

const deadStatus = (): WatchStatus => ({ watching: false, live: false })

function unrefTimer(timer: ReturnType<typeof setTimeout>) {
  try {
    ;(timer as { unref?: () => void }).unref?.()
  } catch {
    // Timers do not need to keep a server process alive.
  }
}

function isInside(root: string, target: string) {
  if (!isAbsolute(target)) return false
  const inside = relative(root, target)
  return inside !== "" && inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside)
}

function isInsideOrEqual(root: string, target: string) {
  return target === root || isInside(root, target)
}

function watchKey(key: WatchKey) {
  return JSON.stringify([key.sessionID, key.watchID])
}

function decodeEventName(filename: unknown): string | undefined {
  let value: string
  if (typeof filename === "string") value = filename
  else if (Buffer.isBuffer(filename)) value = filename.toString("utf8")
  else return undefined
  if (!value) return undefined
  return basename(value)
}

function normalizeRelative(root: string, raw: string): string | undefined {
  if (raw.includes("\u0000") || isAbsolute(raw)) return undefined
  const target = resolve(root, raw)
  if (!isInsideOrEqual(root, target)) return undefined
  const inside = relative(root, target)
  return inside === "" ? "" : inside.split(sep).join("/")
}

function previewFor(root: string, raw: string | undefined): Preview | undefined {
  if (typeof raw !== "string" || !raw) return undefined
  const path = normalizeRelative(root, raw)
  if (!path) return undefined
  const parts = path.split("/")
  return { path, parent: parts.slice(0, -1).join("/"), parts }
}

function previewMatches(preview: Preview, dirtied: string, name: string | undefined) {
  let component: string | undefined
  if (dirtied === "") {
    component = preview.parts[0]
  } else if (preview.parent === dirtied) {
    component = preview.parts[preview.parts.length - 1]
  } else if (preview.parent.startsWith(`${dirtied}/`)) {
    component = preview.path.slice(dirtied.length + 1).split("/")[0]
  } else {
    return false
  }
  if (!component) return false
  // Bun and Node both report a basename for nonrecursive watches on Linux.
  // A missing name cannot be matched, so keep the preview fresh conservatively.
  return name === undefined || name === component
}

function pinnedStillValid(pinned: Pinned) {
  return readlink(`/proc/self/fd/${pinned.handle.fd}`)
    .then((shown) => shown === pinned.canonical && !shown.endsWith(" (deleted)"))
    .catch(() => false)
}

async function treeStillValid(lease: Lease, watching: TreeWatch) {
  if (!(await pinnedStillValid(watching))) return false
  const target = watching.relative === "" ? lease.root : resolve(lease.root, watching.relative)
  try {
    // The logical path can be a symlink that was retargeted after it was pinned.
    if ((await realpath(target)) !== watching.canonical) return false
    const current = await stat(watching.canonical, { bigint: true })
    const pinned = await watching.handle.stat({ bigint: true })
    return current.isDirectory() && current.dev === pinned.dev && current.ino === pinned.ino
  } catch {
    return false
  }
}

async function pinDirectory(path: string, root?: string, allowRoot = true): Promise<Pinned> {
  const canonical = await realpath(path)
  if (root !== undefined) {
    if (canonical === root) {
      if (!allowRoot) throw new Error("Directory is the session root.")
    } else if (!isInside(root, canonical)) {
      throw new Error("Directory is outside the session root.")
    }
  }

  const before = await lstat(canonical, { bigint: true })
  if (!before.isDirectory() || before.isSymbolicLink()) throw new Error("Target is not a stable directory.")

  const handle = await open(canonical, O_PATH | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    const shown = await readlink(`/proc/self/fd/${handle.fd}`)
    if (shown !== canonical) throw new Error("Directory changed while it was pinned.")
    if (root !== undefined && shown !== root && !isInside(root, shown)) {
      throw new Error("Directory escaped the session root.")
    }
    const after = await handle.stat({ bigint: true })
    if (!after.isDirectory() || after.dev !== before.dev || after.ino !== before.ino) {
      throw new Error("Directory changed while it was pinned.")
    }
    return { canonical, handle }
  } catch (error) {
    await handle.close().catch(() => {})
    throw error
  }
}

function watchPinned(
  pinned: Pinned,
  onEvent: (eventType: string, filename: unknown) => void,
  onError: () => void,
): FSWatcher {
  const watcher = watch(`/proc/self/fd/${pinned.handle.fd}`, { persistent: false }, onEvent)
  watcher.on("error", onError)
  try {
    ;(watcher as { unref?: () => void }).unref?.()
  } catch {
    // A watcher does not need to keep a server process alive.
  }
  return watcher
}

async function closeTreeWatch(watching: TreeWatch) {
  try {
    watching.watcher.close()
  } catch {
    // Already closed.
  }
  await watching.handle.close().catch(() => {})
}

async function closeMetaWatch(watching: MetaWatch) {
  try {
    watching.watcher.close()
  } catch {
    // Already closed.
  }
  await watching.handle.close().catch(() => {})
}

async function gitOutput(cwd: string, args: readonly string[]): Promise<string | undefined> {
  try {
    const { stdout } = await runGit("git", [...gitOptions, ...args], {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_OPTIONAL_LOCKS: "0",
        GIT_TERMINAL_PROMPT: "0",
        LC_ALL: "C",
      },
    })
    return typeof stdout === "string" ? stdout : String(stdout)
  } catch {
    // Git is optional and every read here is bounded.
    return undefined
  }
}

async function gitLines(cwd: string, args: readonly string[]): Promise<string[] | undefined> {
  const output = await gitOutput(cwd, args)
  if (output === undefined) return undefined
  return output
    .split("\n")
    .map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line))
    .filter((line) => line.length > 0)
}

function absoluteGitPath(cwd: string, path: string) {
  return isAbsolute(path) ? path : resolve(cwd, path)
}

async function readHead(headPath: string): Promise<HeadRead> {
  let pinned: FileHandle | undefined
  let handle: FileHandle | undefined
  try {
    // Git metadata can be replaced with a FIFO or device. Pin with O_PATH first
    // so the open itself cannot block, then only read a verified regular file.
    pinned = await open(headPath, O_PATH | constants.O_NOFOLLOW)
    if (!(await pinned.stat()).isFile()) return { ok: false }
    handle = await open(`/proc/self/fd/${pinned.fd}`, constants.O_RDONLY | constants.O_NONBLOCK)
    if (!(await handle.stat()).isFile()) return { ok: false }
    const buffer = Buffer.alloc(4096)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    const text = buffer.subarray(0, bytesRead).toString("utf8").trim()
    if (!text.startsWith("ref:")) return { ok: true }
    const refName = text.slice(4).trim()
    if (
      !refName.startsWith("refs/") ||
      refName.includes("\u0000") ||
      refName.includes("\n") ||
      refName.includes("\\") ||
      refName.split("/").some((part) => part === "" || part === "." || part === "..")
    ) {
      return { ok: true }
    }
    return { ok: true, refName }
  } catch {
    return { ok: false }
  } finally {
    if (handle) await handle.close().catch(() => {})
    if (pinned) await pinned.close().catch(() => {})
  }
}

async function resolveRefPath(root: string, commonDir: string, refName: string) {
  const absolute = await gitLines(root, [
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    refName,
  ])
  if (absolute?.[0]) return absoluteGitPath(root, absolute[0])

  const relativePath = await gitLines(root, ["rev-parse", "--git-path", refName])
  if (relativePath?.[0]) return absoluteGitPath(root, relativePath[0])

  return resolve(commonDir, refName)
}

async function resolveGit(root: string): Promise<GitState | undefined> {
  const paths = await gitLines(root, [
    "rev-parse",
    "--path-format=absolute",
    "--show-toplevel",
    "--absolute-git-dir",
    "--git-common-dir",
    "--git-path",
    "HEAD",
    "--git-path",
    "index",
    "--git-path",
    "packed-refs",
    "--git-path",
    "reftable",
  ])
  const fallback = paths && paths.length >= 7
    ? undefined
    : await gitLines(root, [
        "rev-parse",
        "--show-toplevel",
        "--absolute-git-dir",
        "--git-common-dir",
        "--git-path",
        "HEAD",
        "--git-path",
        "index",
        "--git-path",
        "packed-refs",
        "--git-path",
        "reftable",
      ])
  const values = paths && paths.length >= 7 ? paths : fallback
  if (!values || values.length < 7) return undefined

  const worktree = absoluteGitPath(root, values[0]!)
  const gitDir = absoluteGitPath(root, values[1]!)
  const commonDir = absoluteGitPath(root, values[2]!)
  const headPath = absoluteGitPath(root, values[3]!)
  const indexPath = absoluteGitPath(root, values[4]!)
  const packedRefsPath = absoluteGitPath(root, values[5]!)
  const reftablePath = absoluteGitPath(root, values[6]!)

  try {
    if (!(await stat(worktree)).isDirectory()) return undefined
    if (!(await stat(gitDir)).isDirectory()) return undefined
    if (!(await stat(commonDir)).isDirectory()) return undefined
  } catch {
    return undefined
  }

  const format = await gitLines(root, ["rev-parse", "--show-ref-format"])
  const refFormat = format?.[0]?.trim() === "reftable" ? "reftable" : "files"
  const head = await readHead(headPath)
  let refName = head.ok ? head.refName : undefined
  const refPath = refName ? await resolveRefPath(root, commonDir, refName) : undefined

  return {
    worktree,
    gitDir,
    commonDir,
    headPath,
    indexPath,
    packedRefsPath,
    reftablePath,
    refFormat,
    refName,
    refPath,
    metadata: new Map(),
  }
}

async function isDirectory(path: string) {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

async function fileStamp(path: string): Promise<FileStamp | null> {
  try {
    const stats = await stat(path, { bigint: true })
    return {
      dev: stats.dev,
      ino: stats.ino,
      size: stats.size,
      mtime: stats.mtimeNs ?? stats.mtimeMs,
      ctime: stats.ctimeNs ?? stats.ctimeMs,
    }
  } catch {
    return null
  }
}

function sameStamp(left: FileStamp | null | undefined, right: FileStamp | null) {
  if (!left || !right) return left === right
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtime === right.mtime &&
    left.ctime === right.ctime
  )
}

async function captureStamp(rule: MetaRule) {
  if (!rule.target) return
  rule.stamp = await fileStamp(rule.target)
}

async function nearestExistingDirectory(start: string, boundary: string): Promise<string | undefined> {
  let current = resolve(start)
  const stop = resolve(boundary)
  while (current === stop || isInside(stop, current)) {
    if (await isDirectory(current)) return current
    if (current === stop) return undefined
    current = dirname(current)
  }
  return undefined
}

export function createWatchManager(options: WatchManagerOptions): WatchManager {
  const leases = new Map<string, Lease>()
  const leaseMs = Math.max(1, options.renewMs ?? WATCH_RENEW_MS) * 3
  const maxLeases = Math.max(1, options.maxLeases ?? MAX_ACTIVE_WATCHES)
  let disposed = false

  function status(lease: Lease): WatchStatus {
    if (lease.closed) return deadStatus()
    const live = lease.watchers.has("")
    return { watching: live, live }
  }

  function armExpiry(lease: Lease) {
    if (lease.expiryTimer) clearTimeout(lease.expiryTimer)
    lease.expiryTimer = setTimeout(() => {
      lease.expiryTimer = undefined
      if (disposed || lease.closed || leases.get(lease.key) !== lease) return
      leases.delete(lease.key)
      void closeLease(lease)
    }, leaseMs)
    unrefTimer(lease.expiryTimer)
  }

  function scheduleFlush(lease: Lease) {
    if (lease.closed) return
    const now = Date.now()
    if (!lease.pending.since) lease.pending.since = now
    if (lease.flushTimer) clearTimeout(lease.flushTimer)
    const elapsed = now - lease.pending.since
    const delay = Math.max(0, Math.min(BATCH_DELAY_MS, BATCH_MAX_DELAY_MS - elapsed))
    lease.flushTimer = setTimeout(() => flush(lease), delay)
    unrefTimer(lease.flushTimer)
  }

  function flush(lease: Lease) {
    lease.flushTimer = undefined
    if (lease.closed) return
    const pending = lease.pending
    lease.pending = { directories: new Set(), git: false, preview: false, since: 0 }
    if (pending.directories.size === 0 && !pending.git && !pending.preview) return

    const directories = [...pending.directories].sort()
    const event: WatchInvalidation = {
      watchID: lease.watchID,
      directories,
      git: pending.git,
      preview: pending.preview,
      live: status(lease).live,
    }
    try {
      void Promise.resolve(options.emit(event)).catch(() => {})
    } catch {
      // A disconnected client must not stop live watching.
    }
  }

  function enqueue(lease: Lease, task: () => Promise<void>) {
    const next = lease.tail
      .then(async () => {
        if (lease.closed || disposed) return
        await task()
      })
      .catch(() => {
        // Watches stay best-effort; a failed refresh must not poison the queue.
      })
    lease.tail = next
    return next
  }

  async function createTreeWatch(lease: Lease, relativePath: string): Promise<TreeWatch | undefined> {
    let pinned: Pinned
    try {
      const target = relativePath === "" ? lease.root : resolve(lease.root, relativePath)
      pinned = await pinDirectory(target, lease.root, relativePath === "")
    } catch {
      return undefined
    }
    if (lease.closed || disposed) {
      await pinned.handle.close().catch(() => {})
      return undefined
    }

    let watcher: FSWatcher
    try {
      watcher = watchPinned(
        pinned,
        (eventType, filename) => handleTreeEvent(lease, relativePath, eventType, filename),
        () => handleTreeWatchError(lease, relativePath),
      )
    } catch {
      await pinned.handle.close().catch(() => {})
      return undefined
    }
    if (lease.closed || disposed) {
      try {
        watcher.close()
      } catch {
        // Already closed.
      }
      await pinned.handle.close().catch(() => {})
      return undefined
    }
    return { ...pinned, relative: relativePath, watcher }
  }

  function handleTreeEvent(lease: Lease, dirtied: string, eventType: string, filename: unknown) {
    if (lease.closed) return
    const name = decodeEventName(filename)
    const gitMarkerChanged = !lease.git && dirtied === "" && name === ".git"
    if (gitMarkerChanged) lease.gitDiscoveryPending = true
    if (lease.reportDirectories.has(dirtied)) lease.pending.directories.add(dirtied)
    if (lease.git) lease.pending.git = true
    if (lease.preview && previewMatches(lease.preview, dirtied, name)) {
      lease.pending.preview = true
    }
    lease.pending.since ||= Date.now()
    scheduleFlush(lease)
    if (eventType === "rename" || gitMarkerChanged) scheduleVerify(lease)
  }

  function handleTreeWatchError(lease: Lease, relativePath: string) {
    if (lease.closed) return
    void enqueue(lease, async () => {
      if (lease.closed) return
      const current = lease.watchers.get(relativePath)
      if (!current) return
      lease.watchers.delete(relativePath)
      await closeTreeWatch(current)
      if (!lease.desiredDirectories.has(relativePath)) return
      const replacement = await createTreeWatch(lease, relativePath)
      if (replacement) lease.watchers.set(relativePath, replacement)
    })
  }

  function noteReplacedDirectory(lease: Lease, relativePath: string) {
    if (lease.reportDirectories.has(relativePath)) lease.pending.directories.add(relativePath)
    if (lease.git) lease.pending.git = true
    if (lease.preview && previewMatches(lease.preview, relativePath, undefined)) {
      lease.pending.preview = true
    }
    lease.pending.since ||= Date.now()
    scheduleFlush(lease)
  }

  function scheduleVerify(lease: Lease) {
    if (lease.closed || lease.verifyTimer) return
    lease.verifyTimer = setTimeout(() => {
      lease.verifyTimer = undefined
      void enqueue(lease, async () => {
        if (lease.closed) return
        for (const [relativePath, watching] of [...lease.watchers]) {
          if (lease.closed) return
          if (await treeStillValid(lease, watching)) continue
          if (lease.closed) return
          // The directory can be replaced by a different inode at the same path
          // without changing its parent listing. Invalidate it before rearming.
          noteReplacedDirectory(lease, relativePath)
          lease.watchers.delete(relativePath)
          await closeTreeWatch(watching)
        }
        for (const relativePath of lease.desiredDirectories) {
          if (lease.closed) return
          if (lease.watchers.has(relativePath)) continue
          const watching = await createTreeWatch(lease, relativePath)
          if (watching) lease.watchers.set(relativePath, watching)
        }
        if (lease.gitDiscoveryPending) {
          lease.gitDiscoveryPending = false
          // The .git entry appeared or changed after a previous discovery miss.
          if (!lease.git) await ensureGit(lease, true)
          if (lease.git && !lease.closed) {
            lease.pending.git = true
            scheduleFlush(lease)
          }
        }
      })
    }, VERIFY_DELAY_MS)
    unrefTimer(lease.verifyTimer)
  }

  async function reconcile(lease: Lease, input: SetWatchInput) {
    if (lease.closed) return

    const explicit = new Set<string>()
    for (const raw of input.directories ?? []) {
      if (explicit.size >= MAX_WATCH_DIRECTORIES) break
      if (typeof raw !== "string") continue
      const normalized = normalizeRelative(lease.root, raw)
      if (normalized !== undefined) explicit.add(normalized)
    }
    explicit.add("")

    const preview = previewFor(lease.root, input.previewPath)
    const desired = new Set(explicit)
    if (preview) desired.add(preview.parent)

    for (const [relativePath, watching] of [...lease.watchers]) {
      if (desired.has(relativePath) && (await treeStillValid(lease, watching))) continue
      lease.watchers.delete(relativePath)
      await closeTreeWatch(watching)
    }

    for (const relativePath of desired) {
      if (lease.closed) return
      if (lease.watchers.has(relativePath)) continue
      const watching = await createTreeWatch(lease, relativePath)
      if (!watching) continue
      if (lease.closed) {
        await closeTreeWatch(watching)
        return
      }
      lease.watchers.set(relativePath, watching)
    }

    if (lease.closed) return
    lease.desiredDirectories = desired
    const report = new Set(explicit)
    if (preview) report.add(preview.parent)
    lease.reportDirectories = report
    lease.preview = preview
    await ensureGit(lease)
  }

  async function ensureGit(lease: Lease, force = false) {
    if (lease.closed) return
    if (lease.git) {
      await reconcileMetadata(lease)
      return
    }
    if (!force && Date.now() - lease.gitCheckedAt < GIT_METADATA_RETRY_MS) return
    lease.gitCheckedAt = Date.now()
    const git = await resolveGit(lease.root)
    if (lease.closed || disposed || !git || leases.get(lease.key) !== lease) return
    lease.git = git
    await reconcileMetadata(lease)
  }

  function metaRuleFor(target: string, head: boolean): MetaRule {
    const name = basename(target)
    return {
      match: (event) => event === name,
      target,
      lock: `${name}.lock`,
      lockPath: `${target}.lock`,
      head,
    }
  }

  async function reconcileMetadata(lease: Lease) {
    const git = lease.git
    if (!git || lease.closed) return

    const desired = new Map<string, MetaRule[]>()
    const add = (directory: string, rule: MetaRule) => {
      const existing = desired.get(directory)
      if (existing) existing.push(rule)
      else desired.set(directory, [rule])
    }

    add(dirname(git.headPath), metaRuleFor(git.headPath, true))
    add(dirname(git.indexPath), metaRuleFor(git.indexPath, false))
    add(dirname(git.packedRefsPath), metaRuleFor(git.packedRefsPath, false))

    if (git.refFormat === "reftable") {
      if (await isDirectory(git.reftablePath)) {
        const tables = resolve(git.reftablePath, "tables.list")
        add(git.reftablePath, {
          match: (name) => name !== "tables.list.lock",
          target: tables,
          lock: "tables.list.lock",
          lockPath: `${tables}.lock`,
        })
      }
    } else if (git.refName && git.refPath) {
      // A packed branch can outlive its loose-ref directories. Watch the deepest
      // existing ancestor and rearm once the missing component appears.
      const boundary = isInsideOrEqual(git.commonDir, git.refPath)
        ? git.commonDir
        : isInsideOrEqual(git.gitDir, git.refPath)
          ? git.gitDir
          : dirname(git.refPath)
      const ancestor = await nearestExistingDirectory(dirname(git.refPath), boundary)
      if (ancestor) {
        const parts = relative(ancestor, git.refPath).split(sep).filter(Boolean)
        if (parts.length > 0) {
          const component = parts[0]!
          if (parts.length === 1) {
            add(ancestor, {
              match: (name) => name === component,
              target: git.refPath,
              lock: `${component}.lock`,
              lockPath: `${git.refPath}.lock`,
            })
          } else {
            add(ancestor, {
              match: (name) => name === component,
              rearm: true,
            })
          }
        }
      }
    }

    if (lease.closed) return
    for (const rules of desired.values()) {
      for (const rule of rules) await captureStamp(rule)
    }
    const next = new Map<string, MetaWatch>()
    for (const [directory, rules] of desired) {
      if (lease.closed || disposed) return
      let canonical: string
      try {
        canonical = await realpath(directory)
      } catch {
        continue
      }
      const queued = next.get(canonical)
      if (queued) {
        queued.rules.push(...rules)
        continue
      }
      const existing = git.metadata.get(canonical)
      if (existing && (await pinnedStillValid(existing))) {
        existing.rules = rules
        next.set(canonical, existing)
        continue
      }
      if (existing) {
        git.metadata.delete(canonical)
        await closeMetaWatch(existing)
      }
      const watching = await createMetaWatch(lease, canonical, rules)
      if (!watching) continue
      if (lease.closed || disposed) {
        await closeMetaWatch(watching)
        return
      }
      const duplicate = next.get(watching.key)
      if (duplicate) {
        duplicate.rules.push(...watching.rules)
        git.metadata.set(watching.key, duplicate)
        await closeMetaWatch(watching)
        continue
      }
      const displaced = git.metadata.get(watching.key)
      if (displaced) {
        git.metadata.delete(watching.key)
        await closeMetaWatch(displaced)
        if (lease.closed || disposed) {
          await closeMetaWatch(watching)
          return
        }
      }
      // Hand ownership to the lease immediately. closeLease() can then close
      // this watcher if the lease stops before reconciliation reaches its end.
      git.metadata.set(watching.key, watching)
      next.set(watching.key, watching)
    }

    for (const [key, watching] of [...git.metadata]) {
      if (lease.closed || disposed) return
      if (next.has(key)) continue
      git.metadata.delete(key)
      await closeMetaWatch(watching)
    }
  }

  async function createMetaWatch(
    lease: Lease,
    canonical: string,
    rules: MetaRule[],
  ): Promise<MetaWatch | undefined> {
    let pinned: Pinned
    try {
      pinned = await pinDirectory(canonical)
    } catch {
      return undefined
    }
    if (lease.closed || disposed) {
      await pinned.handle.close().catch(() => {})
      return undefined
    }
    let watcher: FSWatcher
    const entry: MetaWatch = {
      ...pinned,
      key: pinned.canonical,
      watcher: undefined as unknown as FSWatcher,
      rules,
    }
    try {
      watcher = watchPinned(
        pinned,
        (_eventType, filename) => handleMetaEvent(lease, entry, filename),
        () => handleMetaWatchError(lease, entry),
      )
    } catch {
      await pinned.handle.close().catch(() => {})
      return undefined
    }
    entry.watcher = watcher
    if (lease.closed || disposed) {
      await closeMetaWatch(entry)
      return undefined
    }
    return entry
  }

  function handleMetaEvent(lease: Lease, watching: MetaWatch, filename: unknown) {
    if (lease.closed || !lease.git) return
    const name = decodeEventName(filename)
    let direct = false
    let head = false
    let rearm = false
    const directRules: MetaRule[] = []
    for (const rule of watching.rules) {
      if (name !== undefined) {
        if (rule.lock && name === rule.lock) {
          scheduleLockCheck(lease, rule)
          continue
        }
        if (name.endsWith(".lock")) continue
        if (!rule.match(name)) continue
      }
      direct = true
      directRules.push(rule)
      head ||= rule.head === true
      rearm ||= rule.rearm === true
    }
    if (!direct) return

    lease.pending.git = true
    lease.pending.since ||= Date.now()
    scheduleFlush(lease)
    for (const rule of directRules) void captureStamp(rule)
    if (head || rearm) scheduleHeadRefresh(lease)
  }

  function ruleActive(lease: Lease, rule: MetaRule) {
    const git = lease.git
    if (!git) return false
    for (const watching of git.metadata.values()) {
      if (watching.rules.includes(rule)) return true
    }
    return false
  }

  function scheduleLockCheck(lease: Lease, rule: MetaRule) {
    if (lease.closed || !rule.target) return
    const existing = lease.lockChecks.get(rule)
    if (existing) existing.attempts = 0
    else lease.lockChecks.set(rule, { rule, attempts: 0 })
    if (lease.lockTimer) return
    lease.lockTimer = setTimeout(() => {
      lease.lockTimer = undefined
      void enqueue(lease, async () => {
        await verifyLockChecks(lease)
      })
    }, LOCK_CHECK_DELAY_MS)
    unrefTimer(lease.lockTimer)
  }

  async function verifyLockChecks(lease: Lease) {
    if (lease.closed || !lease.git) {
      lease.lockChecks.clear()
      return
    }
    const checks = [...lease.lockChecks.values()]
    lease.lockChecks.clear()
    let dirty = false
    let refresh = false

    for (const check of checks) {
      const rule = check.rule
      if (!rule.target || !ruleActive(lease, rule)) continue
      const next = await fileStamp(rule.target)
      if (!sameStamp(rule.stamp, next)) {
        rule.stamp = next
        dirty = true
        refresh ||= rule.head === true || rule.rearm === true
        continue
      }
      // Bun coalesces the final rename on Linux and reports only the lock file.
      // Keep checking until the lock is gone or the bounded attempt budget ends.
      if (check.attempts >= LOCK_CHECK_ATTEMPTS || !rule.lockPath) continue
      if (!(await fileStamp(rule.lockPath))) continue
      check.attempts++
      lease.lockChecks.set(rule, check)
    }

    if (dirty) {
      lease.pending.git = true
      lease.pending.since ||= Date.now()
      scheduleFlush(lease)
    }
    if (refresh) scheduleHeadRefresh(lease)
    if (lease.lockChecks.size === 0 || lease.lockTimer) return
    lease.lockTimer = setTimeout(() => {
      lease.lockTimer = undefined
      void enqueue(lease, async () => {
        await verifyLockChecks(lease)
      })
    }, LOCK_CHECK_DELAY_MS)
    unrefTimer(lease.lockTimer)
  }

  function scheduleHeadRefresh(lease: Lease) {
    const git = lease.git
    if (!git || lease.closed || git.rearmTimer) return
    git.rearmTimer = setTimeout(() => {
      git.rearmTimer = undefined
      void enqueue(lease, async () => {
        await refreshGitHead(lease)
      })
    }, REARM_DELAY_MS)
    unrefTimer(git.rearmTimer)
  }

  async function refreshGitHead(lease: Lease) {
    const git = lease.git
    if (!git || lease.closed) return
    const head = await readHead(git.headPath)
    if (!head.ok) return

    let refName = head.refName
    let refPath: string | undefined
    if (refName) {
      refPath = await resolveRefPath(lease.root, git.commonDir, refName)
      if (!refPath) return
    }
    if (lease.closed || lease.git !== git) return
    git.refName = refName
    git.refPath = refPath
    await reconcileMetadata(lease)
  }

  function handleMetaWatchError(lease: Lease, watching: MetaWatch) {
    if (lease.closed) return
    void enqueue(lease, async () => {
      if (lease.closed || !lease.git || lease.git.metadata.get(watching.key) !== watching) return
      lease.git.metadata.delete(watching.key)
      await closeMetaWatch(watching)
    })
  }

  function createLease(key: string, input: SetWatchInput, sessionDirectory: string, root: string): Lease {
    return {
      key,
      sessionID: input.sessionID,
      watchID: input.watchID,
      sessionDirectory,
      root,
      closed: false,
      touchedAt: Date.now(),
      watchers: new Map(),
      desiredDirectories: new Set([""]),
      reportDirectories: new Set([""]),
      pending: { directories: new Set(), git: false, preview: false, since: 0 },
      lockChecks: new Map(),
      gitCheckedAt: 0,
      tail: Promise.resolve(),
    }
  }

  function closeLease(lease: Lease) {
    if (lease.closing) return lease.closing
    lease.closed = true
    if (lease.expiryTimer) clearTimeout(lease.expiryTimer)
    if (lease.flushTimer) clearTimeout(lease.flushTimer)
    if (lease.verifyTimer) clearTimeout(lease.verifyTimer)
    if (lease.lockTimer) clearTimeout(lease.lockTimer)
    if (lease.git?.rearmTimer) clearTimeout(lease.git.rearmTimer)
    lease.expiryTimer = undefined
    lease.flushTimer = undefined
    lease.verifyTimer = undefined
    lease.lockTimer = undefined
    lease.lockChecks.clear()

    const closes: Promise<unknown>[] = []
    for (const watching of lease.watchers.values()) {
      try {
        watching.watcher.close()
      } catch {
        // Already closed.
      }
      closes.push(watching.handle.close().catch(() => {}))
    }
    lease.watchers.clear()
    if (lease.git) {
      for (const watching of lease.git.metadata.values()) {
        try {
          watching.watcher.close()
        } catch {
          // Already closed.
        }
        closes.push(watching.handle.close().catch(() => {}))
      }
      lease.git.metadata.clear()
    }
    lease.pending.directories.clear()
    lease.pending.git = false
    lease.pending.preview = false
    lease.closing = Promise.all(closes).then(() => {})
    return lease.closing
  }

  async function removeLease(key: string) {
    const lease = leases.get(key)
    if (!lease) return
    leases.delete(key)
    await closeLease(lease)
  }

  async function evictLeases(keep: string) {
    while (leases.size > maxLeases) {
      let oldestKey: string | undefined
      let oldest = Number.POSITIVE_INFINITY
      for (const [key, lease] of leases) {
        if (key === keep) continue
        if (lease.touchedAt < oldest) {
          oldest = lease.touchedAt
          oldestKey = key
        }
      }
      if (!oldestKey) return
      const lease = leases.get(oldestKey)
      leases.delete(oldestKey)
      if (lease) await closeLease(lease)
    }
  }

  async function validateSession(sessionID: string) {
    try {
      const session = await options.getSession(sessionID)
      if (session.location.directory !== options.expectedDirectory) return undefined
      return session.location.directory
    } catch {
      return undefined
    }
  }

  async function setWatch(input: SetWatchInput): Promise<WatchStatus> {
    if (disposed) return deadStatus()
    const key = watchKey(input)
    const sessionDirectory = await validateSession(input.sessionID)
    if (!sessionDirectory) {
      await removeLease(key)
      return deadStatus()
    }

    let lease = leases.get(key)

    // A renewal carries no directory list. It must not touch Git or the filesystem.
    if (input.directories === undefined) {
      if (!lease || lease.sessionDirectory !== sessionDirectory) {
        if (lease) await removeLease(key)
        return deadStatus()
      }
      lease.touchedAt = Date.now()
      armExpiry(lease)
      return status(lease)
    }

    let root: string
    try {
      root = await realpath(sessionDirectory)
    } catch {
      await removeLease(key)
      return deadStatus()
    }

    // Another full request for the same key can finish its path check while this
    // one is still in flight. Resolve the owner from the map after every await so
    // two requests can never install competing leases for one key.
    lease = undefined
    let attempts = 0
    while (true) {
      if (disposed) return deadStatus()
      const current = leases.get(key)
      if (!current) {
        if (++attempts > 4) return deadStatus()
        const created = createLease(key, input, sessionDirectory, root)
        leases.set(key, created)
        await evictLeases(key)
        if (disposed) return deadStatus()
        const owner = leases.get(key)
        if (!owner) return deadStatus()
        if (owner !== created) continue
        if (owner.closed) continue
        lease = owner
        break
      }
      if (current.closed) {
        if (leases.get(key) === current) {
          leases.delete(key)
          await closeLease(current)
        }
        continue
      }
      if (current.sessionDirectory === sessionDirectory && current.root === root) {
        lease = current
        break
      }

      // A concurrent request may have installed a lease for a newer canonical
      // root. Confirm the filesystem before retiring the current owner.
      let confirmed: string
      try {
        confirmed = await realpath(sessionDirectory)
      } catch {
        if (leases.get(key) === current) {
          leases.delete(key)
          await closeLease(current)
        }
        return deadStatus()
      }
      if (disposed) return deadStatus()
      if (confirmed !== root) {
        root = confirmed
        continue
      }
      if (leases.get(key) === current) {
        leases.delete(key)
        await closeLease(current)
      }
    }

    const current = lease
    if (!current) return deadStatus()
    current.touchedAt = Date.now()
    armExpiry(current)
    await enqueue(current, async () => {
      await reconcile(current, input)
    })
    if (current.closed || !current.watchers.has("")) {
      if (leases.get(key) === current) {
        leases.delete(key)
        await closeLease(current)
      }
      return deadStatus()
    }
    return status(current)
  }

  async function stopWatch(input: WatchKey): Promise<void> {
    // Both IDs identify a lease; a mismatched session must not stop another session's watch.
    await removeLease(watchKey(input))
  }

  async function dispose(): Promise<void> {
    if (disposed) return
    disposed = true
    const all = [...leases.values()]
    leases.clear()
    await Promise.all(all.map((lease) => closeLease(lease)))
  }

  return { setWatch, stopWatch, dispose }
}
