# Jay File Browser

A read-only file browser for the OpenCode terminal UI. Press **Ctrl+B** in the idle composer or run `/files` to browse the active session's working directory, then use `/explain` to get an explanation of just the text you highlight.

## Installation

Tested with OpenCode v2.5.1. Previews and live updates require a Linux OpenCode server with `/proc/self/fd` available. Use a terminal with mouse support to click through the tree or highlight text for `/explain`.

### Install from GitHub (recommended)

Run this on the machine running the OpenCode server:

```sh
opencode plugin add 'github:DuckBoss/jay-file-browser#main'
```

This adds the plugin to your global OpenCode configuration and tracks the repository's `main` branch. Both the server and terminal parts load from this entry; no `cli.json` entry is needed.

### Install from a local checkout

For local development, clone this repository on the machine running the OpenCode server. Add the checkout's absolute path to `plugins` in `~/.config/opencode/opencode.jsonc` (or `$XDG_CONFIG_HOME/opencode/opencode.jsonc` if set). If you already have an `opencode.json` or `opencode.jsonc`, add the entry there and keep your other settings.

```jsonc
{
  "plugins": ["/absolute/path/to/jay-file-browser"]
}
```

Use only one installation method. If you switch methods, remove the old entry. If you have a copy in `~/.config/opencode/plugins/jay-file-browser`, move it out of `plugins/` so OpenCode doesn't keep loading it.

## Use

1. Press **Ctrl+B** in the idle composer or run `/files`. During an active run, **Ctrl+B** keeps OpenCode's shortcut for backgrounding blocking tools. Click a folder or file, or use the keys below. Inline changes are enabled by default. Click **File** or **Diff** in the preview header, or press **d** to hide or show the changes.
2. File view shows line numbers and uses the active theme's syntax highlighting where a grammar is available. Drag over the text you want explained; the line-number gutter isn't part of the selection. Click **Chat** or press **Esc** with the Files panel focused to return to the composer.
3. Run `/explain`. Check the destination model and relative file path, then confirm. The reply appears in a dialog, not in your chat transcript.

| Key | Action in Files |
| --- | --- |
| **↑ / ↓** | Move through visible folders and files |
| **→** | Expand a folder or move to its first child |
| **←** | Collapse a folder or move to its parent; return from the preview in a narrow panel |
| **Enter / Space** | Toggle a folder or preview a file |
| **d** | Toggle between Diff and File view for the open preview |
| **F5** | Refresh the open tree, Git status, and current preview |
| **Esc** | Close Files and return to chat |

File previews are limited to regular UTF-8 text files up to 128 KiB. Symlinks that resolve outside the session's working directory are not previewed.

Previewing does not call a model. `/explain` needs a selected model and sends the highlighted text (up to 32 KiB) and its relative path to that model's provider only after you confirm. It does not send the rest of the file or chat history, and it does not enable tools. Avoid sending sensitive text to a provider you don't trust.

### Live updates

While Files is open, the Linux server watches the session directory, up to 64 expanded folders, the preview's parent folder, and Git metadata. Edits by agents or other tools in that checkout update the browser without periodic file or Git scans. Expanding a folder catches up with changes made while it was collapsed.

Press **F5** with Files focused to refresh manually if the filesystem misses notifications or doesn't support watching. The tree shows files from the session's checkout, not other worktrees.

### Git status and diffs

When Git is available on the server, Files updates status badges as it detects changes in the session checkout. Changed filenames use theme colors and a badge:

| Badge | Meaning |
| --- | --- |
| `S` | Staged changes only |
| `W` | Unstaged working-tree changes only |
| `SW` | Both staged and unstaged changes |
| `?` | Untracked file |
| `!` | Unresolved merge conflict |

Clean files and files outside a Git checkout retain their normal appearance. Deleted files have no row in the working-directory tree.

Diff view shows the full numbered file. Added lines are marked with `+`, and removed lines appear with `-` where they used to be. It compares the current file with the last commit, so staged and unstaged changes appear together; the tree badges still distinguish them. Untracked text files appear as additions. The preview updates as the file or Git changes. Clean, ignored, and non-Git files still show the normal file preview. If the inline diff is unavailable, you can still read the file when it's previewable.

## Tests

On Linux with Git and Bun, run `bun install` and `bun test`. The tests use temporary directories to check atomic saves, Git index and ref updates, watch cleanup, and complete per-file diff context.
