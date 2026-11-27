import type { SandboxCapabilities, SandboxInfo, SandboxProvider } from '../src/types'

export const capabilities: SandboxCapabilities = {
  image: { source: 'any', entrypoint: 'override' },
  resources: { perSandbox: true, requests: true },
  timeout: { kind: 'absolute', defaultSeconds: 3600 },
  metadata: true,
}

export function info(id: string, metadata: Record<string, string> = {}): SandboxInfo {
  return {
    id,
    status: 'running',
    image: 'node:22',
    createdAt: 'C',
    expiresAt: 'E',
    metadata,
  }
}

/**
 * A provider with every optional member, backed by an in-memory map. Pass
 * overrides to change capabilities or drop members (set them to undefined).
 */
export function stubProvider(overrides: Partial<SandboxProvider> = {}) {
  const calls: unknown[][] = []
  const sandboxes = new Map<string, SandboxInfo>()
  let next = 0
  const provider: SandboxProvider = {
    name: 'stub',
    capabilities,
    async create(opts) {
      calls.push(['create', opts])
      const created = info(`s${++next}`, opts.metadata)
      sandboxes.set(created.id, created)
      return created
    },
    async get(id) {
      return sandboxes.get(id) ?? null
    },
    async list(opts) {
      calls.push(['list', opts])
      return [...sandboxes.values()].filter((s) =>
        Object.entries(opts?.metadata ?? {}).every(([k, v]) => s.metadata[k] === v),
      )
    },
    async kill(id) {
      calls.push(['kill', id])
      sandboxes.delete(id)
    },
    async renew(id, extendSeconds) {
      calls.push(['renew', id, extendSeconds])
      return { expiresAt: 'E2' }
    },
    async exec(id, command, opts) {
      calls.push(['exec', id, command, opts])
      return { stdout: 'out', stderr: '', exitCode: 0, executionTimeMs: 5 }
    },
    commands: {
      kind: 'cursor',
      async start(id, command) {
        calls.push(['start', id, command])
        return { commandId: 'c1' }
      },
      async status(_id, commandId) {
        return { commandId, running: false, exitCode: 0 }
      },
      async logs(_id, _commandId, cursor) {
        calls.push(['logs', cursor])
        return { content: 'log', cursor: 3 }
      },
      async interrupt(id, commandId) {
        calls.push(['interrupt', id, commandId])
      },
    },
    files: {
      async read(id, path, range) {
        calls.push(['read', id, path, range])
        return 'text'
      },
      async write(id, files) {
        calls.push(['write', id, files])
      },
      async listDirectory() {
        return []
      },
      async search() {
        return []
      },
      async replace() {
        return { results: [{ path: '/a', replacedCount: 1 }], detailAvailable: true }
      },
      async move() {},
      async remove() {},
      async makeDirectories() {},
      async removeDirectories() {},
    },
    preview: {
      kind: 'public',
      websocket: true,
      async url(id, port) {
        return { url: `https://${id}-${port}.example.com/` }
      },
    },
    ...overrides,
  }
  return { provider, calls, sandboxes }
}
