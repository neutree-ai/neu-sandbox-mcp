import type {
  CommandStatus,
  CreateSandboxOptions,
  FileEntry,
  SandboxInfo,
  SandboxPreview,
  SandboxProvider,
  SandboxStatus,
} from '../types'

export interface DaytonaProviderConfig {
  apiKey: string
  /** Defaults to `https://app.daytona.io/api`. */
  apiUrl?: string
  /** Region to create sandboxes in; the organization's default when absent. */
  target?: string
  /**
   * How ports are reached. `public` makes every sandbox's previews reachable by
   * URL alone; `signed` keeps sandboxes private and hands out URLs that expire.
   * Defaults to `signed`.
   */
  preview?: 'public' | 'signed'
  /** Lifetime of a signed preview URL. Defaults to one hour. */
  signedPreviewSeconds?: number
  /** How long create waits for the sandbox to start, image build included. Defaults to 10 minutes. */
  startTimeoutMs?: number
  /** Timeout of a request that does not run a command. */
  requestTimeoutMs?: number
  fetch?: typeof fetch
}

/** Raised for an HTTP error from Daytona; carries the status. */
export class DaytonaError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
    this.name = 'DaytonaError'
  }
}

interface ApiSandbox {
  id: string
  state?: string
  errorReason?: string
  labels?: Record<string, string>
  snapshot?: string
  buildInfo?: { dockerfileContent?: string }
  createdAt?: string
  autoDestroyAt?: string
  toolboxProxyUrl?: string
}

interface ApiFileInfo {
  name: string
  path?: string
  isDir: boolean
  size?: number
  modifiedAt?: string
  modTime?: string
}

const STARTING = new Set([
  'creating',
  'restoring',
  'starting',
  'resuming',
  'pending_build',
  'building_snapshot',
  'pulling_snapshot',
])

/** Daytona's states, onto the common ones. */
function toStatus(state: string | undefined): SandboxStatus {
  if (state && STARTING.has(state)) return 'creating'
  switch (state) {
    case 'started':
      return 'running'
    case 'pausing':
    case 'paused':
      return 'paused'
    case 'stopping':
    case 'stopped':
    case 'archiving':
    case 'archived':
    case 'destroying':
    case 'destroyed':
      return 'stopped'
    case 'error':
    case 'build_failed':
      return 'failed'
    default:
      return 'unknown'
  }
}

/**
 * The label the image is recorded under. Listings carry labels but not the
 * build, so this is how a listed sandbox knows its image. It is kept out of the
 * metadata callers see.
 */
const IMAGE_LABEL = 'neu-sandbox-mcp.image'

/** The image a sandbox was built from: its label, else the `FROM` of its build, else its snapshot. */
function imageOf(api: ApiSandbox): string | null {
  const labelled = api.labels?.[IMAGE_LABEL]
  if (labelled) return labelled
  const from = api.buildInfo?.dockerfileContent?.match(/^FROM\s+(\S+)/m)
  return from?.[1] ?? api.snapshot ?? null
}

function toInfo(api: ApiSandbox): SandboxInfo {
  const { [IMAGE_LABEL]: _image, ...metadata } = api.labels ?? {}
  return {
    id: api.id,
    status: toStatus(api.state),
    image: imageOf(api),
    createdAt: api.createdAt ?? null,
    expiresAt: api.autoDestroyAt ?? null,
    metadata,
  }
}

const BINARY_SUFFIX: Record<string, number> = { Ki: 2 ** 10, Mi: 2 ** 20, Gi: 2 ** 30, Ti: 2 ** 40 }
const DECIMAL_SUFFIX: Record<string, number> = { k: 1e3, M: 1e6, G: 1e9, T: 1e12 }

/** A Kubernetes memory quantity in whole GiB, rounded up; Daytona sizes memory in GB. */
export function memoryGiB(quantity: string): number {
  const m = quantity.trim().match(/^(\d+(?:\.\d+)?)([KMGT]i|[kMGT])?$/)
  if (!m) throw new Error(`Invalid memory quantity "${quantity}"`)
  const unit = m[2] ? (BINARY_SUFFIX[m[2]] ?? DECIMAL_SUFFIX[m[2]]) : 1
  return Math.max(1, Math.ceil((Number(m[1]) * unit) / 2 ** 30))
}

/** A Kubernetes CPU quantity in whole cores, rounded up. */
export function cpuCores(quantity: string): number {
  const m = quantity.trim().match(/^(\d+(?:\.\d+)?)(m)?$/)
  if (!m) throw new Error(`Invalid CPU quantity "${quantity}"`)
  return Math.max(1, Math.ceil(m[2] ? Number(m[1]) / 1000 : Number(m[1])))
}

