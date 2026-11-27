import { describe, expect, it } from 'vitest'
import { createNapProvider } from '../src/providers/nap'

type Route = (url: URL, init: RequestInit) => { status?: number; body?: unknown } | undefined

function stubFetch(route: Route) {
  const requests: { method: string; url: string; body: unknown; auth: string | null }[] = []
  const fetch = (async (input: string, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input)
    const headers = new Headers(init.headers)
    requests.push({
      method: init.method ?? 'GET',
      url: `${url.pathname}${url.search}`,
      body: init.body ? JSON.parse(String(init.body)) : undefined,
      auth: headers.get('authorization'),
    })
    const result = route(url, init) ?? {}
    const status = result.status ?? 200
    return result.body === undefined
      ? new Response(null, { status })
      : new Response(JSON.stringify(result.body), {
          status,
          headers: { 'content-type': 'application/json' },
        })
  }) as typeof globalThis.fetch
  return { fetch, requests }
}

const raw = {
  id: 'sb1',
  status: { state: 'Running', reason: 'ok' },
  image: { uri: 'node:22' },
  entrypoint: [],
  createdAt: '2026-11-09T00:00:00Z',
  expiresAt: '2026-11-09T01:00:00Z',
  metadata: { workspace_id: 'ws1', 'sandbox.owner_id': 'u1' },
}

const normalized = {
  id: 'sb1',
  status: 'running',
  image: 'node:22',
  createdAt: '2026-11-09T00:00:00Z',
  expiresAt: '2026-11-09T01:00:00Z',
  metadata: { workspace_id: 'ws1', 'sandbox.owner_id': 'u1' },
}

