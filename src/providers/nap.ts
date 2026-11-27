import type {
  CommandResult,
  CommandStatus,
  CreateSandboxOptions,
  ExecOptions,
  FileEntry,
  ReplaceResult,
  SandboxInfo,
  SandboxProvider,
  SandboxStatus,
} from '../types'

export interface NapProviderConfig {
  /** Base URL of the sandbox service API, as reachable from this process. */
  baseUrl: string
  /** Bearer token for the sandbox service. A function is called once and cached. */
  token: string | (() => Promise<string>)
  /**
   * Public base URL of the sandbox service, whose host fronts the preview
   * subdomains (`<id>-<port>.<host>`). Without it the backend offers no previews.
   */
  previewBaseUrl?: string
  /**
   * Timeout of a request that does not run a command. A command request is
   * bounded by the command's own timeout instead, plus this much slack.
   */
  requestTimeoutMs?: number
  fetch?: typeof fetch
}

/** Raised for an HTTP error from the sandbox service; carries the status. */
export class NapSandboxError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
    this.name = 'NapSandboxError'
  }
}

/** A sandbox as the sandbox service reports it (OpenSandbox's shape). */
interface ApiSandbox {
  id: string
  status: { state: string }
  image?: { uri?: string }
  createdAt?: string | null
  expiresAt?: string | null
  metadata?: Record<string, string>
}

interface ApiCommandStatus {
  id?: string
  running?: boolean
  exitCode?: number | null
  error?: string
  startedAt?: string | null
  finishedAt?: string | null
}

/** OpenSandbox's states, onto the common ones. */
function toStatus(state: string): SandboxStatus {
  switch (state) {
    case 'Creating':
    case 'Resuming':
      return 'creating'
    case 'Running':
      return 'running'
    case 'Pausing':
    case 'Paused':
      return 'paused'
    case 'Deleting':
    case 'Deleted':
      return 'stopped'
    case 'Error':
      return 'failed'
    default:
      return 'unknown'
  }
}

function toInfo(api: ApiSandbox): SandboxInfo {
  return {
    id: api.id,
    status: toStatus(api.status.state),
    image: api.image?.uri ?? null,
    createdAt: api.createdAt ?? null,
    expiresAt: api.expiresAt ?? null,
    metadata: api.metadata ?? {},
  }
}

/**
 * Provider for the self-hosted sandbox service of Neutree Agent Platform,
 * which runs sandboxes on OpenSandbox.
 */
