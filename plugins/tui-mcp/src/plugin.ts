import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { Effect, Schema } from 'effect'
import { makeTuiChannel } from './channel.ts'
import { operations, TuiMcpOptions, TuiUnavailable, tuiCallOp, tuiOffersOp, tuiPairOp, tuiToolsOp } from './contracts.ts'

/**
 * The server half of the terminal channel: the lease a running `notre tui` opens on its own authenticated connection, the
 * actions it lists and the call that runs one. The terminal half — the action registry, the loop that follows `tui.offers` and the frame it
 * answers with — lives in `apps/tui`, so this plugin costs a call it never gets when no terminal is open.
 *
 * One declaration per verb serves every channel: the agent tool, the MCP tool, the generated `notre tui` command and the
 * palette action all read these entries, so a terminal is as reachable from a CLI as from an agent.
 */
const exposures = exposeTools({
  name: 'tui',
  entries: [
    {
      _tag: 'Tool',
      operation: tuiToolsOp.id,
      // A pairing's plumbing: an agent drives it; a person reaches it under the palette's `>` commands.
      audience: 'agents',
      title: 'The actions a paired terminal offers',
      cli: { capabilities: [] },
      render: {
        _tag: 'Table',
        rows: 'tools',
        columns: [
          { label: 'ACTION', value: '{name}' },
          { label: 'WHAT', value: '{description|default:(no description)}' },
        ],
        empty: 'the terminal offers no action',
        after: ['{terminal.participant} · pairing {terminal.pairing}'],
      },
    },
    {
      _tag: 'Tool',
      operation: tuiCallOp.id,
      audience: 'agents',
      title: 'Run one action of a paired terminal',
      cli: { positional: ['action'], capabilities: [] },
      render: { _tag: 'Text', lines: ['{text}'] },
    },
    {
      _tag: 'Internal',
      operation: tuiPairOp.id,
      reason: 'the pairing handshake of one authenticated terminal connection: `notre tui` drives it, and a tool call has no terminal to pair',
    },
    {
      _tag: 'Internal',
      operation: tuiOffersOp.id,
      reason: 'the requests waiting for one paired terminal, followed by that terminal’s own connection: a tool call has no terminal to answer them',
    },
  ],
})

export const makeTuiMcpPlugin = (options: TuiMcpOptions = {}) =>
  definePlugin({
    id: 'tui-mcp',
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      const settings = yield* Schema.decodeUnknownEffect(TuiMcpOptions)(options)

      const channel = makeTuiChannel()
      const pairing = settings.pairing ?? true
      return [
        whenLoaded(exposures),
        contribute(tuiToolsOp).impl({ name: 'pairing', run: channel.tools }),
        contribute(tuiCallOp).impl({ name: 'pairing', run: channel.call }),
        contribute(tuiOffersOp).impl({ name: 'pairing', run: channel.offers }),
        contribute(tuiPairOp).impl({
          name: 'pairing',
          run: input =>
            pairing
              ? channel.pair(input)
              : Effect.fail(
                  new TuiUnavailable({
                    message: 'Pairing a terminal is off for this installation.',
                    hint: 'Turn it on with `notre config set tui-mcp.pairing true`.',
                  }),
                ),
        }),
      ]
    }),
  })
