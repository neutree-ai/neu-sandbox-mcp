import { createDaytonaProvider } from './providers/daytona'
import { createNapProvider } from './providers/nap'
import type { SandboxProvider } from './types'

type Env = Record<string, string | undefined>

function required(env: Env, backend: string, name: string): string {
  const value = env[name]
  if (!value) throw new Error(`Backend "${backend}" needs ${name}`)
  return value
}

/**
 * Build the provider the standalone server runs with. `NEU_SANDBOX_BACKEND`
 * picks the backend; each backend then reads its own variables.
 */
export function providerFromEnv(env: Env): SandboxProvider {
  const backend = env.NEU_SANDBOX_BACKEND ?? 'nap'
  switch (backend) {
    case 'nap':
      return createNapProvider({
        baseUrl: required(env, backend, 'NAP_SANDBOX_URL'),
        token: required(env, backend, 'NAP_SANDBOX_TOKEN'),
        previewBaseUrl: env.NAP_SANDBOX_PUBLIC_URL,
      })
    case 'daytona': {
      const preview = env.DAYTONA_PREVIEW
      if (preview && preview !== 'public' && preview !== 'signed') {
        throw new Error(`DAYTONA_PREVIEW must be "public" or "signed", not "${preview}"`)
      }
      return createDaytonaProvider({
        apiKey: required(env, backend, 'DAYTONA_API_KEY'),
        apiUrl: env.DAYTONA_API_URL,
        target: env.DAYTONA_TARGET,
        preview: preview as 'public' | 'signed' | undefined,
      })
    }
    default:
      throw new Error(`Unknown NEU_SANDBOX_BACKEND "${backend}". Supported: nap, daytona`)
  }
}
