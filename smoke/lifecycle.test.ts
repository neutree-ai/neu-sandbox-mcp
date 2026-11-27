import { afterAll, expect, it } from 'vitest'
import { providerFromEnv } from '../src/env'
import type { SandboxInfo } from '../src/types'

// Runs against a real backend, chosen and configured through the same
// environment variables as the standalone server. Every backend must pass it.
// SMOKE_IMAGE overrides the image, for backends that need a registered one.
const provider = providerFromEnv(process.env)
const { capabilities, commands, files, preview } = provider
const image = process.env.SMOKE_IMAGE ?? 'debian:bookworm-slim'
const tags = capabilities.metadata ? { neu_sandbox_smoke: `run-${Date.now()}` } : undefined

let sandbox: SandboxInfo | undefined

afterAll(async () => {
  if (sandbox) await provider.kill(sandbox.id)
})

async function waitFor<T>(what: string, fn: () => Promise<T | null | undefined | false>) {
  const deadline = Date.now() + 120_000
  while (Date.now() < deadline) {
    const result = await fn().catch(() => null)
    if (result) return result
    await new Promise((r) => setTimeout(r, 2_000))
  }
  throw new Error(`Timed out waiting for ${what}`)
}

it(`${provider.name}: creates a sandbox that runs commands`, async () => {
  sandbox = await provider.create({ image, timeoutSeconds: 300, metadata: tags })
  expect(sandbox.id).toBeTruthy()
  const id = sandbox.id

  const result = await waitFor('the first command', async () => {
    const r = await provider.exec(id, 'echo hello')
    return r.exitCode === 0 ? r : null
  })
  expect(result.stdout.trim()).toBe('hello')
})

it(`${provider.name}: lists the sandbox by its tags`, async () => {
  if (!tags) return
  const listed = await provider.list({ metadata: tags })
  expect(listed.map((s) => s.id)).toEqual([sandbox!.id])
  expect(listed[0].metadata).toMatchObject(tags)
})

it(`${provider.name}: writes and reads a file`, async () => {
  const id = sandbox!.id
  await files.write(id, [{ path: '/tmp/smoke/a.txt', content: 'one\ntwo\nthree\n' }])
  expect(await files.read(id, '/tmp/smoke/a.txt')).toContain('two')
  expect((await files.read(id, '/tmp/smoke/a.txt', { offset: 2, limit: 1 })).trim()).toBe('two')
  if (files.listDirectory) {
    const entries = await files.listDirectory(id, '/tmp/smoke')
    expect(entries.map((e) => e.path)).toContain('/tmp/smoke/a.txt')
  }
})

it(`${provider.name}: runs a background command`, async () => {
  if (!commands) return
  const id = sandbox!.id
  const { commandId } = await commands.start(id, 'echo started; sleep 2; echo done')
  expect(commandId).toBeTruthy()
  if (commands.kind === 'stream') return

  const status = await waitFor('the command to finish', async () => {
    const s = await commands.status(id, commandId)
    return s.running ? null : s
  })
  expect(status.exitCode).toBe(0)
  const logs = await commands.logs(id, commandId)
  expect(logs.content).toContain('done')
  if (commands.kind === 'cursor') expect(logs.cursor).toBeTypeOf('number')
})

it(`${provider.name}: interrupts a background command`, async () => {
  if (!commands?.interrupt || commands.kind === 'stream') return
  const id = sandbox!.id
  const { commandId } = await commands.start(id, 'sleep 300')
  await commands.interrupt(id, commandId)
  await waitFor('the command to stop', async () => {
    const s = await commands.status(id, commandId).catch(() => null)
    // A backend may forget an interrupted command; that also means it stopped.
    if (!s) return true
    return !s.running
  })
  // Slim images have no ps; read every process's command line from /proc.
  const ps = await provider.exec(
    id,
    "for p in /proc/[0-9]*; do tr '\\0' ' ' < $p/cmdline 2>/dev/null; echo; done",
  )
  expect(ps.stdout).not.toMatch(/^sleep 300/m)
})

it(`${provider.name}: resolves a preview URL`, async () => {
  if (!preview) return
  const { url } = await preview.url(sandbox!.id, 8080)
  expect(url).toMatch(/^https?:\/\//)
})

it(`${provider.name}: renews the sandbox`, async () => {
  if (!provider.renew) return
  const { expiresAt } = await provider.renew(sandbox!.id, 60)
  expect(new Date(expiresAt).getTime()).toBeGreaterThan(Date.now())
})
