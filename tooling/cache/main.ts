#!/usr/bin/env node
import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Host, layerNode } from '@notrecode/host'
import { Config, Console, Effect, FileSystem, Layer, Option, Path, Schema, Stdio } from 'effect'
import { Digest, SecureRandom, Signature } from 'effect/crypto'
import { FetchHttpClient } from 'effect/http'
import { audit, type AuditOutcome, type AuditRow, exitCodeOf } from './audit.ts'
import { type CacheContext, runTask, runTypecheck, runVitest, type TaskOutcome, taskKey, type TypecheckOutcome, type VitestOutcome, vitestOk } from './cache.ts'
import { readTree } from './inputs.ts'
import {
  defaultSignerName,
  enrollKey,
  generateMachineKey,
  readSignerFile,
  type SignerFile,
  signerFileOf,
  signerOf,
  trustedKeysFile,
  trustedKeysJson,
  writeSignerFile,
} from './keys.ts'
import { type Signer, type Store, Stores, TrustedKeys } from './store.ts'
import { CacheUrls } from './urls.ts'
import { tasks } from './tasks.ts'

const usage = `node tooling/cache/main.ts <command>

  run <task>...                 run lint | fmt-check | regen-check unless a result for these exact inputs exists
  run typecheck                 run the packages and units whose sources or dependencies moved, unless a result exists
  vitest [--project <p>]... [filter]...
                                run the test files that have no cached pass for their closure
  vitest --plan ...             name the files that would run, and run nothing (a gate sizes its shards with it)
  audit [--since <24h|instant>] [--drop]
                                rerun every task whose signed pass the store holds, with the cache unread, and report
                                each task whose fresh verdict disagrees with the stored one (exit 1); --drop also
                                deletes those entries from every store
  key <task>                    print a task's key and input count (typecheck: one key per unit)
  keygen [--name <machine>] [--print-seed]
                                make this machine an Ed25519 key, kept 0600 under the local store; prints only the public
                                half to enrol in tooling/cache/trusted-keys.json (--print-seed: print the seed instead, for
                                a CI runner's secret store, and write nothing)
  enroll [--name <machine>] [--write]
                                add this machine's public key to trusted-keys.json (--write edits the file, then commit it)
  signer                        name this machine's signer and whether trusted-keys.json lists it (a gate hits nothing else)

  --no-read                     run everything, still storing results (the uncached baseline)
  --trust signed                count only entries a key in trusted-keys.json signed (what a gate uses)

Environment: NOTRECODE_CACHE_DIR (default ~/.cache/notrecode/task-cache), NOTRECODE_CACHE_URLS (an ordered list, or
NOTRECODE_CACHE_URL for one) + NOTRECODE_CACHE_TOKEN (+ NOTRECODE_CACHE_TEAM) for every Turborepo-API remote (each
read from any endpoint that answers, written to all of them), NOTRECODE_CACHE_CONFIG for a \`{ "urls": [...] }\` file
instead, NOTRECODE_CACHE_TIMEOUT_MS for how long one endpoint may take (default 5000), NOTRECODE_CACHE_SIGNER_FILE for
this machine's key, NOTRECODE_CACHE_SIGNER + NOTRECODE_CACHE_SIGNING_KEY to sign from the environment instead (CI), and
NOTRECODE_CACHE_SIGNED_ONLY=1 to refuse an unsigned local entry the way --trust signed does.`

class CacheUsage extends Schema.TaggedError<CacheUsage>()('CacheUsage', { message: Schema.String, hint: Schema.String }) {}

const options = Config.all({
  home: Config.String('HOME').pipe(Config.withDefault('.')),
  dir: Config.String('NOTRECODE_CACHE_DIR').pipe(Config.withDefault('')),
  token: Config.String('NOTRECODE_CACHE_TOKEN').pipe(Config.withDefault('')),
  team: Config.String('NOTRECODE_CACHE_TEAM').pipe(Config.withDefault('notrecode')),
  signer: Config.String('NOTRECODE_CACHE_SIGNER').pipe(Config.withDefault('')),
  seed: Config.String('NOTRECODE_CACHE_SIGNING_KEY').pipe(Config.withDefault('')),
  signerFile: Config.String('NOTRECODE_CACHE_SIGNER_FILE').pipe(Config.withDefault('')),
})

