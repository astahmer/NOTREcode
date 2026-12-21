import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Effect, FileSystem, Path, Schema, Stdio, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * `fold.ts --repo <jj repo> --lines <lines.tsv> --base <rev> --out <fold.tsv> [--tips <tips.tsv>]`: folds the lines of a
 * megaland onto one tip in order, recording for each row the status and the tip it took. A line is named by its snapshot
 * tip commit id (`<seq>\t<bookmark>\t<tip>`, or a two-column lines file plus `--tips` mapping bookmark to commit id).
 *
 * A line's revisions are selected by their change ids, never by the snapshot's raw commit ids: an earlier fold attempt
 * or a branch rewrite leaves those commit ids hidden behind visible copies, and `jj rebase -r` of a chain whose
 * non-root revisions are hidden rewrites only the root (megaland pass 3, l-summary-briefs-rest: only its first revision
 * reached main). After the rebase every revision of the line must be present in the new head; a line missing any is
 * recorded `partial` with the missing change ids and its operation is restored so the fold tip never carries half a
 * line.
 */
const usage = 'usage: fold.ts --repo <jj repo> --lines <lines.tsv> --base <rev> --out <fold.tsv> [--tips <tips.tsv>]'

class FoldUsage extends Schema.TaggedError<FoldUsage>()('FoldUsage', {
  message: Schema.String,
  hint: Schema.String,
}) {}

interface LineRow {
  readonly seq: string
  readonly bookmark: string
  readonly tip: string
}

const parseLines = (input: { readonly lines: string; readonly tips?: string | undefined }): ReadonlyArray<LineRow> => {
  const tips = new Map<string, string>()
  for (const raw of input.tips?.split('\n') ?? []) {
    const [bookmark, tip] = raw.trim().split('\t')
    if (bookmark !== undefined && tip !== undefined && bookmark !== '' && tip !== '') tips.set(bookmark, tip)
  }
  const rows: Array<LineRow> = []
  for (const raw of input.lines.split('\n')) {
    const line = raw.trimEnd()
    if (line === '') continue
    const [seq, bookmark, tipColumn] = line.split('\t')
    if (seq === undefined || bookmark === undefined || seq === '' || bookmark === '') continue
    const tip = tipColumn === undefined || tipColumn === '' ? tips.get(bookmark) : tipColumn
    if (tip !== undefined && tip !== '') rows.push({ seq, bookmark, tip })
  }
  return rows
}

