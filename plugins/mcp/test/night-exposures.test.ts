/**
 * Night-review N4: three user-facing queries shipped with no exposure entry, so they reached no channel at all, and the
 * watchtower README documented `notre op run watchtower.runs` as the workaround. One exposure entry is what a generated
 * `notre` command, an MCP tool, an agent tool and a palette action all come from (golden rule 3), so this test reads the
 * merged built-in exposure list the way `tools.list` does and names the four operations with their channel.
 */
import { assert, describe, it } from '@effect/vitest'
import { federationExposures } from '@notrecode/federation/exposures'
import { entries as runsRows } from '@notrecode/runs/exposures'
import type { Exposure } from '@notrecode/runtime-contracts/exposure'
import { entries as watchtowerRows } from '@notrecode/watchtower/exposures'
import { kebab } from '@notrecode/runtime-contracts/kebab'

const merged: ReadonlyArray<Exposure> = [...watchtowerRows, ...federationExposures, ...runsRows]

/** Every entry naming one operation: a plugin may add a `render` to a row another plugin classified. */
const entriesOf = (operation: string) => merged.filter(each => each._tag !== 'Resource' && each.operation === operation)

const toolOf = (operation: string) => entriesOf(operation).flatMap(each => (each._tag === 'Tool' ? [each] : []))

/** The command an entry spells, the way the CLI generator reads it: its `cli.path`, else the id's own words. */
const commandOf = (operation: string) => {
  const [entry] = toolOf(operation)
  assert.isDefined(entry)
  return `notre ${(entry.cli?.path ?? operation.split('.').map(kebab)).join(' ')}`
}

describe('the night-review operations reach a channel', () => {
  it('classifies all four: three tools and one internal seam', () => {
    const channels = Object.fromEntries(merged.flatMap(each => (each._tag === 'Resource' ? [] : [[each.operation, each._tag] as const])))
    assert.deepStrictEqual(
      {
        'runs.simulate': channels['runs.simulate'],
        'watchtower.runs': channels['watchtower.runs'],
        'federation.remoteThreads.cached': channels['federation.remoteThreads.cached'],
        'federation.remoteThreads.record': channels['federation.remoteThreads.record'],
      },
      {
        'runs.simulate': 'Tool',
        'watchtower.runs': 'Tool',
        'federation.remoteThreads.cached': 'Tool',
        'federation.remoteThreads.record': 'Internal',
      },
    )
  })

  it('spells each tool command, with the arguments and the render its siblings have', () => {
    assert.strictEqual(commandOf('runs.simulate'), 'notre runs simulate')
    assert.deepStrictEqual(toolOf('runs.simulate')[0]?.cli?.positional, ['workflow', 'seed'])

    assert.strictEqual(commandOf('watchtower.runs'), 'notre watchtower runs')
    const runs = toolOf('watchtower.runs')[0]
    assert.strictEqual(runs?.render?._tag, 'Table')
    assert.deepStrictEqual(runs?.render?._tag === 'Table' ? runs.render.columns.map(column => column.label) : undefined, [
      'STARTED',
      'FINISHED',
      'SOURCES',
      'NEW',
      'ERROR',
    ])

    assert.strictEqual(commandOf('federation.remoteThreads.cached'), 'notre federation threads cached')
    assert.deepStrictEqual(toolOf('federation.remoteThreads.cached')[0]?.cli?.path, ['federation', 'threads', 'cached'])
  })

  it('says why the recorder stays a seam', () => {
    const [record] = entriesOf('federation.remoteThreads.record')
    assert.strictEqual(record?._tag, 'Internal')
    assert.match(record?._tag === 'Internal' ? record.reason : '', /team\.feed/u)
  })
})
