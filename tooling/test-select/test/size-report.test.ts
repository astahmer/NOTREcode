import { Record } from 'effect'
import { expect, it } from 'vitest'
import { holdDurations } from '../hold-durations.ts'
import { addedFiles, sizeLines } from '../size-report.ts'

const run = (files: Readonly<{ [file: string]: number }>) => ({ projects: { unit: { files: Record.map(files, duration => ({ duration })) } } })
const none = new Map<string, string>()
const steady = { 'steady.test.ts': 60_000 }

it('names a 5 s file on its second slow run in a row, never on the first, and only once', () => {
  const slow = run({ ...steady, 'a.test.ts': 30_000 })
  const start = run({ ...steady, 'a.test.ts': 5000 })
  const first = holdDurations({ fresh: slow, old: start })
  const second = holdDurations({ fresh: slow, old: first })
  const third = holdDurations({ fresh: slow, old: second })
  expect(sizeLines({ known: start, fresh: first, added: none })).toStrictEqual(['sizes: 0 file(s) to look at, 0 added since the last run'])
  expect(sizeLines({ known: first, fresh: second, added: none })).toStrictEqual([
    'sizes: 1 file(s) to look at, 0 added since the last run',
    'sizes: a.test.ts grew from 6.3 s to 7.8 s',
  ])
  expect(sizeLines({ known: second, fresh: third, added: none })).toHaveLength(1)
})

it('names a new file over 1 s with the commit that added it, also when a gate recorded it before', () => {
  const added = addedFiles('\0abc123 test: two files\n\nnew.test.ts\nquick.test.ts\n\0def456 feat: other\n\nsrc.ts\n')
  expect(
    sizeLines({ known: run({ ...steady, 'new.test.ts': 2000 }), fresh: run({ ...steady, 'new.test.ts': 2100, 'quick.test.ts': 900 }), added }),
  ).toStrictEqual(['sizes: 1 file(s) to look at, 2 added since the last run', 'sizes: new file new.test.ts takes 2.1 s, added by abc123 test: two files'])
})

it('says when the whole run was slower', () => {
  expect(sizeLines({ known: run({ 'a.test.ts': 7000, 'b.test.ts': 100 }), fresh: run({ 'a.test.ts': 8700, 'b.test.ts': 125 }), added: none })).toStrictEqual([
    'sizes: 1 file(s) to look at, 0 added since the last run (busy run)',
    'sizes: a.test.ts grew from 7.0 s to 8.7 s (busy run)',
  ])
})
