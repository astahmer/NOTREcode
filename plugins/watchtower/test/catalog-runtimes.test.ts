import { assert, describe, it } from '@effect/vitest'
import { commandcodeProtocolId } from '@notrecode/agent-runtimes/protocol-commandcode'
import { builtinProtocols } from '@notrecode/agent-runtimes'
import { catalog } from '../src/catalog.ts'

/**
 * The `external-agents` row is the one place COMPARISON.md says which external CLI agents notrecode drives, and it is
 * curated by hand in `catalog.ts`. It once named `pi`, which has no protocol here: a cell that names a runtime the
 * package does not ship reads as a capability we have. So the cell lists each runtime by its protocol id in backticks,
 * and this test holds it to the adapters `plugins/agent-runtimes/src/protocols.ts` actually registers.
 */

/** Every protocol a boot resolves, plus the app-server runner and keyed runtimes a profile selects by name beside them. */
const shipped = new Set([...builtinProtocols.map(protocol => protocol.id), 'codex-app-server', commandcodeProtocolId])

const named = (evidence: string): ReadonlyArray<string> => Array.from(evidence.matchAll(/`([^`]+)`/g), match => match[1] ?? '')

const externalAgents = catalog.find(feature => feature.id === 'external-agents')

describe('the COMPARISON row for external agents', () => {
  it('names every runtime as a shipped protocol id, and every shipped protocol id, so the cell claims only what runs', () => {
    assert.isDefined(externalAgents, 'the catalog still has an external-agents row')
    const [, evidence] = externalAgents.curated.notrecode ?? ['yes', '']
    const runtimes = named(evidence)
    assert.isNotEmpty(runtimes, `the evidence names its runtimes by protocol id in backticks: ${evidence}`)
    assert.deepStrictEqual(
      runtimes.filter(runtime => !shipped.has(runtime)),
      [],
      `a runtime named here is not a protocol this package ships (${Array.from(shipped).join(', ')}): ${evidence}`,
    )
    assert.deepStrictEqual(
      Array.from(shipped).filter(id => !runtimes.includes(id)),
      [],
      `every protocol this package ships is named: ${evidence}`,
    )
  })
})