/** Quote a string for a POSIX shell. */
function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`
}

/** The Dockerfile a sandbox is built from: the image, and the entrypoint when one replaces it. */
function dockerfile(image: string, entrypoint?: string[]): string {
  if (!/^[^\s]+$/.test(image)) throw new Error(`Invalid image reference "${image}"`)
  let content = `FROM ${image}\n`
  if (entrypoint?.length) content += `ENTRYPOINT ${JSON.stringify(entrypoint)}\n`
  return content
}

/** Background commands run one per session; their ID names both. */
function splitCommandId(commandId: string): { session: string; cmd: string } {
  const at = commandId.indexOf('.')
  if (at <= 0) throw new Error(`Invalid command ID "${commandId}"`)
  return { session: commandId.slice(0, at), cmd: commandId.slice(at + 1) }
}

/**
 * Provider for Daytona (daytona.io). Sandboxes are built from the image given
 * at create, live for an absolute TTL, and are deleted rather than left
 * stopped. Foreground output comes back as one stream, so `stderr` is always
 * empty; background output is read whole on each call.
 */
export function createDaytonaProvider(config: DaytonaProviderConfig): SandboxProvider {
  const apiUrl = (config.apiUrl ?? 'https://app.daytona.io/api').replace(/\/+$/, '')
  const requestTimeoutMs = config.requestTimeoutMs ?? 30_000
  const startTimeoutMs = config.startTimeoutMs ?? 600_000
  const previewMode = config.preview ?? 'signed'
  const signedSeconds = config.signedPreviewSeconds ?? 3600
  const doFetch = config.fetch ?? fetch

  async function call(
    method: string,
    url: string,
    init: { json?: unknown; body?: BodyInit; timeoutMs?: number | null } = {},
  ): Promise<Response> {
    const headers: Record<string, string> = { Authorization: `Bearer ${config.apiKey}` }
    if (init.json !== undefined) headers['Content-Type'] = 'application/json'
    const timeoutMs = init.timeoutMs === undefined ? requestTimeoutMs : init.timeoutMs
    const res = await doFetch(url, {
      method,
      headers,
      body: init.json !== undefined ? JSON.stringify(init.json) : init.body,
      signal: timeoutMs != null ? AbortSignal.timeout(timeoutMs) : undefined,
    })
    if (!res.ok) {
      const text = await res.text().catch(() => res.statusText)
      throw new DaytonaError(
        `Daytona ${method} ${new URL(url).pathname} failed (${res.status}): ${text}`,
        res.status,
      )
    }
    return res
  }

  async function json<T>(
    method: string,
    url: string,
    init?: Parameters<typeof call>[2],
  ): Promise<T> {
    const res = await call(method, url, init)
    const text = await res.text()
    return (text ? JSON.parse(text) : undefined) as T
  }

  const sbx = (id: string) => `${apiUrl}/sandbox/${encodeURIComponent(id)}`

  // Each sandbox's toolbox (commands, files) sits behind its own proxy URL.
  const toolboxBases = new Map<string, string>()

  function remember(api: ApiSandbox): ApiSandbox {
    if (api.toolboxProxyUrl) {
      toolboxBases.set(api.id, `${api.toolboxProxyUrl.replace(/\/+$/, '')}/${api.id}`)
    }
    return api
  }

  async function toolbox(id: string, path: string): Promise<string> {
    let base = toolboxBases.get(id)
    if (!base) {
      const { url } = await json<{ url: string }>('GET', `${sbx(id)}/toolbox-proxy-url`)
      base = `${url.replace(/\/+$/, '')}/${id}`
      toolboxBases.set(id, base)
    }
    return `${base}${path}`
  }

  async function fetchSandbox(id: string): Promise<ApiSandbox | null> {
    try {
      const api = remember(await json<ApiSandbox>('GET', sbx(id)))
      return api.state === 'destroyed' ? null : api
    } catch (e) {
      if (e instanceof DaytonaError && e.status === 404) return null
      throw e
    }
  }

  async function waitStarted(api: ApiSandbox): Promise<ApiSandbox> {
    const deadline = Date.now() + startTimeoutMs
    let current = api
    while (current.state !== 'started') {
      const status = toStatus(current.state)
      if (status === 'failed' || current.state === 'destroyed') {
        throw new Error(
          `Daytona sandbox ${api.id} did not start (${current.state}): ${current.errorReason ?? 'no reason given'}`,
        )
      }
      if (Date.now() > deadline) {
        throw new Error(`Daytona sandbox ${api.id} did not start within ${startTimeoutMs} ms`)
      }
      await new Promise((r) => setTimeout(r, 1000))
      const next = await fetchSandbox(api.id)
      if (!next) throw new Error(`Daytona sandbox ${api.id} disappeared while starting`)
      current = next
    }
    return current
  }

  async function writeFile(id: string, path: string, content: string) {
    const form = new FormData()
    form.append('file', new Blob([content]), path.split('/').pop() || 'file')
    await call(
      'POST',
      `${await toolbox(id, '/files/upload-v2')}?${new URLSearchParams({ path })}`,
      {
        body: form,
      },
    )
  }

  async function readFile(id: string, path: string): Promise<string> {
    const res = await call(
      'GET',
      `${await toolbox(id, '/files/download')}?${new URLSearchParams({ path })}`,
    )
    return res.text()
  }

  const preview: SandboxPreview =
    previewMode === 'public'
      ? {
          kind: 'public',
          websocket: true,
          async url(id, port) {
            const r = await json<{ url: string }>('GET', `${sbx(id)}/ports/${port}/preview-url`)
            return { url: r.url }
          },
        }
      : {
          kind: 'signed',
          maxSeconds: signedSeconds,
          websocket: true,
          async url(id, port) {
            const r = await json<{ url: string }>(
              'GET',
              `${sbx(id)}/ports/${port}/signed-preview-url?expiresInSeconds=${signedSeconds}`,
            )
            return {
              url: r.url,
              expiresAt: new Date(Date.now() + signedSeconds * 1000).toISOString(),
            }
          },
        }

  return {
    name: 'daytona',

    capabilities: {
      image: { source: 'any', entrypoint: 'override' },
      resources: { perSandbox: true, requests: false },
      timeout: { kind: 'absolute', defaultSeconds: 3600 },
      metadata: true,
    },

    async create(opts: CreateSandboxOptions): Promise<SandboxInfo> {
      const body = {
        buildInfo: { dockerfileContent: dockerfile(opts.image, opts.entrypoint) },
        env: opts.env ?? {},
        labels: { ...opts.metadata, [IMAGE_LABEL]: opts.image },
        public: previewMode === 'public',
        ...(config.target ? { target: config.target } : {}),
        ...(opts.resource?.cpu ? { cpu: cpuCores(opts.resource.cpu) } : {}),
        ...(opts.resource?.memory ? { memory: memoryGiB(opts.resource.memory) } : {}),
        ttlMinutes: Math.ceil((opts.timeoutSeconds ?? 3600) / 60),
        // Run until the TTL, and never linger stopped: a stop deletes it.
        autoStopInterval: 0,
        autoDeleteInterval: 0,
      }
      const created = remember(await json<ApiSandbox>('POST', `${apiUrl}/sandbox`, { json: body }))
      return toInfo(await waitStarted(created))
    },

    async get(id) {
      const api = await fetchSandbox(id)
      return api ? toInfo(api) : null
    },

    async list(opts) {
      const out: SandboxInfo[] = []
      let cursor: string | null = null
      do {
        const params = new URLSearchParams({ limit: '100' })
        if (opts?.metadata && Object.keys(opts.metadata).length > 0) {
          params.set('labels', JSON.stringify(opts.metadata))
        }
        if (cursor) params.set('cursor', cursor)
        const page: { items: ApiSandbox[]; nextCursor?: string | null } = await json(
          'GET',
          `${apiUrl}/sandbox?${params}`,
        )
        for (const api of page.items) if (api.state !== 'destroyed') out.push(toInfo(api))
        cursor = page.nextCursor || null
      } while (cursor)
      return out
    },

    async kill(id) {
      await call('DELETE', sbx(id))
      toolboxBases.delete(id)
    },

    async renew(id, extendSeconds) {
      const api = await fetchSandbox(id)
      if (!api) throw new DaytonaError(`Daytona sandbox ${id} not found`, 404)
      // The TTL is re-anchored from now, so ask for what is left plus the extension.
      const now = Date.now()
      const current = api.autoDestroyAt ? Date.parse(api.autoDestroyAt) : now
      const target = Math.max(current, now) + extendSeconds * 1000
      const minutes = Math.ceil((target - now) / 60_000)
      const updated = await json<ApiSandbox | undefined>('POST', `${sbx(id)}/ttl/${minutes}`)
      return {
        expiresAt: updated?.autoDestroyAt ?? new Date(now + minutes * 60_000).toISOString(),
      }
    },

    async exec(id, command, opts) {
      const seconds = opts?.timeoutSeconds
      let r: { exitCode?: number; code?: number; result?: string }
      try {
        r = await json('POST', await toolbox(id, '/process/execute'), {
          json: { command, cwd: opts?.cwd, envs: opts?.env, timeout: seconds },
          timeoutMs: seconds == null ? null : seconds * 1000 + requestTimeoutMs,
        })
      } catch (e) {
        // Daytona kills the command at its timeout and keeps none of its output.
        if (e instanceof DaytonaError && e.status === 408) {
          throw new Error(`Command timed out after ${seconds}s and was killed; its output is lost`)
        }
        throw e
      }
      return { stdout: r.result ?? '', stderr: '', exitCode: r.exitCode ?? r.code ?? null }
    },

    commands: {
      kind: 'snapshot',

      async start(id, command, opts) {
        const session = `neu-${crypto.randomUUID()}`
        await call('POST', await toolbox(id, '/process/session'), { json: { sessionId: session } })
        let script = ''
        if (opts?.cwd) script += `cd ${shellQuote(opts.cwd)} && `
        for (const [k, v] of Object.entries(opts?.env ?? {})) {
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new Error(`Invalid env name "${k}"`)
          script += `export ${k}=${shellQuote(v)} && `
        }
        if (opts?.timeoutSeconds) script += `timeout ${opts.timeoutSeconds} `
        script += `sh -c ${shellQuote(command)}`
        const r = await json<{ cmdId: string }>(
          'POST',
          await toolbox(id, `/process/session/${session}/exec`),
          { json: { command: script, runAsync: true } },
        )
        return { commandId: `${session}.${r.cmdId}` }
      },

      async status(id, commandId): Promise<CommandStatus> {
        const { session, cmd } = splitCommandId(commandId)
        const r = await json<{ exitCode?: number | null }>(
          'GET',
          await toolbox(id, `/process/session/${session}/command/${encodeURIComponent(cmd)}`),
        )
        const exitCode = r.exitCode ?? null
        return { commandId, running: exitCode == null, exitCode, startedAt: null, finishedAt: null }
      },

      async logs(id, commandId) {
        const { session, cmd } = splitCommandId(commandId)
        const res = await call(
          'GET',
          await toolbox(id, `/process/session/${session}/command/${encodeURIComponent(cmd)}/logs`),
        )
        // The log comes back as plain text; newer daemons may answer JSON with the streams split.
        if (!(res.headers.get('content-type') ?? '').includes('application/json')) {
          return { content: await res.text() }
        }
        const r = (await res.json()) as { output?: string; stdout?: string; stderr?: string }
        return { content: r.output ?? `${r.stdout ?? ''}${r.stderr ?? ''}` }
      },

      // A command has its own session, and deleting the session ends it.
      async interrupt(id, commandId) {
        const { session } = splitCommandId(commandId)
        await call('DELETE', await toolbox(id, `/process/session/${session}`))
      },
    },

    files: {
      async read(id, path, range) {
        const text = await readFile(id, path)
        if (range?.offset == null && range?.limit == null) return text
        const lines = text.split('\n')
        const start = Math.max(0, (range.offset ?? 1) - 1)
        const end = range.limit != null ? start + range.limit : undefined
        return lines.slice(start, end).join('\n')
      },

      async write(id, files) {
        for (const f of files) await writeFile(id, f.path, f.content)
      },

      async listDirectory(id, path, depth) {
        const params = new URLSearchParams({ path })
        if (depth != null) params.set('depth', String(depth))
        const entries = await json<ApiFileInfo[]>('GET', `${await toolbox(id, '/files')}?${params}`)
        return entries.map(
          (f): FileEntry => ({
            path: f.path ?? `${path.replace(/\/+$/, '')}/${f.name}`,
            type: f.isDir ? 'directory' : 'file',
            size: f.size,
            modifiedAt: f.modifiedAt ?? f.modTime,
          }),
        )
      },

      async search(id, path, pattern) {
        const params = new URLSearchParams({ path, pattern: pattern || '*' })
        const r = await json<{ files: string[] }>(
          'GET',
          `${await toolbox(id, '/files/search')}?${params}`,
        )
        return r.files.map((p) => ({ path: p }))
      },

      // Daytona reports whether each file changed, not how many times.
      async replace(id, entries) {
        for (const e of entries) {
          await call('POST', await toolbox(id, '/files/replace'), {
            json: { files: [e.path], pattern: e.oldContent, newValue: e.newContent },
          })
        }
        return { results: [], detailAvailable: false }
      },

      async move(id, entries) {
        for (const e of entries) {
          const params = new URLSearchParams({ source: e.src, destination: e.dest })
          await call('POST', `${await toolbox(id, '/files/move')}?${params}`)
        }
      },

      async remove(id, paths) {
        for (const path of paths) {
          await call('DELETE', `${await toolbox(id, '/files')}?${new URLSearchParams({ path })}`)
        }
      },

      async makeDirectories(id, paths) {
        for (const path of paths) {
          const params = new URLSearchParams({ path, mode: '0755' })
          await call('POST', `${await toolbox(id, '/files/folder')}?${params}`)
        }
      },

      async removeDirectories(id, paths) {
        for (const path of paths) {
          const params = new URLSearchParams({ path, recursive: 'true' })
          await call('DELETE', `${await toolbox(id, '/files')}?${params}`)
        }
      },
    },

    preview,
  }
}
