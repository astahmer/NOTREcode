import { assert, describe, it } from '@effect/vitest'
import { readDelimited } from '../src/ui/delimited.ts'

/** The table of a CSV or TSV file (`src/ui/delimited.ts`): RFC 4180, and what spreadsheets and hand-edited files do beside it. */

const read = (text: string, over: { readonly tabs?: boolean; readonly cut?: boolean } = {}) => readDelimited(text, { tabs: false, cut: false, ...over })

describe('reading a CSV or TSV file', () => {
  it('takes the first row as the header, and a last line break adds no row', () => {
    const table = read('name,size\na,1\nb,2\n')
    assert.deepStrictEqual(table.header, ['name', 'size'])
    assert.deepStrictEqual(table.rows, [
      ['a', '1'],
      ['b', '2'],
    ])
    assert.strictEqual(table.columns, 2)
  })

  it('keeps separators, doubled quotes and line breaks of a quoted cell', () => {
    const table = read('id,note\r\n1,"Hello, ""you"""\r\n2,"one\r\ntwo\n\nthree"\r\n')
    assert.deepStrictEqual(table.rows, [
      ['1', 'Hello, "you"'],
      ['2', 'one\ntwo\n\nthree'],
    ])
    assert.strictEqual(table.uneven.count, 0)
  })

  it('drops a byte order mark, also before a quoted header, and reads CRLF, LF and lone CR', () => {
    assert.deepStrictEqual(read('\uFEFF"name",size\r\na,1\r\n').header, ['name', 'size'])
    assert.deepStrictEqual(read('name,size\ra,1\rb,2').rows, [
      ['a', '1'],
      ['b', '2'],
    ])
  })

  it('finds a semicolon or a tab separator, also with commas in the numbers and the names', () => {
    const french = read('Nom, prénom;Prix\nDupont, Jean;1 234,50\nMartin, Zoé;12,00\n')
    assert.deepStrictEqual(french.header, ['Nom, prénom', 'Prix'])
    assert.deepStrictEqual(french.rows[0], ['Dupont, Jean', '1 234,50'])
    assert.deepStrictEqual(read('a\tb, c\n1\t2, 3\n').header, ['a', 'b, c'])
    // A `.tsv` says its separator itself.
    assert.deepStrictEqual(read('a, b\nc, d\n', { tabs: true }).rows, [['c, d']])
  })

  it('a quoted separator does not count when the separator is looked for', () => {
    assert.deepStrictEqual(read('"a;b;c",d\n"e;f;g",h\n').rows, [['e;f;g', 'h']])
  })

  it('keeps empty cells, one after a last separator too, and skips blank lines', () => {
    assert.deepStrictEqual(read('a,b,c\n,,\n\n1,,').rows, [
      ['', '', ''],
      ['1', '', ''],
    ])
    // In a single column an empty line is an empty value.
    assert.deepStrictEqual(read('a\n1\n\n2\n').rows, [['1'], [''], ['2']])
  })

  it('counts the uneven rows and says where the first is; the table is as wide as its widest row', () => {
    const table = read('a,b\n1,2\n3\n4,5,6\n')
    assert.deepStrictEqual(table.uneven, { count: 2, first: 2 })
    assert.strictEqual(table.columns, 3)
    assert.deepStrictEqual(table.rows[1], ['3'])
  })

  it('a quote nobody closes is text, so the rows after it stay rows', () => {
    const table = read('a,b\n1,"open\n2,"fine"\n3,x\n')
    assert.strictEqual(table.openQuote, null, 'the next quote closes this one')
    const broken = read('a,b\n1,"open\n2,fine\n3,x\n')
    assert.strictEqual(broken.openQuote, 1)
    assert.deepStrictEqual(broken.rows, [
      ['1', '"open'],
      ['2', 'fine'],
      ['3', 'x'],
    ])
  })

  it('a quote inside a cell is text', () => {
    assert.deepStrictEqual(read('pipe,cm\n5" pipe,12\n').rows, [['5" pipe', '12']])
  })

  it('drops the row a shortened read cut, in a quoted cell too', () => {
    assert.deepStrictEqual(read('a,b\n1,2\n3,4', { cut: true }).rows, [['1', '2']])
    const quoted = read('a,b\n1,2\n3,"cut he', { cut: true })
    assert.deepStrictEqual(quoted.rows, [['1', '2']])
    assert.strictEqual(quoted.openQuote, null)
  })

  it('a stray quote in a shortened read does not swallow the rest of it', () => {
    const table = read(`a,b\n1,"open\n${'2,3\n'.repeat(20_000)}`, { cut: true })
    assert.strictEqual(table.rows.length, 20_001)
    assert.strictEqual(table.openQuote, 1)
  })

  it('an empty file has no column, and a header alone no row', () => {
    for (const text of ['', '\uFEFF', '\n', '\r\n\r\n']) assert.strictEqual(read(text).columns, 0, JSON.stringify(text))
    const header = read('a,b\n')
    assert.strictEqual(header.columns, 2)
    assert.deepStrictEqual(header.rows, [])
  })

  it('knows the columns that hold numbers, in English and French notation, and leaves dates and codes alone', () => {
    const table = read(
      [
        'count;price;french;share;date;postcode;phone;mixed;empty',
        '1;$1,234.50;1 234,50 €;12%;2026-12-01;01000;+33 6 12 34 56 78;1;',
        '-20;$2.00;−3,20 €;4.5 %;2026-12-02;75011;+33 6 12 34 56 79;two;',
        '3e4;;-;n/a;2026-12-03;69003;+33 6 12 34 56 70;3;',
      ].join('\n'),
    )
    assert.deepStrictEqual(table.numeric, [true, true, true, true, false, false, false, false, false])
  })

  it('reads 20,000 rows whole', () => {
    const table = read(`id,name\n${Array.from({ length: 20_000 }, (_, index) => `${index + 1},"row, ${index + 1}"`).join('\n')}`)
    assert.strictEqual(table.rows.length, 20_000)
    assert.deepStrictEqual(table.rows.at(-1), ['20000', 'row, 20000'])
  })
})