/** `--write`, and the machine name a flag names (`--name <machine>`), from the command line. */
const flag = (args: ReadonlyArray<string>, name: string) => {
  const at = args.indexOf(name)
  return at === -1 ? undefined : args[at + 1]
}

const machineName = (args: ReadonlyArray<string>, fallback: { readonly platform: string; readonly arch: string }) =>
  flag(args, '--name') ?? defaultSignerName(fallback)

/**
 * This machine's signing key, from the key file `keygen` wrote, else from the environment (CI signs with
 * `NOTRECODE_CACHE_SIGNER` + `NOTRECODE_CACHE_SIGNING_KEY`, so no file is needed). Without either, nothing is signed and
 * nothing is uploaded: an unsigned local pass still serves the inner loop under `--trust any`.
 */
const signerFor = Effect.fn('signer for')(function* (
  config: { readonly home: string; readonly dir: string; readonly signer: string; readonly seed: string; readonly signerFile: string },
  path: Path.Path,
) {
  if (config.signer !== '' && config.seed !== '') return Stores.signerFromSeed({ name: config.signer, seed: config.seed }) satisfies Signer
  const file = config.signerFile === '' ? signerFileOf({ home: config.home, dir: config.dir, path }) : config.signerFile
  // `readSignerFile` answers `None` when the machine has no key file, which is the normal state on CI and on a fresh
  // checkout: that is "nothing is signed", not a crash.
  const stored = yield* readSignerFile(file).pipe(Effect.orElseSucceed(() => Option.none<SignerFile>()))

  return Option.isNone(stored) ? undefined : signerOf(stored.value)
})

const contextOf = Effect.fn('context of')(function* (args: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const config = yield* options
  const host = yield* Host
  const environment = yield* host.env
  const urls = yield* CacheUrls.cacheUrls({ environment })
  const signer = yield* signerFor(config, path)
  const stores: Array<Store> = [
    Stores.localStore(config.dir === '' ? path.join(config.home, '.cache/notrecode/task-cache') : config.dir),
    ...CacheUrls.remoteStores({
      urls,
      token: config.token,
      team: config.team,
      canWrite: signer !== undefined,
      readTimeoutMs: CacheUrls.readTimeoutOf(environment),
    }),
  ]
  const trustedText = yield* fs.readFileString(path.join(import.meta.dirname, trustedKeysFile))
  const trusted = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(TrustedKeys))(trustedText)
  const trustFlag = args.indexOf('--trust')
  // A gate sets this in its environment, so a command line that never ran through `tooling/land` cannot weaken it.
  const signedOnly = (yield* host.env)['NOTRECODE_CACHE_SIGNED_ONLY'] === '1'

  return {
    cwd: path.resolve(import.meta.dirname, '../..'),
    stores,
    trust: signedOnly || (trustFlag >= 0 && args[trustFlag + 1] === 'signed') ? 'signed' : 'any',
    trusted,
    signer,
    environment: yield* host.env,
    read: !args.includes('--no-read'),
  } satisfies CacheContext
})

const positional = (args: ReadonlyArray<string>) =>
  args.filter(
    (arg, index) =>
      !arg.startsWith('--') &&
      args[index - 1] !== '--trust' &&
      args[index - 1] !== '--project' &&
      args[index - 1] !== '--name' &&
      args[index - 1] !== '--since',
  )

const taskNamed = (name: string) =>
  Effect.fromNullishOr(tasks.find(task => task.name === name)).pipe(
    Effect.mapError(() => new CacheUsage({ message: `unknown task ${name}`, hint: `Use one of: ${tasks.map(task => task.name).join(', ')}.` })),
  )

/** One JSON line per task, the way `tooling/land` reports its steps. */
type Report =
  | TaskOutcome
  | (VitestOutcome & { readonly task: 'vitest' })
  | (TypecheckOutcome & { readonly task: 'typecheck' })
  | { readonly task: string; readonly key: string; readonly inputs: number }
  | (AuditRow & { readonly audit: 'disagreement' })
  | (AuditOutcome & { readonly audit: 'summary' })
  | { readonly name: string; readonly publicKey: string; readonly file?: string }
  | { readonly enrolled: string; readonly changed: boolean; readonly file?: string }
  | { readonly signer: string | null; readonly trusted: boolean }

