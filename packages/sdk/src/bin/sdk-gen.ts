#!/usr/bin/env node
import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Config, Console, Effect, FileSystem, Option, Path, Schema, Stdio } from 'effect'
import { connectLocal } from '../local.ts'
import { connect } from '../remote.ts'
import { errorHint } from '../errors.ts'
import { firstPartyInstallation, firstPartyOptions, generateFromClient } from '../generate.ts'

const usage = `pnpm run sdk:gen [--out <file>] [--augment] [--only <id|prefix.*>]... [--check]
                [--url <ws://host:port> [--token-env <VAR>]] [--home <dir>] [--project <dir>]

Without --url/--home/--project, boots a fresh installation (first-party plugins only) and rewrites the SDK's own
registry. A plugin author points it at an installation with their plugin (--home/--project, or --url with the token
in the variable --token-env names, default NOTRECODE_TOKEN) and writes an --augment file into their project.`

const failed = (what: string) => (error: unknown) =>
  new UsageError({ message: `${what}: ${error instanceof Error ? error.message : String(error)}`, hint: errorHint({ error, channel: 'cli' }) })

class UsageError extends Schema.TaggedError<UsageError>()('UsageError', { message: Schema.String, hint: Schema.String }) {}

interface Arguments {
  out: string | undefined
  augment: boolean
  check: boolean
  only: Array<string>
  url: string | undefined
  tokenEnv: string
  home: string | undefined
  project: string | undefined
}

const parse = Effect.fn('sdk parse')(function* (args: ReadonlyArray<string>) {
  const result: Arguments = {
    out: undefined,
    augment: false,
    check: false,
    only: [],
    url: undefined,
    tokenEnv: 'NOTRECODE_TOKEN',
    home: undefined,
    project: undefined,
  }
  for (let index = 0; index < args.length; index++) {
    const flag = args[index]
    const value = () => {
      const next = args[++index]
      return next === undefined ? Effect.fail(new UsageError({ message: `${flag} needs a value`, hint: usage })) : Effect.succeed(next)
    }
    switch (flag) {
      case '--':
        break
      case '--augment':
        result.augment = true
        break
      case '--check':
        result.check = true
        break
      case '--out':
        result.out = yield* value()
        break
      case '--only':
        result.only.push(yield* value())
        break
      case '--url':
        result.url = yield* value()
        break
      case '--token-env':
        result.tokenEnv = yield* value()
        break
      case '--home':
        result.home = yield* value()
        break
      case '--project':
        result.project = yield* value()
        break
      default:
        return yield* new UsageError({ message: `unknown argument ${flag}`, hint: usage })
    }
  }

  return result
})

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const args = yield* parse(yield* (yield* Stdio.Stdio).args)
  if (args.augment && args.out === undefined)
    return yield* new UsageError({
      message: '--augment needs --out',
      hint: 'Write the augmentation into your own project, e.g. --out src/notrecode-operations.ts.',
    })
  const out =
    args.out === undefined
      ? path.join(path.dirname(yield* path.fromFileUrl(new URL(import.meta.url))), '..', 'generated', 'operations.ts')
      : path.resolve(args.out)

  const open = Effect.gen(function* () {
    if (args.url !== undefined) {
      const token = yield* Config.option(Config.String(args.tokenEnv))
      if (Option.isNone(token))
        return yield* new UsageError({
          message: `${args.tokenEnv} is not set`,
          hint: `Export the server token in ${args.tokenEnv}, or name another variable with --token-env.`,
        })
      const url = args.url
      return yield* Effect.tryPromise({ try: () => connect(url, { token: token.value }), catch: failed(`cannot connect to ${url}`) })
    }
    if (args.home === undefined && args.project === undefined) {
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-sdk-gen-' })
      yield* fs.writeFileString(path.join(home, 'config.json'), JSON.stringify(firstPartyInstallation))
      return connectLocal(firstPartyOptions(home))
    }

    return connectLocal({ ...(args.home === undefined ? {} : { home: args.home }), project: args.project ?? null })
  })
  const client = yield* Effect.acquireRelease(open, opened => Effect.promise(() => opened.close()))

  const generated = yield* Effect.tryPromise({
    try: () => generateFromClient(client, { mode: args.augment ? 'augment' : 'module', only: args.only }),
    catch: failed('tools.list failed'),
  })
  const source = generated.source
  const note =
    generated.skipped.length === 0
      ? undefined
      : `skipped ${generated.skipped.length} operation id${generated.skipped.length === 1 ? '' : 's'} that @notrecode/sdk already exposes: ${generated.skipped.join(', ')}`
  const current = yield* fs.readFileString(out).pipe(Effect.orElseSucceed(() => ''))
  if (args.check) {
    if (current === source) return yield* Console.log(`${out} is current${note === undefined ? '' : ` (${note})`}`)
    return yield* new UsageError({ message: `${out} is stale`, hint: 'Run pnpm run sdk:gen and commit the result.' })
  }
  if (current === source) return yield* Console.log(`${out} unchanged${note === undefined ? '' : ` (${note})`}`)
  yield* fs.writeFileString(out, source)
  yield* Console.log(`wrote ${out} (${source.length} bytes)${note === undefined ? '' : `; ${note}`}`)
}).pipe(
  Effect.scoped,
  Effect.catchTag('UsageError', error => Console.error(`${error.message}\n${error.hint}`).pipe(Effect.andThen(Effect.fail(error)))),
)

program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
