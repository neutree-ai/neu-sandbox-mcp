import { describe, expect, it } from 'vitest'
import { cpuCores, createDaytonaProvider, memoryGiB } from '../src/providers/daytona'

type Reply = { status?: number; body?: unknown; text?: string }
type Route = (method: string, url: URL, body: unknown) => Reply | undefined

const API = 'https://api.test/api'
const TOOLBOX = 'https://proxy.test/toolbox'

function stub(route: Route) {
  const requests: { method: string; url: string; body: unknown; auth: string | null }[] = []
  const fetch = (async (input: string, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input)
    const method = init.method ?? 'GET'
    let body: unknown
    if (init.body instanceof FormData) body = init.body
    else if (init.body) body = JSON.parse(String(init.body))
    requests.push({
      method,
      url: `${url.origin}${url.pathname}${url.search}`,
      body,
      auth: new Headers(init.headers).get('authorization'),
    })
    const r = route(method, url, body) ?? {}
    if (r.text !== undefined) return new Response(r.text, { status: r.status ?? 200 })
    return r.body === undefined
      ? new Response(null, { status: r.status ?? 200 })
      : new Response(JSON.stringify(r.body), {
          status: r.status ?? 200,
          headers: { 'content-type': 'application/json' },
        })
  }) as typeof globalThis.fetch
  const provider = createDaytonaProvider({ apiKey: 'key', apiUrl: API, fetch })
  return { provider, requests }
}

function sandbox(state: string, extra: Record<string, unknown> = {}) {
  return {
    id: 'sb1',
    state,
    labels: { t: '1' },
    buildInfo: { dockerfileContent: 'FROM node:22\n' },
    createdAt: 'C',
    autoDestroyAt: '2030-01-01T00:00:00.000Z',
    toolboxProxyUrl: TOOLBOX,
    ...extra,
  }
}

