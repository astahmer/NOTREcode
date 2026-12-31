import { Host } from '@notrecode/host'
import { contribute, contributeEach } from '@notrecode/kernel/contribution'
import { invoke } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import {
  type BlockedBackend,
  type SecretBackend,
  SecretBackendFailure,
  type SecretBackendRow,
  SecretExists,
  secretBackends,
  type SecretBackendsReport,
  secretsBackendGet,
  secretsBackendNames,
  secretsBackendRemove,
  secretsBackendSet,
  secretsLookup,
  secretsRemove,
  secretsSet,
} from '@notrecode/runtime-contracts/secret-backends'
import { SecretNotFound, secretVariable } from '@notrecode/runtime-contracts/secrets'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { Config, Effect, Option, Path, Redacted, Result } from 'effect'
import { defaultBackends } from './backends.ts'
import { entries as catalogRows } from './exposures.ts'
import { orderBackends, registerSecretStores } from './register.ts'
import { secretReferenceControl, secretsPanel, secretsSettingsLink } from './ui-metadata.ts'

/** What the plugin factory takes. Tests pass a scratch home, a platform and backends; the builtin passes nothing. */
export interface SecretStoresPluginOptions {
  /** The installation home, `<home>/secrets`. Default: `NOTRECODE_HOME`, else `$HOME/.notrecode`. */
  readonly home?: string | undefined
  /** `darwin`, `linux`, `win32`. Default: the running host's platform (backend modules probe with it). */
  readonly platform?: string | undefined
  /** The backend list. Default: the plain file store, the one every platform has. */
  readonly backends?: ReadonlyArray<SecretBackend> | undefined
  readonly order?: ReadonlyArray<string> | undefined
  readonly writeTo?: string | undefined
}

/**
 * The doctor's line for the store a new key lands in. A backend's probe location often names the backend itself
 * ("the macOS keychain (service notrecode-…)"): wrapping the label around it reads as a stutter.
 */
export const secretStoreSummary = (label: string, location: string) =>
  location.includes(label) ? `new secrets go to ${location}` : `new secrets go to ${label} (${location})`

/** The installation home, resolved the way `runtimePaths` does, without importing the runtime (a plugin may not). */
const homeOf = Effect.gen(function* () {
  const path = yield* Path.Path
  const explicit = yield* Config.option(Config.String('NOTRECODE_HOME'))
  if (Option.isSome(explicit)) return path.resolve(explicit.value)
  const user = yield* Config.option(Config.String('HOME'))
  if (Option.isSome(user)) return path.join(user.value, '.notrecode')
  return yield* Effect.fail(
    new SecretBackendFailure({
      backend: 'file',
      message: 'neither NOTRECODE_HOME nor HOME is set, so the file store has no home',
      hint: 'Set NOTRECODE_HOME to the folder notrecode keeps its data in, then restart.',
    }),
  )
})

/** The doctor report, as much of it as this plugin reads and writes back. */
interface DoctorFindingView {
  readonly check: string
  readonly status: 'ok' | 'warn' | 'fail' | 'skipped'
  readonly summary: string
  readonly hint: string | null
}

interface DoctorReportView {
  readonly worst: 'ok' | 'warn' | 'fail'
  readonly findings: ReadonlyArray<DoctorFindingView>
}

const worstOf = (findings: ReadonlyArray<DoctorFindingView>): 'ok' | 'warn' | 'fail' =>
  findings.some(finding => finding.status === 'fail') ? 'fail' : findings.some(finding => finding.status === 'warn') ? 'warn' : 'ok'

const blockedHint = (blocked: ReadonlyArray<BlockedBackend>) => [...new Set(blocked.map(each => each.next))].join('; ')

