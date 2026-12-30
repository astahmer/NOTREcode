import { Schema } from 'effect'
import notreclaudeDocument from '../../../packs/notreclaude/notrecode.pack.json' with { type: 'json' }
import notrecodexDocument from '../../../packs/notrecodex/notrecode.pack.json' with { type: 'json' }
import { type AnyPack, PackDocument } from './contracts.ts'

/** The shipped NOTREcodex pack, read from `packs/notrecodex/notrecode.pack.json` so a built-in install and a directory install are one document. */
const notrecodex = Schema.decodeUnknownSync(PackDocument)(notrecodexDocument)

/** The shipped NOTREclaude pack, read from `packs/notreclaude/notrecode.pack.json` so a built-in install and a directory install are one document. */
const notreclaude = Schema.decodeUnknownSync(PackDocument)(notreclaudeDocument)

/**
 * Packs every installation knows. A pack names plugins (built-ins by id, others with a source) and config presets;
 * `packs.install` applies them in one reload. Saved packs live in `<home>/packs/<name>.json`.
 */
export const builtinPacks: ReadonlyArray<AnyPack> = [
  {
    name: 'coding-default',
    description:
      'A coding agent on this machine: models, file and shell tools, project instructions, memory, one JJ workspace per thread, checkpoints and the agent loop.',
    plugins: [
      { id: 'models' },
      { id: 'tools' },
      { id: 'instructions' },
      { id: 'memory' },
      { id: 'workspace' },
      { id: 'checkpoints', config: { eachTurn: true } },
      { id: 'agent-loop' },
    ],
  },
  {
    name: 'multiplayer-server',
    description: 'A shared server: threads, durable runs, the attention inbox, usage and guard decisions, and the MCP endpoint for remote callers.',
    plugins: [{ id: 'threads' }, { id: 'runs' }, { id: 'inbox' }, { id: 'usage' }, { id: 'decisions' }, { id: 'mcp', config: { http: { enabled: true } } }],
  },
  notrecodex,
  notreclaude,
]