const program = Effect.gen(function* () {
  const args = yield* (yield* Stdio.Stdio).args
  const flags = new Map<string, string>()
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index] ?? ''
    const value = args[index + 1]
    if (!key.startsWith('--') || value === undefined) {
      return yield* new FoldUsage({ message: `bad argument ${key}`, hint: usage })
    }
    flags.set(key, value)
  }
  const repoInput = flags.get('--repo')
  const linesFile = flags.get('--lines')
  const baseInput = flags.get('--base')
  const outFile = flags.get('--out')
  if (repoInput === undefined || linesFile === undefined || baseInput === undefined || outFile === undefined) {
    return yield* new FoldUsage({ message: 'missing required flag', hint: usage })
  }
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const repo = path.resolve(repoInput)
  const run = (program: string, argv: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(ChildProcess.make(program, [...argv], { cwd: repo, stdin: 'ignore', extendEnv: true }))
      const [out, err, code] = yield* Effect.all(
        [Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr)), handle.exitCode],
        { concurrency: 'unbounded' },
      )

      return { ok: code === 0, out: out.trim(), err: err.trim() }
    }).pipe(Effect.scoped)
  const jj = (...argv: ReadonlyArray<string>) => run('jj', ['--no-pager', '--color=never', '-R', repo, ...argv])
  const jjr = (...argv: ReadonlyArray<string>) => jj('--ignore-working-copy', ...argv)
  const lines = (text: string) =>
    text
      .split('\n')
      .map(line => line.trim())
      .filter(line => line !== '')
  const tipRow = (row: LineRow, status: string, stop: string, extra: string) =>
    `${row.seq}\t${row.bookmark}\t${status}\ttip=${stop}${extra === '' ? '' : `\t${extra}`}`

  const base = (yield* jjr('log', '-r', baseInput, '--no-graph', '-T', 'commit_id')).out
  if (base === '') return yield* new FoldUsage({ message: `no revision ${baseInput}`, hint: 'Name the fold base commit id.' })
  const linesText = yield* fs.readFileString(path.resolve(linesFile))
  const tipsFile = flags.get('--tips')
  const tipsText = tipsFile === undefined ? undefined : yield* fs.readFileString(path.resolve(tipsFile))
  const rows = parseLines({ lines: linesText, tips: tipsText })

  let tip = base
  const out: Array<string> = []
  for (const row of rows) {
    const own = yield* jjr('log', '-r', `::${row.tip} ~ ::${base}`, '--no-graph', '-T', 'change_id ++ "\\n"')
    const changes = [...new Set(lines(own.out))].sort()
    if (changes.length === 0) {
      out.push(tipRow(row, 'skipped', tip, 'empty=no-revisions-beyond-base'))
      continue
    }
    const changeSet = `(${changes.map(change => `change_id(${change})`).join('|')})`
    const present = (rev: string) =>
      Effect.map(jjr('log', '-r', `::${rev} & ${changeSet}`, '--no-graph', '-T', 'change_id ++ "\\n"'), result => new Set(lines(result.out)))
    const before = yield* present(tip)
    const lineage = lines(
      (yield* jjr('log', '-r', `(::${row.tip} ~ ::${base}) ~ ::${tip}`, '--no-graph', '-T', 'commit_id ++ "\\t" ++ change_id ++ "\\n"')).out,
    )
      .map(line => line.split('\t'))
      .flatMap(([commit, change]) => (commit === undefined || change === undefined ? [] : [{ commit, change }]))
      .filter(entry => !before.has(entry.change))
    const visible = new Set(
      lines(
        (yield* jjr('log', '-r', `::visible_heads() & (${lineage.map(entry => entry.commit).join('|') || 'none()'})`, '--no-graph', '-T', 'commit_id ++ "\\n"'))
          .out,
      ),
    )
    const selected: Array<string> = []
    for (const entry of lineage) {
      if (visible.has(entry.commit)) {
        selected.push(entry.commit)
        continue
      }
      const copies = lines(
        (yield* jjr(
          'log',
          '-r',
          `change_id(${entry.change}) ~ ::${tip}`,
          '--no-graph',
          '-T',
          'commit_id ++ "\\t" ++ committer.timestamp().format("%s") ++ "\\n"',
        )).out,
      )
        .map(line => line.split('\t'))
        .flatMap(([commit, stamp]) => (commit === undefined || stamp === undefined ? [] : [{ commit, stamp }]))
        .sort((left, right) => Number(right.stamp) - Number(left.stamp))
      const copy = copies[0]?.commit
      if (copy !== undefined) selected.push(copy)
    }
    const finish = (status: string, nextTip: string, extra: string) => {
      out.push(tipRow(row, status, nextTip, extra))
    }
    if (selected.length === 0) {
      const missing = changes.filter(change => !before.has(change))
      if (missing.length > 0) finish('partial', tip, `missing=${missing.join(',')}`)
      else finish('folded', tip, `changes=${changes.length}`)
      continue
    }
    const operation = (yield* jjr('op', 'log', '-n1', '--no-graph', '-T', 'id.short(40)')).out
    const rebased = yield* jj('rebase', '-r', selected.join('|'), '-o', tip, '--skip-emptied')
    if (!rebased.ok) {
      yield* jj('op', 'restore', operation)
      finish('skipped', tip, `rebase-failed=${rebased.err}`)
      continue
    }
    const conflicts = lines((yield* jjr('log', '-r', `${tip}:: & conflicts()`, '--no-graph', '-T', 'commit_id.short(12)')).out)
    if (conflicts.length > 0) {
      yield* jj('op', 'restore', operation)
      finish('skipped', tip, `conflicts=${conflicts.join(',')}`)
      continue
    }
    const heads = lines((yield* jjr('log', '-r', `heads(${tip}:: & ${changeSet})`, '--no-graph', '-T', 'commit_id ++ "\\n"')).out)
    if (heads.length > 1) {
      yield* jj('op', 'restore', operation)
      finish('skipped', tip, `heads=${heads.join(',')}`)
      continue
    }
    const candidate = heads[0] ?? tip
    const landed = yield* present(candidate)
    const missing = changes.filter(change => !landed.has(change))
    if (missing.length > 0) {
      yield* jj('op', 'restore', operation)
      finish('partial', tip, `missing=${missing.join(',')}${candidate === tip ? '' : `\tcandidate=${candidate}`}`)
      continue
    }
    tip = candidate
    finish('folded', tip, `changes=${changes.length}`)
  }
  yield* fs.writeFileString(path.resolve(outFile), `${out.join('\n')}\n`)
})

if (import.meta.main) program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
