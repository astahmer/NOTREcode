import { assert, describe, it } from '@effect/vitest'
import { UiContribution } from '@notrecode/runtime-contracts/ui-contribution'
import { menuEntries } from '@notrecode/web-plugin/menu-items'
import { pathOpening } from '@notrecode/web-plugin/path-openers'
import { Schema } from 'effect'
import { hostOpen } from '../src/contracts.ts'
import { openFileMenuItem, openPathCommand, openPathOpener } from '../src/ui-metadata.ts'

/**
 * host-open is the first `PathOpener` (a file an answer links to) and fills the file menu (additions A1, A2): both run
 * `page.hostopen.path`, whose run is a `machine.open` with no editor named, so the preferred one opens.
 */
describe("host-open opens a file an answer links to, and a changed file's", () => {
  it('declares the opener, the menu entry and the page command they run', () => {
    for (const entry of [openPathCommand, openPathOpener, openFileMenuItem]) assert.deepStrictEqual(Schema.decodeUnknownSync(UiContribution)(entry), entry)
    assert.strictEqual(openPathOpener.command, openPathCommand.id)
    assert.strictEqual(openFileMenuItem.command, openPathCommand.id)
    assert.strictEqual(openPathCommand.authority, 'human', 'a window opens on the server’s screen: a person decides it')
  })

  it('fills an input machine.open takes, with no editor named', () => {
    const linked = pathOpening({ openers: [openPathOpener], facts: { path: 'src/a.ts', line: 42, threadId: 't1' } })
    assert.deepStrictEqual(linked?.input, { thread: 't1', path: 'src/a.ts', line: 42 })
    assert.isTrue(Schema.is(hostOpen.input)(linked?.input))
    const [entry] = menuEntries({ items: [openFileMenuItem], menu: 'file', facts: { path: 'src/b.ts', threadId: 't1' } })
    assert.deepStrictEqual(entry?.input, { thread: 't1', path: 'src/b.ts' })
    assert.isTrue(Schema.is(hostOpen.input)(entry?.input))
  })
})
