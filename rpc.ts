import { Rpc } from "@opencode/plugin/rpc"

export const MAX_PREVIEW_BYTES = 128 * 1024
export const MAX_EXCERPT_BYTES = 32 * 1024

const gitFileStates = ["staged", "unstaged", "mixed", "untracked", "conflict"] as const
export type GitFileState = (typeof gitFileStates)[number]
export type GitStatusOutput = { files: { path: string; state: GitFileState }[] }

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

export type ExplainInput = {
  readonly sessionID: string
  readonly path: string
  readonly text: string
  readonly model: {
    readonly providerID: string
    readonly id: string
    readonly variant?: string
  }
}

export const FilesRpc = Rpc.define({
  id: "jay-file-browser",
  methods: {
    gitStatus: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string", minLength: 1 } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          files: {
            type: "array",
            items: {
              type: "object",
              properties: { path: { type: "string" }, state: { enum: [...gitFileStates] } },
              required: ["path", "state"],
              additionalProperties: false,
            },
          },
        },
        required: ["files"],
        additionalProperties: false,
      },
    },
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
    explain: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string", minLength: 1 },
          path: { type: "string", minLength: 1 },
          text: { type: "string", minLength: 1, maxLength: MAX_EXCERPT_BYTES },
          model: {
            type: "object",
            properties: {
              providerID: { type: "string", minLength: 1 },
              id: { type: "string", minLength: 1 },
              variant: { type: "string" },
            },
            required: ["providerID", "id"],
            additionalProperties: false,
          },
        },
        required: ["sessionID", "path", "text", "model"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
        additionalProperties: false,
      },
    },
  },
  events: {},
})
