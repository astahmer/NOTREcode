import { Option, Schema } from 'effect'

/**
 * What the lander's unit gate reads from the test selector (one-landing-path P16, `unit_tests` in land-git.sh): the
 * answer `tooling/test-select/main.ts --json` wrote to `select.json`, read once. The shape is the selector's `Selection`
 * (`@notrecode/project-checks/contracts`), kept open here: a gated tree whose selector names a newer `added` reason
 * still runs its selection instead of refusing it as undecodable.
 */

const Selected = Schema.TaggedStruct('Selected', {
  files: Schema.Array(Schema.String),
  added: Schema.optionalKey(Schema.Array(Schema.String)),
  fallbacks: Schema.optionalKey(Schema.Array(Schema.String)),
  deferred: Schema.optionalKey(
    Schema.Struct({
      files: Schema.Array(Schema.String),
      seconds: Schema.Number,
      slow: Schema.Array(Schema.String),
      budgetSeconds: Schema.Number,
      refill: Schema.optionalKey(Schema.Array(Schema.String)),
    }),
  ),
  unrelated: Schema.optionalKey(Schema.Struct({ files: Schema.Array(Schema.String), seconds: Schema.Number })),
  bounded: Schema.optionalKey(Schema.Struct({ reason: Schema.String, paths: Schema.Array(Schema.String) })),
  close: Schema.optionalKey(Schema.Record(Schema.String, Schema.Number)),
  direct: Schema.optionalKey(Schema.Struct({ count: Schema.Number, left: Schema.Array(Schema.String) })),
  why: Schema.optionalKey(Schema.Record(Schema.String, Schema.Array(Schema.String))),
})
const Full = Schema.TaggedStruct('Full', { reason: Schema.String, paths: Schema.optionalKey(Schema.Array(Schema.String)) })
const decodeSelection = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Union([Selected, Full])))
const decodeHits = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ hits: Schema.Number })))
const decodeListed = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.Struct({ file: Schema.String }))))

type Selection = Schema.Schema.Type<typeof Selected> | Schema.Schema.Type<typeof Full>

type Why = Readonly<Record<string, ReadonlyArray<string>>>

/**
 * The selector's reasons that say more than "some import leads there", strongest first. `imports` is not one: nearly
 * every test that starts a kernel imports every built-in plugin. `spells` is not one either: short texts (`'): the '`)
 * are everywhere, so a file with nothing else is only counted.
 */
export const links = ['joins', 'changed', 'traced', 'probed', 'table-reader', 'marks', 'folder-loader', 'web-build', 'unrecorded']

/** The strongest stated link of a test file to the change, as the selector words it. */
const linkOf = (input: { readonly file: string; readonly why: Why }) => {
  const reasons = input.why[input.file] ?? []

  return links.flatMap((kind, rank) => reasons.filter(reason => reason.split(' ')[0] === kind).map(reason => ({ rank, reason })))[0]
}

/** A reason with its first item only: a verdict's list is parted by commas, and so are the items of one reason. */
const short = (reason: string) => reason.split(', ')[0] ?? reason

/** The first three names and how many more the list in `full` holds. */
const firstThree = (input: { readonly names: ReadonlyArray<string>; readonly full: string }) =>
  `${input.names.slice(0, 3).join(', ')}${input.names.length > 3 ? ` and ${input.names.length - 3} more in ${input.full}` : ''}`

const uniqueSorted = (files: ReadonlyArray<string>) => [...new Set(files.filter(file => file !== ''))].toSorted()

/**
 * What starting a test file costs on top of its recorded time, on the scale of the records: 0.16 s on m1 at speed 12.7.
 * Fitted on 31 m1 gates that ran on one host (2026-12-23 and 24, load varied): without it 2 of them were priced over
 * 60 s and 20 took longer, with it 19 were.
 */
const fileStartMs = 2000

