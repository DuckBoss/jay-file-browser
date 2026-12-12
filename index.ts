import { constants } from "node:fs"
import { open, realpath, type FileHandle } from "node:fs/promises"
import { isAbsolute, relative, resolve, sep } from "node:path"
import { Plugin } from "@opencode/plugin"
import { MAX_PREVIEW_BYTES, PreviewRpc, type PreviewInput, type PreviewOutput } from "./rpc.js"

const unavailable = (message: string): PreviewOutput => ({
  kind: "error",
  reason: "unavailable",
  message,
})

const binary = (message: string): PreviewOutput => ({
  kind: "error",
  reason: "binary",
  message,
})

export default Plugin.define({
  id: "local.jay-file-browser.server",
  async setup(ctx) {
    const registration = await ctx.rpc.register(PreviewRpc, {
      preview: async (rawInput) => {
        const input = rawInput as Partial<PreviewInput> | null
        if (
          !input ||
          typeof input.sessionID !== "string" ||
          typeof input.directory !== "string" ||
          typeof input.path !== "string" ||
          !input.sessionID ||
          !input.directory ||
          !input.path
        ) {
          return unavailable("Invalid preview request.")
        }
        if (isAbsolute(input.path)) return unavailable("The file path must be relative.")

        let session
        try {
          session = await ctx.session.get({ sessionID: input.sessionID })
        } catch {
          return unavailable("This session is no longer available.")
        }
        if (session.location.directory !== input.directory) {
          return unavailable("The session's working directory changed. Reopen Files.")
        }

        let root: string
        let target: string
        try {
          root = await realpath(input.directory)
          target = await realpath(resolve(root, input.path))
        } catch {
          return unavailable("The file is no longer available.")
        }

        const inside = relative(root, target)
        if (inside === "" || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
          return unavailable("The file is outside the session working directory.")
        }

        let handle: FileHandle | undefined
        try {
          handle = await open(
            target,
            constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
          )
          const stats = await handle.stat()
          if (!stats.isFile()) return unavailable("Only regular files can be previewed.")

          const buffer = Buffer.alloc(MAX_PREVIEW_BYTES + 1)
          let length = 0
          while (length < buffer.length) {
            const result = await handle.read(buffer, length, buffer.length - length, length)
            if (result.bytesRead === 0) break
            length += result.bytesRead
          }

          if (length > MAX_PREVIEW_BYTES) {
            return {
              kind: "error",
              reason: "large",
              message: `This file is larger than ${MAX_PREVIEW_BYTES / 1024} KB. Preview is unavailable.`,
            }
          }
          if (length === 0) return { kind: "empty" }

          let text: string
          try {
            text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length))
          } catch {
            return binary("This file is not UTF-8 text. Preview is unavailable.")
          }
          if (text.includes("\u0000")) {
            return binary("This file looks binary. Preview is unavailable.")
          }
          if (!text) return { kind: "empty" }
          return { kind: "text", text }
        } catch {
          return unavailable("Could not read this file.")
        } finally {
          if (handle) await handle.close().catch(() => {})
        }
      },
    })

    return registration.dispose
  },
})