describe('nap provider', () => {
  it('creates a sandbox and normalizes the response', async () => {
    const { fetch, requests } = stubFetch(() => ({ body: raw }))
    const provider = createNapProvider({ baseUrl: 'http://svc/', token: 't', fetch })
    const result = await provider.create({
      image: 'node:22',
      resource: { cpu: '1' },
      metadata: { workspace_id: 'ws1' },
    })
    expect(result).toEqual(normalized)
    expect(requests[0]).toMatchObject({
      method: 'POST',
      url: '/api/sandboxes',
      auth: 'Bearer t',
      body: { image: 'node:22', resource: { cpu: '1' }, metadata: { workspace_id: 'ws1' } },
    })
  })

  it('maps OpenSandbox states onto the common ones', async () => {
    const states: Record<string, string> = {
      Creating: 'creating',
      Resuming: 'creating',
      Running: 'running',
      Paused: 'paused',
      Deleted: 'stopped',
      Error: 'failed',
      Odd: 'unknown',
    }
    for (const [state, status] of Object.entries(states)) {
      const { fetch } = stubFetch(() => ({ body: { ...raw, status: { state } } }))
      const provider = createNapProvider({ baseUrl: 'http://svc', token: 't', fetch })
      expect((await provider.get('sb1'))?.status, state).toBe(status)
    }
  })

  it('lists with metadata filters', async () => {
    const { fetch, requests } = stubFetch(() => ({ body: { items: [raw] } }))
    const provider = createNapProvider({ baseUrl: 'http://svc', token: 't', fetch })
    expect(await provider.list({ metadata: { workspace_id: 'ws1' } })).toEqual([normalized])
    expect(requests[0].url).toBe('/api/sandboxes?metadata.workspace_id=ws1')
  })

  it('returns null for a missing sandbox and throws other errors', async () => {
    const { fetch } = stubFetch((url) =>
      url.pathname.endsWith('/gone') ? { status: 404, body: { error: 'x' } } : { status: 500 },
    )
    const provider = createNapProvider({ baseUrl: 'http://svc', token: 't', fetch })
    expect(await provider.get('gone')).toBeNull()
    await expect(provider.get('boom')).rejects.toThrow('500')
  })

  it('runs foreground and background commands', async () => {
    const { fetch, requests } = stubFetch((_url, init) => {
      const body = JSON.parse(String(init.body))
      return {
        body: body.background
          ? { stdout: '', stderr: '', exitCode: null, commandId: 'c9', background: true }
          : { stdout: 'hi', stderr: '', exitCode: 0, executionTimeMs: 3 },
      }
    })
    const provider = createNapProvider({ baseUrl: 'http://svc', token: 't', fetch })
    expect(await provider.exec('sb1', 'echo hi', { cwd: '/w' })).toEqual({
      stdout: 'hi',
      stderr: '',
      exitCode: 0,
      executionTimeMs: 3,
    })
    expect(await provider.commands!.start('sb1', 'sleep 9')).toEqual({ commandId: 'c9' })
    expect(requests.map((r) => r.body)).toEqual([
      { command: 'echo hi', cwd: '/w' },
      { command: 'sleep 9', background: true },
    ])
  })

  it('normalizes command status and passes the log cursor', async () => {
    const { fetch, requests } = stubFetch((url) =>
      url.pathname.endsWith('/logs')
        ? { body: { content: 'abc', cursor: 3 } }
        : { body: { id: 'c1', running: true, exitCode: null, error: '' } },
    )
    const commands = createNapProvider({ baseUrl: 'http://svc', token: 't', fetch }).commands
    if (commands?.kind !== 'cursor') throw new Error('nap reads logs by cursor')
    expect(await commands.status('sb1', 'c1')).toEqual({
      commandId: 'c1',
      running: true,
      exitCode: null,
      error: undefined,
      startedAt: null,
      finishedAt: null,
    })
    expect(await commands.logs('sb1', 'c1', 3)).toEqual({ content: 'abc', cursor: 3 })
    expect(requests[1].url).toBe('/api/sandboxes/sb1/commands/c1/logs?cursor=3')
  })

  it('maps file operations onto the service routes', async () => {
    const { fetch, requests } = stubFetch((url) =>
      url.pathname.endsWith('/files') && url.search ? { body: { content: 'x' } } : undefined,
    )
    const provider = createNapProvider({ baseUrl: 'http://svc', token: 't', fetch })
    expect(await provider.files.read('sb1', '/a', { offset: 2, limit: 5 })).toBe('x')
    await provider.files.write('sb1', [{ path: '/a', content: 'y' }])
    await provider.files.makeDirectories!('sb1', ['/d'])
    expect(requests.map((r) => [r.method, r.url, r.body])).toEqual([
      ['GET', '/api/sandboxes/sb1/files?path=%2Fa&offset=2&limit=5', undefined],
      ['POST', '/api/sandboxes/sb1/files', { files: [{ path: '/a', content: 'y' }] }],
      ['POST', '/api/sandboxes/sb1/directories', { entries: [{ path: '/d' }] }],
    ])
  })

  it('offers public previews only with a preview base URL', async () => {
    const { fetch } = stubFetch(() => undefined)
    const without = createNapProvider({ baseUrl: 'http://svc', token: 't', fetch })
    expect(without.preview).toBeUndefined()

    const withPreview = createNapProvider({
      baseUrl: 'http://svc',
      token: 't',
      previewBaseUrl: 'https://sandbox.example.com',
      fetch,
    })
    expect(withPreview.preview).toMatchObject({ kind: 'public', websocket: true })
    expect(await withPreview.preview!.url('sb1', 3000)).toEqual({
      url: 'https://sb1-3000.sandbox.example.com/',
    })
  })

  it('calls a token function once, even for concurrent first calls', async () => {
    let calls = 0
    const { fetch } = stubFetch(() => ({ body: { items: [] } }))
    const provider = createNapProvider({
      baseUrl: 'http://svc',
      token: async () => {
        calls++
        return 't'
      },
      fetch,
    })
    await Promise.all([provider.list(), provider.list()])
    await provider.list()
    expect(calls).toBe(1)
  })
})
