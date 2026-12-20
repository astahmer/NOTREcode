import type { NotrecodeClient } from './client.ts'
import { generateOperations } from './codegen.ts'
import { exposedOperationIds } from './generated/operations.ts'
import type { LocalOptions } from './local.ts'

export interface GenerateFromClientOptions {
  readonly mode?: 'module' | 'augment'
  /** Operation ids or `prefix.*` patterns to keep (a plugin author's own operations). Default: every exposed one. */
  readonly only?: ReadonlyArray<string>
}

export interface GeneratedRegistry {
  readonly source: string
  /** Ids `--augment` left out because the SDK's generated registry already exposes them; empty in `module` mode. */
  readonly skipped: ReadonlyArray<string>
}

const matches = (patterns: ReadonlyArray<string>, operation: string) =>
  patterns.some(pattern => (pattern.endsWith('.*') ? operation.startsWith(pattern.slice(0, -1)) : operation === pattern))

/** Reads `tools.list` over any channel (local runtime or remote server) and renders the typed registry module. */
export const generateFromClient = async (client: NotrecodeClient, options: GenerateFromClientOptions = {}): Promise<GeneratedRegistry> => {
  const listed = await client.tools.list()
  const only = options.only ?? []
  const selected = only.length === 0 ? listed.tools : listed.tools.filter(tool => matches(only, tool.operation))
  if (options.mode !== 'augment') return { source: generateOperations({ tools: selected }), skipped: [] }
  // The checked-in registry's ids are already declared in `OperationRegistry`: augmenting them again is TS2430.
  const known = new Set(exposedOperationIds)
  const skipped = selected.flatMap(tool => (known.has(tool.operation) ? [tool.operation] : [])).sort()
  const tools = selected.filter(tool => !known.has(tool.operation))
  const source = skipped.length === 0 ? generateOperations({ tools, mode: 'augment' }) : generateOperations({ tools, mode: 'augment', skipped })
  return { source, skipped }
}

/** The composition the SDK's own registry is generated from: a fresh home, no project, first-party built-ins only. */
export const firstPartyOptions = (home: string): LocalOptions => ({ home, project: null })

/**
 * The installation file of that fresh home: sharing on. A fresh home is solo (multiplayer M34) and leaves members,
 * invitations, comments and shared drafts off, but a script may talk to an installation that shares, so the SDK types
 * their operations too.
 */
export const firstPartyInstallation = { sharing: true } as const
