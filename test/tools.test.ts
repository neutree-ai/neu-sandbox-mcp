import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server'
import { describe, expect, it } from 'vitest'
import { registerSandboxTools } from '../src/tools'
import type { SandboxProvider } from '../src/types'
import { capabilities, info, stubProvider } from './stub'

async function connect(provider: SandboxProvider, scope?: Record<string, string>) {
  const server = new McpServer({ name: 'test', version: '0' })
  registerSandboxTools(server, { provider, scope })
  const client = new Client({ name: 'test-client', version: '0' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(a), client.connect(b)])
  return client
}

async function toolNames(provider: SandboxProvider) {
  const { tools } = await (await connect(provider)).listTools()
  return tools.map((t) => t.name)
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args })
  const text = (result.content as { text: string }[])[0].text
  return { text, isError: result.isError === true }
}

const ALL_TOOLS = [
  'create_sandbox',
  'sandbox_renew',
  'list_sandboxes',
  'sandbox_run_command',
  'sandbox_get_command_status',
  'sandbox_get_command_logs',
  'sandbox_interrupt_command',
  'sandbox_read_file',
  'sandbox_list_directory',
  'sandbox_search_files',
  'sandbox_write_files',
  'sandbox_move_files',
  'sandbox_delete_files',
  'sandbox_create_directories',
  'sandbox_delete_directories',
  'sandbox_replace_contents',
  'sandbox_get_preview_url',
  'kill_sandbox',
]

const BASE_TOOLS = [
  'create_sandbox',
  'list_sandboxes',
  'sandbox_run_command',
  'sandbox_read_file',
  'sandbox_write_files',
  'kill_sandbox',
]

describe('tool registration follows the capabilities', () => {
  it('registers every tool for a backend that has everything', async () => {
    expect(await toolNames(stubProvider().provider)).toEqual(ALL_TOOLS)
  })

  it('registers only the base tools for a backend with only the base contract', async () => {
    const { provider } = stubProvider({
      renew: undefined,
      commands: undefined,
      preview: undefined,
      files: { read: async () => '', write: async () => {} },
    })
    expect(await toolNames(provider)).toEqual(BASE_TOOLS)
  })

  it('drops create_sandbox parameters the backend cannot honour', async () => {
    const { provider } = stubProvider({
      capabilities: { ...capabilities, resources: { perSandbox: false, requests: false } },
    })
    const { tools } = await (await connect(provider)).listTools()
    const props = tools.find((t) => t.name === 'create_sandbox')?.inputSchema.properties
    expect(Object.keys(props ?? {})).toEqual(['image', 'timeout_seconds', 'env'])
  })

  it('drops the background parameter when there are no background commands', async () => {
    const { provider } = stubProvider({ commands: undefined })
    const { tools } = await (await connect(provider)).listTools()
    const run = tools.find((t) => t.name === 'sandbox_run_command')
    expect(run?.inputSchema.properties).not.toHaveProperty('background')
    expect(run?.description).toContain('nohup')
  })

  it('on a stream backend, keeps background starts but offers no status or logs', async () => {
    const { provider } = stubProvider({
      commands: {
        kind: 'stream',
        start: async () => ({ commandId: 'c' }),
        interrupt: async () => {},
      },
    })
    const client = await connect(provider)
    const { tools } = await client.listTools()
    const names = tools.map((t) => t.name)
    expect(names).not.toContain('sandbox_get_command_status')
    expect(names).not.toContain('sandbox_get_command_logs')
    expect(names).toContain('sandbox_interrupt_command')
    expect(tools.find((t) => t.name === 'sandbox_run_command')?.description).toContain(
      'redirect it to a file',
    )
  })

  it('on a snapshot backend, returns the log tail without a cursor parameter', async () => {
    const { provider } = stubProvider({
      commands: {
        kind: 'snapshot',
        start: async () => ({ commandId: 'c' }),
        status: async (_id, commandId) => ({ commandId, running: false, exitCode: 0 }),
        logs: async () => ({ content: 'x'.repeat(70 * 1024) }),
      },
    })
    const client = await connect(provider)
    const { tools } = await client.listTools()
    const logs = tools.find((t) => t.name === 'sandbox_get_command_logs')
    expect(logs?.inputSchema.properties).not.toHaveProperty('cursor')
    const { text } = await call(client, 'sandbox_get_command_logs', {
      sandbox_id: 's',
      command_id: 'c',
    })
    const body = JSON.parse(text)
    expect(body.truncated).toBe(true)
    expect(body.total_bytes).toBe(70 * 1024)
    expect(body.content).toHaveLength(64 * 1024)
  })

  it('offers no preview tool to the agent when previews need headers', async () => {
    const { provider } = stubProvider({
      preview: { kind: 'header', websocket: false, url: async () => ({ url: 'u' }) },
    })
    expect(await toolNames(provider)).not.toContain('sandbox_get_preview_url')
  })

  it('describes signed previews with their expiry', async () => {
    const { provider } = stubProvider({
      preview: {
        kind: 'signed',
        maxSeconds: 3600,
        websocket: true,
        url: async () => ({ url: 'https://signed', expiresAt: 'X' }),
      },
    })
    const client = await connect(provider)
    const { tools } = await client.listTools()
    expect(tools.find((t) => t.name === 'sandbox_get_preview_url')?.description).toContain(
      'expires_at',
    )
    const { text } = await call(client, 'sandbox_get_preview_url', { sandbox_id: 's', port: 80 })
    expect(JSON.parse(text)).toEqual({
      sandbox_id: 's',
      port: 80,
      url: 'https://signed',
      expires_at: 'X',
    })
  })

  it('mentions the image registration requirement', async () => {
    const { provider } = stubProvider({
      capabilities: { ...capabilities, image: { source: 'registered', entrypoint: 'image' } },
    })
    const { tools } = await (await connect(provider)).listTools()
    expect(tools.find((t) => t.name === 'create_sandbox')?.description).toContain('registered')
  })
})

