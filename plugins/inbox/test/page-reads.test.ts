import { assert, describe, it } from '@effect/vitest'
import { exposureOf } from '@notrecode/runtime-contracts/exposure-groups'
import { operations } from '../src/contracts.ts'

/**
 * What a served page carries: `@default` and `@ui` (`packages/web-testing/src/served.ts`, and the hint `notre serve`
 * prints). An operation outside both is refused as not exposed, in the same words as one this server does not serve.
 */
const pageAudiences = ['@default', '@ui'] as const

/**
 * The operations the inbox's own islands read, by the file that reads them. A refusal here is not a refusal row: the
 * island's client reports it (`reportingNotExposed`), and `hiddenWhenNotExposed`
 * (`apps/web/src/web/shell/plugin-island.ts`) takes the whole slot item out of its slot until a new connection
 * registers it again, which on a served page never happens.
 */
const pageReads = [
  ['inbox.counts', 'ui/bell.ts, ui/notifications.ts'],
  ['inbox.list', 'ui/bell.ts, ui/notifications.ts, ui/row-badge.ts'],
  ['inbox.changes', 'ui/inbox-feed.ts (the bell and the notifications panel), ui/row-badge.ts'],
  ['inbox.threadBadges', 'ui/row-badge.ts'],
  ['inbox.act', 'ui/notifications.ts'],
  ['inbox.markRead', 'ui/inbox-rows.ts, ui/row-badge.ts'],
  ['inbox.markAllRead', 'ui/inbox-rows.ts'],
  ['inbox.archive', 'ui/inbox-rows.ts'],
] as const

const served = new Set(exposureOf({ expose: [...pageAudiences], operations }))

describe('the operations the inbox’s page islands read', () => {
  it('are served to a page, since a refused one takes its slot item away instead of drawing a refusal', () => {
    const refused = pageReads.filter(([id]) => !served.has(id)).map(([id, reader]) => `${id} (read by ${reader})`)
    assert.deepStrictEqual(refused, [], 'a page island reads an operation no page may call: declare its exposure, or stop reading it from an island')
  })

  it('are operations this plugin really defines, so the list above cannot drift from the contracts', () => {
    const defined = new Set(operations.map(operation => operation.id))
    assert.deepStrictEqual(
      pageReads.filter(([id]) => !defined.has(id)).map(([id]) => id),
      [],
    )
  })
})
