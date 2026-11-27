import type { CreateSandboxOptions, SandboxCapabilities } from './types'

/**
 * The create options a backend cannot honour, by name. The tools never offer
 * them; a host taking create options from elsewhere (its own API) checks here
 * and refuses rather than have them silently dropped.
 */
export function unsupportedCreateOptions(
  capabilities: SandboxCapabilities,
  opts: CreateSandboxOptions,
): string[] {
  const unsupported: string[] = []
  if (opts.resource && !capabilities.resources.perSandbox) unsupported.push('resource')
  if (opts.resourceRequests && !capabilities.resources.requests) {
    unsupported.push('resourceRequests')
  }
  if (opts.entrypoint && capabilities.image.entrypoint !== 'override') {
    unsupported.push('entrypoint')
  }
  return unsupported
}