export function createNapProvider(config: NapProviderConfig): SandboxProvider {
  const baseUrl = config.baseUrl.replace(/\/+$/, '')
  const previewBase = config.previewBaseUrl ? new URL(config.previewBaseUrl) : null
  const requestTimeoutMs = config.requestTimeoutMs ?? 30_000
  const doFetch = config.fetch ?? fetch

  // The promise is cached, so concurrent first calls share one lookup; a
  // failed lookup is dropped so the next call tries again.
  let token: Promise<string> | null = null
  function getToken(): Promise<string> {
    const { token: source } = config
    token ??= typeof source === 'string' ? Promise.resolve(source) : source()
    token.catch(() => {
      token = null
    })
    return token
  }

  async function request<T>(
    method: string,
    path: string,
    body?: unknown,
    timeoutMs: number | null = requestTimeoutMs,
  ): Promise<T> {
    const res = await doFetch(`${baseUrl}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${await getToken()}`,
      },
      body: body != null ? JSON.stringify(body) : undefined,
      signal: timeoutMs != null ? AbortSignal.timeout(timeoutMs) : undefined,
    })
    if (!res.ok) {
      const text = await res.text().catch(() => res.statusText)
      throw new NapSandboxError(
        `Sandbox service ${method} ${path} failed (${res.status}): ${text}`,
        res.status,
      )
    }
    const contentType = res.headers.get('content-type') ?? ''
    return (contentType.includes('application/json') ? await res.json() : undefined) as T
  }

  const sbx = (id: string) => `/api/sandboxes/${encodeURIComponent(id)}`
  const cmd = (id: string, commandId: string) =>
    `${sbx(id)}/commands/${encodeURIComponent(commandId)}`

  /**
   * Send a command. A background start returns at once; a foreground run lasts
   * as long as the command, so it is bounded by the command's timeout, or not
   * at all when the command has none.
   */
  function execRequest<T>(id: string, command: string, opts?: ExecOptions, background = false) {
    const commandSeconds = opts?.timeoutSeconds
    let timeoutMs: number | null = requestTimeoutMs
    if (!background) {
      timeoutMs = commandSeconds == null ? null : commandSeconds * 1000 + requestTimeoutMs
    }
    return request<T>(
      'POST',
      `${sbx(id)}/exec`,
      { command, ...opts, ...(background ? { background } : {}) },
      timeoutMs,
    )
  }

  return {
    name: 'nap',

    capabilities: {
      image: { source: 'any', entrypoint: 'override' },
      resources: { perSandbox: true, requests: true },
      timeout: { kind: 'absolute', defaultSeconds: 3600 },
      metadata: true,
    },

    async create(opts: CreateSandboxOptions): Promise<SandboxInfo> {
      return toInfo(await request<ApiSandbox>('POST', '/api/sandboxes', opts))
    },

    async get(id) {
      try {
        return toInfo(await request<ApiSandbox>('GET', sbx(id)))
      } catch (e) {
        if (e instanceof NapSandboxError && e.status === 404) return null
        throw e
      }
    },

    async list(opts) {
      const params = new URLSearchParams()
      for (const [k, v] of Object.entries(opts?.metadata ?? {})) params.set(`metadata.${k}`, v)
      const qs = params.toString()
      const { items } = await request<{ items: ApiSandbox[] }>(
        'GET',
        `/api/sandboxes${qs ? `?${qs}` : ''}`,
      )
      return items.map(toInfo)
    },

    async kill(id) {
      await request('DELETE', sbx(id))
    },

    async renew(id, extendSeconds) {
      return request<{ expiresAt: string }>('POST', `${sbx(id)}/renew`, { extendSeconds })
    },

    exec: (id, command, opts) => execRequest<CommandResult>(id, command, opts),

    commands: {
      kind: 'cursor',

      async start(id, command, opts) {
        const { commandId } = await execRequest<{ commandId?: string }>(id, command, opts, true)
        if (!commandId) throw new Error('Sandbox service returned no command ID')
        return { commandId }
      },

      async status(id, commandId): Promise<CommandStatus> {
        const api = await request<ApiCommandStatus>('GET', cmd(id, commandId))
        return {
          commandId: api.id ?? commandId,
          running: api.running ?? false,
          exitCode: api.exitCode ?? null,
          error: api.error || undefined,
          startedAt: api.startedAt ?? null,
          finishedAt: api.finishedAt ?? null,
        }
      },

      async logs(id, commandId, cursor) {
        const qs = cursor != null ? `?cursor=${cursor}` : ''
        const api = await request<{ content?: string; cursor?: number }>(
          'GET',
          `${cmd(id, commandId)}/logs${qs}`,
        )
        return { content: api.content ?? '', cursor: api.cursor }
      },

      async interrupt(id, commandId) {
        await request('POST', `${cmd(id, commandId)}/interrupt`)
      },
    },

    files: {
      async read(id, path, range) {
        const params = new URLSearchParams({ path })
        if (range?.offset != null) params.set('offset', String(range.offset))
        if (range?.limit != null) params.set('limit', String(range.limit))
        const result = await request<{ content: string }>('GET', `${sbx(id)}/files?${params}`)
        return result.content
      },

      async write(id, files) {
        await request('POST', `${sbx(id)}/files`, { files })
      },

      async listDirectory(id, path, depth) {
        const params = new URLSearchParams({ path })
        if (depth != null) params.set('depth', String(depth))
        const result = await request<{ files: FileEntry[] }>(
          'GET',
          `${sbx(id)}/files/dir?${params}`,
        )
        return result.files
      },

      async search(id, path, pattern) {
        const params = new URLSearchParams({ path })
        if (pattern) params.set('pattern', pattern)
        const result = await request<{ files: FileEntry[] }>(
          'GET',
          `${sbx(id)}/files/list?${params}`,
        )
        return result.files
      },

      async replace(id, entries): Promise<ReplaceResult> {
        return request<ReplaceResult>('POST', `${sbx(id)}/files/replace`, { entries })
      },

      async move(id, entries) {
        await request('POST', `${sbx(id)}/files/move`, { entries })
      },

      async remove(id, paths) {
        await request('DELETE', `${sbx(id)}/files`, { paths })
      },

      async makeDirectories(id, paths) {
        await request('POST', `${sbx(id)}/directories`, {
          entries: paths.map((path) => ({ path })),
        })
      },

      async removeDirectories(id, paths) {
        await request('DELETE', `${sbx(id)}/directories`, { paths })
      },
    },

    ...(previewBase
      ? {
          preview: {
            kind: 'public' as const,
            websocket: true,
            async url(id: string, port: number) {
              return { url: `${previewBase.protocol}//${id}-${port}.${previewBase.host}/` }
            },
          },
        }
      : {}),
  }
}
