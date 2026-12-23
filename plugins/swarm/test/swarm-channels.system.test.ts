import { assert, describe, it } from '@effect/vitest'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Effect, Schema } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'

/**
 * Golden rule 3 for the swarm, which ships off by default: once an installation turns it on, every operation it
 * declares is on every channel from that one declaration — the agent tool, the MCP server's `tools/list`, the generated
 * `notre swarm …` commands and the web palette (which reads `tools.list`, as MCP does). `backlog` and `workstream` are
 * read only when a packet names an item, so leaving them off must not keep the plugin — and its commands — off.
 */

/** The four operations the swarm plugin exposes (S3; `swarm.cancel` comes with S4). */
const operations = ['swarm.plan', 'swarm.start', 'swarm.land', 'swarm.status'] as const
const commands = ['plan', 'start', 'land', 'status'] as const

const GuideRow = Schema.Struct({
  path: Schema.String,
  target: Schema.Struct({ kind: Schema.String, operations: Schema.optionalKey(Schema.Array(Schema.String)) }),
})
const Guide = Schema.fromJsonString(Schema.Array(GuideRow))
const ToolCatalog = Schema.fromJsonString(Schema.Struct({ tools: Schema.Array(Schema.Struct({ operation: Schema.String, destructive: Schema.Boolean })) }))

describe('the swarm reaches every channel from one declaration', () => {
  it.layer(NodeServices.layer, { excludeTestServices: true })(it => {
    it.effect(
      'enabling swarm alone puts its four operations on the CLI, MCP and the palette (tools.list)',
      () =>
        Effect.gen(function* () {
          const home = yield* scratch
          const notre = (...args: ReadonlyArray<string>) => runCliIn({ home: home.home, project: home.project, args })

          // Its item and work-id reads are optional: turning the plugin on must not need four other switches first.
          const enabled = yield* notre('plugins', 'enable', 'swarm')
          assert.isTrue(enabled.success, enabled.output)
          assert.match(enabled.output, /plugins\.builtin\.swarm\.enabled = true/u)

          // The CLI: the root tree names the group, and its help lists the four generated commands.
          const tree = yield* notre('--help', '--all')
          assert.isTrue(tree.success, tree.output)
          assert.match(tree.stdout, /^  swarm\b/mu, 'the root tree lists the swarm group')
          const group = yield* notre('swarm', '--help')
          assert.isTrue(group.success, group.output)
          for (const command of commands) assert.match(group.stdout, new RegExp(`^  ${command}\\b`, 'mu'), `swarm help lists ${command}`)

          // The CLI's own catalog: every command is backed by its operation.
          const guide = yield* notre('guide', 'commands', 'swarm', '--json')
          assert.isTrue(guide.success, guide.output)
          const listed = new Set(Schema.decodeUnknownSync(Guide)(guide.stdout).flatMap(row => row.target.operations ?? []))
          for (const id of operations) assert.isTrue(listed.has(id), `the CLI command for ${id} exists`)

          // MCP and the web palette read this one read: a tool per operation, and a destructive flag where the operation
          // moves something nothing undoes (`swarm.land` moves the landing bookmark).
          const catalog = yield* notre('--json', 'ops', 'run', 'tools.list', '{"scope":"exposed"}')
          assert.isTrue(catalog.success, catalog.output)
          const tools = new Map(Schema.decodeUnknownSync(ToolCatalog)(catalog.stdout).tools.map(tool => [tool.operation, tool.destructive]))
          for (const id of operations) assert.isTrue(tools.has(id), `tools.list reaches ${id}`)
          assert.isTrue(tools.get('swarm.land'), 'swarm.land is marked destructive for MCP clients and the palette')
        }).pipe(Effect.scoped),
      180_000,
    )
  })
})
