# Jay File Browser

A read-only file browser for the OpenCode terminal UI. Use `/files` to browse the active session's working directory, then `/explain` to get an explanation of just the text you highlight.

## Install from a checkout

Tested with OpenCode v2.5.1. Previews require a Linux OpenCode server with `/proc/self/fd` available. Use a terminal with mouse support to browse and highlight text.

Clone this repository on the machine running the OpenCode server. Add the checkout's absolute path to `plugins` in `~/.config/opencode/opencode.jsonc` (or `$XDG_CONFIG_HOME/opencode/opencode.jsonc` if set). If you already have an `opencode.json` or `opencode.jsonc`, add the entry there and keep your other settings.

```jsonc
{
  "plugins": ["/absolute/path/to/jay-file-browser"]
}
```

This entry loads both the server and terminal parts. No `cli.json` entry is needed.

## Use

1. Open a session and run `/files` from the composer. Click a folder to expand it or a file to preview it.
2. Drag over the text you want explained. Click **Chat** or press **Esc** with the Files panel focused to return to the composer.
3. Run `/explain`. Check the destination model and relative file path, then confirm. The reply appears in a dialog, not in your chat transcript.

Previews are limited to regular UTF-8 text files up to 128 KiB. Symlinks that resolve outside the session's working directory are not previewed.

Previewing does not call a model. `/explain` needs a selected model and sends the highlighted text (up to 32 KiB) and its relative path to that model's provider only after you confirm. It does not send the rest of the file or chat history, and it does not enable tools. Avoid sending sensitive text to a provider you don't trust.
