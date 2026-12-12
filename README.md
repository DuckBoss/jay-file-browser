# Jay File Browser

A read-only file browser for the OpenCode terminal UI. Press **Ctrl+B** in the idle composer or run `/files` to browse the active session's working directory, then use `/explain` to get an explanation of just the text you highlight.

## Install from a checkout

Tested with OpenCode v2.5.1. Previews require a Linux OpenCode server with `/proc/self/fd` available. Use a terminal with mouse support to click through the tree or highlight text for `/explain`.

Clone this repository on the machine running the OpenCode server. Add the checkout's absolute path to `plugins` in `~/.config/opencode/opencode.jsonc` (or `$XDG_CONFIG_HOME/opencode/opencode.jsonc` if set). If you already have an `opencode.json` or `opencode.jsonc`, add the entry there and keep your other settings.

```jsonc
{
  "plugins": ["/absolute/path/to/jay-file-browser"]
}
```

This entry loads both the server and terminal parts. No `cli.json` entry is needed. If switching from a copy in `~/.config/opencode/plugins/jay-file-browser`, move that copy out of `plugins/` so OpenCode doesn't keep loading it.

## Use

1. Press **Ctrl+B** in the idle composer or run `/files`. During an active run, **Ctrl+B** keeps OpenCode's shortcut for backgrounding blocking tools. Click a folder or file, or use the keys below. Supported file types are syntax-highlighted using the active theme; files without an available grammar are shown as plain text.
2. Drag over the text you want explained. Click **Chat** or press **Esc** with the Files panel focused to return to the composer.
3. Run `/explain`. Check the destination model and relative file path, then confirm. The reply appears in a dialog, not in your chat transcript.

| Key | Action in Files |
| --- | --- |
| **↑ / ↓** | Move through visible folders and files |
| **→** | Expand a folder or move to its first child |
| **←** | Collapse a folder or move to its parent; return from the preview in a narrow panel |
| **Enter / Space** | Toggle a folder or preview a file |
| **Esc** | Close Files and return to chat |

Previews are limited to regular UTF-8 text files up to 128 KiB. Symlinks that resolve outside the session's working directory are not previewed.

Previewing does not call a model. `/explain` needs a selected model and sends the highlighted text (up to 32 KiB) and its relative path to that model's provider only after you confirm. It does not send the rest of the file or chat history, and it does not enable tools. Avoid sending sensitive text to a provider you don't trust.

### Git status in the tree

When Git is available on the server, `/files` takes a status snapshot for the session directory. Changed filenames use theme colors and a badge:

| Badge | Meaning |
| --- | --- |
| `S` | Staged changes only |
| `W` | Unstaged working-tree changes only |
| `SW` | Both staged and unstaged changes |
| `?` | Untracked file |
| `!` | Unresolved merge conflict |

Reopen `/files` after staging or editing to refresh the colors. Clean files and files outside a Git checkout retain their normal appearance. Deleted files have no row in the working-directory tree.
