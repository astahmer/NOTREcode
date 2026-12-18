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
import { Config, Effect, Option, Path, Redacted } from 'effect'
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
  location.includes(label) ? `new keys go to ${location}` : `new keys go to ${label} (${location})`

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
      hint: 'Set NOTRECODE_HOME to the directory notrecode keeps its data in, then restart.',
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

      const lookup = (alias: string) =>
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
                message: 'secrets.set needs an alias or a provider to name the key',
                hint: 'Pass `alias` (`secret:K`) or `for` (`anthropic`).',
              }),
            )
          if (raw.includes('\n'))
            return yield* Effect.fail(
              new SecretBackendFailure({
                backend: 'none',
                message: 'a value with a line break is not stored',
                hint: 'Store a single-line key: a multi-line value is refused here and never put on a command line.',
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
                : `Store the key in a store that works here instead: ${working.join(', ')} (\`notre config set secret-stores.writeTo ${working[0]}\`)`
            return yield* Effect.fail(
              new SecretBackendFailure({
                backend: writeTo ?? 'none',
                message:
                  writeTo === undefined
                    ? 'no secret store is ready to write to'
                    : named === undefined
                      ? `${writeTo} is not a backend this machine has, so a new key cannot be stored there`
                      : `${writeTo} is ${named.state}, so a new key cannot be stored there`,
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
          if (input.replace === true)
            // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- replace clears the other stores first, one at a time, and stops on the first that refuses
            for (const row of ready) {
              if (row.id === target.id) continue
              if (!(yield* entryOf(row).names).includes(alias)) continue
              const remove = entryOf(row).remove
              if (remove === undefined)
                return yield* Effect.fail(
                  new SecretBackendFailure({
                    backend: row.id,
                    message: `${row.label} holds ${alias} and cannot be cleared`,
                    hint: `Remove ${alias} in ${row.label} itself, or set secret-stores.writeTo to ${row.id}.`,
                  }),
                )
              yield* remove(alias)
            }
          yield* Effect.annotateCurrentSpan({ alias, backend: target.id })
          const written = yield* targetSet({ alias, value: Redacted.make(raw) })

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
            summary: 'no store is ready, so a pasted key has nowhere to go',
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
            summary: `${chosen.backend.label} is ${chosen.probe.state}, so a new key cannot be stored`,
            hint: chosen.probe.next,
          }
        if (chosen.backend.kind === 'file' && platform !== 'win32')
          return {
            check: 'secrets',
            status: 'warn' as const,
            summary: `keys are stored in plain text at ${chosen.probe.location}`,
            hint:
              blocked.length === 0
                ? `Enable a keyring backend for ${platform} so keys stop living in a plain file (\`notre secrets backends\` lists what is available).`
                : `Make the keyring usable so keys stop living in a plain file: ${blocked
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
