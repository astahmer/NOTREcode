import { parseSync, Visitor } from 'oxc-parser'

/**
 * A migration runs while the serve it replaces still drains its runs on the same database (`serve-handoff.ts`), so
 * one statement that walks a whole existing table holds the write lock for every writer on the file (2026-12-20:
 * `013-messages-model-changes` built an index over 260k messages for 20-37 s). And the draining serve runs the old
 * code against the new schema, so a migration may add but never take away.
 *
 * A plain migration (`{ id, run }`) may create tables and indexes on them, and add columns; it may not rewrite a table
 * some other migration created. That work goes through `rewriteInBatches` (`@notrecode/storage`), one rowid range per
 * commit; a drop or rename waits for a later release. `migration-guard-allow: <why>` inside the migration object
 * accepts a table that stays small.
 */
export interface HeavyMigration {
  readonly file: string
  readonly id: string
  readonly reason: string
}

const sqlWord = '["`]?(\\w+)["`]?'
const created = new RegExp(String.raw`\bCREATE\s+(?:VIRTUAL\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?${sqlWord}`, 'giu')
const rewrites: ReadonlyArray<{ readonly pattern: RegExp; readonly what: string }> = [
  { pattern: new RegExp(String.raw`\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?\w+\s+ON\s+${sqlWord}`, 'giu'), what: 'builds an index over' },
  { pattern: new RegExp(String.raw`\bUPDATE\s+(?:OR\s+\w+\s+)?${sqlWord}\s+SET\b`, 'giu'), what: 'updates' },
  { pattern: new RegExp(String.raw`\bDELETE\s+FROM\s+${sqlWord}`, 'giu'), what: 'deletes from' },
  { pattern: new RegExp(String.raw`\bINSERT\s+(?:OR\s+\w+\s+)?INTO\s+\w+[^;]*?\bSELECT\b[^;]*?\bFROM\s+${sqlWord}`, 'giu'), what: 'copies rows out of' },
  { pattern: new RegExp(String.raw`\bALTER\s+TABLE\s+${sqlWord}\s+(?:DROP|RENAME)\b`, 'giu'), what: 'drops or renames a part of' },
  { pattern: new RegExp(String.raw`\bDROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?${sqlWord}`, 'giu'), what: 'drops' },
]

/** Every plain migration in `text` that rewrites a table it did not create itself. */
export const heavyMigrations = (options: { readonly file: string; readonly text: string }): ReadonlyArray<HeavyMigration> => {
  const parsed = parseSync(options.file, options.text, { lang: options.file.endsWith('x') ? 'tsx' : 'ts' })
  const migrations: Array<{ readonly id: string; readonly start: number; readonly end: number }> = []
  // The SQL a migration writes: its string and template literals, an interpolation read as `?`.
  const texts: Array<{ readonly start: number; readonly text: string }> = []
  new Visitor({
    ObjectExpression: node => {
      const keys = new Map(
        node.properties.flatMap(property =>
          property.type === 'Property' && property.key.type === 'Identifier' ? [[property.key.name, property.value] as const] : [],
        ),
      )
      const id = keys.get('id')
      if (keys.has('run') && id?.type === 'Literal' && typeof id.value === 'string' && /^\d{3}-/u.test(id.value))
        migrations.push({ id: id.value, start: node.start, end: node.end })
    },
    Literal: node => {
      if (typeof node.value === 'string') texts.push({ start: node.start, text: node.value })
    },
    TemplateLiteral: node => void texts.push({ start: node.start, text: node.quasis.map(quasi => quasi.value.cooked ?? quasi.value.raw).join(' ? ') }),
  }).visit(parsed.program)

  return migrations.flatMap(migration => {
    if (options.text.slice(migration.start, migration.end).includes('migration-guard-allow:')) return []
    const sql = texts
      .filter(text => text.start >= migration.start && text.start < migration.end)
      .map(text => text.text)
      .join(';\n')
    const own = new Set([...sql.matchAll(created)].map(match => match[1]?.toLowerCase()))
    const reasons = rewrites.flatMap(rule =>
      [...sql.matchAll(rule.pattern)].flatMap(match => {
        const table = match[1]?.toLowerCase()

        return table === undefined || own.has(table) ? [] : [`${rule.what} ${table}`]
      }),
    )

    return reasons.length === 0 ? [] : [{ file: options.file, id: migration.id, reason: [...new Set(reasons)].join(', ') }]
  })
}
