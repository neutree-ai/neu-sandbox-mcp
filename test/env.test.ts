import { describe, expect, it } from 'vitest'
import { providerFromEnv } from '../src/env'

describe('providerFromEnv', () => {
  it('defaults to nap and needs its variables', () => {
    expect(() => providerFromEnv({})).toThrow('NAP_SANDBOX_URL')
    expect(() => providerFromEnv({ NAP_SANDBOX_URL: 'http://svc' })).toThrow('NAP_SANDBOX_TOKEN')
    const provider = providerFromEnv({ NAP_SANDBOX_URL: 'http://svc', NAP_SANDBOX_TOKEN: 't' })
    expect(provider.name).toBe('nap')
    expect(provider.preview).toBeUndefined()
  })

  it('enables previews with a public URL', () => {
    const provider = providerFromEnv({
      NAP_SANDBOX_URL: 'http://svc',
      NAP_SANDBOX_TOKEN: 't',
      NAP_SANDBOX_PUBLIC_URL: 'https://sandbox.example.com',
    })
    expect(provider.preview?.kind).toBe('public')
  })

  it('builds daytona with signed previews by default', () => {
    expect(() => providerFromEnv({ NEU_SANDBOX_BACKEND: 'daytona' })).toThrow('DAYTONA_API_KEY')
    const provider = providerFromEnv({ NEU_SANDBOX_BACKEND: 'daytona', DAYTONA_API_KEY: 'k' })
    expect(provider.name).toBe('daytona')
    expect(provider.preview?.kind).toBe('signed')
    expect(
      providerFromEnv({
        NEU_SANDBOX_BACKEND: 'daytona',
        DAYTONA_API_KEY: 'k',
        DAYTONA_PREVIEW: 'public',
      }).preview?.kind,
    ).toBe('public')
    expect(() =>
      providerFromEnv({
        NEU_SANDBOX_BACKEND: 'daytona',
        DAYTONA_API_KEY: 'k',
        DAYTONA_PREVIEW: 'x',
      }),
    ).toThrow('DAYTONA_PREVIEW')
  })

  it('rejects an unknown backend', () => {
    expect(() => providerFromEnv({ NEU_SANDBOX_BACKEND: 'nope' })).toThrow('Unknown')
  })
})
