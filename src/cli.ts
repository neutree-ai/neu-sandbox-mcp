#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/server'
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import { providerFromEnv } from './env'
import { registerSandboxTools } from './tools'
import type { SandboxProvider } from './types'

let provider: SandboxProvider
try {
  provider = providerFromEnv(process.env)
} catch (e) {
  console.error(`neu-sandbox-mcp: ${e instanceof Error ? e.message : e}`)
  process.exit(1)
}

const server = new McpServer({ name: 'neu-sandbox-mcp', version: '0.1.0' })
registerSandboxTools(server, { provider })
await server.connect(new StdioServerTransport())
