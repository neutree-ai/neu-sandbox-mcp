import type { SandboxProvider } from './types'

export class SandboxNotFoundError extends Error {
  constructor(id: string) {
    super(`Sandbox ${id} not found`)
    this.name = 'SandboxNotFoundError'
  }
}

// The methods that take a sandbox ID as their first argument, per member.
const PROVIDER_METHODS = ['kill', 'renew', 'exec'] as const
const FILE_METHODS = [
  'read',
  'write',
  'listDirectory',
  'search',
  'replace',
  'move',
  'remove',
  'makeDirectories',
  'removeDirectories',
] as const
const COMMAND_METHODS = ['start', 'status', 'logs', 'interrupt'] as const
const PREVIEW_METHODS = ['url'] as const

type Methods<T> = {
  [K in keyof T]-?: T[K] extends ((...args: any[]) => any) | undefined ? K : never
}[keyof T]

// Fails to compile when an ID-taking method is added to the interfaces but not
// to the lists above; an unlisted method would otherwise skip the scope check.
type Unlisted =
  | Exclude<Methods<SandboxProvider>, 'create' | 'get' | 'list' | (typeof PROVIDER_METHODS)[number]>
  | Exclude<Methods<SandboxProvider['files']>, (typeof FILE_METHODS)[number]>
  | Exclude<Methods<NonNullable<SandboxProvider['commands']>>, (typeof COMMAND_METHODS)[number]>
  | Exclude<Methods<NonNullable<SandboxProvider['preview']>>, (typeof PREVIEW_METHODS)[number]>
const allListed: [Unlisted] extends [never] ? true : never = true
void allListed

/**
 * Confine a provider to one tenant. Every sandbox it creates carries the
 * `scope` tags, `list` returns only sandboxes that carry them, and any call
 * given a sandbox ID fails with `SandboxNotFoundError` unless that sandbox
 * carries them.
 *
 * When tenants share a backend's credentials, the tags are the only thing that
 * tells their sandboxes apart: a sandbox ID alone proves nothing about who owns
 * it. Hosts serving several tenants should hand out only scoped providers.
 */
export function scopeProvider(
  provider: SandboxProvider,
  scope: Record<string, string>,
): SandboxProvider {
  if (Object.keys(scope).length === 0) return provider
  if (!provider.capabilities.metadata) {
    throw new Error(
      `Provider "${provider.name}" cannot tag sandboxes with metadata, so it cannot be confined to a scope`,
    )
  }

  const inScope = (metadata: Record<string, string>) =>
    Object.entries(scope).every(([k, v]) => metadata[k] === v)

  // A sandbox's tags are set when it is created and never change, so an ID
  // confirmed once stays confirmed for the life of this provider.
  const confirmed = new Set<string>()

  async function check(id: string): Promise<void> {
    if (confirmed.has(id)) return
    const info = await provider.get(id)
    if (!info || !inScope(info.metadata)) throw new SandboxNotFoundError(id)
    confirmed.add(id)
  }

  /**
   * Copy the listed methods of `target`, each made to check the sandbox ID (its
   * first argument) first. Methods the target lacks stay absent, so optional
   * operations keep declaring themselves by presence; other fields (such as a
   * member's `kind`) are kept as they are.
   */
  function guarded<T extends object>(target: T, methods: readonly string[]): T {
    const out: Record<string, unknown> = { ...(target as Record<string, unknown>) }
    for (const key of methods) {
      const method = (target as Record<string, unknown>)[key]
      if (typeof method !== 'function') continue
      out[key] = async (id: string, ...rest: unknown[]) => {
        await check(id)
        return method.call(target, id, ...rest)
      }
    }
    return out as T
  }

  const { commands, preview } = provider

  return {
    ...guarded(provider, PROVIDER_METHODS),

    async create(opts) {
      const info = await provider.create({ ...opts, metadata: { ...opts.metadata, ...scope } })
      confirmed.add(info.id)
      return info
    },

    async get(id) {
      const info = await provider.get(id)
      return info && inScope(info.metadata) ? info : null
    },

    list: (opts) => provider.list({ metadata: { ...opts?.metadata, ...scope } }),

    files: guarded(provider.files, FILE_METHODS),
    ...(commands ? { commands: guarded(commands, COMMAND_METHODS) } : {}),
    ...(preview ? { preview: guarded(preview, PREVIEW_METHODS) } : {}),
  }
}
