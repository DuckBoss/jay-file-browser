import type { FileSystemEntry } from "@opencode/client"
import { Plugin, usePlugin } from "@opencode/plugin/tui"
import type { PanelInput } from "@opencode/plugin/tui/context"
import { pathToFiletype, RGBA, SyntaxStyle, TextAttributes, parseColor, rgbToHex, type BoxRenderable, type CodeRenderable, type ColorInput, type DiffRenderable, type KeyEvent, type LineNumberRenderable, type MouseEvent as TuiMouseEvent, type ScrollBoxRenderable } from "@opentui/core"
import type { ExtendedComponentProps } from "@opentui/solid"
import { For, Match, Show, Switch, createEffect, createMemo, createSignal, onCleanup, onMount, untrack } from "solid-js"
import { FilesRpc, MAX_EXCERPT_BYTES, MAX_WATCH_DIRECTORIES, WATCH_RENEW_MS, type GitDiffOutput, type GitFileState, type GitStatusOutput, type PreviewOutput, type WatchInvalidation, type WatchStatus } from "./rpc.js"

const PANEL_NAME = "local.jay-file-browser"
const TOAST_DURATION = 3000
const TREE_WIDTH = 30
const WIDE_MIN_WIDTH = 72
const REFRESH_HINT_MIN_WIDTH = 40
const READ_ONLY_MIN_WIDTH = 48
const encoder = new TextEncoder()

type Excerpt = {
  readonly sessionID: string
  readonly directory: string
  readonly path: string
  readonly text: string
}

type PreviewState =
  | { readonly kind: "empty" }
  | { readonly kind: "loading"; readonly path: string }
  | { readonly kind: "text"; readonly path: string; readonly text: string }
  | { readonly kind: "error"; readonly path: string; readonly message: string }

type PreviewMode = "file" | "diff"

type DiffState =
  | { readonly kind: "idle" }
  | { readonly kind: "loading"; readonly path: string }
  | { readonly kind: "diff"; readonly path: string; readonly patch: string }
  | { readonly kind: "empty"; readonly path: string }
  | { readonly kind: "error"; readonly path: string; readonly message: string }

type PanelButton = "chat" | "back" | "file" | "diff"
type LineNumberProps = ExtendedComponentProps<typeof LineNumberRenderable>
type DiffProps = ExtendedComponentProps<typeof DiffRenderable>

// OpenTUI 0.9.13 ships <line_number> and <diff> at runtime but does not declare them in the Solid JSX block.
declare module "@opentui/solid/jsx-runtime" {
  namespace JSX {
    interface IntrinsicElements {
      line_number: LineNumberProps
      diff: DiffProps
    }
  }
}

type PreviewInitial = {
  readonly path: string
  readonly version: number
  readonly job: number
  readonly request: number
}

type EntryRow = { readonly kind: "entry"; readonly path: string; readonly type: FileSystemEntry["type"]; readonly depth: number }
type TreeRow = EntryRow | { readonly kind: "status"; readonly depth: number; readonly status: "loading" | "error" | "empty" }

const isEntryRow = (row: TreeRow): row is EntryRow => row.kind === "entry"

const withoutTrailingSlash = (path: string) => path.replace(/\/+$/, "")

const baseName = (path: string) => {
  const trimmed = withoutTrailingSlash(path)
  return trimmed.slice(trimmed.lastIndexOf("/") + 1)
}

const parentPath = (path: string) => {
  const trimmed = withoutTrailingSlash(path)
  const index = trimmed.lastIndexOf("/")
  return index < 0 ? "" : trimmed.slice(0, index)
}

function sortEntries(entries: FileSystemEntry[]) {
  return entries
    .map((entry) =>
      entry.type === "directory" ? { ...entry, path: normalizeDirectoryPath(entry.path) } : entry,
    )
    .sort((left, right) => {
      if (left.type !== right.type) return left.type === "directory" ? -1 : 1
      return left.path.localeCompare(right.path, undefined, { numeric: true, sensitivity: "base" })
    })
}

function sameEntries(left: readonly FileSystemEntry[], right: readonly FileSystemEntry[]) {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index++) {
    if (left[index]!.path !== right[index]!.path || left[index]!.type !== right[index]!.type) return false
  }
  return true
}

function sameGitStates(left: ReadonlyMap<string, GitFileState>, right: ReadonlyMap<string, GitFileState>) {
  if (left.size !== right.size) return false
  for (const [path, state] of left) if (right.get(path) !== state) return false
  return true
}

function sameDirectories(left: readonly string[] | undefined, right: readonly string[]) {
  if (!left || left.length !== right.length) return false
  return left.every((path, index) => path === right[index])
}

function tintColor(foreground: ColorInput, background: ColorInput, amount: number) {
  const fg = parseColor(foreground)
  const bg = parseColor(background)
  return RGBA.fromValues(
    bg.r + (fg.r - bg.r) * amount,
    bg.g + (fg.g - bg.g) * amount,
    bg.b + (fg.b - bg.b) * amount,
    1,
  )
}

function normalizeDirectoryPath(path: string) {
  return path === "/" ? path : path.replace(/\/+$/, "")
}

function isMissingMethod(error: unknown) {
  return typeof error === "object" && error !== null && "type" in error && error.type === "rpc.method_not_found"
}

