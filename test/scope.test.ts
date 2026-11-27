import { describe, expect, it } from 'vitest'
import { unsupportedCreateOptions } from '../src/capabilities'
import { SandboxNotFoundError, scopeProvider } from '../src/scope'
import { info, stubProvider } from './stub'

describe('scopeProvider', () => {
  it('returns the provider unchanged for an empty scope', () => {
    const { provider } = stubProvider()
    expect(scopeProvider(provider, {})).toBe(provider)
  })

  it('keeps caller metadata but lets the scope win', async () => {
    const { provider, calls } = stubProvider()
    await scopeProvider(provider, { t: '1' }).create({ image: 'x', metadata: { t: '2', k: 'v' } })
    expect(calls[0]).toEqual(['create', { image: 'x', metadata: { t: '1', k: 'v' } }])
  })

  it('hides out-of-scope sandboxes from get and guards file and command calls', async () => {
    const { provider, sandboxes } = stubProvider()
    sandboxes.set('in', info('in', { t: '1' }))
    sandboxes.set('out', info('out', { t: '2' }))
    const scoped = scopeProvider(provider, { t: '1' })

    expect(await scoped.get('out')).toBeNull()
    expect((await scoped.get('in'))?.id).toBe('in')
    await expect(scoped.files.read('out', '/a')).rejects.toBeInstanceOf(SandboxNotFoundError)
    const commands = scoped.commands
    if (commands?.kind !== 'cursor') throw new Error('the stub reads logs by cursor')
    expect(commands.kind).toBe('cursor')
    await expect(commands.logs('out', 'c')).rejects.toBeInstanceOf(SandboxNotFoundError)
    await expect(scoped.files.read('in', '/a')).resolves.toBe('text')
  })

  it('checks each sandbox once, and not at all for one it created', async () => {
    const { provider, sandboxes } = stubProvider()
    sandboxes.set('in', info('in', { t: '1' }))
    let gets = 0
    const counting = {
      ...provider,
      get: (id: string) => {
        gets++
        return provider.get(id)
      },
    }
    const scoped = scopeProvider(counting, { t: '1' })

    await scoped.exec('in', 'ls')
    await scoped.files.read('in', '/a')
    expect(gets).toBe(1)

    const created = await scoped.create({ image: 'x' })
    await scoped.exec(created.id, 'ls')
    expect(gets).toBe(1)
  })

  it('keeps optional members absent', () => {
    const { provider } = stubProvider({
      renew: undefined,
      commands: undefined,
      preview: undefined,
      files: { read: async () => '', write: async () => {} },
    })
    const scoped = scopeProvider(provider, { t: '1' })
    expect(scoped.renew).toBeUndefined()
    expect(scoped.commands).toBeUndefined()
    expect(scoped.preview).toBeUndefined()
    expect(Object.keys(scoped.files).sort()).toEqual(['read', 'write'])
  })
})

describe('unsupportedCreateOptions', () => {
  it('names the options the backend cannot honour', () => {
    const caps = {
      image: { source: 'any', entrypoint: 'image' },
      resources: { perSandbox: false, requests: false },
      timeout: { kind: 'absolute', defaultSeconds: 60 },
      metadata: true,
    } as const
    expect(
      unsupportedCreateOptions(caps, {
        image: 'x',
        resource: { cpu: '1' },
        resourceRequests: { cpu: '1' },
        entrypoint: ['a'],
      }),
    ).toEqual(['resource', 'resourceRequests', 'entrypoint'])
    expect(unsupportedCreateOptions(caps, { image: 'x', env: { A: '1' } })).toEqual([])
  })
})
