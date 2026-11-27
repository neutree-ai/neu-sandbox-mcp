export interface CreateSandboxOptions {
  /** Container image reference, e.g. `node:22-bookworm`. */
  image: string
  /** Lifetime before the backend reclaims the sandbox. */
  timeoutSeconds?: number
  /** Resource limits, as Kubernetes-style quantities (`cpu: "2"`, `memory: "4Gi"`). */
  resource?: { cpu?: string; memory?: string }
  /** Resource requests. Only for backends that declare `resources.requests`. */
  resourceRequests?: { cpu?: string; memory?: string }
  /** Command to run instead of the image's own. Only for `image.entrypoint: 'override'`. */
  entrypoint?: string[]
  env?: Record<string, string>
  /** Tags recorded on the sandbox; `list` can filter on them. */
  metadata?: Record<string, string>
}

/**
 * Where a sandbox is in its life. Each backend maps its own states onto these;
 * a state it cannot place is `unknown`.
 */
export type SandboxStatus = 'creating' | 'running' | 'paused' | 'stopped' | 'failed' | 'unknown'

export interface SandboxInfo {
  id: string
  status: SandboxStatus
  image: string | null
  createdAt: string | null
  expiresAt: string | null
  metadata: Record<string, string>
}

export interface ExecOptions {
  cwd?: string
  timeoutSeconds?: number
  env?: Record<string, string>
}

export interface CommandResult {
  stdout: string
  stderr: string
  exitCode: number | null
  executionTimeMs?: number
}

export interface CommandStatus {
  commandId: string
  running: boolean
  exitCode: number | null
  error?: string
  startedAt?: string | null
  finishedAt?: string | null
}

export interface CommandLogs {
  content: string
  /** Byte offset to resume from. Present only on `kind: 'cursor'` backends. */
  cursor?: number
}

/**
 * Commands that keep running after the call that started them returns.
 * `kind` says how their output can be read back:
 * - `cursor`: in increments, from a byte offset.
 * - `snapshot`: the whole log on every read.
 * - `stream`: only while attached, so it cannot be read later; such a backend
 *   offers no `status` or `logs`.
 */
export type BackgroundCommands =
  | ({ readonly kind: 'cursor' | 'snapshot' } & BackgroundCommandOps & ReadableCommandOps)
  | ({ readonly kind: 'stream' } & BackgroundCommandOps)

interface BackgroundCommandOps {
  start(sandboxId: string, command: string, opts?: ExecOptions): Promise<{ commandId: string }>
  interrupt?(sandboxId: string, commandId: string): Promise<void>
}

interface ReadableCommandOps {
  status(sandboxId: string, commandId: string): Promise<CommandStatus>
  /** `cursor` is honoured only by `kind: 'cursor'` backends. */
  logs(sandboxId: string, commandId: string, cursor?: number): Promise<CommandLogs>
}

export interface FileEntry {
  path: string
  /** `file`, `directory` or `symlink`, when the backend reports it. */
  type?: string
  size?: number
  modifiedAt?: string
}

export interface ReplaceResult {
  results: Array<{ path: string; replacedCount: number }>
  /**
   * False when the backend performed the replacement but could not report
   * per-file counts, so an empty `results` does not mean nothing changed.
   */
  detailAvailable: boolean
}

/**
 * File access inside a sandbox. Reading and writing text is the base; every
 * other operation is optional, and a backend offers the ones it really has.
 */
export interface SandboxFiles {
  /**
   * Read a text file. `offset` (1-based) and `limit` select a line range; a
   * backend without native ranges reads the file and slices it.
   */
  read(
    sandboxId: string,
    path: string,
    range?: { offset?: number; limit?: number },
  ): Promise<string>
  /** Write text files, creating parent directories. */
  write(sandboxId: string, files: Array<{ path: string; content: string }>): Promise<void>
  /** List a directory; `depth` defaults to 1. */
  listDirectory?(sandboxId: string, path: string, depth?: number): Promise<FileEntry[]>
  /** Find files under `path` by glob on the name. */
  search?(sandboxId: string, path: string, pattern?: string): Promise<FileEntry[]>
  replace?(
    sandboxId: string,
    entries: Array<{ path: string; oldContent: string; newContent: string }>,
  ): Promise<ReplaceResult>
  move?(sandboxId: string, entries: Array<{ src: string; dest: string }>): Promise<void>
  remove?(sandboxId: string, paths: string[]): Promise<void>
  makeDirectories?(sandboxId: string, paths: string[]): Promise<void>
  removeDirectories?(sandboxId: string, paths: string[]): Promise<void>
}

export interface PreviewUrl {
  url: string
  /** Headers a request must carry. Only on `kind: 'header'` previews. */
  headers?: Record<string, string>
  /** When a signed URL stops working. Only on `kind: 'signed'` previews. */
  expiresAt?: string
}

/**
 * How a port inside a sandbox is reached from outside. `kind`:
 * - `public`: the URL works as is (its secrecy is the sandbox ID).
 * - `signed`: the URL carries a signature that expires; a browser can open it.
 * - `header`: requests must carry headers, so it suits servers, not people.
 */
export type SandboxPreview = (
  | { readonly kind: 'public' | 'header' }
  | { readonly kind: 'signed'; readonly maxSeconds: number }
) & {
  readonly websocket: boolean
  url(sandboxId: string, port: number): Promise<PreviewUrl>
}

/**
 * What a backend's create and lifecycle support, in the forms it supports
 * them. The tool layer reads this to offer only what the backend can serve and
 * to describe it accurately. Everything else is declared by an optional member
 * of the provider, which carries its own form where it has one.
 */
export interface SandboxCapabilities {
  image: {
    /** `any`: any image reference at create time. `registered`: images must be prepared first. */
    source: 'any' | 'registered'
    /** `image`: the image's own entrypoint runs. `override`: create can replace it. `none`: nothing runs. */
    entrypoint: 'image' | 'override' | 'none'
  }
  resources: {
    /** Limits can be chosen per sandbox at create time. */
    perSandbox: boolean
    /** Resource requests can be set apart from limits. */
    requests: boolean
  }
  /**
   * Lifetime when the caller gives none, and the longest it may ask for
   * (absent when the backend has no cap). `absolute` counts from creation;
   * `idle` counts time with no activity.
   */
  timeout: { kind: 'absolute' | 'idle'; defaultSeconds: number; maxSeconds?: number }
  /** Sandboxes can be tagged with metadata and listed by it. Required to use a scope. */
  metadata: boolean
}

/**
 * A backend that hands out sandboxes. The base contract is the lifecycle,
 * foreground commands and text files; everything else is declared in
 * `capabilities` or by an optional member, and the tool layer adapts.
 */
export interface SandboxProvider {
  readonly name: string
  readonly capabilities: SandboxCapabilities

  create(opts: CreateSandboxOptions): Promise<SandboxInfo>
  /** Null when the sandbox does not exist. */
  get(id: string): Promise<SandboxInfo | null>
  list(opts?: { metadata?: Record<string, string> }): Promise<SandboxInfo[]>
  kill(id: string): Promise<void>
  /** Push the expiry `extendSeconds` further out (from now if already past). */
  renew?(id: string, extendSeconds: number): Promise<{ expiresAt: string }>

  exec(id: string, command: string, opts?: ExecOptions): Promise<CommandResult>
  readonly commands?: BackgroundCommands
  readonly files: SandboxFiles
  /** Present when ports can be reached from outside. */
  readonly preview?: SandboxPreview
}
