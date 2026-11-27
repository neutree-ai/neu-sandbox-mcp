import { z } from 'zod'
import { scopeProvider } from './scope'
import type { CommandLogs, SandboxFiles, SandboxInfo, SandboxProvider } from './types'

export interface SandboxToolsOptions {
  provider: SandboxProvider
  /**
   * Tags that confine the tools to one tenant: stamped on every sandbox they
   * create, the filter for every list, and checked on every sandbox ID.
   */
  scope?: Record<string, string>
}

/**
 * The part of an MCP server the tools need. It is declared here with loose
 * parameters, not taken from an SDK, so a host on either SDK generation can
 * pass its own `McpServer`.
 */
export interface ToolRegistrar {
  registerTool(name: string, config: any, handler: any): unknown
}

type ToolResult = { content: unknown[]; isError?: true }

function textResult(text: string): ToolResult {
  return { content: [{ type: 'text' as const, text }] }
}

function errorResult(text: string): ToolResult {
  return { ...textResult(text), isError: true }
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/** `3600` → `1 hour`, `5400` → `90 minutes`. */
function duration(seconds: number): string {
  const [n, unit] =
    seconds % 3600 === 0
      ? [seconds / 3600, 'hour']
      : seconds % 60 === 0
        ? [seconds / 60, 'minute']
        : [seconds, 'second']
  return `${n} ${unit}${n === 1 ? '' : 's'}`
}

function sandboxJson(info: SandboxInfo) {
  return {
    id: info.id,
    status: info.status,
    image: info.image,
    created_at: info.createdAt,
    expires_at: info.expiresAt,
    metadata: info.metadata,
  }
}

const envSchema = z
  .array(
    z.object({
      name: z.string().describe('Variable name'),
      value: z.string().describe('Variable value'),
    }),
  )
  .optional()

function envRecord(env: { name: string; value: string }[] | undefined) {
  return env ? Object.fromEntries(env.map((e) => [e.name, e.value])) : undefined
}

/**
 * Drop the fields a backend cannot honour. The handler keeps the full type,
 * where a dropped field is simply always undefined.
 */
function without<T extends z.ZodObject>(schema: T, drop: Record<string, boolean>): T {
  const mask = Object.fromEntries(Object.entries(drop).filter(([, d]) => d)) as Record<string, true>
  return (Object.keys(mask).length ? schema.omit(mask as never) : schema) as T
}

const sandboxId = z.string().describe('ID of the target sandbox')
const commandId = z.string().describe('command_id returned by sandbox_run_command')

/**
 * On a `snapshot` backend every read returns the whole log, so only its tail
 * goes back to the agent.
 */
const SNAPSHOT_TAIL_BYTES = 64 * 1024

function tail(logs: CommandLogs) {
  const bytes = Buffer.from(logs.content)
  const truncated = bytes.byteLength > SNAPSHOT_TAIL_BYTES
  return {
    content: truncated
      ? bytes.subarray(bytes.byteLength - SNAPSHOT_TAIL_BYTES).toString()
      : logs.content,
    total_bytes: bytes.byteLength,
    truncated,
  }
}

/** File tools that take a list of paths and report how many they handled. */
const PATH_TOOLS: Array<{
  name: string
  title: string
  description: (files: SandboxFiles) => string
  paths: string
  method: 'remove' | 'makeDirectories' | 'removeDirectories'
  failure: string
}> = [
  {
    name: 'sandbox_delete_files',
    title: 'Delete Files from Sandbox',
    description: (files) =>
      `Delete one or more files.${files.removeDirectories ? ' For directories use sandbox_delete_directories.' : ''}`,
    paths: 'Absolute file paths to delete',
    method: 'remove',
    failure: 'deleting files',
  },
  {
    name: 'sandbox_create_directories',
    title: 'Create Directories in Sandbox',
    description: () =>
      'Create directories. Not needed before sandbox_write_files, which creates parents on its own.',
    paths: 'Absolute directory paths to create',
    method: 'makeDirectories',
    failure: 'creating directories',
  },
  {
    name: 'sandbox_delete_directories',
    title: 'Delete Directories from Sandbox',
    description: () => 'Delete directories and everything inside them.',
    paths: 'Absolute directory paths to delete',
    method: 'removeDirectories',
    failure: 'deleting directories',
  },
]

/**
 * Register the sandbox tools the provider can serve. Returns the provider the
 * tools act through — confined to `scope` when one is given — so a host can
 * add tools of its own on the same footing.
 */
export function registerSandboxTools(
  server: ToolRegistrar,
  { provider: unscoped, scope }: SandboxToolsOptions,
): SandboxProvider {
  const provider = scopeProvider(unscoped, scope ?? {})
  const { capabilities, commands, files, preview } = provider
  const renew = provider.renew?.bind(provider)
  const { image, resources, timeout } = capabilities

  /**
   * Register one tool. The handler returns the value to send back as JSON (or
   * a string, sent as is); a throw becomes an error result that starts with
   * `Error <failure>:`.
   */
  const registerTool = <Schema extends z.ZodType>(
    name: string,
    config: { title: string; description: string; inputSchema: Schema },
    failure: string,
    handler: (args: z.infer<Schema>) => Promise<unknown>,
  ) =>
    server.registerTool(name, config, async (args: z.infer<Schema>): Promise<ToolResult> => {
      try {
        const result = await handler(args)
        return textResult(typeof result === 'string' ? result : JSON.stringify(result))
      } catch (e) {
        return errorResult(`Error ${failure}: ${message(e)}`)
      }
    })

  const limits =
    timeout.maxSeconds != null
      ? `(default ${duration(timeout.defaultSeconds)}, max ${duration(timeout.maxSeconds)})`
      : `(default ${duration(timeout.defaultSeconds)})`
  const expiry =
    timeout.kind === 'idle'
      ? `The sandbox is reclaimed once it has been idle for the timeout ${limits}.`
      : `The sandbox auto-expires after the timeout ${limits}.`
  const imageNote =
    image.source === 'registered'
      ? '\nOnly images registered with the sandbox backend beforehand can be used; an unregistered image fails to start.'
      : ''

  registerTool(
    'create_sandbox',
    {
      title: 'Create Sandbox',
      description: `Create an isolated sandbox environment with a specified container image.
Returns a sandbox_id for use with other sandbox tools.
${expiry}${renew ? ' Extend it with sandbox_renew.' : ''}${imageNote}
For coding tasks (e.g. git clone, npm install, dev server), use a longer timeout like 21600 (6h) or 86400 (24h)${resources.perSandbox ? ' and higher resources (cpu: "2", memory: "4Gi")' : ''}.`,
      inputSchema: without(
        z.object({
          image: z
            .string()
            .describe('Container image URI, e.g. "node:22-bookworm", "python:3.12-bookworm"'),
          resource: z
            .object({
              cpu: z.string().optional().describe('CPU limit, e.g. "500m", "1"'),
              memory: z.string().optional().describe('Memory limit, e.g. "512Mi", "1Gi"'),
            })
            .optional()
            .describe('Resource limits for the sandbox'),
          resource_requests: z
            .object({
              cpu: z.string().optional().describe('CPU request, e.g. "100m"'),
              memory: z.string().optional().describe('Memory request, e.g. "128Mi"'),
            })
            .optional()
            .describe(
              'Resource requests, reserved against node capacity. Defaults to the same values as `resource` (limits). Set them lower for a sandbox that idles between bursts, so it stops holding its full limit. Ignored by older sandbox runtimes, in which case requests stay equal to limits.',
            ),
          timeout_seconds: z
            .number()
            .optional()
            .describe(
              `Sandbox timeout in seconds (default: ${timeout.defaultSeconds}${timeout.maxSeconds != null ? `, max: ${timeout.maxSeconds}` : ''}).`,
            ),
          env: envSchema.describe('Environment variables to inject into the sandbox'),
        }),
        { resource: !resources.perSandbox, resource_requests: !resources.requests },
      ),
    },
    'creating sandbox',
    async (args) => {
      const info = await provider.create({
        image: args.image,
        timeoutSeconds: args.timeout_seconds,
        resource: args.resource,
        resourceRequests: args.resource_requests,
        env: envRecord(args.env),
      })
      return {
        sandbox_id: info.id,
        status: info.status,
        image: args.image,
        expires_at: info.expiresAt,
        created_at: info.createdAt,
      }
    },
  )

  if (renew) {
    registerTool(
      'sandbox_renew',
      {
        title: 'Renew Sandbox',
        description:
          'Extend a sandbox expiry. Use this instead of creating a replacement when a task runs longer than the original timeout.',
        inputSchema: z.object({
          sandbox_id: sandboxId,
          extend_seconds: z
            .number()
            .int()
            .positive()
            .describe(
              'Seconds to add to the current expiry (e.g. 3600 for one more hour). An already-expired sandbox extends from now.',
            ),
        }),
      },
      'renewing sandbox',
      async ({ sandbox_id, extend_seconds }) => {
        const result = await renew(sandbox_id, extend_seconds)
        return { sandbox_id, expires_at: result.expiresAt }
      },
    )
  }

  registerTool(
    'list_sandboxes',
    {
      title: 'List Sandboxes',
      description: scope
        ? 'List all sandboxes owned by the current workspace.'
        : 'List all sandboxes.',
      inputSchema: z.object({}),
    },
    'listing sandboxes',
    async () => ({ items: (await provider.list()).map(sandboxJson) }),
  )

  const followUp =
    commands?.kind === 'stream'
      ? ' Its output is not kept: redirect it to a file (e.g. `cmd > /tmp/out.log 2>&1`) and read that file later.'
      : ` Follow it with sandbox_get_command_logs / sandbox_get_command_status${commands?.interrupt ? ' and stop it with sandbox_interrupt_command' : ''}.`
  const backgroundNote = commands
    ? `By default this blocks until the command exits. For anything long-running (dev servers, builds, watchers) pass background: true — it returns a command_id immediately.${followUp}`
    : 'It blocks until the command exits. For a long-running server, start it detached (e.g. `nohup cmd > /tmp/out.log 2>&1 &`).'
  const previewNote = preview
    ? ' Then use sandbox_get_preview_url to reach a server you started.'
    : ''

  registerTool(
    'sandbox_run_command',
    {
      title: 'Run Command in Sandbox',
      description: `Execute a shell command inside a sandbox.
Returns stdout, stderr, exit_code, and execution_time_ms.
${backgroundNote}${previewNote}`,
      inputSchema: without(
        z.object({
          sandbox_id: sandboxId,
          command: z
            .string()
            .describe(
              'Shell command to execute, e.g. "python3 -c \'print(1+1)\'" or "ls -la /tmp"',
            ),
          cwd: z.string().optional().describe('Working directory for the command'),
          timeout_seconds: z.number().optional().describe('Max execution time in seconds'),
          env: envSchema.describe('Additional environment variables for this command'),
          background: z
            .boolean()
            .optional()
            .describe(
              'Return as soon as the command starts instead of waiting for it to exit. stdout/stderr come back empty; follow it with the returned command_id.',
            ),
        }),
        { background: !commands },
      ),
    },
    'running command',
    async (args) => {
      const opts = { cwd: args.cwd, timeoutSeconds: args.timeout_seconds, env: envRecord(args.env) }
      if (args.background && commands) {
        const { commandId } = await commands.start(args.sandbox_id, args.command, opts)
        return { stdout: '', stderr: '', exit_code: null, command_id: commandId, background: true }
      }
      const result = await provider.exec(args.sandbox_id, args.command, opts)
      return {
        stdout: result.stdout,
        stderr: result.stderr,
        exit_code: result.exitCode,
        execution_time_ms: result.executionTimeMs,
      }
    },
  )

  if (commands && commands.kind !== 'stream') {
    registerTool(
      'sandbox_get_command_status',
      {
        title: 'Get Background Command Status',
        description:
          'Check whether a background command is still running. Returns running, exit_code, and timing.',
        inputSchema: z.object({ sandbox_id: sandboxId, command_id: commandId }),
      },
      'getting command status',
      async ({ sandbox_id, command_id }) => {
        const status = await commands.status(sandbox_id, command_id)
        return {
          command_id: status.commandId,
          running: status.running,
          exit_code: status.exitCode,
          error: status.error,
          started_at: status.startedAt,
          finished_at: status.finishedAt,
        }
      },
    )

    const cursor = commands.kind === 'cursor'
    registerTool(
      'sandbox_get_command_logs',
      {
        title: 'Get Background Command Logs',
        description: cursor
          ? `Fetch output from a background command.
Returns { content, cursor }. Pass the cursor back on the next call to get only what was written since — polling from cursor 0 every time re-reads the whole log and will eventually blow past the tool output limit.`
          : `Fetch output from a background command.
Returns the last ${SNAPSHOT_TAIL_BYTES / 1024} KB as content, with total_bytes and truncated. This backend cannot read from an offset, so every call returns the latest tail; for a full log, redirect the command's output to a file and read the file.`,
        inputSchema: without(
          z.object({
            sandbox_id: sandboxId,
            command_id: commandId,
            cursor: z
              .number()
              .optional()
              .describe('Cursor from the previous call. Omit or use 0 to read from the start.'),
          }),
          { cursor: !cursor },
        ),
      },
      'getting command logs',
      async (args) => {
        const logs = await commands.logs(args.sandbox_id, args.command_id, args.cursor)
        return cursor ? logs : tail(logs)
      },
    )
  }

  const interrupt = commands?.interrupt?.bind(commands)
  if (interrupt) {
    registerTool(
      'sandbox_interrupt_command',
      {
        title: 'Interrupt Command',
        description:
          'Stop a running background command. The command ends with a non-zero exit code.',
        inputSchema: z.object({ sandbox_id: sandboxId, command_id: commandId }),
      },
      'interrupting command',
      async ({ sandbox_id, command_id }) => {
        await interrupt(sandbox_id, command_id)
        return { success: true, command_id }
      },
    )
  }

  registerTool(
    'sandbox_read_file',
    {
      title: 'Read File from Sandbox',
      description: `Read the contents of a file inside a sandbox.
Reads the whole file by default. For a large file, page through it with offset/limit instead — an oversized read gets truncated on the way back to you, and you will not be told where it was cut.`,
      inputSchema: z.object({
        sandbox_id: sandboxId,
        path: z.string().describe('Absolute file path inside the sandbox'),
        offset: z.number().optional().describe('Starting line number, 1-based'),
        limit: z.number().optional().describe('Number of lines to read from offset'),
      }),
    },
    'reading file',
    async ({ sandbox_id, path, offset, limit }) => {
      const ranged = offset != null || limit != null
      return files.read(sandbox_id, path, ranged ? { offset, limit } : undefined)
    },
  )

  const listDirectory = files.listDirectory?.bind(files)
  const search = files.search?.bind(files)

  if (listDirectory) {
    registerTool(
      'sandbox_list_directory',
      {
        title: 'List Sandbox Directory',
        description: `List a directory inside a sandbox. Each entry carries a type (file / directory / symlink).
Use depth to walk subdirectories.${search ? ' To find a file by name rather than list a directory, use sandbox_search_files.' : ''}`,
        inputSchema: z.object({
          sandbox_id: sandboxId,
          path: z.string().describe('Absolute directory path inside the sandbox'),
          depth: z
            .number()
            .optional()
            .describe('Traversal depth; defaults to 1 (immediate children only)'),
        }),
      },
      'listing directory',
      async ({ sandbox_id, path, depth }) => ({
        files: await listDirectory(sandbox_id, path, depth),
      }),
    )
  }

  if (search) {
    registerTool(
      'sandbox_search_files',
      {
        title: 'Search Files in Sandbox',
        description:
          'Find files under a directory by glob pattern (e.g. "*.py"). Returns a flat list.',
        inputSchema: z.object({
          sandbox_id: sandboxId,
          path: z.string().describe('Base directory to search from'),
          pattern: z.string().optional().describe('Glob pattern, e.g. "*.log"'),
        }),
      },
      'searching files',
      async ({ sandbox_id, path, pattern }) => ({
        files: await search(sandbox_id, path, pattern),
      }),
    )
  }

  registerTool(
    'sandbox_write_files',
    {
      title: 'Write Files to Sandbox',
      description:
        'Write one or more files inside a sandbox. Creates parent directories automatically.',
      inputSchema: z.object({
        sandbox_id: sandboxId,
        files: z
          .array(
            z.object({
              path: z.string().describe('Absolute file path inside the sandbox'),
              content: z.string().describe('File content to write'),
            }),
          )
          .describe('List of files to write'),
      }),
    },
    'writing files',
    async ({ sandbox_id, files: entries }) => {
      await files.write(sandbox_id, entries)
      return `Successfully wrote ${entries.length} file(s)`
    },
  )

  const move = files.move?.bind(files)
  if (move) {
    registerTool(
      'sandbox_move_files',
      {
        title: 'Move or Rename Files in Sandbox',
        description: 'Move or rename files and directories inside a sandbox.',
        inputSchema: z.object({
          sandbox_id: sandboxId,
          entries: z
            .array(
              z.object({
                src: z.string().describe('Current absolute path'),
                dest: z.string().describe('New absolute path'),
              }),
            )
            .describe('Move operations to apply'),
        }),
      },
      'moving files',
      async ({ sandbox_id, entries }) => {
        await move(sandbox_id, entries)
        return { success: true, count: entries.length }
      },
    )
  }

  for (const tool of PATH_TOOLS) {
    const method = files[tool.method]?.bind(files)
    if (!method) continue
    registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description(files),
        inputSchema: z.object({
          sandbox_id: sandboxId,
          paths: z.array(z.string()).describe(tool.paths),
        }),
      },
      tool.failure,
      async ({ sandbox_id, paths }) => {
        await method(sandbox_id, paths)
        return { success: true, count: paths.length }
      },
    )
  }

  const replace = files.replace?.bind(files)
  if (replace) {
    registerTool(
      'sandbox_replace_contents',
      {
        title: 'Replace Text in Sandbox Files',
        description: `Replace text inside files, editing in place instead of rewriting the whole file.
Returns a replaced_count per file — 0 means the old text was not found, so check it rather than assuming the edit landed.
If detail_available is false the sandbox runtime is too old to report counts: the replacement still happened, but you have to read the file back to confirm what changed.`,
        inputSchema: z.object({
          sandbox_id: sandboxId,
          entries: z
            .array(
              z.object({
                path: z.string().describe('Absolute file path'),
                old_content: z.string().describe('Text to find'),
                new_content: z.string().describe('Text to replace it with'),
              }),
            )
            .describe('Replacements to apply'),
        }),
      },
      'replacing contents',
      async ({ sandbox_id, entries }) => {
        const { results, detailAvailable } = await replace(
          sandbox_id,
          entries.map((e) => ({
            path: e.path,
            oldContent: e.old_content,
            newContent: e.new_content,
          })),
        )
        return {
          results: results.map((r) => ({ path: r.path, replaced_count: r.replacedCount })),
          detail_available: detailAvailable,
        }
      },
    )
  }

  // A header-authenticated URL is useless to an agent that cannot pass the
  // headers on, so that kind is left to hosts calling `provider.preview`.
  if (preview && preview.kind !== 'header') {
    const access =
      preview.kind === 'signed'
        ? 'The URL carries a signature and stops working at expires_at; call this tool again for a fresh one.'
        : 'The URL is publicly accessible without auth.'
    registerTool(
      'sandbox_get_preview_url',
      {
        title: 'Get Sandbox Preview URL',
        description: `Get a URL that reaches a port inside the sandbox, with the app served at root /.
Use this after starting a dev server (e.g. on port 3000, 5173, 8080). ${access}`,
        inputSchema: z.object({
          sandbox_id: sandboxId,
          port: z
            .number()
            .describe(
              'Port number the service is listening on inside the sandbox (e.g. 3000, 5173, 8080)',
            ),
        }),
      },
      'getting preview URL',
      async ({ sandbox_id, port }) => {
        const { url, expiresAt } = await preview.url(sandbox_id, port)
        return { sandbox_id, port, url, expires_at: expiresAt }
      },
    )
  }

  registerTool(
    'kill_sandbox',
    {
      title: 'Kill Sandbox',
      description: 'Stop and destroy a sandbox. All data inside the sandbox will be lost.',
      inputSchema: z.object({ sandbox_id: z.string().describe('ID of the sandbox to kill') }),
    },
    'killing sandbox',
    async ({ sandbox_id }) => {
      await provider.kill(sandbox_id)
      return `Sandbox ${sandbox_id} killed`
    },
  )

  return provider
}
