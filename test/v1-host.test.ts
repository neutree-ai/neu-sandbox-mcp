import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { expect, it } from 'vitest'
import { registerSandboxTools } from '../src/tools'
import { stubProvider } from './stub'

it('registers and serves the tools on a server from SDK v1', async () => {
  const server = new McpServer({ name: 'test', version: '0' })
  registerSandboxTools(server, { provider: stubProvider().provider })
  const client = new Client({ name: 'test-client', version: '0' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(a), client.connect(b)])

  const { tools } = await client.listTools()
  expect(tools[0].name).toBe('create_sandbox')
  expect(tools[0].inputSchema.properties).toHaveProperty('resource_requests')

  const result = await client.callTool({ name: 'create_sandbox', arguments: { image: 'node:22' } })
  const text = (result.content as { text: string }[])[0].text
  expect(JSON.parse(text)).toMatchObject({ sandbox_id: 's1', status: 'running' })
})
