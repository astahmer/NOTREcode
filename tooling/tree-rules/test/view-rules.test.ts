import { assert, describe, it } from '@effect/vitest'
import { clickable } from '../rules/clickable.ts'
import { CopyScan } from '../rules/copy.ts'

const rowsIn = (path: string, text: string) => clickable.scan({ path, text })

describe('the words a view shows the person', () => {
  it('flags a backtick, a dotted id and a config key, and reads prose, an acronym and a checkable count as clean', () => {
    const tells = (line: string) => CopyScan.tellsOf(line).map(tell => tell.tell)
    // The two strings r14-img1 showed.
    assert.deepStrictEqual(tells('A view that opens this panel from a thread names it with its `threadId` parameter.'), ['backtick'])
    assert.deepStrictEqual(tells('An agent stores one with artifacts.put, and a file attached to a message lands here too.'), ['id'])
    assert.deepStrictEqual(tells('Past the longest session this server allows (plugins.builtin.web-app.config.sessionMaxDays).'), ['id', 'config-key'])
    // The rewrites that replaced them, and copy that never named the machine.
    assert.deepStrictEqual(tells('These are the newest files of the whole installation. Open this panel beside a thread to see only that thread’s files.'), [])
    assert.deepStrictEqual(tells('No file on this thread yet.'), [])
    assert.deepStrictEqual(tells('Ask the agent for a page or a diagram, or attach a file to a message, and it lands here too.'), [])
    assert.deepStrictEqual(tells('Run a task in several workspaces and keep the best: 2 of 3 kept.'), [])
  })

  it('reads a description, an empty state and a note line, and skips an id beside the copy', () => {
    const module = `
      const panel = { _tag: 'PanelKind', id: 'deliverables', title: 'Deliverables', description: 'Files agents stored.' }
      const empty = PanelParts.empty(h, { title: 'No file stored yet', text: 'An agent stores one with artifacts.put.' })
      const note = h.p.class(panelClasses.note).children('A view names it with its \`threadId\` parameter.')
      const field = h.input.attr('placeholder', 'shell.run or shell_run').attr('data-command', 'thread-panel')
    `
    assert.deepStrictEqual(
      CopyScan.copyOf({ path: 'plugins/x/src/ui/deliverables.ts', text: module }).map(entry => [entry.where, entry.line, entry.text]),
      [
        ['PanelKind.title', 2, 'Deliverables'],
        ['PanelKind.description', 2, 'Files agents stored.'],
        ['empty.title', 3, 'No file stored yet'],
        ['empty.text', 3, 'An agent stores one with artifacts.put.'],
        ['note', 4, 'A view names it with its `threadId` parameter.'],
      ],
    )
  })

  it('parses only a module whose text names a copy position, so the walk over every plugin stays a quick static read', () => {
    assert.isTrue(CopyScan.mayHoldCopy("const panel = { _tag: 'PanelKind', title: 'Deliverables' }"))
    assert.isTrue(CopyScan.mayHoldCopy("PanelParts.empty(h, { title: 'Nothing yet' })"))
    assert.isTrue(CopyScan.mayHoldCopy("h.p.class(styles.note).children('A note.')"))
    assert.isTrue(CopyScan.mayHoldCopy("h.p.class(settingsNote).children('A note.')"))
    assert.isFalse(CopyScan.mayHoldCopy("export const store = Effect.gen(function* () { return yield* Kernel.invoke('artifacts.put') })"))
    assert.isFalse(CopyScan.mayHoldCopy("h.p.class(styles.row).children('A row.')"))
  })
})

describe('clickable links', () => {
  it('flags a clickable div without keyboard semantics and allows a Link-bound or role/tabindex row', () => {
    assert.deepStrictEqual(rowsIn('bad.ts', `h.div.class('row').on('click', Message.Opened())`), [
      "bad.ts:1 h.div.on('click') without a role, tabindex or Link.on",
    ])
    assert.deepStrictEqual(rowsIn('good.ts', `Link.on(h.div.class('row'), { activate: () => Message.Opened() })`), undefined)
    assert.deepStrictEqual(rowsIn('good.ts', `h.div.attr('role', 'link').attr('tabindex', '0').on('click', Message.Opened())`), undefined)
    assert.deepStrictEqual(rowsIn('good.ts', `h.div.attr('aria-hidden', 'true').class('scrim').on('click', Message.Closed())`), undefined)
  })
})
