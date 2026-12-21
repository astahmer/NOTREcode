import { assert, describe, it } from '@effect/vitest'
import { UiContribution } from '@notrecode/runtime-contracts/ui-contribution'
import { menuEntries } from '@notrecode/web-plugin/menu-items'
import { Schema } from 'effect'
import { backlogCreate } from '../src/contracts.ts'
import { addCommand, addMessageMenuItem } from '../src/ui-metadata.ts'

/** Add to backlog on a message's ⋯: the first MenuItem, running `page.backlog.add`, which runs `backlog.create`. */
describe('Add to backlog from a message', () => {
  it('decodes as UI contributions: a message menu entry running the page command', () => {
    assert.deepStrictEqual(Schema.decodeUnknownSync(UiContribution)(addCommand), addCommand)
    assert.deepStrictEqual(Schema.decodeUnknownSync(UiContribution)(addMessageMenuItem), addMessageMenuItem)
    assert.strictEqual(addMessageMenuItem.command, addCommand.id)
    assert.strictEqual(addCommand.authority, 'human', 'an agent creates items through backlog.create, which asks its own approval')
  })

  it("fills the message's first line as the title and its text as the body, which backlog.create takes", () => {
    const [entry] = menuEntries({
      items: [addMessageMenuItem],
      menu: 'message',
      facts: { threadId: 't1', messageId: 'm1', text: 'Fix the login\n\nIt loops.', title: 'Fix the login' },
    })
    assert.deepStrictEqual(entry?.input, { title: 'Fix the login', body: 'Fix the login\n\nIt loops.' })
    assert.isTrue(Schema.is(backlogCreate.input)(entry?.input), 'the page command runs backlog.create with title and body as they are')
  })
})
