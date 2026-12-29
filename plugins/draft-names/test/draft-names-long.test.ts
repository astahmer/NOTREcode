import { assert, describe, it } from '@effect/vitest'
import { Schema } from 'effect'
import { type DraftMark, DraftNames } from '../src/ui/draft-names.ts'
import filesJson from './fixtures/draft-names/long-files.json' with { type: 'json' }
import namingJson from './fixtures/draft-names/long-naming.json' with { type: 'json' }
import ordinaryAJson from './fixtures/draft-names/long-ordinary-a.json' with { type: 'json' }
import ordinaryBJson from './fixtures/draft-names/long-ordinary-b.json' with { type: 'json' }
import ordinaryCJson from './fixtures/draft-names/long-ordinary-c.json' with { type: 'json' }
import ordinaryDJson from './fixtures/draft-names/long-ordinary-d.json' with { type: 'json' }
import plainTitlesJson from './fixtures/draft-names/plain-titles.json' with { type: 'json' }
import titlesJson from './fixtures/draft-names/long-titles.json' with { type: 'json' }

/**
 * The long fixtures are invented: 300 thread titles and 100 plain product titles (400 in all), 400 file paths, 200 + 200 + 100
 * ordinary drafts with no name in them, and 80 drafts that name one thread or file (50 threads, 30 files). Every name is made up
 * for the tests; no draft comes from a real thread, the repository's history or a person's messages.
 */
const Titles = Schema.Array(Schema.Struct({ id: Schema.String, label: Schema.String }))
const Naming = Schema.Array(
  Schema.Struct({
    text: Schema.String,
    marks: Schema.Array(Schema.Struct({ text: Schema.String, kind: Schema.String, ids: Schema.Array(Schema.String) })),
  }),
)
const Texts = Schema.Array(Schema.String)
const Paths = Schema.Array(Schema.String)

const titles = Schema.decodeUnknownSync(Titles)(titlesJson)
const plainTitles = Schema.decodeUnknownSync(Titles)(plainTitlesJson)
const files = Schema.decodeUnknownSync(Paths)(filesJson)
const naming = Schema.decodeUnknownSync(Naming)(namingJson)
const ordinaryA = Schema.decodeUnknownSync(Texts)(ordinaryAJson)
const ordinaryB = Schema.decodeUnknownSync(Texts)(ordinaryBJson)
const ordinaryC = Schema.decodeUnknownSync(Texts)(ordinaryCJson)
const ordinaryD = Schema.decodeUnknownSync(Texts)(ordinaryDJson)
/** Both title lists together: the matcher sees 400 titles and 400 paths in every set. */
const names = new DraftNames({ parts: [], threads: [...titles, ...plainTitles], files })

const idOf = (mark: DraftMark) => (mark.kind === 'value' ? `${mark.property}:${mark.numbers.join(' ')}` : (mark.options[0]?.id ?? ''))
const readAs = (mark: DraftMark, text: string) => (mark.kind === 'value' ? '' : `${text.slice(mark.start, mark.end)} → ${idOf(mark)}`)

/** Every place `part` occurs in `text`, as start offsets (a shared name can appear twice in one draft). */
const occurrences = (text: string, part: string) => {
  const found: Array<number> = []
  for (let at = text.indexOf(part); at >= 0; at = text.indexOf(part, at + 1)) found.push(at)
  return found
}

/**
 * Recall floors for thread and file marks on the naming set, each rounded down to a multiple of 5% from the share the matcher
 * measured on this fixture (see plans/work/draft-names.md). Threads and files apart: a thread is one of several titles that
 * share words, a file is one of at most four paths with its name.
 */
// Measured 2026-12-28 with the rules of that day: threads 36 of 50 (72%), files 32 of 32 (100%). The key was corrected on
// that day too (two thread drafts named other titles); the rules, not the floor, cost the six threads lost since the earlier 42.
const threadRecallFloor = 0.7
const fileRecallFloor = 1