/**
 * `secret:ALIAS` values from the stores this machine has, behind the runtime's environment-first chain: `secrets.lookup`
 * walks the declared order, `secrets.set`/`remove` write and delete, `secrets.backends` reports every store with the one
 * command that makes it usable, and `installation.doctor` gains a `secrets` finding. Values are `Redacted` end to end
 * and never leave the server; spans carry the alias and the backend only.
 *
 * The chain is composed, not just this plugin's own list: every store that registered through `registerSecretBackend`
 * (the OS keyrings, the vaults) appears in `secrets.backends` and is read through the `secrets.backend.*` seams, in the
 * report's order. The stores this plugin owns answer directly, so the fast path (the file store) pays no extra call.
 */
export const secretStoresPlugin = (options: SecretStoresPluginOptions = {}) =>
  definePlugin({
    id: 'secret-stores',
    version: '0.1.0',
    operations: [
      secretBackends,
      secretsSet,
      secretsRemove,
      secretsLookup,
      // The backend seams: contracts here, impls matched per backend id by registerSecretBackend.
      secretsBackendGet,
      secretsBackendNames,
      secretsBackendSet,
      secretsBackendRemove,
    ],
    setup: Effect.gen(function* () {
      const host = yield* Host
      const home = options.home ?? (yield* homeOf)
      const platform = options.platform ?? host.platform
      const backends = options.backends ?? (yield* defaultBackends({ home, platform }))
      const order = options.order
      const writeTo = options.writeTo === undefined || options.writeTo === 'auto' ? undefined : options.writeTo
      const ordered = orderBackends(backends, order)
      const empty: SecretBackendsReport = { order: [], writeTo: null, backends: [] }

      /** Every backend this plugin owns, with its probe, in lookup order: the doctor reads this, never another plugin's. */
      const probed = Effect.forEach(ordered, backend => Effect.map(backend.probe, probe => ({ backend, probe })))

      /** The composed rows: this plugin's stores plus every store another plugin registered, in the report's order. */
      const composed = invoke(secretBackends, {})
      const ownById = new Map(backends.map(backend => [backend.id, backend] as const))

      const seamFailure = (row: SecretBackendRow, message: string) =>
        new SecretBackendFailure({
          backend: row.id,
          message,
          hint: `Run \`notre secrets backends\` to see ${row.id}'s state and enable the plugin that provides it, then retry.`,
        })

      /** How one row reads: this plugin's backend directly, or another plugin's backend through its seams. */
      const entryOf = (row: SecretBackendRow) => {
        const own = ownById.get(row.id)
        if (own !== undefined) return { get: own.get, names: own.names, set: own.set, remove: own.remove }
        const get = (alias: string) =>
          invoke(secretsBackendGet, { backend: row.id, alias }).pipe(
            Effect.map(result => Option.fromNullishOr(result.value)),
            Effect.catchTag('ResolutionError', () => Effect.fail(seamFailure(row, `${row.label} is registered but not loaded`))),
          )
        const names = invoke(secretsBackendNames, { backend: row.id }).pipe(
          Effect.map(result => result.names),
          Effect.catchTag('ResolutionError', () => Effect.fail(seamFailure(row, `${row.label} is registered but not loaded`))),
        )
        const set =
          row.writable === false
            ? undefined
            : (input: { readonly alias: string; readonly value: Redacted.Redacted<string> }) =>
                invoke(secretsBackendSet, { backend: row.id, alias: input.alias, value: input.value }).pipe(
                  Effect.catchTag('ResolutionError', () => Effect.fail(seamFailure(row, `${row.label} is registered but not loaded`))),
                )
        const remove =
          row.writable === false
            ? undefined
            : (alias: string) =>
                invoke(secretsBackendRemove, { backend: row.id, alias }).pipe(
                  Effect.map(result => result.removed),
                  Effect.catchTag('ResolutionError', () => Effect.fail(seamFailure(row, `${row.label} is registered but not loaded`))),
                )
        return { get, names, set, remove }
      }

      /** How often a replace began to clear other stores: a lookup that ran across one may have missed the key in both. */
      let moved = 0

      const walk = (alias: string) =>
        Effect.gen(function* () {
          const report = yield* composed
          const blocked: Array<BlockedBackend> = []
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- order decides: the first store that has the alias wins, and later ones must not be read
          for (const row of report.backends) {
            if (row.state !== 'ready') {
              if (row.next !== null) blocked.push({ backend: row.id, next: row.next })
              continue
            }
            const value = yield* entryOf(row).get(alias)
            if (Option.isSome(value)) return { value: value.value, store: row.id, blocked }
          }

          return { value: null, store: null, blocked }
        })

      const lookup = (alias: string) =>
        Effect.gen(function* () {
          // oxlint-disable-next-line antislop/no-passthrough-variable -- a snapshot: a replace moves `moved` while the walk runs
          const seen = moved
          const found = yield* walk(alias)

          return found.value === null && moved !== seen ? yield* walk(alias) : found
        }).pipe(Effect.withSpan('secret lookup', { attributes: { alias } }))

      /** Every alias each readable store holds, first store wins: what a new or existing alias would collide with. */
      const namedOf = (report: SecretBackendsReport) =>
        Effect.gen(function* () {
          const ready = report.backends.filter(row => row.state === 'ready')
          const lists = yield* Effect.forEach(ready, row => Effect.map(entryOf(row).names, names => ({ store: row.id, names })))

          const held = new Map<string, string>()
          for (const list of lists) for (const name of list.names) if (!held.has(name)) held.set(name, list.store)
          return held
        })

      /**
       * Replaces an alias without a moment in which no store holds it: write the new value, read it back, then clear the
       * other stores. A write that is refused or kept wrong leaves every store as it was.
       */
      const replaceIn = (input: {
        readonly alias: string
        readonly value: Redacted.Redacted<string>
        readonly target: SecretBackendRow
        readonly set: NonNullable<ReturnType<typeof entryOf>['set']>
        readonly others: ReadonlyArray<SecretBackendRow>
      }) =>
        Effect.gen(function* () {
          const { alias, target } = input
          const own = entryOf(target)
          // A value the target can no longer read does not stop the replace: it only cannot be put back.
          const before = yield* Effect.result(own.get(alias))
          const listed = yield* Effect.forEach(input.others, row => Effect.map(entryOf(row).names, names => ({ row, holds: names.includes(alias) })))
          const holders = listed.filter(each => each.holds).map(each => ({ row: each.row, remove: entryOf(each.row).remove }))
          const readOnly = holders.find(each => each.remove === undefined)?.row
          if (readOnly !== undefined)
            return yield* Effect.fail(
              new SecretBackendFailure({
                backend: readOnly.id,
                message: `${readOnly.label} holds ${alias} and cannot be cleared, so ${alias} was not replaced`,
                hint: `Remove ${alias} in ${readOnly.label} itself, or set secret-stores.writeTo to ${readOnly.id}.`,
              }),
            )
          const keeping = [...(Result.isSuccess(before) && Option.isNone(before.success) ? [] : [target.label]), ...holders.map(each => each.row.label)].join(
            ', ',
          )
          const unchanged = keeping === '' ? `${alias} was not replaced` : `${alias} was not replaced: the earlier value is still in ${keeping}`

          const same = (left: Option.Option<Redacted.Redacted<string>>, right: Option.Option<Redacted.Redacted<string>>) =>
            Option.getOrUndefined(Option.map(left, Redacted.value)) === Option.getOrUndefined(Option.map(right, Redacted.value))
          // Nobody who goes away in the middle may leave a value that was not checked: from the write to the end of putting
          // back or clearing it runs whole. A store's own time limit still ends its command in here.
          return yield* Effect.uninterruptible(
            Effect.gen(function* () {
              const attempt = yield* Effect.result(input.set({ alias, value: input.value }))
              const kept = yield* Effect.result(own.get(alias))
              if (Result.isFailure(attempt) || Result.isFailure(kept) || !same(kept.success, Option.some(input.value))) {
                // A store can report a failure after it wrote, so what it holds now decides, not what it answered.
                const untouched = Result.isSuccess(kept) && Result.isSuccess(before) && same(kept.success, before.success)
                const restore = Effect.gen(function* () {
                  const earlier = yield* Effect.fromResult(before)
                  if (Option.isSome(earlier)) yield* input.set({ alias, value: earlier.value })
                  else if (own.remove !== undefined) yield* own.remove(alias)
                })
                if (!untouched) yield* Effect.result(restore)
                // The same store takes the earlier value back, so it is read again: accepting a write is not keeping it.
                const after = untouched ? kept : yield* Effect.result(own.get(alias))
                const restored = Result.isSuccess(before) && Result.isSuccess(after) && same(after.success, before.success)
                const state = restored ? unchanged : `${target.label} could not be restored as it was, and no other store was changed`
                const reason = Result.isFailure(attempt)
                  ? attempt.failure
                  : new SecretBackendFailure({
                      backend: target.id,
                      message: `${target.label} did not give back the value it was asked to store`,
                      hint: `Run \`notre secrets backends\` to see ${target.label}'s state, or set secret-stores.writeTo to another store, then retry.`,
                    })
                if (reason._tag !== 'SecretBackendFailure') return yield* Effect.fail(reason)
                return yield* Effect.fail(new SecretBackendFailure({ backend: reason.backend, message: `${reason.message}; ${state}`, hint: reason.hint }))
              }

              moved += 1
              // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one store at a time, and stop on the first that refuses
              for (const { row, remove: clear } of holders)
                if (clear !== undefined)
                  yield* clear(alias).pipe(
                    Effect.catchTag('SecretBackendFailure', error =>
                      Effect.fail(
                        new SecretBackendFailure({
                          backend: row.id,
                          message: `the new ${alias} is stored in ${target.label}, but ${row.label} still holds the earlier one: ${error.message}`,
                          hint: `${error.hint} Then replace ${alias} again: until ${row.label} is cleared, the store that is looked up first decides which value is used.`,
                        }),
                      ),
                    ),
                  )

              return attempt.success
            }),
          )
        })

      const set = (input: {
        readonly value: Redacted.Redacted<string>
        readonly alias?: string | undefined
        readonly for?: string | undefined
        readonly replace?: true | undefined
      }) =>
        Effect.gen(function* () {
          const raw = Redacted.value(input.value)
          const base = input.alias ?? (input.for === undefined ? undefined : `${input.for.toUpperCase().replaceAll(/[^A-Z0-9]+/gu, '_')}_API_KEY`)
          if (base === undefined)
            return yield* Effect.fail(
              new SecretBackendFailure({
                backend: 'none',
                message: 'secrets.set needs an alias or a provider to name the secret',
                hint: 'Pass `alias` (`secret:K`) or `for` (`anthropic`).',
              }),
            )
          if (raw.includes('\n'))
            return yield* Effect.fail(
              new SecretBackendFailure({
                backend: 'none',
                message: 'a value with a line break is not stored',
                hint: 'Store a single-line secret: a multi-line value is refused here and never put on a command line.',
              }),
            )
          const report = yield* composed
          const ready = report.backends.filter(row => row.state === 'ready')
          const held = yield* namedOf(report)
          let alias = base
          if (input.alias === undefined) {
            let suffix = 2
            while (held.has(alias)) {
              alias = `${base}_${suffix}`
              suffix += 1
            }
          }
          const holder = held.get(alias)
          if (holder !== undefined && input.replace !== true)
            return yield* Effect.fail(new SecretExists({ alias, store: holder, message: `${alias} is already stored in ${holder}` }))
          const target = ready.find(row => row.writable && (writeTo === undefined ? row.id === report.writeTo : row.id === writeTo))
          if (target === undefined) {
            const blocked = report.backends.filter(row => row.state !== 'ready' && row.next !== null)
            // A backend named in the config that cannot be written (the Windows Credential Manager row is unsupported
            // everywhere): the hint names the stores that do work here, so the next command is one that succeeds.
            const working = report.backends.filter(row => row.state === 'ready' && row.writable).map(row => row.id)
            const named = writeTo === undefined ? undefined : report.backends.find(row => row.id === writeTo)
            const remedy =
              working.length === 0
                ? 'No store here can be written'
                : `Store the secret in a store that works here instead: ${working.join(', ')} (\`notre config set secret-stores.writeTo ${working[0]}\`)`
            return yield* Effect.fail(
              new SecretBackendFailure({
                backend: writeTo ?? 'none',
                message:
                  writeTo === undefined
                    ? 'no secret store is ready to write to'
                    : named === undefined
                      ? `${writeTo} is not a backend this machine has, so a new secret cannot be stored there`
                      : `${writeTo} is ${named.state}, so a new secret cannot be stored there`,
                hint:
                  writeTo !== undefined
                    ? `${remedy}. Run \`notre secrets backends\` to see ${writeTo}'s state and the command that fixes it.`
                    : blocked.length === 0
                      ? 'Enable a secret store plugin (secret-stores registers the plain file store on every platform).'
                      : `Make a store usable first: ${blockedHint(blocked.map(row => ({ backend: row.id, next: row.next ?? '' })))}.`,
              }),
            )
          }
          const targetSet = entryOf(target).set
          if (targetSet === undefined)
            return yield* Effect.fail(
              new SecretBackendFailure({
                backend: target.id,
                message: `${target.label} cannot be written`,
                hint: 'Set secret-stores.writeTo to a writable backend (`notre secrets backends` says which are).',
              }),
            )
          yield* Effect.annotateCurrentSpan({ alias, backend: target.id })
          const value = Redacted.make(raw)
          const written = yield* input.replace === true
            ? replaceIn({ alias, value, target, set: targetSet, others: ready.filter(row => row.id !== target.id) })
            : targetSet({ alias, value })

          return { alias, reference: `secret:${alias}`, store: target.id, location: written.location }
        }).pipe(Effect.withSpan('secret store'))

      const remove = (input: { readonly alias: string }) =>
        Effect.gen(function* () {
          const report = yield* composed
          const ready = report.backends.filter(row => row.state === 'ready')
          // Fail closed: read every readable store first, so a broken one aborts instead of "nothing stored".
          const holdings = yield* Effect.forEach(ready, row => Effect.map(entryOf(row).names, names => ({ row, holds: names.includes(input.alias) })))
          const first = holdings.find(each => each.holds)?.row
          if (first === undefined)
            return yield* Effect.fail(
              new SecretNotFound({
                ref: `secret:${input.alias}`,
                variable: secretVariable(`secret:${input.alias}`, {}),
                message: `nothing stores ${input.alias}`,
                hint: 'Run `notre secrets list` for every alias this installation knows, and `notre secrets backends` to see which stores are readable.',
              }),
            )
          const drop = entryOf(first).remove
          if (drop === undefined)
            return yield* Effect.fail(
              new SecretBackendFailure({
                backend: first.id,
                message: `${first.label} holds ${input.alias} and is read-only`,
                hint: `Remove ${input.alias} in ${first.label} itself.`,
              }),
            )
          yield* Effect.annotateCurrentSpan({ alias: input.alias, backend: first.id })
          yield* drop(input.alias)

          return { alias: input.alias, store: first.id }
        }).pipe(Effect.withSpan('secret store'))

      /** The doctor's own answer: which store a new key would land in, and whether that is worth a warning. */
      const doctorFinding = Effect.gen(function* () {
        const list = yield* probed

        const chosen =
          writeTo === undefined
            ? list.find(entry => entry.probe.state === 'ready' && entry.backend.set !== undefined)
            : list.find(entry => entry.backend.id === writeTo)
        const blocked = list.filter(entry => entry.probe.state !== 'ready' && entry.probe.next !== null)
        if (chosen === undefined)
          return {
            check: 'secrets',
            status: 'warn' as const,
            summary: 'no store is ready, so a pasted secret has nowhere to go',
            hint:
              blocked.length === 0
                ? 'Enable the secret-stores plugin (`notre plugins enable secret-stores`).'
                : `Make a store usable first: ${blocked
                    .map(entry => entry.probe.next)
                    .filter((next): next is string => next !== null)
                    .join('; ')}.`,
          }
        if (chosen.probe.state !== 'ready' && chosen.probe.next !== null)
          return {
            check: 'secrets',
            status: 'warn' as const,
            summary: `${chosen.backend.label} is ${chosen.probe.state}, so a new secret cannot be stored`,
            hint: chosen.probe.next,
          }
        if (chosen.backend.kind === 'file' && platform !== 'win32')
          return {
            check: 'secrets',
            status: 'warn' as const,
            summary: `secrets are stored in plain text at ${chosen.probe.location}`,
            hint:
              blocked.length === 0
                ? `Enable a keyring backend for ${platform} so secrets stop living in a plain file (\`notre secrets backends\` lists what is available).`
                : `Make the keyring usable so secrets stop living in a plain file: ${blocked
                    .map(entry => entry.probe.next)
                    .filter((next): next is string => next !== null)
                    .join('; ')}.`,
          }
        return {
          check: 'secrets',
          status: 'ok' as const,
          summary: secretStoreSummary(chosen.backend.label, chosen.probe.location),
          hint: null,
        }
      })

      return [
        whenLoaded(exposeTools({ name: 'secret-stores-catalog', defaults: true, entries: catalogRows })),
        ...registerSecretStores({ backends, order, writeTo }),
        contribute(secretBackends).impl({ name: 'rows', run: () => Effect.succeed(empty) }),
        contribute(secretsLookup).impl({ name: 'chain', run: input => lookup(input.alias) }),
        contribute(secretsSet).impl({ name: 'chain', run: set }),
        contribute(secretsRemove).impl({ name: 'chain', run: input => remove({ alias: input.alias }) }),
        // The doctor is another plugin: `contributeEach` selects it by id, so this plugin loads without it (no cycle).
        contributeEach({
          select: operation => operation.id === 'installation.doctor',
          build: () => ({
            phase: 'finalize',
            name: 'secrets',
            map: (report: DoctorReportView) =>
              Effect.map(doctorFinding, finding => {
                const findings = [...report.findings, finding]
                return { worst: worstOf(findings), findings }
              }),
          }),
        }),
        // No mcp plugin, no tool channel: the operations still exist for the runtime chain and the CLI.
        whenLoaded(
          exposeTools({
            name: 'secret-stores',
            entries: [
              {
                _tag: 'Tool',
                operation: secretBackends.id,
                title: 'Secret stores',
                cli: { path: ['secrets', 'backends'] },
              },
              {
                _tag: 'Tool',
                operation: secretsSet.id,
                title: 'Store a secret',
                cli: { path: ['secrets', 'set'] },
              },
              {
                _tag: 'Tool',
                operation: secretsRemove.id,
                title: 'Remove a stored secret',
                destructive: true,
                cli: { path: ['secrets', 'remove'] },
              },
              { _tag: 'Internal', operation: secretsLookup.id, reason: 'the runtime resolution chain calls it; a value never crosses a wire' },
              {
                _tag: 'Internal',
                operation: 'secrets.backend.get',
                reason: 'backend seam: called only by secrets.lookup',
              },
              {
                _tag: 'Internal',
                operation: 'secrets.backend.names',
                reason: 'backend seam: called only by secrets.set and secrets.remove',
              },
              {
                _tag: 'Internal',
                operation: 'secrets.backend.set',
                reason: 'backend seam: called only by secrets.set',
              },
              {
                _tag: 'Internal',
                operation: 'secrets.backend.remove',
                reason: 'backend seam: called only by secrets.remove',
              },
            ],
          }),
        ),
        contributeUi({ plugin: 'secret-stores', entries: [secretsPanel, secretsSettingsLink, secretReferenceControl] }),
      ]
    }),
  })