/** One `typecheck` report as lines a gate counts: one per unit, then the verdict. */
const reportTypecheck = Effect.fn('cache report typecheck')(function* (outcome: TypecheckOutcome) {
  for (const unit of outcome.units)
    yield* report({
      task: `typecheck ${unit.unit}`,
      key: unit.key.slice(0, 12),
      ok: outcome.ok,
      hit: unit.hit,
      millis: 0,
      detail: unit.hit === undefined ? 'ran' : 'cached',
    })
  yield* report({ task: 'typecheck', key: '-', ok: outcome.ok, hit: undefined, millis: outcome.millis, detail: outcome.detail })
})

const report = (line: Report) => Console.log(JSON.stringify(line))

/** The trusted-keys file this checkout reviews, and the machine's key file it reads. */
const filesOf = Effect.fn('files of')(function* () {
  const path = yield* Path.Path
  const config = yield* options

  return {
    trusted: path.join(import.meta.dirname, trustedKeysFile),
    signer: config.signerFile === '' ? signerFileOf({ home: config.home, dir: config.dir, path }) : config.signerFile,
  }
})

/** Writes `trusted-keys.json` with one more public key: a commit is what enrols it, so this only edits the file. */
const enroll = Effect.fn('cache enroll')(function* (args: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const host = yield* Host
  const files = yield* filesOf()
  const existing = yield* readSignerFile(files.signer).pipe(
    Effect.mapError(
      () =>
        new CacheUsage({
          message: `no machine key at ${files.signer}`,
          hint: 'Make one first: `node tooling/cache/main.ts keygen`, then enrol it.',
        }),
    ),
  )
  const stored = yield* Effect.fromNullishOr(existing).pipe(
    Effect.mapError(() => new CacheUsage({ message: `no machine key at ${files.signer}`, hint: 'Run `node tooling/cache/main.ts keygen` first.' })),
  )
  const name = flag(args, '--name') ?? stored.value.name
  const trusted = yield* fs.readFileString(files.trusted).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(TrustedKeys))),
    Effect.orElseSucceed(() => ({ keys: [] })),
  )
  const verdict = enrollKey({ trusted, name, publicKey: stored.value.publicKey })
  if ('refused' in verdict) return yield* new CacheUsage({ message: verdict.refused, hint: verdict.hint })
  if (args.includes('--write') && verdict.changed) yield* fs.writeFileString(files.trusted, trustedKeysJson(verdict.trusted))
  yield* report(args.includes('--write') ? { enrolled: name, changed: verdict.changed, file: files.trusted } : { enrolled: name, changed: verdict.changed })
  if (verdict.changed)
    yield* Console.error(`Commit ${path.relative(path.resolve(import.meta.dirname, '../..'), files.trusted)} to enrol ${name}; review it like code.`)
  yield* host.setExitCode(0)
})