describe('daytona provider', () => {
  it('builds from the image, deletes instead of stopping, and waits until started', async () => {
    let polls = 0
    const { provider, requests } = stub((method, url) => {
      if (method === 'POST' && url.pathname === '/api/sandbox')
        return { body: sandbox('pending_build') }
      if (url.pathname === '/api/sandbox/sb1')
        return { body: sandbox(++polls < 2 ? 'starting' : 'started') }
    })
    const info = await provider.create({
      image: 'node:22',
      entrypoint: ['npm', 'start'],
      resource: { cpu: '500m', memory: '1536Mi' },
      timeoutSeconds: 90,
      metadata: { t: '1' },
    })
    expect(info).toEqual({
      id: 'sb1',
      status: 'running',
      image: 'node:22',
      createdAt: 'C',
      expiresAt: '2030-01-01T00:00:00.000Z',
      metadata: { t: '1' },
    })
    expect(requests[0].auth).toBe('Bearer key')
    expect(requests[0].body).toEqual({
      buildInfo: { dockerfileContent: 'FROM node:22\nENTRYPOINT ["npm","start"]\n' },
      env: {},
      labels: { t: '1', 'neu-sandbox-mcp.image': 'node:22' },
      public: false,
      cpu: 1,
      memory: 2,
      ttlMinutes: 2,
      autoStopInterval: 0,
      autoDeleteInterval: 0,
    })
  }, 10_000)

  it('fails create when the build fails', async () => {
    const { provider } = stub((method) =>
      method === 'POST'
        ? { body: sandbox('build_failed', { errorReason: 'bad image' }) }
        : undefined,
    )
    await expect(provider.create({ image: 'nope' })).rejects.toThrow('bad image')
  })

  it('rejects an image reference that would break the Dockerfile', async () => {
    const { provider } = stub(() => undefined)
    await expect(provider.create({ image: 'x\nRUN evil' })).rejects.toThrow('Invalid image')
  })

  it('treats a destroyed or missing sandbox as gone', async () => {
    const { provider } = stub((_, url) =>
      url.pathname.endsWith('/gone') ? { status: 404, body: {} } : { body: sandbox('destroyed') },
    )
    expect(await provider.get('gone')).toBeNull()
    expect(await provider.get('sb1')).toBeNull()
  })

  it('lists by labels across pages', async () => {
    const { provider, requests } = stub((_, url) =>
      url.searchParams.get('cursor')
        ? {
            body: {
              items: [
                sandbox('stopped', {
                  id: 'b',
                  buildInfo: undefined,
                  labels: { t: '1', 'neu-sandbox-mcp.image': 'img:b' },
                }),
              ],
              nextCursor: null,
            },
          }
        : { body: { items: [sandbox('started', { id: 'a' })], nextCursor: 'n' } },
    )
    const items = await provider.list({ metadata: { t: '1' } })
    expect(items.map((s) => [s.id, s.status, s.image, s.metadata])).toEqual([
      ['a', 'running', 'node:22', { t: '1' }],
      ['b', 'stopped', 'img:b', { t: '1' }],
    ])
    expect(new URL(requests[0].url).searchParams.get('labels')).toBe('{"t":"1"}')
  })

  it('renews by re-anchoring the TTL to the extended expiry', async () => {
    const soon = new Date(Date.now() + 10 * 60_000).toISOString()
    const { provider, requests } = stub((method) =>
      method === 'POST'
        ? { body: sandbox('started', { autoDestroyAt: 'NEW' }) }
        : { body: sandbox('started', { autoDestroyAt: soon }) },
    )
    expect(await provider.renew?.('sb1', 600)).toEqual({ expiresAt: 'NEW' })
    expect(requests.at(-1)?.url).toBe(`${API}/sandbox/sb1/ttl/20`)
  })

  it('runs foreground commands through the toolbox, output in stdout', async () => {
    const { provider, requests } = stub((_method, url) => {
      if (url.pathname === '/api/sandbox/sb1/toolbox-proxy-url')
        return { body: { url: `${TOOLBOX}/` } }
      if (url.pathname.endsWith('/process/execute')) return { body: { exitCode: 3, result: 'out' } }
    })
    expect(
      await provider.exec('sb1', 'ls', { cwd: '/w', env: { A: '1' }, timeoutSeconds: 5 }),
    ).toEqual({
      stdout: 'out',
      stderr: '',
      exitCode: 3,
    })
    expect(requests.at(-1)).toMatchObject({
      url: `${TOOLBOX}/sb1/process/execute`,
      body: { command: 'ls', cwd: '/w', envs: { A: '1' }, timeout: 5 },
    })
  })

  it('reports a foreground timeout plainly', async () => {
    const { provider } = stub((_, url) => {
      if (url.pathname === '/api/sandbox/sb1/toolbox-proxy-url') return { body: { url: TOOLBOX } }
      return { status: 408, body: { code: 'PROCESS_EXECUTION_TIMEOUT' } }
    })
    await expect(provider.exec('sb1', 'sleep 9', { timeoutSeconds: 1 })).rejects.toThrow(
      'timed out after 1s',
    )
  })

  it('runs background commands in their own session and reads them whole', async () => {
    const { provider, requests } = stub((_method, url) => {
      if (url.pathname === '/api/sandbox/sb1/toolbox-proxy-url') return { body: { url: TOOLBOX } }
      if (url.pathname.endsWith('/exec')) return { body: { cmdId: 'c1' } }
      if (url.pathname.endsWith('/logs'))
        return { body: { output: 'all', stdout: 'a', stderr: 'l' } }
      if (url.pathname.includes('/command/')) return { body: { id: 'c1', exitCode: 0 } }
    })
    const commands = provider.commands
    if (commands?.kind !== 'snapshot') throw new Error('expected snapshot logs')

    const { commandId } = await commands.start('sb1', "echo 'hi'", {
      cwd: '/w',
      env: { A: "x'y" },
      timeoutSeconds: 9,
    })
    const session = requests[1].body as { sessionId: string }
    expect(commandId).toBe(`${session.sessionId}.c1`)
    expect(requests[2].body).toEqual({
      command: `cd '/w' && export A='x'\\''y' && timeout 9 sh -c 'echo '\\''hi'\\'''`,
      runAsync: true,
    })

    expect(await commands.status('sb1', commandId)).toMatchObject({ running: false, exitCode: 0 })
    expect(await commands.logs('sb1', commandId)).toEqual({ content: 'all' })
    await commands.interrupt?.('sb1', commandId)
    expect(requests.at(-1)).toMatchObject({
      method: 'DELETE',
      url: `${TOOLBOX}/sb1/process/session/${session.sessionId}`,
    })
  })

  it('reads a line range and maps directory entries', async () => {
    const { provider } = stub((_, url) => {
      if (url.pathname === '/api/sandbox/sb1/toolbox-proxy-url') return { body: { url: TOOLBOX } }
      if (url.pathname.endsWith('/files/download')) return { text: 'a\nb\nc\nd' }
      if (url.pathname.endsWith('/files')) {
        return { body: [{ name: 'x', isDir: true, size: 0, modTime: 'M' }] }
      }
    })
    expect(await provider.files.read('sb1', '/f', { offset: 2, limit: 2 })).toBe('b\nc')
    expect(await provider.files.listDirectory?.('sb1', '/d/')).toEqual([
      { path: '/d/x', type: 'directory', size: 0, modifiedAt: 'M' },
    ])
  })

  it('hands out signed preview URLs by default', async () => {
    const { provider, requests } = stub(() => ({ body: { url: 'https://3000-signed.test' } }))
    expect(provider.preview?.kind).toBe('signed')
    const r = await provider.preview?.url('sb1', 3000)
    expect(r?.url).toBe('https://3000-signed.test')
    expect(r?.expiresAt).toBeTruthy()
    expect(requests[0].url).toBe(
      `${API}/sandbox/sb1/ports/3000/signed-preview-url?expiresInSeconds=3600`,
    )
  })
})

describe('quantities', () => {
  it('rounds Kubernetes quantities up to whole units', () => {
    expect(memoryGiB('4Gi')).toBe(4)
    expect(memoryGiB('512Mi')).toBe(1)
    expect(memoryGiB('3G')).toBe(3)
    expect(cpuCores('2')).toBe(2)
    expect(cpuCores('1500m')).toBe(2)
    expect(() => memoryGiB('lots')).toThrow()
  })
})