let watchSerial = 0
function createWatchID() {
  watchSerial++
  return `jay-files-${Date.now().toString(36)}-${watchSerial.toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

function FilesPanel(props: {
  panel: PanelInput
  excerpt: () => Excerpt | undefined
  setExcerpt: (value: Excerpt | undefined) => void
  notice: () => string | undefined
  setNotice: (value: string | undefined) => void
}) {
  const context = usePlugin()
  const theme = context.theme
  const rpc = context.client.rpc(FilesRpc)

  const [expanded, setExpanded] = createSignal<string[]>([""])
  const [treeVersion, setTreeVersion] = createSignal(0)
  const [selectedFile, setSelectedFile] = createSignal<string>()
  const [preview, setPreview] = createSignal<PreviewState>({ kind: "empty" })
  const [viewMode, setViewMode] = createSignal<PreviewMode>("diff")
  const [diff, setDiff] = createSignal<DiffState>({ kind: "idle" })
  const [diffAvailable, setDiffAvailable] = createSignal(true)
  const [gitStates, setGitStates] = createSignal<ReadonlyMap<string, GitFileState>>(new Map())
  const decorations = {
    staged: { badge: "S", fg: theme.text.feedback.success.base },
    unstaged: { badge: "W", fg: theme.text.feedback.warning.base },
    mixed: { badge: "SW", fg: theme.syntax.keyword },
    untracked: { badge: "?", fg: theme.text.feedback.info.base },
    conflict: { badge: "!", fg: theme.text.feedback.error.base },
  } as const
  const diffAddedBg = tintColor(theme.text.feedback.success.base, theme.background.base, 0.2)
  const diffRemovedBg = tintColor(theme.text.feedback.error.base, theme.background.base, 0.2)
  const [rowPress, setRowPress] = createSignal<{ path: string; x: number; y: number }>()
  const [buttonPress, setButtonPress] = createSignal<{ kind: PanelButton; x: number; y: number }>()
  const [cursorPath, setCursorPath] = createSignal<string>()

  const listings = new Map<string, FileSystemEntry[]>()
  const loading = new Set<string>()
  const failed = new Set<string>()
  const rowRefs = new Map<string, BoxRenderable>()

  let previewRef: CodeRenderable | undefined
  let treeRef: ScrollBoxRenderable | undefined
  let scope = 0
  let fileJob = 0
  let previewJob = 0
  let previewInitial: PreviewInitial | undefined
  let previewDeferred = false
  let diffRequest = 0
  let gitJob = 0
  let lastKey: string | undefined
  let disposed = false
  let offInvalidated: (() => void) | undefined
  let revealCursorAfterMount = false

  // Watch lifecycle. Requests are serialized through pumpWatch; renewal only sends the lease key.
  let watchID: string | undefined
  let watchSessionID: string | undefined
  let watchDirectory: string | undefined
  let watchWatching = false
  let watchUnsupported = false
  let watchBusy = false
  let watchDirty = false
  let watchForce = false
  let watchRenewQueued = false
  let watchRenewTimer: ReturnType<typeof setTimeout> | undefined
  let watchSentDirectories: readonly string[] | undefined
  let watchSentPreview: string | null | undefined
  let watchCatchUp = false

  // Invalidation work coalesces here so a burst of events only fetches each directory once.
  const pendingDirectories = new Set<string>()
  let pendingGit = false
  let pendingPreview = false
  let refreshBusy = false

  // Opening Files should hand the keyboard to the tree so arrow keys work immediately.
  onMount(() => props.panel.focus())

  const directory = () => context.data.session.get(props.panel.sessionID)?.location.directory
  const wide = () => props.panel.width >= WIDE_MIN_WIDTH
  const treeColumns = () => (wide() ? TREE_WIDTH : props.panel.width)
  const bumpTree = () => setTreeVersion((value) => value + 1)

  const displayRoot = () => {
    const dir = directory()
    return dir ? context.ui.format.path(dir) : "No working directory"
  }

  // Git decoration is read while rendering each row, not while building the row list.
  // That keeps Git-only updates from replacing the rows (and their refs) in the tree.
  const entryFg = (row: EntryRow) => {
    if (row.type === "directory") return theme.text.action.primary.base
    const state = gitStates().get(row.path)
    if (state) return decorations[state].fg
    return selectedFile() === row.path || cursorPath() === row.path ? theme.text.base : theme.text.muted
  }

  const entryBadge = (row: EntryRow) => {
    if (row.type === "directory") return expanded().includes(row.path) ? "▾" : "▸"
    const state = gitStates().get(row.path)
    return state ? decorations[state].badge : "·"
  }

  // Root watch coverage is implicit; only expanded directories that are still visible are sent.
  const visibleExpandedDirectories = () => {
    const open = expanded()
    if (open.length <= 1) return []
    const visible = new Set(entries().filter((row) => row.type === "directory").map((row) => row.path))
    return open.filter((path) => path !== "" && visible.has(path))
  }

  const watchedDirectories = () =>
    visibleExpandedDirectories().map(normalizeDirectoryPath).slice(0, MAX_WATCH_DIRECTORIES)

  const refreshDirectories = () => ["", ...visibleExpandedDirectories()]

  const rows = createMemo<TreeRow[]>(() => {
    treeVersion()
    if (!directory()) return []

    const open = new Set(expanded())
    const output: TreeRow[] = []

    const walk = (dir: string, depth: number) => {
      const entries = listings.get(dir)
      if (!entries) {
        output.push({
          kind: "status",
          depth,
          status: failed.has(dir) ? "error" : "loading",
        })
        return
      }
      if (entries.length === 0) {
        output.push({ kind: "status", depth, status: "empty" })
        return
      }
      for (const entry of entries) {
        output.push({ kind: "entry", path: entry.path, type: entry.type, depth })
        if (entry.type === "directory" && open.has(entry.path)) walk(entry.path, depth + 1)
      }
    }

    walk("", 0)
    return output
  })

  const entries = createMemo(() => rows().filter(isEntryRow))

  createEffect(() => {
    const visible = entries()
    const current = cursorPath()
    if (visible.length === 0) {
      if (current !== undefined) setCursorPath(undefined)
      return
    }
    if (current && visible.some((row) => row.path === current)) return
    const open = selectedFile()
    const preferred = open ? visible.find((row) => row.path === open) : undefined
    setCursorPath((preferred ?? visible[0]!).path)
  })

  const previewPath = () => {
    const state = preview()
    return state.kind === "empty" ? "" : state.path
  }

  const previewText = () => {
    const state = preview()
    return state.kind === "text" ? state.text : ""
  }

  const currentDiff = () => {
    const path = selectedFile()
    if (!path) return undefined
    const state = diff()
    return state.kind !== "idle" && state.path === path ? state : undefined
  }

  const diffPatch = createMemo(() => {
    const state = diff()
    const path = selectedFile()
    return state.kind === "diff" && state.path === path ? state.patch : undefined
  })

  const diffScreen = createMemo<"file" | "diff">(() => {
    if (viewMode() !== "diff" || !diffAvailable()) return "file"
    return diffPatch() !== undefined ? "diff" : "file"
  })

  const syntaxStyle = createMemo(() => {
    const renderer = context.renderer
    const { syntax, markdown, text } = context.theme
    const rules = Object.fromEntries(Object.entries(syntax).map(([token, fg]) => [token, { fg }]))
    const style = SyntaxStyle.fromStyles({
      ...rules,
      default: { fg: text.base },
      "markup.heading": { fg: markdown.heading, bold: true },
      "markup.heading.1": { fg: markdown.heading, bold: true },
      "markup.heading.2": { fg: markdown.heading, bold: true },
      "markup.heading.3": { fg: markdown.heading, bold: true },
      "markup.heading.4": { fg: markdown.heading, bold: true },
      "markup.heading.5": { fg: markdown.heading, bold: true },
      "markup.heading.6": { fg: markdown.heading, bold: true },
      "markup.link": { fg: markdown.link },
      "markup.link.url": { fg: markdown.link },
      "markup.raw": { fg: markdown.code },
      "markup.raw.block": { fg: markdown.code },
      "markup.list": { fg: markdown.listItem },
      "markup.quote": { fg: markdown.blockQuote },
      "markup.emphasis": { fg: markdown.emphasis, italic: true },
      "markup.strong": { fg: markdown.strong, bold: true },
    }, renderer.nativeScene)
    onCleanup(() => void renderer.idle().then(() => style.destroy()))
    return style
  })

  const previewMessage = () => {
    const state = preview()
    return state.kind === "error" ? state.message : ""
  }

  const hint = () => {
    const notice = props.notice()
    if (notice) return notice
    const saved = props.excerpt()
    if (saved) return `Selection saved from ${saved.path}`
    const previewState = preview()
    if (viewMode() === "diff" && diffAvailable()) {
      const state = currentDiff()
      if (state?.kind === "diff") return "Diff · d shows the file"
      if (state?.kind === "loading") {
        return previewState.kind === "text" ? "Loading diff · showing file" : "Loading diff…"
      }
      if (state?.kind === "empty") {
        return previewState.kind === "text" ? "No changes · showing file" : "No changes"
      }
      if (state?.kind === "error") {
        return previewState.kind === "text" ? "Diff unavailable · showing file" : "Diff unavailable"
      }
    }
    if (previewState.kind === "text") return "Drag to highlight, then explain from the composer"
    if (previewState.kind === "loading") return `Loading ${baseName(previewState.path)}…`
    if (previewState.kind === "error") return "Preview unavailable"
    return "Click a file, or use ↑/↓ and Enter"
  }

  function toPreviewState(path: string, result: PreviewOutput): PreviewState {
    if (result.kind === "error") return { kind: "error", path, message: result.message }
    return { kind: "text", path, text: result.kind === "text" ? result.text : "" }
  }

  function samePreviewState(left: PreviewState, right: PreviewState) {
    if (left.kind !== right.kind) return false
    if (left.kind === "empty" || right.kind === "empty") return true
    if (left.path !== right.path) return false
    if (left.kind === "text" && right.kind === "text") return left.text === right.text
    if (left.kind === "error" && right.kind === "error") return left.message === right.message
    return false
  }

  function toDiffState(path: string, result: GitDiffOutput): DiffState {
    if (result.kind === "error") {
      return { kind: "error", path, message: result.message || "Diff unavailable." }
    }
    if (result.kind !== "diff") return { kind: "empty", path }
    const patch = typeof result.patch === "string" ? result.patch : ""
    if (!patch.trim()) return { kind: "empty", path }
    return { kind: "diff", path, patch }
  }

  function sameDiffState(left: DiffState, right: DiffState) {
    if (left.kind === "idle" || right.kind === "idle") return left.kind === right.kind
    if (left.kind !== right.kind) return false
    if (left.path !== right.path) return false
    if (left.kind === "diff" && right.kind === "diff") return left.patch === right.patch
    if (left.kind === "error" && right.kind === "error") return left.message === right.message
    return true
  }

  function clearStaleExcerpt(path: string, dir: string) {
    const saved = untrack(() => props.excerpt())
    if (!saved) return
    if (saved.sessionID === props.panel.sessionID && saved.directory === dir && saved.path === path) {
      props.setExcerpt(undefined)
    }
  }

  function clearDiffExcerpt(path: string) {
    const dir = directory()
    const saved = untrack(() => props.excerpt())
    if (
      dir &&
      saved &&
      saved.sessionID === props.panel.sessionID &&
      saved.directory === dir &&
      saved.path === path
    ) {
      props.setExcerpt(undefined)
    }
    // Inline diffs are read-only changes, not source excerpts for /explain.
    context.renderer.clearSelection()
  }

  function stopWatchKey(sessionID: string, watchID: string, dir: string | undefined) {
    try {
      void context.client
        .rpc(FilesRpc)
        .stopWatch({ sessionID, watchID }, dir ? { location: { directory: dir } } : undefined)
        .catch(() => {})
    } catch {
      // Older servers may not implement watch methods; browsing still works.
    }
  }

  function resetWatch() {
    if (watchRenewTimer !== undefined) {
      clearTimeout(watchRenewTimer)
      watchRenewTimer = undefined
    }
    const previous =
      watchID !== undefined && watchSessionID !== undefined
        ? { sessionID: watchSessionID, watchID, dir: watchDirectory }
        : undefined
    watchID = undefined
    watchSessionID = undefined
    watchDirectory = undefined
    watchWatching = false
    watchDirty = false
    watchForce = false
    watchRenewQueued = false
    watchSentDirectories = undefined
    watchSentPreview = undefined
    watchCatchUp = false
    pendingDirectories.clear()
    pendingGit = false
    pendingPreview = false
    if (previous) stopWatchKey(previous.sessionID, previous.watchID, previous.dir)
  }

  function scheduleWatchRenewal() {
    if (watchRenewTimer !== undefined) {
      clearTimeout(watchRenewTimer)
      watchRenewTimer = undefined
    }
    if (!watchWatching || disposed) return
    watchRenewTimer = setTimeout(() => {
      watchRenewTimer = undefined
      if (disposed || !watchWatching) return
      watchRenewQueued = true
      void pumpWatch()
    }, WATCH_RENEW_MS)
  }

  function queueWatchUpdate(force = false) {
    if (disposed || !directory()) return
    if (!force && watchUnsupported) return
    if (force) watchUnsupported = false
    watchForce = watchForce || force
    watchDirty = true
    void pumpWatch()
  }

  async function sendWatch(full: boolean) {
    const dir = directory()
    const sessionID = watchSessionID
    const id = watchID
    if (disposed || !dir || !sessionID || !id) return

    const version = scope
    const directories = watchedDirectories()
    const previewPath = selectedFile()
    const preview = previewPath ?? null
    const force = watchForce
    watchForce = false

    if (!full && !watchWatching) return
    if (full && watchWatching && !force && sameDirectories(watchSentDirectories, directories) && watchSentPreview === preview) {
      return
    }

    try {
      const result = (full
        ? await context.client.rpc(FilesRpc).setWatch(
            {
              sessionID,
              watchID: id,
              directories,
              ...(previewPath !== undefined ? { previewPath } : {}),
            },
            { location: { directory: dir } },
          )
        : await context.client.rpc(FilesRpc).setWatch({ sessionID, watchID: id }, { location: { directory: dir } })) as WatchStatus

      if (disposed || version !== scope || id !== watchID) {
        // The scope changed while this request was in flight. Undo a late registration.
        if (result.watching) stopWatchKey(sessionID, id, dir)
        return
      }

      watchWatching = result.watching
      if (!result.watching) {
        if (watchRenewTimer !== undefined) {
          clearTimeout(watchRenewTimer)
          watchRenewTimer = undefined
        }
        if (!full) {
          // The lease expired while the panel was suspended. Re-register once and catch up.
          watchCatchUp = true
          watchForce = true
          watchDirty = true
          return
        }
        if (watchCatchUp && force) {
          watchCatchUp = false
          catchUp()
        }
        return
      }

      if (full) {
        const previous = watchSentDirectories
        const previousPreview = watchSentPreview
        watchSentDirectories = directories
        watchSentPreview = preview
        watchRenewQueued = false
        scheduleWatchRenewal()
        if (watchCatchUp && force) {
          watchCatchUp = false
          catchUp()
        } else if (previous) {
          const added = directories.filter((path) => !previous.includes(path))
          if (added.length > 0) queueRefresh(added, true, false)
          // A preview that was not watched before registration may have changed during the gap.
          if (preview !== null && previousPreview !== preview) queueRefresh(undefined, false, true)
        } else if (!watchCatchUp) {
          // A watch that only became available later is still the first live registration.
          catchUp()
        }
      } else {
        scheduleWatchRenewal()
      }
    } catch (error) {
      if (disposed || version !== scope || id !== watchID) {
        stopWatchKey(sessionID, id, dir)
        return
      }
      if (!full && !isMissingMethod(error)) {
        // The server lease can outlive one failed renewal; keep it and try again next interval.
        scheduleWatchRenewal()
        return
      }
      watchWatching = false
      if (watchRenewTimer !== undefined) {
        clearTimeout(watchRenewTimer)
        watchRenewTimer = undefined
      }
      // Best effort: the request may have reached the server even though its reply failed.
      stopWatchKey(sessionID, id, dir)
      if (isMissingMethod(error)) watchUnsupported = true
      // A watch is an enhancement. Initial snapshot reads still leave the panel usable.
      if (watchCatchUp && force) {
        watchCatchUp = false
        catchUp()
      }
    }
  }

  async function pumpWatch() {
    if (disposed || watchBusy) return
    watchBusy = true
    try {
      while (!disposed) {
        if (watchDirty) {
          watchDirty = false
          await sendWatch(true)
          continue
        }
        if (watchRenewQueued) {
          watchRenewQueued = false
          if (watchWatching) await sendWatch(false)
          continue
        }
        break
      }
    } finally {
      watchBusy = false
      if (!disposed && (watchDirty || watchRenewQueued)) void pumpWatch()
    }
  }

  function catchUp() {
    queueRefresh(refreshDirectories(), true, selectedFile() !== undefined)
  }

  function queueRefresh(directories?: Iterable<string>, git = false, previewChanged = false) {
    if (disposed) return
    if (directories) for (const path of directories) pendingDirectories.add(path)
    if (git) pendingGit = true
    if (previewChanged) pendingPreview = true
    void pumpRefresh()
  }

  async function refreshDirectory(path: string, dir: string, version: number) {
    if (loading.has(path)) return
    try {
      const result = await context.client.file.list({ location: { directory: dir }, path: path || undefined })
      if (disposed || version !== scope) return
      const next = sortEntries(result.data)
      const previous = listings.get(path)
      failed.delete(path)
      listings.set(path, next)
      if (!previous || !sameEntries(previous, next)) {
        bumpTree()
        queueWatchUpdate(false)
      }
    } catch {
      if (disposed || version !== scope) return
      if (!listings.has(path)) {
        failed.add(path)
        bumpTree()
        queueWatchUpdate(false)
      }
      // Keep a previously loaded listing on a transient failure instead of blanking the tree.
    }
  }

  async function refreshGit(version: number) {
    const dir = directory()
    if (!dir) return
    const job = ++gitJob
    try {
      const result = (await context.client
        .rpc(FilesRpc)
        .gitStatus({ sessionID: props.panel.sessionID }, { location: { directory: dir } })) as GitStatusOutput
      if (disposed || version !== scope || job !== gitJob) return
      const next = new Map(result.files.map(({ path, state }) => [path, state] as const))
      if (sameGitStates(gitStates(), next)) return
      setGitStates(next)
    } catch {
      // Optional decoration must not prevent browsing or live refresh.
    }
  }

  async function refreshPreview(version: number) {
    const dir = directory()
    const path = selectedFile()
    if (!dir || !path) return
    if (previewInitial?.path === path) {
      // The open request owns this preview result. Run one coalesced refresh after it settles.
      previewDeferred = true
      return
    }
    const job = fileJob
    const request = ++previewJob
    try {
      const result = (await context.client.rpc(FilesRpc).preview(
        { sessionID: props.panel.sessionID, directory: dir, path },
        { location: { directory: dir } },
      )) as PreviewOutput
      if (disposed || version !== scope || job !== fileJob || request !== previewJob || selectedFile() !== path) return
      const next = toPreviewState(path, result)
      if (samePreviewState(preview(), next)) return
      // A background refresh must not flash a spinner or replace the selection.
      setPreview(next)
      clearStaleExcerpt(path, dir)
    } catch {
      // Keep the current preview on transport errors; the server reports deletion as a result.
    }
  }

  async function requestDiff(path: string, showLoading: boolean) {
    const dir = directory()
    if (!dir || disposed || !diffAvailable() || viewMode() !== "diff") return
    const version = scope
    const job = fileJob
    const request = ++diffRequest
    if (showLoading) setDiff({ kind: "loading", path })

    let result: GitDiffOutput | undefined
    try {
      result = (await context.client.rpc(FilesRpc).gitDiff(
        { sessionID: props.panel.sessionID, path },
        { location: { directory: dir } },
      )) as GitDiffOutput
    } catch (error) {
      if (
        disposed ||
        version !== scope ||
        job !== fileJob ||
        request !== diffRequest ||
        selectedFile() !== path ||
        viewMode() !== "diff"
      ) {
        return
      }
      if (isMissingMethod(error)) {
        // Older servers have no gitDiff. Keep browsing in the normal file preview.
        if (diffAvailable()) {
          setDiffAvailable(false)
          setViewMode("file")
          setDiff({ kind: "idle" })
          context.ui.toast.show({
            title: "Diff view",
            message: "This server does not support diff view. Showing the file instead.",
            variant: "info",
            duration: TOAST_DURATION,
          })
        }
        return
      }
      const state = diff()
      const loading = state.kind === "loading" && state.path === path
      if (showLoading || loading) {
        // A background refresh may have superseded the initial load. Settle the
        // pending state so the normal file preview and its status can take over.
        setDiff({ kind: "error", path, message: "Diff unavailable." })
      }
      return
    }

    if (
      disposed ||
      version !== scope ||
      job !== fileJob ||
      request !== diffRequest ||
      selectedFile() !== path ||
      viewMode() !== "diff"
    ) {
      return
    }

    if (!result) {
      const state = diff()
      const loading = state.kind === "loading" && state.path === path
      if (showLoading || loading) {
        setDiff({ kind: "error", path, message: "Diff unavailable." })
      }
      return
    }

    const next = toDiffState(path, result)
    if (!sameDiffState(diff(), next)) setDiff(next)
    if (next.kind === "diff") clearDiffExcerpt(path)
  }

  async function pumpRefresh() {
    if (refreshBusy || disposed) return
    refreshBusy = true
    try {
      while (!disposed) {
        const version = scope
        const dir = directory()
        if (!dir) {
          pendingDirectories.clear()
          pendingGit = false
          pendingPreview = false
          break
        }
        const ready: string[] = []
        for (const path of pendingDirectories) if (!loading.has(path)) ready.push(path)
        const git = pendingGit
        const previewChanged = pendingPreview
        const selected = selectedFile()
        const diffChanged =
          (git || previewChanged) &&
          selected !== undefined &&
          viewMode() === "diff" &&
          diffAvailable()
        if (ready.length === 0 && !git && !previewChanged) break
        for (const path of ready) pendingDirectories.delete(path)
        if (git) pendingGit = false
        if (previewChanged) pendingPreview = false

        const jobs: Promise<unknown>[] = ready.map((path) => refreshDirectory(path, dir, version))
        if (git) jobs.push(refreshGit(version))
        if (previewChanged) jobs.push(refreshPreview(version))
        if (diffChanged && selected) jobs.push(requestDiff(selected, false))
        await Promise.all(jobs)
        if (version !== scope) break
      }
    } finally {
      refreshBusy = false
      if (!disposed && (pendingDirectories.size > 0 || pendingGit || pendingPreview)) {
        let blocked = false
        for (const path of pendingDirectories) if (loading.has(path)) blocked = true
        if (!blocked || pendingGit || pendingPreview) void pumpRefresh()
      }
    }
  }

  function subscribeInvalidations() {
    // A shared event stream ends every subscriber when it disconnects. RPC events.on
    // does not reconnect on its own, so reattach before re-registering the watch.
    offInvalidated?.()
    offInvalidated = undefined
    offInvalidated = rpc.events.on("invalidated", onInvalidated)
  }

  function onInvalidated(event: { readonly data: unknown; readonly location: { readonly directory: string } }) {
    if (disposed) return
    const dir = directory()
    const id = watchID
    if (!dir || !id) return
    const data = event.data as WatchInvalidation
    if (data.watchID !== id) return
    if (
      !event.location ||
      normalizeDirectoryPath(event.location.directory) !== normalizeDirectoryPath(dir)
    ) {
      return
    }

    const watched = new Set(["", ...watchedDirectories()])
    const directories = data.directories
      .map(normalizeDirectoryPath)
      .filter((path, index, all) => watched.has(path) && all.indexOf(path) === index)
    const previewChanged = data.preview && selectedFile() !== undefined
    if (directories.length > 0 || data.git || previewChanged) {
      queueRefresh(directories, data.git, previewChanged)
    }
  }

  function onServerConnected() {
    if (disposed) return
    subscribeInvalidations()
    watchUnsupported = false
    // The old lease may have expired while disconnected. Register first, then catch up
    // again so changes during the immediate fallback read are not missed.
    watchCatchUp = true
    queueWatchUpdate(true)
    const dir = directory()
    if (dir) queueRefresh(refreshDirectories(), true, selectedFile() !== undefined)
  }

  function manualRefresh() {
    if (disposed || !directory()) return
    // F5 also repairs an event stream that died without a reconnect notice.
    subscribeInvalidations()
    watchUnsupported = false
    if (!watchWatching) watchCatchUp = true
    queueWatchUpdate(true)
    // Keep the immediate snapshot, including on servers without watch support.
    queueRefresh(refreshDirectories(), true, selectedFile() !== undefined)
  }

  function loadDirectory(path: string, dir: string, version: number) {
    if (listings.has(path) || loading.has(path)) return
    loading.add(path)
    failed.delete(path)
    bumpTree()
    void context.client.file
      .list({ location: { directory: dir }, path: path || undefined })
      .then((result) => {
        if (version !== scope) return
        listings.set(path, sortEntries(result.data))
      })
      .catch(() => {
        if (version === scope) failed.add(path)
      })
      .finally(() => {
        if (version !== scope) return
        loading.delete(path)
        bumpTree()
        queueWatchUpdate(false)
        void pumpRefresh()
      })
  }

  function applyScope(sessionID: string, dir: string | undefined) {
    scope++
    fileJob++
    previewJob++
    previewInitial = undefined
    previewDeferred = false
    diffRequest++
    revealCursorAfterMount = false
    gitJob++
    resetWatch()
    listings.clear()
    loading.clear()
    failed.clear()
    setExpanded([""])
    setSelectedFile(undefined)
    setCursorPath(undefined)
    rowRefs.clear()
    setPreview({ kind: "empty" })
    setDiff({ kind: "idle" })
    props.setNotice(undefined)
    const saved = untrack(() => props.excerpt())
    if (saved && (saved.sessionID !== sessionID || (dir !== undefined && saved.directory !== dir))) {
      props.setExcerpt(undefined)
    }
    setGitStates(new Map())
    if (dir) {
      // Register the watch first so the initial listing and Git reads are followed by a
      // catch-up pass, closing the gap between startup reads and live registration.
      watchID = createWatchID()
      watchSessionID = sessionID
      watchDirectory = dir
      watchCatchUp = true
      queueWatchUpdate(true)
      loadDirectory("", dir, scope)
      void refreshGit(scope)
    }
  }

  createEffect(() => {
    const sessionID = props.panel.sessionID
    const dir = directory()
    const key = `${sessionID}\u0000${dir ?? ""}`
    if (key === lastKey) return
    lastKey = key
    applyScope(sessionID, dir)
  })

  function toggleDirectory(path: string) {
    const dir = directory()
    if (!dir) return
    if (expanded().includes(path)) {
      setExpanded(expanded().filter((value) => value !== path))
      queueWatchUpdate(false)
      return
    }
    setExpanded([...expanded(), path])
    queueWatchUpdate(false)
    if (!listings.has(path) && !loading.has(path)) loadDirectory(path, dir, scope)
  }

  async function openFile(path: string) {
    const dir = directory()
    if (!dir) return
    if (selectedFile() === path && preview().kind !== "error") return

    const job = ++fileJob
    const request = ++previewJob
    const initial: PreviewInitial = { path, version: scope, job, request }
    previewInitial = initial
    previewDeferred = false
    setSelectedFile(path)
    queueWatchUpdate(false)
    props.setExcerpt(undefined)
    props.setNotice(undefined)
    setPreview({ kind: "loading", path })
    if (viewMode() === "diff" && diffAvailable()) {
      void requestDiff(path, true)
    } else {
      diffRequest++
      setDiff({ kind: "idle" })
    }

    let result: PreviewOutput | undefined
    try {
      result = (await context.client.rpc(FilesRpc).preview(
        { sessionID: props.panel.sessionID, directory: dir, path },
        { location: { directory: dir } },
      )) as PreviewOutput
    } catch {
      // Report the transport failure as an unavailable initial result below.
    }

    if (previewInitial !== initial) return
    previewInitial = undefined
    if (initial.version !== scope || initial.job !== fileJob || initial.request !== previewJob) {
      previewDeferred = false
      return
    }

    setPreview(result ? toPreviewState(path, result) : { kind: "error", path, message: "Preview unavailable." })
    if (previewDeferred) {
      // The initial result lands first; the deferred invalidation then catches up in place.
      previewDeferred = false
      void refreshPreview(initial.version)
    }
  }

  function ensureCursorVisible() {
    const path = cursorPath()
    const tree = treeRef
    if (!path || !tree || tree.isDestroyed) return
    try {
      tree.afterLayout(() => {
        if (tree.isDestroyed || cursorPath() !== path) return
        const element = rowRefs.get(path)
        if (!element || element.isDestroyed) return
        let parent = element.parent
        while (parent && parent !== tree) parent = parent.parent
        if (parent !== tree) return
        try {
          tree.scrollChildIntoView(element, { align: "nearest" })
        } catch {
          // The row can be replaced while the tree rerenders; the next move retries.
        }
      })
    } catch {
      // The tree can close before its next layout.
    }
  }

  function cursorEntry() {
    const path = cursorPath()
    return path ? entries().find((row) => row.path === path) : undefined
  }

  function moveCursor(delta: number) {
    const visible = entries()
    if (visible.length === 0) return
    const index = visible.findIndex((row) => row.path === cursorPath())
    const next = Math.max(0, Math.min(visible.length - 1, (index < 0 ? 0 : index) + delta))
    setCursorPath(visible[next]!.path)
    ensureCursorVisible()
  }

  function expandOrDescend() {
    const row = cursorEntry()
    if (!row) {
      moveCursor(1)
      return
    }
    if (row.type !== "directory") return
    if (!expanded().includes(row.path)) {
      toggleDirectory(row.path)
      return
    }
    const visible = entries()
    const index = visible.findIndex((entry) => entry.path === row.path)
    const child = visible[index + 1]
    if (child && child.depth > row.depth) {
      setCursorPath(child.path)
      ensureCursorVisible()
    }
  }

  function closePreview() {
    fileJob++
    previewJob++
    previewInitial = undefined
    previewDeferred = false
    diffRequest++
    // The narrow preview replaces the tree, so the returning tree needs one reveal.
    revealCursorAfterMount = !wide()
    setSelectedFile(undefined)
    queueWatchUpdate(false)
    setPreview({ kind: "empty" })
    setDiff({ kind: "idle" })
    props.panel.focus()
  }

  function selectMode(mode: PreviewMode) {
    if (mode === viewMode() || (mode === "diff" && !diffAvailable())) return
    setViewMode(mode)
    context.renderer.clearSelection()
    if (mode === "file") {
      diffRequest++
      setDiff({ kind: "idle" })
      // Catch the file up on edits that arrived while only the diff was visible.
      if (selectedFile() !== undefined) void refreshPreview(scope)
      return
    }
    const path = selectedFile()
    if (!path) return
    clearDiffExcerpt(path)
    void requestDiff(path, true)
  }

  function toggleMode() {
    selectMode(viewMode() === "diff" ? "file" : "diff")
  }

  function collapseOrReturn() {
    if (!wide() && selectedFile() !== undefined) {
      closePreview()
      return
    }
    const row = cursorEntry()
    if (!row) return
    if (row.type === "directory" && expanded().includes(row.path)) {
      toggleDirectory(row.path)
      return
    }
    const parent = parentPath(row.path)
    if (!parent) return
    const parentRow = entries().find(
      (entry) => entry.type === "directory" && withoutTrailingSlash(entry.path) === parent,
    )
    if (!parentRow) return
    setCursorPath(parentRow.path)
    ensureCursorVisible()
  }

  function activateCursor() {
    const row = cursorEntry()
    if (!row) return
    if (row.type === "directory") toggleDirectory(row.path)
    else void openFile(row.path)
  }

  function saveSelection() {
    if (diffScreen() !== "file") return
    const element = previewRef
    if (!element || element.isDestroyed || !element.hasSelection()) return
    const text = element.getSelectedText()
    if (!text) return
    props.setNotice(undefined)
    if (!text.trim()) {
      props.setExcerpt(undefined)
      return
    }
    const path = selectedFile()
    const dir = directory()
    if (!path || !dir) return
    if (encoder.encode(text).byteLength > MAX_EXCERPT_BYTES) {
      props.setExcerpt(undefined)
      context.ui.toast.show({
        title: "Selection too large",
        message: `Select less text to explain (max ${MAX_EXCERPT_BYTES / 1024} KB).`,
        variant: "warning",
        duration: TOAST_DURATION,
      })
      return
    }
    props.setExcerpt({ sessionID: props.panel.sessionID, directory: dir, path, text })
  }

  const onSelection = () => saveSelection()
  context.renderer.on("selection", onSelection)
  // OpenCode intercepts Escape to clear highlights before its keymap dispatches it.
  context.renderer.keyInput.prependListener("keypress", onEscape)
  context.renderer.keyInput.prependListener("keypress", onNavigate)
  subscribeInvalidations()
  const offConnected = context.data.on("server.connected", onServerConnected)
  onCleanup(() => {
    disposed = true
    scope++
    context.renderer.off("selection", onSelection)
    context.renderer.keyInput.off("keypress", onEscape)
    context.renderer.keyInput.off("keypress", onNavigate)
    offInvalidated?.()
    offInvalidated = undefined
    offConnected()
    fileJob++
    previewJob++
    previewInitial = undefined
    previewDeferred = false
    diffRequest++
    revealCursorAfterMount = false
    gitJob++
    resetWatch()
    previewRef = undefined
    treeRef = undefined
    rowRefs.clear()
  })

  function rowDown(row: EntryRow, event: TuiMouseEvent) {
    if (event.button !== 0) return
    props.panel.focus()
    setCursorPath(row.path)
    setRowPress({ path: row.path, x: event.x, y: event.y })
  }

  function rowUp(row: EntryRow, event: TuiMouseEvent) {
    const press = rowPress()
    if (event.button !== 0 || press?.path !== row.path) return
    setRowPress(undefined)
    if (Math.abs(event.x - press.x) > 1 || Math.abs(event.y - press.y) > 1) return
    setCursorPath(row.path)
    if (row.type === "directory") toggleDirectory(row.path)
    else void openFile(row.path)
  }

  function buttonDown(kind: PanelButton, event: TuiMouseEvent) {
    if (event.button !== 0) return
    if (kind === "file" || kind === "diff") props.panel.focus()
    setButtonPress({ kind, x: event.x, y: event.y })
  }

  function buttonUp(kind: PanelButton, event: TuiMouseEvent) {
    const press = buttonPress()
    if (event.button !== 0 || press?.kind !== kind) return
    setButtonPress(undefined)
    if (Math.abs(event.x - press.x) > 1 || Math.abs(event.y - press.y) > 1) return
    if (kind === "back") {
      closePreview()
      return
    }
    if (kind === "chat") {
      closePanel()
      return
    }
    selectMode(kind)
  }

  function onEscape(key: KeyEvent) {
    if (key.name !== "escape" || key.ctrl || key.shift || key.meta || key.option || key.super || key.hyper) return
    if (!props.panel.focused || context.keymap.mode.current() !== "base") return
    key.preventDefault()
    key.stopPropagation()
    context.renderer.clearSelection()
    closePanel()
  }

  function onNavigate(key: KeyEvent) {
    if (key.eventType === "release") return
    if (key.ctrl || key.shift || key.meta || key.option || key.super || key.hyper) return
    if (!props.panel.focused || context.keymap.mode.current() !== "base") return
    if (!directory()) return

    if (key.name === "f5") {
      key.preventDefault()
      key.stopPropagation()
      manualRefresh()
      return
    }

    if (key.name === "d") {
      if (selectedFile() === undefined || !diffAvailable()) return
      key.preventDefault()
      key.stopPropagation()
      toggleMode()
      return
    }

    // In a narrow panel the preview replaces the tree; Left returns to the tree.
    if (!wide() && selectedFile() !== undefined) {
      if (key.name !== "left") return
      key.preventDefault()
      key.stopPropagation()
      closePreview()
      return
    }

    switch (key.name) {
      case "up":
        moveCursor(-1)
        break
      case "down":
        moveCursor(1)
        break
      case "left":
        collapseOrReturn()
        break
      case "right":
        expandOrDescend()
        break
      case "return":
      case "enter":
      case "space":
        activateCursor()
        break
      default:
        return
    }
    key.preventDefault()
    key.stopPropagation()
  }

  function closePanel() {
    const hasSelection = props.excerpt() !== undefined
    props.panel.close()
    if (hasSelection) {
      context.ui.toast.show({
        title: "Selection saved",
        message: "Type /explain in the composer to send it.",
        variant: "info",
        duration: TOAST_DURATION,
      })
    }
  }

  const tree = () => (
    <box
      width={treeColumns()}
      flexGrow={wide() ? 0 : 1}
      flexShrink={0}
      height="100%"
      minWidth={0}
      flexDirection="column"
      backgroundColor={theme.background.raised.base}
    >
      <Show
        when={directory()}
        fallback={
          <box padding={1}>
            <text selectable={false} fg={theme.text.faint} wrapMode="word">
              This session has no working directory.
            </text>
          </box>
        }
      >
        <scrollbox
          ref={(element) => {
            treeRef = element
          }}
          flexGrow={1}
          minHeight={0}
          scrollY
          backgroundColor={theme.background.raised.base}
          contentOptions={{ width: "100%" }}
          scrollbarOptions={{
            trackOptions: {
              foregroundColor: theme.scrollbar.base,
              backgroundColor: theme.background.raised.base,
            },
          }}
        >
          <For each={rows()}>
            {(row) =>
              row.kind === "status" ? (
                <box
                  height={1}
                  flexShrink={0}
                  width={treeColumns()}
                  paddingLeft={1 + row.depth * 2}
                  paddingRight={1}
                >
                  <text
                    selectable={false}
                    width={Math.max(1, treeColumns() - (1 + row.depth * 2) - 1)}
                    height={1}
                    wrapMode="none"
                    truncate
                    fg={row.status === "error" ? theme.text.feedback.error.muted : theme.text.faint}
                  >
                    {row.status === "loading"
                      ? "Loading…"
                      : row.status === "error"
                        ? "Could not list folder."
                        : "Empty folder."}
                  </text>
                </box>
              ) : (
                <box
                  ref={(element) => {
                    if (!element) return
                    rowRefs.set(row.path, element)
                    if (revealCursorAfterMount && row.path === cursorPath()) {
                      revealCursorAfterMount = false
                      ensureCursorVisible()
                    }
                  }}
                  height={1}
                  flexShrink={0}
                  width={treeColumns()}
                  flexDirection="row"
                  paddingRight={1}
                  backgroundColor={
                    cursorPath() === row.path
                      ? theme.background.raised.max
                      : selectedFile() === row.path
                        ? theme.background.raised.high
                        : undefined
                  }
                  onMouseDown={(event) => rowDown(row, event)}
                  onMouseUp={(event) => rowUp(row, event)}
                >
                  <text
                    selectable={false}
                    width={1}
                    flexShrink={0}
                    height={1}
                    fg={cursorPath() === row.path ? theme.text.action.primary.base : theme.text.faint}
                  >
                    {cursorPath() === row.path ? "▌" : " "}
                  </text>
                  <text
                    selectable={false}
                    width={Math.max(1, treeColumns() - 2)}
                    height={1}
                    wrapMode="none"
                    truncate
                    fg={entryFg(row)}
                    attributes={
                      row.type === "directory" || selectedFile() === row.path || cursorPath() === row.path
                        ? TextAttributes.BOLD
                        : 0
                    }
                  >
                    {`${" ".repeat(row.depth * 2)}${entryBadge(row)} ${baseName(row.path)}`}
                  </text>
                </box>
              )
            }
          </For>
        </scrollbox>
      </Show>
    </box>
  )

  const previewPane = () => (
    <box
      flexGrow={1}
      flexBasis={0}
      minWidth={0}
      height="100%"
      flexDirection="column"
      backgroundColor={theme.background.base}
    >
      <Show
        when={preview().kind !== "empty"}
        fallback={
          <box flexGrow={1} flexDirection="column" alignItems="center" justifyContent="center" padding={2} gap={1}>
            <text
              selectable={false}
              width="100%"
              fg={theme.text.base}
              attributes={TextAttributes.BOLD}
              textAlign="center"
            >
              Select a file to preview
            </text>
            <text selectable={false} width="100%" fg={theme.text.faint} wrapMode="word" textAlign="center">
              Drag to highlight a passage, then run /explain from the composer.
            </text>
          </box>
        }
      >
        <box height={1} flexShrink={0} flexDirection="row" alignItems="center" paddingX={1}>
          <Show when={!wide()}>
            <box
              height={1}
              flexShrink={0}
              paddingX={1}
              backgroundColor={theme.background.raised.high}
              onMouseDown={(event) => buttonDown("back", event)}
              onMouseUp={(event) => buttonUp("back", event)}
            >
              <text selectable={false} fg={theme.text.base}>
                ‹ Files
              </text>
            </box>
          </Show>
          <text
            selectable={false}
            flexGrow={1}
            flexBasis={0}
            minWidth={0}
            height={1}
            wrapMode="none"
            truncate
            fg={theme.text.base}
            marginLeft={wide() ? 0 : 1}
          >
            {previewPath()}
          </text>
          <Show when={diffAvailable()}>
            <box
              height={1}
              flexShrink={0}
              flexDirection="row"
              marginLeft={1}
              backgroundColor={theme.background.raised.high}
            >
              <box
                height={1}
                paddingX={1}
                backgroundColor={viewMode() === "file" ? theme.background.raised.max : undefined}
                onMouseDown={(event) => buttonDown("file", event)}
                onMouseUp={(event) => buttonUp("file", event)}
              >
                <text
                  selectable={false}
                  fg={viewMode() === "file" ? theme.text.action.primary.base : theme.text.muted}
                  attributes={viewMode() === "file" ? TextAttributes.BOLD : 0}
                >
                  File
                </text>
              </box>
              <box
                height={1}
                paddingX={1}
                backgroundColor={viewMode() === "diff" ? theme.background.raised.max : undefined}
                onMouseDown={(event) => buttonDown("diff", event)}
                onMouseUp={(event) => buttonUp("diff", event)}
              >
                <text
                  selectable={false}
                  fg={viewMode() === "diff" ? theme.text.action.primary.base : theme.text.muted}
                  attributes={viewMode() === "diff" ? TextAttributes.BOLD : 0}
                >
                  Diff
                </text>
              </box>
            </box>
          </Show>
          <Show when={props.panel.width >= READ_ONLY_MIN_WIDTH}>
            <text selectable={false} flexShrink={0} fg={theme.text.faint} marginLeft={1}>
              READ-ONLY
            </text>
          </Show>
        </box>

        <Show when={selectedFile()} keyed>
          {(_path) => (
            <scrollbox
              flexGrow={1}
              minHeight={0}
              scrollY
              backgroundColor={theme.background.base}
              contentOptions={{ width: "100%" }}
              scrollbarOptions={{
                trackOptions: {
                  foregroundColor: theme.scrollbar.base,
                  backgroundColor: theme.background.base,
                },
              }}
            >
              <box width="100%" padding={1}>
                <Switch>
                  <Match when={diffScreen() === "diff"}>
                    <diff
                      diff={diffPatch() ?? ""}
                      view="unified"
                      width="100%"
                      filetype={pathToFiletype(previewPath())}
                      syntaxStyle={syntaxStyle()}
                      wrapMode="char"
                      showLineNumbers
                      addedBg={diffAddedBg}
                      removedBg={diffRemovedBg}
                      addedLineNumberBg={diffAddedBg}
                      removedLineNumberBg={diffRemovedBg}
                      addedSignColor={theme.text.feedback.success.base}
                      removedSignColor={theme.text.feedback.error.base}
                      lineNumberFg={theme.text.muted}
                      lineNumberBg={theme.background.base}
                      selectionBg={theme.background.selection}
                      selectionFg={theme.text.selection}
                    />
                  </Match>
                  <Match when={true}>
                    <Show
                      when={preview().kind === "text"}
                      fallback={
                        <box width="100%" flexDirection="column">
                          <Show when={preview().kind === "loading"}>
                            <text selectable={false} fg={theme.text.muted}>
                              Loading…
                            </text>
                          </Show>
                          <Show when={preview().kind === "error"}>
                            <text selectable={false} fg={theme.text.feedback.error.base} wrapMode="word">
                              {previewMessage()}
                            </text>
                          </Show>
                        </box>
                      }
                    >
                      <Show
                        when={previewText().length > 0}
                        fallback={
                          <text selectable={false} fg={theme.text.faint}>
                            Empty file.
                          </text>
                        }
                      >
                        <line_number
                          width="100%"
                          fg={theme.text.muted}
                          bg={theme.background.base}
                        >
                          <code
                            ref={(element) => {
                              previewRef = element
                            }}
                            flexGrow={1}
                            flexBasis={0}
                            minWidth={0}
                            content={previewText()}
                            filetype={pathToFiletype(previewPath())}
                            syntaxStyle={syntaxStyle()}
                            conceal={false}
                            selectable
                            fg={theme.text.base}
                            wrapMode="char"
                            selectionBg={theme.background.selection}
                            selectionFg={theme.text.selection}
                          />
                        </line_number>
                      </Show>
                    </Show>
                  </Match>
                </Switch>
              </box>
            </scrollbox>
          )}
        </Show>
      </Show>
    </box>
  )

  return (
    <box width="100%" height="100%" flexDirection="column" overflow="hidden" backgroundColor={theme.background.base}>
      <box
        height={2}
        flexShrink={0}
        flexDirection="row"
        alignItems="center"
        paddingX={1}
        backgroundColor={theme.background.raised.base}
      >
        <text selectable={false} flexShrink={0} fg={theme.text.base} attributes={TextAttributes.BOLD}>
          FILES
        </text>
        <box
          width={6}
          height={1}
          flexShrink={0}
          paddingX={1}
          marginLeft={1}
          backgroundColor={theme.background.raised.high}
          onMouseDown={(event) => buttonDown("chat", event)}
          onMouseUp={(event) => buttonUp("chat", event)}
        >
          <text selectable={false} fg={theme.text.base}>
            Chat
          </text>
        </box>
        <text
          selectable={false}
          flexGrow={1}
          flexBasis={0}
          minWidth={0}
          height={1}
          wrapMode="none"
          truncate
          fg={theme.text.faint}
          marginLeft={2}
        >
          {displayRoot()}
        </text>
      </box>

      <box height={1} flexShrink={0} backgroundColor={theme.border.base} />

      <box flexGrow={1} minHeight={0} flexDirection="row">
        <Show when={wide() || selectedFile() === undefined}>{tree()}</Show>
        <Show when={wide()}>
          <box width={1} flexShrink={0} backgroundColor={theme.border.base} />
        </Show>
        <Show when={wide() || selectedFile() !== undefined}>{previewPane()}</Show>
      </box>

      <box
        height={1}
        flexShrink={0}
        flexDirection="row"
        alignItems="center"
        paddingX={1}
        backgroundColor={theme.background.raised.base}
      >
        <text
          selectable={false}
          flexGrow={1}
          flexBasis={0}
          minWidth={0}
          height={1}
          wrapMode="none"
          truncate
          fg={
            props.notice()
              ? theme.text.feedback.warning.muted
              : props.excerpt()
                ? theme.text.feedback.success.muted
                : theme.text.faint
          }
        >
          {hint()}
        </text>
        <Show when={props.excerpt()}>
          <text selectable={false} flexShrink={0} fg={theme.text.action.primary.base}>
            /explain
          </text>
        </Show>
        <Show when={directory() && !props.excerpt() && props.panel.width >= REFRESH_HINT_MIN_WIDTH}>
          <text selectable={false} flexShrink={0} fg={theme.text.faint} marginLeft={1}>
            F5 refresh
          </text>
        </Show>
      </box>
    </box>
  )
}

export default Plugin.define({
  id: "local.jay-file-browser",
  setup(context) {
    const [excerpt, setExcerpt] = createSignal<Excerpt | undefined>()
    const [notice, setNotice] = createSignal<string | undefined>()
    let sending = false

    const disposePanel = context.ui.slot({
      append: "session.panel",
      render: (panel) => (
        <Show when={panel.name === PANEL_NAME}>
          <FilesPanel
            panel={panel}
            excerpt={excerpt}
            setExcerpt={setExcerpt}
            notice={notice}
            setNotice={setNotice}
          />
        </Show>
      ),
    })

    context.keymap.layer(() => ({
      mode: "global",
      // Ctrl+B is also the composer's move-left and the running-session background shortcut.
      // This layer outranks the focused editor so the shortcut opens Files from the prompt.
      priority: 1,
      commands: [
        {
          id: "local.jay-file-browser.open",
          title: "Browse session files",
          description: "Preview files in this session's working directory.",
          group: "Session",
          palette: true,
          slash: { name: "files" },
          bind: "ctrl+b",
          run: (_input, event) => {
            // Let dialogs and the shell composer keep Ctrl+B; only open Files from normal prompt focus.
            if (context.keymap.mode.current() !== "base") return false
            if (context.renderer.currentFocusedEditor?.traits.status === "SHELL") return false
            // Slash and palette dispatch a synthetic "command" event. Only Ctrl+B should
            // fall through to the native background action while a session is running.
            const ctrlB = event?.name === "b" && event.ctrl
            const route = context.ui.router.current()
            if (ctrlB && route.type === "session" && context.data.session.status(route.sessionID) === "running") return false
            if (context.ui.panel.current()?.name === PANEL_NAME) return
            if (!context.ui.panel.open(PANEL_NAME)) {
              context.ui.toast.show({
                title: "Files",
                message: "Open a session first.",
                variant: "warning",
                duration: TOAST_DURATION,
              })
            }
          },
        },
        {
          id: "local.jay-file-browser.explain",
          title: "Explain selected preview text",
          description: "Explain the highlighted excerpt without tools or chat history.",
          group: "Session",
          palette: true,
          slash: { name: "explain" },
          run: async () => {
            if (sending) return
            const current = excerpt()
            if (!current) {
              const message = "Highlight text in the file preview first."
              setNotice(message)
              context.ui.toast.show({
                title: "Explain",
                message,
                variant: "warning",
                duration: TOAST_DURATION,
              })
              return
            }

            const route = context.ui.router.current()
            if (route.type !== "session") {
              context.ui.toast.show({
                title: "Explain",
                message: "Open a session to explain a selection.",
                variant: "warning",
                duration: TOAST_DURATION,
              })
              return
            }
            if (route.sessionID !== current.sessionID) {
              setExcerpt(undefined)
              context.ui.toast.show({
                title: "Explain",
                message: "That selection belongs to another session. Highlight it again.",
                variant: "warning",
                duration: TOAST_DURATION,
              })
              return
            }

            const session = context.data.session.get(route.sessionID)
            if (!session) {
              setExcerpt(undefined)
              context.ui.toast.show({
                title: "Explain",
                message: "This session is no longer available. Highlight the text again.",
                variant: "warning",
                duration: TOAST_DURATION,
              })
              return
            }
            if (session.location.directory !== current.directory) {
              setExcerpt(undefined)
              context.ui.toast.show({
                title: "Explain",
                message: "The session's working directory changed. Highlight the text again.",
                variant: "warning",
                duration: TOAST_DURATION,
              })
              return
            }

            const model = context.ui.model.current()
            if (!model) {
              context.ui.toast.show({
                title: "Explain",
                message: "Select a model first.",
                variant: "warning",
                duration: TOAST_DURATION,
              })
              return
            }

            const isCurrent = () => {
              const active = context.ui.router.current()
              return excerpt() === current &&
                active.type === "session" &&
                active.sessionID === current.sessionID &&
                context.data.session.get(current.sessionID)?.location.directory === current.directory
            }

            sending = true
            try {
              const confirmed = await context.ui.dialog.confirm({
                title: "Explain selection",
                message: `Send the highlighted text and relative path ${JSON.stringify(current.path)} to ${model.providerID}/${model.modelID}? No chat history or tools.`,
                label: { confirm: "Explain" },
              })
              if (!confirmed || !isCurrent()) return

              const result = (await context.client.rpc(FilesRpc).explain(
                {
                  sessionID: current.sessionID,
                  path: current.path,
                  text: current.text,
                  model: { providerID: model.providerID, id: model.modelID, variant: model.variant },
                },
                { location: { directory: current.directory } },
              )) as { text: string }
              if (!isCurrent()) return

              setExcerpt(undefined)
              setNotice(undefined)
              context.renderer.clearSelection()
              await context.ui.dialog.alert({
                title: "Explanation",
                message: result.text.trim() || "The model did not return an explanation.",
              })
            } catch {
              context.ui.toast.show({
                title: "Explain",
                message: "Could not explain the selected text.",
                variant: "error",
                duration: TOAST_DURATION,
              })
            } finally {
              sending = false
            }
          },
        },
      ],
    }))

    return disposePanel
  },
})
