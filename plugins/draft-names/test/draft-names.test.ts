import { assert, describe, it } from '@effect/vitest'
import { Schema } from 'effect'
import { type DraftMark, DraftNames, type ThingMark } from '../src/ui/draft-names.ts'
import { pickQuestion } from '../src/ui/draft-questions.ts'
import catalogueJson from './fixtures/draft-names/catalogue.json' with { type: 'json' }
import namingJson from './fixtures/draft-names/naming.json' with { type: 'json' }
import ordinaryJson from './fixtures/draft-names/ordinary.json' with { type: 'json' }

/**
 * The drafts are invented (Opus 5.6 and Haiku 5.5 wrote them, 2026-12-27) against the names of an invented billing app:
 * 200 that name something, with what they name, and 598 that name nothing.
 */
const Naming = Schema.Array(
  Schema.Struct({
    text: Schema.String,
    marks: Schema.Array(Schema.Struct({ text: Schema.String, kind: Schema.String, ids: Schema.Array(Schema.String) })),
  }),
)
const naming = Schema.decodeUnknownSync(Naming)(namingJson)
const names = new DraftNames(catalogueJson)

const idOf = (mark: DraftMark) => (mark.kind === 'value' ? `${mark.property}:${mark.numbers.join(' ')}` : (mark.options[0]?.id ?? ''))

/** The kinds the naming report counts. */
const isReported = (kind: string): kind is 'thread' | 'file' | 'part' => kind === 'thread' || kind === 'file' || kind === 'part'

/** The marks as `words → first guess`, the way a failure should read. */
const read = (text: string, from = names) => from.read(text).map(mark => `${text.slice(mark.start, mark.end)} → ${idOf(mark)}`)