export const LanderSelection = {
  decode: (text: string) => decodeSelection(text),
  /** Why the selector refused, as the verdict names it: `selector-failed` for an answer it could not read. */
  reason: (selection: Option.Option<Selection>) => {
    const full = Option.getOrElse(selection, (): Selection => ({ _tag: 'Full', reason: 'selector-failed' }))
    if (full._tag === 'Selected') return ''

    return `${full.reason} ${(full.paths ?? []).slice(0, 3).join(',')}`
  },
  /** The tree guards join a selection whose tree's selector did not add them; a re-gate reruns its unit (not system) files. */
  files: (input: {
    readonly files: ReadonlyArray<string>
    readonly added?: ReadonlyArray<string> | undefined
    readonly treeGuards: ReadonlyArray<string>
    readonly regate: ReadonlyArray<string>
  }) =>
    uniqueSorted([
      ...input.files,
      ...((input.added ?? []).includes('tree-guards') ? [] : input.treeGuards),
      ...input.regate.filter(file => !file.endsWith('.system.test.ts')),
    ]),
  /**
   * The files a gate runs first and cuts last: those an earlier gate refused a line for (`failed`), then the direct tests
   * (`close`), nearest first. e52c0c20565b turned main red with a failed one its gate had picked and the clock had cut.
   */
  direct: (input: {
    readonly files: ReadonlyArray<string>
    readonly close?: Readonly<Record<string, number>> | undefined
    readonly failed?: ReadonlySet<string> | undefined
  }) => {
    const distance = new Map(Object.entries(input.close ?? {}))
    const place = (file: string) => (input.failed?.has(file) === true ? 0 : distance.get(file))

    return input.files.filter(file => place(file) !== undefined).toSorted((a, b) => (place(a) ?? 0) - (place(b) ?? 0))
  },
  /** What a verdict says of the files of `direct` no result came from, so nobody reads "passed" as "everything related passed". */
  directNote: (input: {
    readonly count: number
    readonly unrun: ReadonlyArray<string>
    readonly why?: Why | undefined
    readonly failed?: ReadonlySet<string> | undefined
  }) => {
    if (input.unrun.length === 0) return ''
    const named = input.unrun.map(file => ({
      file,
      link: input.failed?.has(file) === true ? { rank: -1, reason: 'failed an earlier gate' } : linkOf({ file, why: input.why ?? {} }),
    }))
    const joined = named.toSorted((a, b) => (a.link?.rank ?? links.length) - (b.link?.rank ?? links.length))
    const names = joined.map(({ file, link }) => (link === undefined ? file : `${file} ${short(link.reason)}`))

    return `NOT every related test ran: ${input.unrun.length} of ${input.count} test files that import a changed file, or a file that imports one, or call an operation the change joins or leaves, or failed an earlier gate, did not (${firstThree({ names, full: 'direct.unrun' })})`
  },
  /**
   * The files a gate left out for time that the selector had tied to the change by more than an import, strongest link
   * first: 028eaecdad6f and dbf7db9f90b0 (2026-12-24) turned main red with a test their verdicts had only counted.
   */
  linked: (input: { readonly unrun: ReadonlyArray<string>; readonly why?: Why | undefined }) => {
    const why = input.why ?? {}

    return {
      files: input.unrun
        .flatMap(file => {
          const link = linkOf({ file, why })
          return link === undefined ? [] : [{ file, ...link }]
        })
        .toSorted((a, b) => a.rank - b.rank)
        .map(({ file, reason }) => ({ file, reason })),
      textOnly: input.unrun.filter(file => linkOf({ file, why }) === undefined && (why[file] ?? []).some(reason => reason.startsWith('spells '))).length,
    }
  },
  /** What a verdict says of `linked`, '' when it holds nothing. */
  linkedNote: (input: { readonly files: ReadonlyArray<{ readonly file: string; readonly reason: string }>; readonly textOnly: number }) => {
    const shared = input.textOnly === 0 ? '' : `${input.textOnly} that only share a text with it`
    if (input.files.length === 0) return shared === '' ? '' : `of them ${shared}`
    const names = input.files.map(({ file, reason }) => `${file} ${short(reason)}`)

    return `of them ${input.files.length} with a known link to this change (${firstThree({ names, full: 'linked.unrun' })})${shared === '' ? '' : `, ${shared}`}`
  },
  note: (input: {
    readonly count: number
    readonly fileMax: string
    readonly added?: ReadonlyArray<string> | undefined
    readonly bounded?: { readonly reason: string; readonly paths: ReadonlyArray<string> } | undefined
    readonly deferred?:
      | {
          readonly files: ReadonlyArray<string>
          readonly seconds: number
          readonly slow: ReadonlyArray<string>
          readonly budgetSeconds: number
          readonly refill?: ReadonlyArray<string> | undefined
        }
      | undefined
    readonly unrelated?: { readonly files: ReadonlyArray<string>; readonly seconds: number } | undefined
    readonly fallbacks?: ReadonlyArray<string> | undefined
  }) => {
    const why =
      [...(input.bounded ? [`bounded ${input.bounded.reason} ${input.bounded.paths.slice(0, 2).join(',')}`] : []), ...(input.added ?? [])].join('+') || 'record'
    const slow = input.deferred && input.deferred.slow.length > 0 ? `; slow over ${input.fileMax}s, not run: ${input.deferred.slow.slice(0, 3).join(',')}` : ''
    const refill = input.deferred?.refill === undefined ? '' : `, ${input.deferred.refill.length} of them left out with room to spare (test_refill)`
    const deferred = input.deferred
      ? `; deferred ${input.deferred.files.length} (${input.deferred.seconds}s recorded) over the ${input.deferred.budgetSeconds}s budget${refill}${slow}`
      : ''
    const unrelated = input.unrelated
      ? `; not related ${input.unrelated.files.length} (${input.unrelated.seconds}s recorded): they read nothing that moved`
      : ''
    const fallbacks = (input.fallbacks ?? []).slice(0, 5).join(',')

    return `selected ${input.count} (${why})${deferred}${unrelated}${fallbacks === '' ? '' : `; fallback: ${fallbacks}`}`
  },
  /**
   * Seconds a selection costs one host: recorded durations (3 s for a file with none) and what starting each file costs,
   * over the host's speed.
   */
  work: (input: { readonly durations: ReadonlyMap<string, number>; readonly files: ReadonlyArray<string>; readonly speed: number }) =>
    Math.round(input.files.reduce((sum, file) => sum + (input.durations.get(file) ?? 3000) + fileStartMs, 0) / 1000 / input.speed),
  /** How many of `files` are direct tests, and the seconds they cost this host, as `work` counts them. */
  directWork: (input: {
    readonly durations: ReadonlyMap<string, number>
    readonly direct: ReadonlyArray<string>
    readonly files: ReadonlyArray<string>
    readonly speed: number
  }) => {
    const direct = new Set(input.direct)
    const files = input.files.filter(file => direct.has(file))

    return { count: files.length, seconds: LanderSelection.work({ durations: input.durations, files, speed: input.speed }) }
  },
  /** The hits of the cache plan's last line, 0 for a plan it cannot read. */
  cacheHits: (text: string) =>
    decodeHits(text.trim().split('\n').at(-1) ?? '').pipe(
      Option.map(plan => plan.hits),
      Option.getOrElse(() => 0),
    ),
  /** `vitest list --json` files, relative to the root they ran in. */
  listedFiles: (input: { readonly json: string; readonly root: string }) =>
    decodeListed(input.json).pipe(
      Option.map(entries => entries.map(entry => (entry.file.startsWith(`${input.root}/`) ? entry.file.slice(input.root.length + 1) : entry.file))),
      Option.getOrElse((): ReadonlyArray<string> => []),
    ),
} as const
