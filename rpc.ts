import { Rpc } from "@opencode/plugin/rpc"

export const MAX_PREVIEW_BYTES = 128 * 1024

export type PreviewInput = {
  readonly sessionID: string
  readonly directory: string
  readonly path: string
}

export type PreviewOutput =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "empty" }
  | {
      readonly kind: "error"
      readonly reason: "large" | "binary" | "unavailable"
      readonly message: string
    }

export const PreviewRpc = Rpc.define({
  id: "jay-file-browser",
  methods: {
    preview: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string", minLength: 1 },
          directory: { type: "string", minLength: 1 },
          path: { type: "string", minLength: 1 },
        },
        required: ["sessionID", "directory", "path"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          kind: { enum: ["text", "empty", "error"] },
          text: { type: "string" },
          reason: { enum: ["large", "binary", "unavailable"] },
          message: { type: "string" },
        },
        required: ["kind"],
        additionalProperties: false,
      },
    },
  },
  events: {},
})
