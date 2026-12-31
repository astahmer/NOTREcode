import { arrangeContributions, type ArrangementSpec } from '@notrecode/kernel/arrangement'
import { contribute, contributeEach, type EachContribution, type Contribution, Verdict } from '@notrecode/kernel/contribution'
import { type PlanExplanation } from '@notrecode/kernel/explain'
import { CurrentInvocation, Participants } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { type AnyOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { migrate } from '@notrecode/storage'
import { Clock, Effect, FileSystem, Option, Path, Semaphore } from 'effect'
import { SqlClient } from 'effect/sql'
import { type CompositionBlock, coreBlocks } from './blocks.ts'
import {
  CompositionsFailure,
  compositionsApprove,
  compositionsBlocks,
  compositionsDiff,
  compositionsGet,
  compositionsHistory,
  compositionsProposals,
  compositionsPropose,
  compositionsReject,
  compositionsResolve,
  compositionsRollback,
  type OperationPreview,
  operations,
  operationsConfigure,
  operationsOptions,
  type PlanSummary,
  Proposal,
} from './contracts.ts'
import { type CompositionDocument, emptyComposition, parseComposition } from './format.ts'
import { type CompositionLayer, CompositionRules, type CompositionSource, type ResolvedComposition } from './resolve.ts'
import { makeProposalStore, makeVersionStore, migrations } from './store.ts'
import { compositionsPanel, operationChip, operationOpenCommand, operationsPanel } from './ui-metadata.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

export interface CompositionsPluginOptions<R = never> {
  /** The installation directory: `<home>/compositions/*.{json,yaml,yml}` are installation layers. */
  readonly home: string
  /** The project whose `.notrecode/compositions/` files are project layers while it is trusted. `null`: none. */
  readonly project: string | null
  /** Whether the project's `.notrecode/` may load (plan 08 floor 4). Default: trusted. */
  readonly projectTrusted?: Effect.Effect<boolean>
  /** Building blocks other plugins offer (`use` entries). `compositions/deny` and `compositions/ask` are always there. */
  readonly blocks?: ReadonlyArray<CompositionBlock<R>>
}

const failure = (message: string, hint: string) => new CompositionsFailure({ message, hint })

const storeFailure = (what: string) => (error: { readonly message: string }) =>
  failure(`${what}: ${error.message}`, 'Check the database (dataDir) is writable, then retry; notre compositions history shows what is stored.')

const summaryOf = (plan: PlanExplanation): PlanSummary => ({
  winner: plan.impl.winner,
  steps: plan.steps.map(step => ({
    contribution: step.contribution,
    phase: step.phase,
    ...(step.band === undefined ? {} : { band: step.band }),
    placedBy: step.placedBy,
  })),
  skipped: plan.skipped,
})

const unarranged: ArrangementSpec = { identity: '', rearrange: () => undefined }

const isFile = (name: string) => /\.(json|ya?ml)$/iu.test(name)

/**
 * `notre compositions get`: the version a person names it by, who saved it and why, then what it rules. Nothing stored is
 * its own screen, because the empty document a read answers looks like a stored one that happens to set nothing.
 */
const getLines = [
  {
    when: '{version}',
    lines: [
      'composition v{version}[[ · {message}]]',
      '  author    {author|default:unknown}',
      '  stored    {createdAt|time|head:10}',
      {
        each: 'document.contributions',
        lines: ['  rule      {contribution}[[ on {operation}]]{enabled|map:false= · off,*=}[[ · {reason}]]'],
        empty: '  rule      none: every contribution runs where its plugin put it',
      },
      { each: 'document.operations', lines: ['  options   {key}: {value.options|json}'], empty: '  options   none' },
      { each: 'document.use', lines: ['  use       {name}: {block} on {operation} ({phase})'], empty: '  use       none' },
    ],
  },
  {
    when: '{version|missing:1}',
    lines: ['no stored composition; every operation runs its default', 'next: notre compositions propose --reason "why" --changes "[…]"'],
  },
]

const planLines = (path: string) => ({
  each: path,
  lines: [
    '{operation}',
    { each: 'after.steps', lines: ['  {phase|pad:9}{contribution}  ({placedBy|join:, })'] },
    { each: 'after.skipped', lines: ['  skipped  {contribution}: {why}'] },
  ],
})

const exposures = exposeTools({
  name: 'compositions',
  entries: [
    {
      _tag: 'Tool' as const,
      operation: operationsConfigure.id,
      render: {
        _tag: 'Text' as const,
        lines: [
          '[[composition v{version} · generation {generation}]]',
          '[[{version|missing:dry run, nothing saved}]]',
          { each: 'changes', lines: ['  {path}: {before|json} → {after|json}'], empty: '  nothing changed' },
          planLines('operations'),
        ],
      },
    },
    { _tag: 'Tool' as const, operation: operationsOptions.id },
    {
      _tag: 'Tool' as const,
      operation: compositionsResolve.id,
      render: {
        _tag: 'Text' as const,
        lines: [
          'composition [[v{version}]][[ · identity {identity}]]',
          { each: 'sources', lines: ['  source {label} ({scope}, {loaded|map:true=loaded,*=not loaded})[[: {why}]]'] },
          { each: 'rules', lines: ['  {contribution}[[ on {operation}]]', { each: 'fields', lines: ['    {key} = {value.value|json}  ← {value.source}'] }] },
          { each: 'uses', lines: ['  use {name}: {block} on {operation} ({phase})  ← {source}'] },
          { each: 'warnings', lines: [{ status: 'warning: {.}' }] },
        ],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: compositionsHistory.id,
      render: {
        _tag: 'Table' as const,
        rows: 'versions',
        columns: [
          { label: 'VERSION', value: 'v{version}' },
          { label: 'AUTHOR', value: '{author}' },
          { label: 'RULES', value: '{rules}' },
          { label: 'MESSAGE', value: '{message}' },
        ],
        empty: 'No stored composition yet: notre operations configure saves the first version.',
      },
    },
    { _tag: 'Tool' as const, operation: compositionsGet.id, render: { _tag: 'Text' as const, lines: getLines } },
    {
      _tag: 'Tool' as const,
      operation: compositionsDiff.id,
      render: {
        _tag: 'Text' as const,
        lines: ['v{from} → v{to}', { each: 'changes', lines: ['  {path}: {before|json} → {after|json}'], empty: '  no differences' }],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: compositionsPropose.id,
      render: {
        _tag: 'Text' as const,
        lines: [
          'proposal {id} ({status}) by {author}: {reason}',
          { each: 'diff', lines: ['  {path}: {before|json} → {after|json}'] },
          planLines('preview'),
          { status: 'A person applies it with: notre compositions approve {id} --yes' },
        ],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: compositionsProposals.id,
      render: {
        _tag: 'Table' as const,
        rows: 'proposals',
        columns: [
          { label: 'ID', value: '{id}' },
          { label: 'STATUS', value: '{status}' },
          { label: 'AUTHOR', value: '{author}' },
          { label: 'CHANGES', value: '{diff|count}' },
          { label: 'REASON', value: '{reason}' },
        ],
        empty: 'No proposals.',
      },
    },
    { _tag: 'Tool' as const, operation: compositionsReject.id },
    {
      _tag: 'Tool' as const,
      operation: compositionsBlocks.id,
      render: {
        _tag: 'Table' as const,
        rows: 'blocks',
        columns: [
          { label: 'BLOCK', value: '{id}' },
          { label: 'PHASES', value: '{phases|join:,}' },
          { label: 'WHAT', value: '{description}' },
        ],
        empty: 'no building blocks; next: notre plugins list names a plugin that offers one',
      },
    },
    {
      _tag: 'Tool' as const,
      operation: compositionsRollback.id,
      destructive: true,
      cli: { positional: ['to'] },
      render: {
        _tag: 'Text' as const,
        lines: ['restored v{restored} as v{version} · generation {generation}', { each: 'changes', lines: ['  {path}: {before|json} → {after|json}'] }],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: compositionsApprove.id,
      destructive: true,
      render: { _tag: 'Text' as const, lines: ['proposal {proposal.id} approved by {proposal.decidedBy}: composition v{version} · generation {generation}'] },
    },
  ],
})

/**
 * Compositions (plan 01 §Configuration merge, §Product consequences 3): configuring an operation is an operation
 * (`operations.configure`); the installation's composition is versioned in SQLite (history, diff, rollback); JSON/YAML
 * files under `<home>/compositions` and a trusted project's `.notrecode/compositions` layer on top; agents propose and a
 * person approves. Each generation build reads the layers and hands the kernel one arrangement (this plugin is the
 * runtime's only `arrangers` entry), so a change is a make-before-break refresh and `operations.explain` shows it.
 */
export const compositionsPlugin = <R = never>(options: CompositionsPluginOptions<R>) => {
  const blocks: ReadonlyArray<CompositionBlock<R>> = [...coreBlocks, ...(options.blocks ?? [])]
  // Survives refreshes (the same plugin object is rebuilt), so two writers never interleave append and refresh.
  const writeLock = Semaphore.makeUnsafe(1)
  return definePlugin({
    id: 'compositions',
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      yield* migrate({ plugin: 'compositions', migrations })
      const versions = makeVersionStore(sql)
      const proposals = makeProposalStore(sql, Proposal)

      const readDirectory = (directory: string, scope: 'installation' | 'project') =>
        Effect.gen(function* () {
          if (!(yield* fs.exists(directory).pipe(Effect.orElseSucceed(() => false)))) return []
          const names = (yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []))).filter(isFile).sort()
          return yield* Effect.forEach(names, name =>
            Effect.gen(function* () {
              const file = path.join(directory, name)
              const text = yield* fs.readFileString(file).pipe(Effect.option)
              if (Option.isNone(text))
                return { _tag: 'Skipped' as const, source: { label: file, kind: 'file' as const, scope, loaded: false, why: 'unreadable' } }
              const parsed = yield* Effect.result(parseComposition({ text: text.value, file }))

              return parsed._tag === 'Failure'
                ? {
                    _tag: 'Skipped' as const,
                    source: { label: file, kind: 'file' as const, scope, loaded: false, why: `${parsed.failure.message} ${parsed.failure.hint}` },
                  }
                : { _tag: 'Layer' as const, layer: { source: { label: file, kind: 'file' as const, scope, loaded: true }, document: parsed.success } }
            }),
          )
        })

      /** Every layer in order, the store's document replaced by `stored` when given (a preview of the next version). */
      const loadLayers = (stored?: { readonly version: number | null; readonly document: CompositionDocument }) =>
        Effect.gen(function* () {
          const latest = stored === undefined ? yield* versions.latest : Option.none()
          const storeDocument = stored?.document ?? Option.getOrUndefined(Option.map(latest, each => each.document))
          const storeVersion = stored?.version ?? Option.getOrNull(Option.map(latest, each => each.version))
          const layers: Array<CompositionLayer> = []
          const unloaded: Array<CompositionSource> = []
          if (storeDocument !== undefined)
            layers.push({ source: { label: `store v${storeVersion ?? 'next'}`, kind: 'store', scope: 'installation', loaded: true }, document: storeDocument })
          const collect = (
            entries: ReadonlyArray<
              { readonly _tag: 'Skipped'; readonly source: CompositionSource } | { readonly _tag: 'Layer'; readonly layer: CompositionLayer }
            >,
          ) => {
            for (const entry of entries) {
              if (entry._tag === 'Layer') layers.push(entry.layer)
              else unloaded.push(entry.source)
            }
          }
          collect(yield* readDirectory(path.join(options.home, 'compositions'), 'installation'))
          if (options.project !== null) {
            const directory = path.join(options.project, '.notrecode', 'compositions')
            const trusted = yield* options.projectTrusted ?? Effect.succeed(true)
            if (trusted) collect(yield* readDirectory(directory, 'project'))
            else if (yield* fs.exists(directory).pipe(Effect.orElseSucceed(() => false)))
              unloaded.push({ label: directory, kind: 'file', scope: 'project', loaded: false, why: 'the project is not trusted: notre trust grant loads it' })
          }

          return { resolved: CompositionRules.resolve(layers, unloaded), version: storeVersion }
        })

      const boot = yield* loadLayers()
      const active = boot.resolved
      const warnings: Array<string> = [...active.warnings]
      if (active.identity !== '' && !(yield* arrangeContributions(CompositionRules.arrangementOf(active))))
        warnings.push('this kernel does not let the compositions plugin rearrange contributions (KernelOptions.arrangers); rules are listed but not applied')

      // Block uses become this plugin's own contributions (`compositions/<name>`), bound when their operation is loaded.
      const blockContributions: ReadonlyArray<EachContribution> = (yield* Effect.forEach(active.uses, entry =>
        Effect.gen(function* () {
          const block = blocks.find(each => each.id === entry.use.block)
          if (block === undefined) {
            warnings.push(
              `${entry.source}: use ${entry.use.name} names block ${entry.use.block}, which no loaded plugin offers (notre compositions blocks lists them)`,
            )
            return []
          }
          if (!block.phases.includes(entry.use.phase)) {
            warnings.push(`${entry.source}: block ${block.id} does not fit phase ${entry.use.phase} (it fits ${block.phases.join(', ')})`)
            return []
          }
          const made = yield* Effect.result(block.make({ name: entry.use.name, phase: entry.use.phase, source: entry.source, params: entry.use.with }))

          if (made._tag === 'Failure') {
            warnings.push(made.failure.message)
            return []
          }
          const use = entry.use
          const build = made.success
          const match =
            use.match === undefined
              ? undefined
              : {
                  ...(use.match.keys === undefined ? {} : { keys: use.match.keys }),
                  ...(use.match.participant === undefined ? {} : { participant: use.match.participant }),
                }
          return [
            contributeEach({
              select: operation => operation.id === use.operation,
              build: (operation): Contribution['spec'] => {
                const meta = {
                  name: use.name,
                  ...(match === undefined ? {} : { match }),
                  ...(use.band === undefined ? {} : { band: use.band }),
                  ...(use.before === undefined ? {} : { before: use.before }),
                  ...(use.after === undefined ? {} : { after: use.after }),
                }
                return { ...build(operation), ...meta }
              },
            }),
          ]
        }),
      )).flat()
      for (const warning of warnings) yield* Effect.logWarning(`compositions: ${warning}`)

      /** Every contribution the live registry knows, per operation, with its phase when the explanation says it. */
      const registryOf = (kernel: KernelShape) =>
        Effect.gen(function* () {
          const all = yield* kernel.operations
          const entries = yield* Effect.forEach(all, operation =>
            // Explained without any arrangement, so a contribution the active composition disabled still shows its phase.
            Effect.map(Effect.option(kernel.explain(operation, undefined, undefined, { arrangement: unarranged })), plan => {
              const phases = new Map<string, string>()
              if (Option.isSome(plan)) {
                for (const step of plan.value.steps) phases.set(step.contribution, step.phase)
                for (const each of plan.value.impl.shadowed) phases.set(each.contribution, 'impl')
                for (const each of plan.value.skipped) if (!phases.has(each.contribution)) phases.set(each.contribution, 'unknown')
              }
              return [operation.id, { operation, phases }] as const
            }),
          )

          return new Map(entries)
        })

      type Registry = Effect.Success<ReturnType<typeof registryOf>>

      const validateDocument = (registry: Registry, document: CompositionDocument) => {
        const problems: Array<string> = []
        const where = (contribution: string, operation: string | undefined) =>
          [...registry.values()].filter(entry => (operation === undefined || entry.operation.id === operation) && entry.phases.has(contribution))
        for (const rule of document.contributions ?? []) {
          if (rule.operation !== undefined && !registry.has(rule.operation)) {
            problems.push(`operation ${rule.operation} is not loaded`)
            continue
          }
          const found = where(rule.contribution, rule.operation)
          if (found.length === 0) {
            problems.push(`${rule.contribution} is not registered${rule.operation === undefined ? '' : ` on ${rule.operation}`}`)
            continue
          }
          for (const entry of found) {
            const phase = entry.phases.get(rule.contribution)
            for (const target of [...(rule.before ?? []), ...(rule.after ?? []), ...(rule.overrides ?? [])])
              if (!entry.phases.has(target))
                problems.push(`${rule.contribution} on ${entry.operation.id} orders against ${target}, which is not registered there`)
            const ordered = phase === 'prepare' || phase === 'around' || phase === 'finalize'
            if ((rule.band !== undefined || rule.before !== undefined || rule.after !== undefined) && phase !== 'unknown' && !ordered)
              problems.push(
                `${rule.contribution} is a${phase === 'admit' || phase === 'impl' || phase === 'observe' ? `n ${phase}` : ` ${phase}`} contribution: only prepare, around and finalize take a band or before/after`,
              )
            if ((rule.strength !== undefined || rule.overrides !== undefined) && phase !== 'impl' && phase !== 'unknown')
              problems.push(`${rule.contribution} is not an implementation: strength and overrides apply to impl contributions`)
          }
        }
        for (const operation of Object.keys(document.operations ?? {})) if (!registry.has(operation)) problems.push(`operation ${operation} is not loaded`)
        for (const use of document.use ?? []) {
          if (!registry.has(use.operation)) problems.push(`use ${use.name}: operation ${use.operation} is not loaded`)
          const block = blocks.find(each => each.id === use.block)
          if (block === undefined) problems.push(`use ${use.name}: no plugin offers block ${use.block}`)
          else if (!block.phases.includes(use.phase)) problems.push(`use ${use.name}: block ${use.block} fits ${block.phases.join(', ')}, not ${use.phase}`)
        }
        return problems
      }

      /** Operations a document change touches: named ones, and those where a changed rule's contribution is registered. */
      const touched = (registry: Registry, before: CompositionDocument, after: CompositionDocument) => {
        const ids = new Set<string>()
        for (const rule of [...(before.contributions ?? []), ...(after.contributions ?? [])]) {
          if (rule.operation !== undefined) ids.add(rule.operation)
          else for (const entry of registry.values()) if (entry.phases.has(rule.contribution)) ids.add(entry.operation.id)
        }
        for (const use of [...(before.use ?? []), ...(after.use ?? [])]) ids.add(use.operation)
        for (const operation of [...Object.keys(before.operations ?? {}), ...Object.keys(after.operations ?? {})]) ids.add(operation)
        return [...ids].filter(id => registry.has(id)).sort()
      }

      const explainFailed = (operation: string) => (error: { readonly message: string }) =>
        failure(
          `the composition would break ${operation}: ${error.message}`,
          'Change the rule (band, before/after, overrides) so the plan resolves; operations.explain shows the current plan.',
        )

      /** Before and after plans for each touched operation, the after one previewed with the next arrangement (nothing swaps). */
      const previewOf = (kernel: KernelShape, registry: Registry, operationIds: ReadonlyArray<string>, next: ArrangementSpec) =>
        Effect.forEach(operationIds, operationId =>
          Effect.gen(function* () {
            const entry = registry.get(operationId)
            if (entry === undefined) return []
            const operation: AnyOperation = entry.operation
            const before = yield* kernel.explain(operation).pipe(Effect.mapError(explainFailed(operationId)))
            const after = yield* kernel.explain(operation, undefined, undefined, { arrangement: next }).pipe(Effect.mapError(explainFailed(operationId)))

            const preview: OperationPreview = { operation: operationId, before: summaryOf(before), after: summaryOf(after) }
            return [preview]
          }),
        ).pipe(Effect.map(each => each.flat()))

      const currentDocument = Effect.map(versions.latest, latest =>
        Option.match(latest, {
          onNone: () => ({ version: null, document: emptyComposition }),
          onSome: each => ({ version: each.version, document: each.document }),
        }),
      )

      /** Validates `next` against the registry and previews it; fails with every problem at once. */
      const check = (kernel: KernelShape, base: CompositionDocument, next: CompositionDocument) =>
        Effect.gen(function* () {
          const registry = yield* registryOf(kernel)
          const problems = validateDocument(registry, next)
          if (problems.length > 0)
            return yield* failure(
              `the composition does not fit the loaded plugins: ${problems.join('; ')}`,
              'operations.explain <operation> lists the contributions and their phases; fix the ids or the phase-specific fields.',
            )
          const nextResolved = (yield* loadLayers({ version: null, document: next }).pipe(Effect.mapError(storeFailure('reading the composition layers'))))
            .resolved
          const preview = yield* previewOf(kernel, registry, touched(registry, base, next), CompositionRules.arrangementOf(nextResolved))

          return { preview, diff: CompositionRules.diff(base, next) }
        })

      const callerLabel = Effect.map(Effect.service(CurrentInvocation), invocation => `${invocation.participant.kind}:${invocation.participant.id}`)

      /** Saves `document` as the next version and swaps a generation with it; a rejected generation drops the version again. */
      const commit = (kernel: KernelShape, entry: { readonly document: CompositionDocument; readonly message: string }) =>
        writeLock
          .withPermit(
            Effect.gen(function* () {
              const author = yield* callerLabel
              const at = yield* Clock.currentTimeMillis
              const version = yield* versions
                .append({ document: entry.document, author, message: entry.message, at })
                .pipe(Effect.mapError(storeFailure('saving the composition')))
              const swapped = yield* Effect.result(kernel.refresh({ strict: true }))
              if (swapped._tag === 'Failure') {
                yield* versions.drop(version).pipe(Effect.ignore)
                return yield* failure(
                  `the composition was rejected, the previous one keeps serving: ${swapped.failure.errors.map(error => error.message).join('; ')}`,
                  'Fix the reported rule and configure again; operations.explain shows the current plan.',
                )
              }

              return { version, generation: swapped.success.id }
            }),
          )
          .pipe(Effect.withSpan('compositions commit'))

      const humanOnly = (what: string) => () =>
        Effect.map(Effect.service(CurrentInvocation), invocation =>
          Participants.actsAsPerson(invocation.participant)
            ? Verdict.allow
            : Verdict.deny(`only a person may ${what}; ask the person to run it (notre compositions …)`),
        )

      const personFirst = (reason: string) =>
        Effect.map(Effect.service(CurrentInvocation), invocation => (Participants.actsAsPerson(invocation.participant) ? Verdict.allow : Verdict.ask(reason)))

      const resolveOutput = (resolved: ResolvedComposition, version: number | null) => ({
        version,
        identity: resolved.identity,
        sources: resolved.sources,
        rules: resolved.rules.map(rule => ({ contribution: rule.contribution, operation: rule.operation ?? null, fields: { ...rule.fields } })),
        options: resolved.options,
        uses: resolved.uses.map(entry => ({
          name: entry.use.name,
          block: entry.use.block,
          operation: entry.use.operation,
          phase: entry.use.phase,
          source: entry.source,
        })),
        warnings,
      })

      const notFound = (id: string) => failure(`no composition proposal ${id}`, 'notre compositions proposals lists them.')

      return [
        ...blockContributions,
        contribute(operationsConfigure).admit({
          name: 'person-first',
          guard: input =>
            input.dryRun === true
              ? Effect.succeed(Verdict.allow)
              : personFirst('an agent wants to change how operations compose; approve to apply it, or ask it to use compositions.propose'),
        }),
        contribute(compositionsRollback).admit({ name: 'person-first', guard: () => personFirst('an agent wants to roll the composition back') }),
        contribute(compositionsReject).admit({ name: 'person-only', guard: humanOnly('reject a composition proposal') }),

        contribute(operationsConfigure).impl({
          name: 'store',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const current = yield* currentDocument.pipe(Effect.mapError(storeFailure('reading the composition')))
              const next = CompositionRules.applyChanges(current.document, input.changes)
              const checked = yield* check(kernel, current.document, next)
              if (input.dryRun === true) return { version: null, generation: null, document: next, operations: checked.preview, changes: checked.diff }
              if (checked.diff.length === 0) return { version: current.version, generation: null, document: next, operations: checked.preview, changes: [] }
              const committed = yield* commit(kernel, {
                document: next,
                message: input.message ?? `configure ${checked.diff.map(change => change.path).join(', ')}`.slice(0, 200),
              })
              const registry = yield* registryOf(kernel)
              const after = yield* Effect.forEach(checked.preview, preview =>
                Effect.gen(function* () {
                  const operation = registry.get(preview.operation)?.operation
                  if (operation === undefined) return preview
                  const plan = yield* kernel.explain(operation).pipe(Effect.mapError(explainFailed(preview.operation)))

                  return { ...preview, after: summaryOf(plan) }
                }),
              )

              return { version: committed.version, generation: committed.generation, document: next, operations: after, changes: checked.diff }
            }).pipe(Effect.withSpan('operations configure', { attributes: { changes: input.changes.length, dryRun: input.dryRun === true } })),
        }),

        contribute(operationsOptions).impl({
          name: 'resolved',
          strength: 'default',
          run: input => Effect.succeed({ operation: input.operation, options: active.options[input.operation] ?? {} }),
        }),

        contribute(compositionsResolve).impl({
          name: 'resolved',
          strength: 'default',
          run: () => Effect.succeed(resolveOutput(active, boot.version)),
        }),

        contribute(compositionsHistory).impl({
          name: 'store',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const list = yield* versions.list(input.limit ?? 50)

              return {
                active: list[0]?.version ?? null,
                versions: list.map(each => ({
                  version: each.version,
                  author: each.author,
                  message: each.message,
                  createdAt: each.createdAt,
                  rules: (each.document.contributions?.length ?? 0) + (each.document.use?.length ?? 0) + Object.keys(each.document.operations ?? {}).length,
                })),
              }
            }).pipe(Effect.mapError(storeFailure('reading the history'))),
        }),

        contribute(compositionsGet).impl({
          name: 'store',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const found = input.at === undefined ? yield* versions.latest : yield* versions.get(input.at)
              if (Option.isNone(found)) {
                if (input.at === undefined) return { version: null, author: '', message: 'no stored composition yet', createdAt: 0, document: emptyComposition }
                return yield* failure(`no composition version ${input.at}`, 'notre compositions history lists the stored versions.')
              }

              return found.value
            }).pipe(Effect.catchTag(['SqlError', 'SchemaError'], storeFailure('reading the composition'))),
        }),

        contribute(compositionsDiff).impl({
          name: 'store',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const documentAt = (version: number) =>
                version === 0
                  ? Effect.succeed(emptyComposition)
                  : Effect.flatMap(versions.get(version), found =>
                      Option.match(found, {
                        onNone: () => Effect.fail(failure(`no composition version ${version}`, 'notre compositions history lists the stored versions.')),
                        onSome: each => Effect.succeed(each.document),
                      }),
                    )
              const to =
                input.to ??
                Option.getOrElse(
                  Option.map(yield* versions.latest, each => each.version),
                  () => 0,
                )

              return { from: input.from, to, changes: CompositionRules.diff(yield* documentAt(input.from), yield* documentAt(to)) }
            }).pipe(Effect.catchTag(['SqlError', 'SchemaError'], storeFailure('reading the history'))),
        }),

        contribute(compositionsRollback).impl({
          name: 'store',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const current = yield* currentDocument
              const target = input.to === 0 ? emptyComposition : Option.getOrUndefined(Option.map(yield* versions.get(input.to), each => each.document))
              if (target === undefined) return yield* failure(`no composition version ${input.to}`, 'notre compositions history lists the stored versions.')
              const checked = yield* check(kernel, current.document, target)
              const committed = yield* commit(kernel, { document: target, message: `rollback to v${input.to}` })

              return { version: committed.version, restored: input.to, generation: committed.generation, changes: checked.diff }
            }).pipe(Effect.catchTag(['SqlError', 'SchemaError'], storeFailure('rolling back'))),
        }),

        contribute(compositionsPropose).impl({
          name: 'store',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const current = yield* currentDocument
              const next = input.document ?? CompositionRules.applyChanges(current.document, input.changes ?? [])
              const checked = yield* check(kernel, current.document, next)
              if (checked.diff.length === 0) return yield* failure('the proposal changes nothing', 'compositions.resolve shows the active composition.')
              const proposal: Proposal = {
                id: WallClock.randomId().slice(0, 8),
                status: 'pending',
                reason: input.reason,
                author: yield* callerLabel,
                createdAt: yield* Clock.currentTimeMillis,
                baseVersion: current.version,
                ...(input.changes === undefined ? {} : { changes: input.changes }),
                ...(input.document === undefined ? {} : { document: input.document }),
                preview: checked.preview,
                diff: checked.diff,
              }
              yield* proposals.put({ id: proposal.id, status: proposal.status, createdAt: proposal.createdAt, value: proposal })

              return proposal
            }).pipe(Effect.catchTag(['SqlError', 'SchemaError'], storeFailure('saving the proposal'))),
        }),

        contribute(compositionsProposals).impl({
          name: 'store',
          strength: 'default',
          run: input => Effect.map(proposals.list(input.status), list => ({ proposals: list })).pipe(Effect.mapError(storeFailure('reading proposals'))),
        }),

        contribute(compositionsApprove).impl({
          name: 'store',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const found = yield* proposals.get(input.id)
              if (Option.isNone(found)) return yield* notFound(input.id)
              const proposal = found.value
              if (proposal.status !== 'pending')
                return yield* failure(
                  `proposal ${input.id} is already ${proposal.status}`,
                  'notre compositions proposals --status pending lists the open ones.',
                )
              const current = yield* currentDocument
              // Changes re-apply to what is active now, so a proposal made on an older version keeps the newer rules.
              const next = proposal.document ?? CompositionRules.applyChanges(current.document, proposal.changes ?? [])
              yield* check(kernel, current.document, next)
              const committed = yield* commit(kernel, { document: next, message: `proposal ${proposal.id}: ${proposal.reason}`.slice(0, 200) })
              const decided: Proposal = {
                ...proposal,
                status: 'approved',
                decidedBy: yield* callerLabel,
                decidedAt: yield* Clock.currentTimeMillis,
                appliedVersion: committed.version,
              }
              yield* proposals.put({ id: decided.id, status: decided.status, createdAt: decided.createdAt, value: decided })

              return { proposal: decided, version: committed.version, generation: committed.generation }
            }).pipe(Effect.catchTag(['SqlError', 'SchemaError'], storeFailure('approving the proposal'))),
        }),

        contribute(compositionsReject).impl({
          name: 'store',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const found = yield* proposals.get(input.id)
              if (Option.isNone(found)) return yield* notFound(input.id)
              if (found.value.status !== 'pending')
                return yield* failure(`proposal ${input.id} is already ${found.value.status}`, 'Only a pending proposal can be rejected.')
              const decided: Proposal = {
                ...found.value,
                status: 'rejected',
                decidedBy: yield* callerLabel,
                decidedAt: yield* Clock.currentTimeMillis,
                ...(input.reason === undefined ? {} : { decision: input.reason }),
              }
              yield* proposals.put({ id: decided.id, status: decided.status, createdAt: decided.createdAt, value: decided })

              return decided
            }).pipe(Effect.catchTag(['SqlError', 'SchemaError'], storeFailure('rejecting the proposal'))),
        }),

        contribute(compositionsBlocks).impl({
          name: 'registry',
          strength: 'default',
          run: () =>
            Effect.succeed({
              blocks: blocks.map(block => ({ id: block.id, description: block.description, phases: block.phases, params: block.paramsSchema })),
            }),
        }),

        // Exposure marks apply only when the mcp plugin (tools.exposed) is loaded.
        contributeEach({ select: operation => operation.id === exposures.operationId, build: () => exposures.spec }),

        // `contributeUi` is `whenLoaded` already, so a kernel without the layout plugin still loads this one.
        contributeUi({ plugin: 'compositions', entries: [operationsPanel, compositionsPanel, operationOpenCommand, operationChip] }),
      ]
    }),
  })
}