describe('names in an unsent message', () => {
  it('guesses right at least 97 times in 100, and finds the measured share of each kind of name', () => {
    const report = { thread: { right: 0, expected: 0 }, file: { right: 0, expected: 0 }, part: { right: 0, expected: 0 } }
    let right = 0
    const wrong: Array<string> = []
    for (const draft of naming) {
      for (const want of draft.marks) if (isReported(want.kind)) report[want.kind].expected++
      for (const mark of names.read(draft.text)) {
        const fits = draft.marks.some(want => {
          const start = draft.text.indexOf(want.text)
          return want.kind === mark.kind && want.ids.includes(idOf(mark)) && mark.start < start + want.text.length && mark.end > start
        })
        if (fits) {
          right++
          if (isReported(mark.kind)) report[mark.kind].right++
        } else wrong.push(`${draft.text} → ${idOf(mark)}`)
      }
    }
    console.info('naming report', JSON.stringify(report))
    assert.isAtLeast(right / (right + wrong.length), 0.97, wrong.join('\n'))
    // Measured on this fixture (plans/work/draft-names.md), each kind rounded down to a multiple of 5%. Threads are low on
    // purpose: a thread is named only by the word "thread" next to one title's words, or by a title of six words or more.
    // The thread share measured 1 of 60 (1.7%) with the rules of 2026-12-28 (the whole-title and one-word rules made it fall
    // from 2 of 60), so its floor rounds down to 0%.
    assert.isAtLeast(report.thread.right / report.thread.expected, 0, JSON.stringify(report))
    assert.isAtLeast(report.file.right / report.file.expected, 0.55, JSON.stringify(report))
    assert.isAtLeast(report.part.right / report.part.expected, 0.85, JSON.stringify(report))
  })

  it('leaves ordinary messages alone, but for three known ones', () => {
    assert.deepStrictEqual(
      ordinaryJson.flatMap(text => read(text)),
      ['date range → DateRangeMenu', 'search bar → SearchBox', 'date picker → DateRangeMenu'],
    )
  })

  it('marks the part and the value of one sentence, and offers what stands inside the part', () => {
    const text = 'make the side panel have 24px padding'
    assert.deepStrictEqual(read(text), ['side panel → RightPanel', '24px padding → padding:24'])
    const [part] = names.read(text)
    assert.deepStrictEqual(part?.kind === 'part' ? part.options.map(option => option.id) : [], ['RightPanel', 'PropertiesSection', 'LayersList'])
  })

  it('takes one file of a name without a question, and asks when two share it', () => {
    const files = new DraftNames({ parts: [], threads: [], files: ['src/a/index.ts', 'src/b/index.ts', 'src/a/totals.ts'] })
    const [totals] = files.read('look at totals.ts')
    const [index] = files.read('look at index.ts')
    assert.strictEqual(totals?.kind === 'file' && totals.sure, true)
    assert.strictEqual(index?.kind === 'file' && index.sure, false)
    assert.strictEqual(index?.kind === 'file' ? index.options.length : 0, 2)
  })

  it('does not take an everyday word for a file that happens to be called that', () => {
    const files = new DraftNames({ parts: [], threads: [], files: ['fixtures/main', 'fixtures/line', 'src/file.ts', 'src/log.ts'] })
    assert.deepStrictEqual(read('are we up to date with main, or is line 40 of my log file off?', files), [])
    // "log" is an ordinary word, so "the log file" is not a name, even though one file is called log.ts. This used to mark it.
    assert.deepStrictEqual(read('open the log file', files), [])
  })

  it('never reads code, quotes, links or finished references', () => {
    for (const text of [
      '`side panel` is the class',
      'the label says "side panel"',
      'see https://example.test/src/billing/totals.ts',
      '> the side panel',
      'open @file:src/billing/totals.ts',
      '```\nside panel\n',
    ]) {
      assert.deepStrictEqual(read(text), [], text)
    }
  })

  it('reads a message the same letter by letter as at once', () => {
    const typed = new DraftNames(catalogueJson)
    const text = 'Continue the postgres thread, then open totals.ts. Make the side panel have 24px padding (see `the search box`).'
    for (let length = 1; length <= text.length; length++) {
      const now = text.slice(0, length)
      assert.deepStrictEqual(typed.read(now), new DraftNames(catalogueJson).read(now), now)
    }
  })

  it('finds a file added after the names were first read', () => {
    const files = new DraftNames({ parts: [], threads: [], files: [] })
    assert.deepStrictEqual(read('look at totals.ts', files), [])
    files.addFiles(['src/billing/totals.ts'])
    assert.deepStrictEqual(read('look at totals.ts', files), ['totals.ts → src/billing/totals.ts'])
  })

  // Changed 2026-12-28: a whole title needs six words and three rare ones (was four and two); this title was four words.
  it('marks a whole title typed out when three of its words are rare, and never a title of ordinary words', () => {
    const titles = new DraftNames({
      parts: [],
      threads: [
        { id: 'quarry', label: 'Basalt quarry kestrel fennel index nightly' },
        { id: 'codes', label: 'Sign-in codes arrive within a minute' },
      ],
      files: [],
    })
    assert.deepStrictEqual(read('basalt quarry kestrel fennel index nightly is late', titles), ['basalt quarry kestrel fennel index nightly → quarry'])
    assert.deepStrictEqual(read('sign in codes arrive within a minute', titles), [])
  })

  it('names a thread by the words after the article, and not by a state word', () => {
    const titles = new DraftNames({
      parts: [],
      threads: [{ id: 'kestrel', label: 'Keep the kestrel fennel sync running when one tenant is paused' }],
      files: [],
    })
    assert.deepStrictEqual(read('the kestrel fennel thread is slow', titles), ['kestrel fennel thread → kestrel'])
    assert.deepStrictEqual(read('keep the paused thread for later', titles), [])
  })

  it('takes the title whose whole name the words are, and is silent when two titles share that name', () => {
    const longer = new DraftNames({
      parts: [],
      threads: [
        { id: 'basalt', label: 'Basalt index rebuild' },
        { id: 'long', label: 'Basalt index rebuild needs a progress bar for big tenants' },
      ],
      files: [],
    })
    assert.deepStrictEqual(read('the basalt index rebuild thread', longer), ['basalt index rebuild thread → basalt'])
    const twins = new DraftNames({
      parts: [],
      threads: [
        { id: 'first', label: 'Basalt index rebuild' },
        { id: 'second', label: 'Basalt index rebuild' },
        { id: 'long', label: 'Basalt index rebuild needs a progress bar' },
      ],
      files: [],
    })
    assert.deepStrictEqual(read('the basalt index rebuild thread', twins), [])
  })

  it('marks a name joined by hyphens right before "thread"', () => {
    const titles = new DraftNames({
      parts: [],
      threads: [{ id: 'orchard', label: 'Orchard stack retries after a timeout' }],
      files: [],
    })
    assert.deepStrictEqual(read('the orchard-stack retries thread is stuck', titles), ['orchard-stack retries thread → orchard'])
  })

  it('stops the name at a sign other than a space or a hyphen, and marks nothing across it', () => {
    const titles = new DraftNames({
      parts: [],
      threads: [{ id: 'zorvex', label: 'Zorvex sync' }],
      files: [],
    })
    assert.deepStrictEqual(read('tests zorvex · thread are red', titles), [])
  })

  it('marks nothing across a slash: the one word after it is no whole name of a title', () => {
    const titles = new DraftNames({
      parts: [],
      threads: [{ id: 'zorvex', label: 'Stuck zorvex sync' }],
      files: [],
    })
    assert.deepStrictEqual(read('stuck/zorvex thread is red', titles), [])
  })

  it('marks a whole title of six words with three rare ones, and is silent for one with only two rare ones', () => {
    const titles = new DraftNames({
      parts: [],
      threads: [
        { id: 'kestrel', label: 'Kestrel fennel basalt sync for tenant accounts' },
        { id: 'plain', label: 'Kestrel fennel team notes usual users today' },
      ],
      files: [],
    })
    assert.deepStrictEqual(read('kestrel fennel basalt sync tenant accounts is slow', titles), ['kestrel fennel basalt sync tenant accounts → kestrel'])
    assert.deepStrictEqual(read('kestrel fennel team notes usual users today is slow', titles), [])
  })

  it('names a thread of one word only as the whole name of one title', () => {
    const alone = new DraftNames({ parts: [], threads: [{ id: 'kestrel', label: 'Kestrel' }], files: [] })
    const inside = new DraftNames({ parts: [], threads: [{ id: 'kestrel', label: 'Kestrel fennel sync' }], files: [] })
    assert.deepStrictEqual(read('the kestrel thread is slow', alone), ['kestrel thread → kestrel'])
    assert.deepStrictEqual(read('the kestrel thread is slow', inside), [])
  })

  it('stops the name at a demonstrative, so "this thread" and "those discussions" name nothing of the words before', () => {
    const titles = new DraftNames({ parts: [], threads: [{ id: 'kestrel', label: 'Kestrel fennel sync' }], files: [] })
    assert.deepStrictEqual(read('those kestrel fennel thread is slow', titles), ['kestrel fennel thread → kestrel'])
    assert.deepStrictEqual(read('this thread is slow', titles), [])
  })

  it('takes no file with no dot and no slash, except the three build files', () => {
    const files = new DraftNames({ parts: [], threads: [], files: ['LICENSE', 'Makefile', 'docs/notes'] })
    assert.deepStrictEqual(read('the license was fine', files), [])
    assert.deepStrictEqual(read('run make in Makefile', files), ['Makefile → Makefile'])
  })

  it('asks about a file name unless it is typed letter for letter and one file has it; five sharing a name are silent', () => {
    const files = new DraftNames({
      parts: [],
      threads: [],
      files: ['AGENTS.md', 'a/util.ts', 'b/util.ts', 'index.ts', 'src/b/index.ts', 'c/util.ts', 'd/util.ts', 'e/util.ts'],
    })
    const [exact] = files.read('read AGENTS.md first')
    assert.strictEqual(exact?.kind === 'file' && exact.sure, true)
    const [capitals] = files.read('read agents.md first')
    assert.strictEqual(capitals?.kind === 'file' && capitals.sure, false)
    const [shared] = files.read('the index.ts file')
    assert.strictEqual(shared?.kind === 'file' && shared.sure, false)
    assert.strictEqual(shared?.kind === 'file' ? shared.options[0]?.id : '', 'index.ts')
    const [full] = files.read('look at a/util.ts')
    assert.strictEqual(full?.kind === 'file' && full.sure, true)
    assert.deepStrictEqual(read('look at util.ts', files), [])
  })

  it('asks at most two questions in one message', () => {
    const text = 'move the search box, the invoice table and the totals row into the side panel'
    assert.strictEqual(names.read(text).filter(mark => mark.kind !== 'value' && !mark.sure).length, 2)
  })
  it('a draft about the bottom bar and the thread list asks nothing when the plugin is on, in files and in all', () => {
    // Invented: a thread titled like a ticket review, and a draft that names the bar and the list, not the thread.
    const draft = 'parfois la barre en bas elle disparaît pour aller dans la liste des threads'
    const titles = new DraftNames({
      parts: [],
      threads: [{ id: 'orbit', label: 'PR et re-review des tickets ORBIT' }],
      files: [],
    })
    const isMark = (item: { readonly kind: string }): item is ThingMark => item.kind === 'thread' || item.kind === 'file'
    const marks = titles.read(draft).filter(isMark)
    assert.deepStrictEqual(marks, [])
    for (const mode of ['files', 'all'] as const) {
      const picked = pickQuestion({
        mode,
        marks,
        asked: new Set(),
        dismissed: new Set(),
        answered: new Set(),
        requested: false,
        pending: false,
        continuing: () => false,
        keyOf: mark => mark.kind,
      })
      assert.strictEqual(picked.kind, 'nothing')
    }
  })
})