/** A thread or file mark the draft did not ask for: the ordinary sets must produce none. */
const wrongThingMarks = (texts: ReadonlyArray<string>) =>
  texts.flatMap(text => names.read(text).flatMap(mark => (mark.kind === 'value' || mark.kind === 'part' ? [] : [readAs(mark, text)])))

describe('long draft-name fixtures', () => {
  it('leaves the reported draft alone when its title is one of several orchard stack titles', () => {
    const draft =
      "yesterday i left the release notes half done, and the thread on the export button still says open. after lunch i want to finish the notes, check the two small tests that failed on the bot, then reply to the reviewer. the bot checks my message and adds a link to the review each time it runs, which is slow, so tell me whether yesterday's retry logs explain the delay."
    const local = new DraftNames({
      parts: [],
      threads: [
        { id: 'orchard', label: 'Rebase the orchard stack on main and add two small tests' },
        { id: 'retries', label: 'Orchard stack retries' },
        { id: 'cleanup', label: 'Orchard stack cleanup' },
      ],
      files: ['src/orchard/stack.ts'],
    })
    assert.deepStrictEqual(
      local.read(draft).map(mark => readAs(mark, draft)),
      [],
    )
  })

  it('gives no thread or file mark to any of the 200 drafts of set a, against 400 titles and 400 paths', () => {
    assert.deepStrictEqual(wrongThingMarks(ordinaryA), [], `set a: ${wrongThingMarks(ordinaryA).length} wrong`)
  })

  it('gives no thread or file mark to any of the 200 drafts of set b, against 400 titles and 400 paths', () => {
    assert.deepStrictEqual(wrongThingMarks(ordinaryB), [], `set b: ${wrongThingMarks(ordinaryB).length} wrong`)
  })

  it('gives no thread or file mark to any of the 100 drafts of set c, against 400 titles and 400 paths', () => {
    assert.deepStrictEqual(wrongThingMarks(ordinaryC), [], `set c: ${wrongThingMarks(ordinaryC).length} wrong`)
  })

  it('gives no thread or file mark to the 100 drafts of set d, written before the rules changed on 2026-12-28', () => {
    // The first run of set d marked one wrong thing: draft 18 says "the license was fine", and the extension-less name
    // "license" took the one root file LICENSE. Rule 4 of 2026-12-28 (no dot, no slash: only the build files) removes it.
    // The set was not reworded; the rules changed after its first run.
    assert.deepStrictEqual(wrongThingMarks(ordinaryD), [])
  })

  it('names the thread or file of each naming draft with no wrong mark, and recalls at least the floor', () => {
    const report = { threads: { right: 0, wrong: 0, expected: 0 }, files: { right: 0, wrong: 0, expected: 0 } }
    const wrong: Array<string> = []
    for (const draft of naming) {
      for (const want of draft.marks) report[want.kind === 'thread' ? 'threads' : 'files'].expected++
      for (const mark of names.read(draft.text)) {
        if (mark.kind === 'value' || mark.kind === 'part') continue
        const bucket = report[mark.kind === 'thread' ? 'threads' : 'files']
        // A shared name counts right when the meant one is among the offered options (up to four files).
        const fits = draft.marks.some(
          want =>
            want.kind === mark.kind &&
            mark.options.some(option => want.ids.includes(option.id)) &&
            occurrences(draft.text, want.text).some(start => mark.start < start + want.text.length && mark.end > start),
        )
        if (fits) bucket.right++
        else {
          bucket.wrong++
          wrong.push(`${draft.text} → ${idOf(mark)}`)
        }
      }
    }
    console.info('naming report', JSON.stringify(report))
    assert.deepStrictEqual(wrong, [], wrong.join('\n'))
    assert.isAtLeast(report.threads.right / report.threads.expected, threadRecallFloor, JSON.stringify(report))
    assert.isAtLeast(report.files.right / report.files.expected, fileRecallFloor, JSON.stringify(report))
  })
})