const program = Effect.gen(function* () {
  const host = yield* Host
  const args = (yield* (yield* Stdio.Stdio).args).filter(arg => arg !== '--')
  const [command, ...rest] = args
  // Help never runs a command: `keygen --help` once generated a key and printed its private seed.
  if (command === undefined || command === 'help' || args.includes('--help') || args.includes('-h')) {
    yield* Console.log(usage)
    return
  }
  switch (command) {
    case 'run': {
      const context = yield* contextOf(rest)
      let failed = false
      for (const name of positional(rest)) {
        if (name === 'typecheck') {
          const outcome = yield* runTypecheck({ context })
          failed ||= !outcome.ok
          yield* reportTypecheck(outcome)
          continue
        }
        const outcome = yield* runTask({ task: yield* taskNamed(name), context })
        failed ||= !outcome.ok
        yield* report({ ...outcome, key: outcome.key.slice(0, 12) })
      }
      if (failed) yield* host.setExitCode(1)
      return
    }
    case 'vitest': {
      const context = yield* contextOf(rest)
      const projects = rest.flatMap((arg, index) => (rest[index - 1] === '--project' ? [arg] : []))
      const plan = rest.includes('--plan')
      const outcome = yield* runVitest({ context, projects: projects.length === 0 ? ['unit'] : projects, filters: positional(rest), cacheable: ['unit'], plan })
      yield* report({ task: 'vitest', ...outcome })
      if (!plan && !vitestOk(outcome)) yield* host.setExitCode(1)
      return
    }
    case 'audit': {
      const context = yield* contextOf(rest)
      const unknown = positional(rest)
      if (unknown.length > 0) return yield* new CacheUsage({ message: `unknown argument ${unknown[0]}`, hint: usage })
      const outcome = yield* audit({ context, tasks, since: flag(rest, '--since'), drop: rest.includes('--drop') })
      for (const row of outcome.rows) yield* report({ audit: 'disagreement', ...row, key: row.key.slice(0, 12) })
      yield* report({ audit: 'summary', checked: outcome.checked, skipped: outcome.skipped, rows: outcome.rows.length })
      if (outcome.rows.length > 0) {
        const refused = outcome.rows.flatMap(row => row.refused)
        yield* Console.error(
          rest.includes('--drop')
            ? `${outcome.rows.length} stored pass(es) disagree with a fresh run${refused.length === 0 ? '' : `, and ${refused.join(', ')} refused the delete`}: investigate the task, or delete the entries where the store allows it.`
            : `${outcome.rows.length} stored pass(es) disagree with a fresh run: rerun with --drop to delete them once you believe the fresh verdict.`,
        )
      }
      yield* host.setExitCode(exitCodeOf(outcome))
      return
    }
    case 'key': {
      const context = yield* contextOf(rest)
      for (const name of positional(rest)) {
        if (name === 'typecheck') {
          const outcome = yield* runTypecheck({ context, plan: true })
          for (const unit of outcome.units) yield* report({ task: `typecheck ${unit.unit}`, key: unit.key, inputs: 0 })
          continue
        }
        const tree = yield* readTree(context.cwd)
        yield* report({ task: name, ...(yield* taskKey({ task: yield* taskNamed(name), tree, context })) })
      }
      return
    }
    case 'keygen': {
      const name = machineName(rest, host)
      const generated = yield* generateMachineKey({ name })
      const files = yield* filesOf()
      // Only `--print-seed` (a CI runner that keeps the seed in its own secret store) puts the private half on stdout.
      if (rest.includes('--print-seed')) {
        yield* Console.log(JSON.stringify(generated))
        return
      }
      // By default the seed stays in the 0600 file this writes; stdout gets the public half and the path.
      yield* writeSignerFile({ file: files.signer, signer: generated })
      yield* report({ name: generated.name, publicKey: generated.publicKey, file: files.signer })
      return
    }
    case 'enroll':
      return yield* enroll(rest)
    case 'signer': {
      const context = yield* contextOf(rest)
      if (context.signer === undefined) return yield* report({ signer: null, trusted: false })
      // The gate's own acceptance path: sign a probe and verify it against trusted-keys.json.
      const probe = yield* Stores.sign({
        entry: { version: 1, key: 'signer probe', task: 'signer', ok: true, millis: 0, at: new Date(0).toISOString(), log: '' },
        signer: context.signer,
      })
      return yield* report({ signer: context.signer.name, trusted: yield* Stores.verify({ entry: probe, trusted: context.trusted }) })
    }
    default:
      return yield* new CacheUsage({ message: command === undefined ? 'missing command' : `unknown command ${command}`, hint: usage })
  }
})

const crypto = Layer.mergeAll(Digest.layerWebCrypto, Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto)))

program.pipe(
  Effect.catchTag('CacheUsage', error =>
    Effect.gen(function* () {
      yield* Console.error(`${error.message}\n${error.hint}`)
      yield* (yield* Host).setExitCode(8)
    }),
  ),
  Effect.catchTag('AuditUsage', error =>
    Effect.gen(function* () {
      yield* Console.error(`${error.message}\n${error.hint}`)
      yield* (yield* Host).setExitCode(8)
    }),
  ),
  Effect.catchTag('SignerFileInvalid', error =>
    Effect.gen(function* () {
      yield* Console.error(`${error.message}\n${error.hint}`)
      yield* (yield* Host).setExitCode(8)
    }),
  ),
  Effect.provide(Layer.mergeAll(NodeServices.layer, layerNode, FetchHttpClient.layer, crypto)),
  NodeRuntime.runMain,
)