describe('tool behaviour', () => {
  it('runs a foreground command and reports in snake_case', async () => {
    const { provider, sandboxes } = stubProvider()
    sandboxes.set('s1', info('s1'))
    const { text } = await call(await connect(provider), 'sandbox_run_command', {
      sandbox_id: 's1',
      command: 'ls',
      env: [{ name: 'A', value: '1' }],
    })
    expect(JSON.parse(text)).toEqual({
      stdout: 'out',
      stderr: '',
      exit_code: 0,
      execution_time_ms: 5,
    })
  })

  it('starts a background command and returns its ID', async () => {
    const { provider, calls } = stubProvider()
    const { text } = await call(await connect(provider), 'sandbox_run_command', {
      sandbox_id: 's1',
      command: 'npm run dev',
      background: true,
    })
    expect(JSON.parse(text)).toMatchObject({ command_id: 'c1', background: true })
    expect(calls).toContainEqual(['start', 's1', 'npm run dev'])
  })

  it('passes a line range through only when one was asked for', async () => {
    const { provider, calls } = stubProvider()
    const client = await connect(provider)
    await call(client, 'sandbox_read_file', { sandbox_id: 's', path: '/a' })
    await call(client, 'sandbox_read_file', { sandbox_id: 's', path: '/a', offset: 2, limit: 3 })
    expect(calls.filter((c) => c[0] === 'read')).toEqual([
      ['read', 's', '/a', undefined],
      ['read', 's', '/a', { offset: 2, limit: 3 }],
    ])
  })

  it('lists sandboxes with normalized fields', async () => {
    const { provider, sandboxes } = stubProvider()
    sandboxes.set('s1', info('s1', { k: 'v' }))
    const { text } = await call(await connect(provider), 'list_sandboxes')
    expect(JSON.parse(text)).toEqual({
      items: [
        {
          id: 's1',
          status: 'running',
          image: 'node:22',
          created_at: 'C',
          expires_at: 'E',
          metadata: { k: 'v' },
        },
      ],
    })
  })
})

describe('scope', () => {
  it('tags created sandboxes and refuses IDs outside the scope', async () => {
    const { provider, calls, sandboxes } = stubProvider()
    sandboxes.set('other', info('other', { workspace_id: 'ws2' }))
    const client = await connect(provider, { workspace_id: 'ws1' })

    const created = JSON.parse(
      (await call(client, 'create_sandbox', { image: 'node:22' })).text,
    ) as { sandbox_id: string }
    expect(calls[0]).toEqual([
      'create',
      expect.objectContaining({ metadata: { workspace_id: 'ws1' } }),
    ])

    const listed = JSON.parse((await call(client, 'list_sandboxes')).text)
    expect(listed.items.map((s: { id: string }) => s.id)).toEqual([created.sandbox_id])

    for (const [name, args] of [
      ['kill_sandbox', {}],
      ['sandbox_run_command', { command: 'ls' }],
      ['sandbox_read_file', { path: '/etc/passwd' }],
      ['sandbox_renew', { extend_seconds: 60 }],
      ['sandbox_get_preview_url', { port: 80 }],
    ] as const) {
      const result = await call(client, name, { sandbox_id: 'other', ...args })
      expect(result.isError, name).toBe(true)
      expect(result.text, name).toContain('not found')
    }
    expect(sandboxes.has('other')).toBe(true)
  })

  it('refuses a scope on a backend that cannot tag', () => {
    const { provider } = stubProvider({ capabilities: { ...capabilities, metadata: false } })
    const server = new McpServer({ name: 'test', version: '0' })
    expect(() => registerSandboxTools(server, { provider, scope: { a: 'b' } })).toThrow(
      'cannot be confined',
    )
  })
})
