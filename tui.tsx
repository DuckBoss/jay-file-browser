import type { FileSystemEntry } from "@opencode/client"
import { Plugin, usePlugin } from "@opencode/plugin/tui"
import type { PanelInput } from "@opencode/plugin/tui/context"
import { pathToFiletype, SyntaxStyle, TextAttributes, type BoxRenderable, type CodeRenderable, type KeyEvent, type MouseEvent as TuiMouseEvent, type ScrollBoxRenderable } from "@opentui/core"
import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount, untrack } from "solid-js"
import { FilesRpc, MAX_EXCERPT_BYTES, type GitFileState, type GitStatusOutput, type PreviewOutput } from "./rpc.js"

const PANEL_NAME = "local.jay-file-browser"
const TOAST_DURATION = 3000
const TREE_WIDTH = 30
const WIDE_MIN_WIDTH = 72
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

type EntryRow = { readonly kind: "entry"; readonly path: string; readonly type: FileSystemEntry["type"]; readonly depth: number; readonly state?: GitFileState }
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
  return [...entries].sort((left, right) => {
    if (left.type !== right.type) return left.type === "directory" ? -1 : 1
    return left.path.localeCompare(right.path, undefined, { numeric: true, sensitivity: "base" })
  })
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

  const [expanded, setExpanded] = createSignal<string[]>([""])
  const [treeVersion, setTreeVersion] = createSignal(0)
  const [selectedFile, setSelectedFile] = createSignal<string>()
  const [preview, setPreview] = createSignal<PreviewState>({ kind: "empty" })
  const [gitStates, setGitStates] = createSignal<ReadonlyMap<string, GitFileState>>(new Map())
  const decorations = {
    staged: { badge: "S", fg: theme.text.feedback.success.base },
    unstaged: { badge: "W", fg: theme.text.feedback.warning.base },
    mixed: { badge: "SW", fg: theme.syntax.keyword },
    untracked: { badge: "?", fg: theme.text.feedback.info.base },
    conflict: { badge: "!", fg: theme.text.feedback.error.base },
  } as const
  const [rowPress, setRowPress] = createSignal<{ path: string; x: number; y: number }>()
  const [buttonPress, setButtonPress] = createSignal<{ kind: "chat" | "back"; x: number; y: number }>()
  const [cursorPath, setCursorPath] = createSignal<string>()

  const listings = new Map<string, FileSystemEntry[]>()
  const loading = new Set<string>()
  const failed = new Set<string>()
  const rowRefs = new Map<string, BoxRenderable>()

  let previewRef: CodeRenderable | undefined
  let treeRef: ScrollBoxRenderable | undefined
  let scope = 0
  let fileJob = 0
  let lastKey: string | undefined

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

  const rows = createMemo<TreeRow[]>(() => {
    treeVersion()
    if (!directory()) return []

    const open = new Set(expanded())
    const states = gitStates()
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
        output.push({ kind: "entry", path: entry.path, type: entry.type, depth, state: states.get(entry.path) })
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

  createEffect(() => {
    cursorPath()
    rows()
    ensureCursorVisible()
  })

  const previewPath = () => {
    const state = preview()
    return state.kind === "empty" ? "" : state.path
  }

  const previewText = () => {
    const state = preview()
    return state.kind === "text" ? state.text : ""
  }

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
    const state = preview()
    if (state.kind === "text") return "Drag to highlight, then explain from the composer"
    if (state.kind === "loading") return `Loading ${baseName(state.path)}…`
    if (state.kind === "error") return "Preview unavailable"
    return "Click a file, or use ↑/↓ and Enter"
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
      })
  }

  function applyScope(sessionID: string, dir: string | undefined) {
    scope++
    fileJob++
    listings.clear()
    loading.clear()
    failed.clear()
    setExpanded([""])
    setSelectedFile(undefined)
    setCursorPath(undefined)
    rowRefs.clear()
    setPreview({ kind: "empty" })
    props.setNotice(undefined)
    const saved = untrack(() => props.excerpt())
    if (saved && (saved.sessionID !== sessionID || (dir !== undefined && saved.directory !== dir))) {
      props.setExcerpt(undefined)
    }
    setGitStates(new Map())
    if (dir) {
      loadDirectory("", dir, scope)
      const version = scope
      void context.client.rpc(FilesRpc).gitStatus({ sessionID }, { location: { directory: dir } }).then((result) => {
        if (scope !== version) return
        const { files } = result as GitStatusOutput
        setGitStates(new Map(files.map(({ path, state }) => [path, state])))
      }).catch(() => {}) // Optional decoration must not prevent browsing.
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
      return
    }
    setExpanded([...expanded(), path])
    if (!listings.has(path) && !loading.has(path)) loadDirectory(path, dir, scope)
  }

  async function openFile(path: string) {
    const dir = directory()
    if (!dir) return
    if (selectedFile() === path && preview().kind !== "error") return

    const version = scope
    const job = ++fileJob
    setSelectedFile(path)
    props.setExcerpt(undefined)
    props.setNotice(undefined)
    setPreview({ kind: "loading", path })

    try {
      const result = (await context.client.rpc(FilesRpc).preview(
        { sessionID: props.panel.sessionID, directory: dir, path },
        { location: { directory: dir } },
      )) as PreviewOutput
      if (job !== fileJob || version !== scope) return
      if (result.kind === "error") {
        setPreview({ kind: "error", path, message: result.message })
        return
      }
      setPreview({ kind: "text", path, text: result.kind === "text" ? result.text : "" })
    } catch {
      if (job !== fileJob || version !== scope) return
      setPreview({ kind: "error", path, message: "Preview unavailable." })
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
    setSelectedFile(undefined)
    setPreview({ kind: "empty" })
    props.panel.focus()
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
  onCleanup(() => {
    scope++
    context.renderer.off("selection", onSelection)
    context.renderer.keyInput.off("keypress", onEscape)
    context.renderer.keyInput.off("keypress", onNavigate)
    fileJob++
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

  function buttonDown(kind: "chat" | "back", event: TuiMouseEvent) {
    if (event.button !== 0) return
    setButtonPress({ kind, x: event.x, y: event.y })
  }

  function buttonUp(kind: "chat" | "back", event: TuiMouseEvent) {
    const press = buttonPress()
    if (event.button !== 0 || press?.kind !== kind) return
    setButtonPress(undefined)
    if (Math.abs(event.x - press.x) > 1 || Math.abs(event.y - press.y) > 1) return
    if (kind === "back") {
      closePreview()
      return
    }
    closePanel()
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
                    if (row.path === cursorPath()) ensureCursorVisible()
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
                    fg={
                      row.type === "directory"
                        ? theme.text.action.primary.base
                        : row.state
                          ? decorations[row.state].fg
                          : selectedFile() === row.path || cursorPath() === row.path
                            ? theme.text.base
                            : theme.text.muted
                    }
                    attributes={
                      row.type === "directory" || selectedFile() === row.path || cursorPath() === row.path
                        ? TextAttributes.BOLD
                        : 0
                    }
                  >
                    {`${" ".repeat(row.depth * 2)}${
                      row.type === "directory"
                        ? (expanded().includes(row.path) ? "▾" : "▸")
                        : row.state ? decorations[row.state].badge : "·"
                    } ${baseName(row.path)}`}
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
          <text selectable={false} flexShrink={0} fg={theme.text.faint}>
            READ-ONLY
          </text>
        </box>

        <Show
          when={preview().kind === "text"}
          fallback={
            <box flexGrow={1} padding={1}>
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
              <box flexGrow={1} padding={1}>
                <text selectable={false} fg={theme.text.faint}>
                  Empty file.
                </text>
              </box>
            }
          >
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
                <code
                  ref={(element) => {
                    previewRef = element
                  }}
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
              </box>
            </scrollbox>
          </Show>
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
