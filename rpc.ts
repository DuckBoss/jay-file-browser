import { Rpc } from "@opencode/plugin/rpc"

export const MAX_PREVIEW_BYTES = 128 * 1024
export const MAX_DIFF_BYTES = 128 * 1024
export const MAX_EXCERPT_BYTES = 32 * 1024
export const MAX_WATCH_DIRECTORIES = 64
// Renew only the watch lease; file and Git reads are driven by invalidations.
export const WATCH_RENEW_MS = 30_000

export type WatchKey = { readonly sessionID: string; readonly watchID: string }
export type SetWatchInput = WatchKey & {
  // Relative expanded directories. The root is implicit. Omit to renew only.
  readonly directories?: readonly string[]
  // A relative file path; watch its parent so atomic saves are detected.
  readonly previewPath?: string
}
export type WatchStatus = { readonly watching: boolean; readonly live: boolean }
export type WatchInvalidation = {
  readonly watchID: string
  readonly directories: readonly string[]
  readonly git: boolean
  readonly preview: boolean
  readonly live: boolean
}

const watchKeyProperties = {
  sessionID: { type: "string", minLength: 1, maxLength: 128 },
  watchID: { type: "string", minLength: 1, maxLength: 64 },
} as const
const watchPath = { type: "string", maxLength: 4096 } as const

const gitFileStates = ["staged", "unstaged", "mixed", "untracked", "conflict"] as const
export type GitFileState = (typeof gitFileStates)[number]
export type GitStatusOutput = { files: { path: string; state: GitFileState }[] }

const gitDiffKinds = ["staged", "unstaged", "untracked"] as const
export type GitDiffInput = { readonly sessionID: string; readonly path: string }
export type GitDiffSection = { readonly kind: (typeof gitDiffKinds)[number]; readonly patch: string }
export type GitDiffOutput =
  | { readonly kind: "diff"; readonly sections: readonly GitDiffSection[] }
  | { readonly kind: "empty" }
  | { readonly kind: "error"; readonly message: string }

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
    setWatch: {
      input: {
        type: "object",
        properties: {
          ...watchKeyProperties,
          directories: { type: "array", maxItems: MAX_WATCH_DIRECTORIES, items: watchPath },
          previewPath: { ...watchPath, minLength: 1 },
        },
        required: ["sessionID", "watchID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { watching: { type: "boolean" }, live: { type: "boolean" } },
        required: ["watching", "live"],
        additionalProperties: false,
      },
    },
    stopWatch: {
      input: {
        type: "object",
        properties: watchKeyProperties,
        required: ["sessionID", "watchID"],
        additionalProperties: false,
      },
      output: { type: "object", additionalProperties: false },
    },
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
    gitDiff: {
      input: {
        type: "object",
        properties: { sessionID: watchKeyProperties.sessionID, path: { ...watchPath, minLength: 1 } },
        required: ["sessionID", "path"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          kind: { enum: ["diff", "empty", "error"] },
          sections: {
            type: "array",
            maxItems: gitDiffKinds.length,
            items: {
              type: "object",
              properties: { kind: { enum: [...gitDiffKinds] }, patch: { type: "string", maxLength: MAX_DIFF_BYTES } },
              required: ["kind", "patch"],
              additionalProperties: false,
            },
          },
          message: { type: "string" },
        },
        required: ["kind"],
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
  events: {
    invalidated: {
      schema: {
        type: "object",
        properties: {
          watchID: watchKeyProperties.watchID,
          directories: { type: "array", maxItems: MAX_WATCH_DIRECTORIES + 2, items: watchPath },
          git: { type: "boolean" },
          preview: { type: "boolean" },
          live: { type: "boolean" },
        },
        required: ["watchID", "directories", "git", "preview", "live"],
        additionalProperties: false,
      },
    },
  },
})
