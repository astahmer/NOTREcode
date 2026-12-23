import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema, type Scope } from 'effect'
import { type CliResult, runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch, withScript } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer)), timeout)

const Runs = Schema.fromJsonString(Schema.Array(Schema.Struct({ runId: Schema.String, threadId: Schema.NullOr(Schema.String) })))

/** A fake `gh` (POSIX sh builtins only): `pr view` prints `pr.json` next to it, every call goes to `gh.log`. */
const fakeGh = `#!/bin/sh
dir=\${0%/*}
printf '%s\\n' "$*" >> "$dir/gh.log"
case "$1 $2" in
  "pr view") while IFS= read -r line || [ -n "$line" ]; do printf '%s\\n' "$line"; done < "$dir/pr.json" ;;
  "pr update-branch") printf 'updated\\n' ;;
  *) printf 'unknown gh call: %s\\n' "$*" >&2; exit 1 ;;
esac
`

const pr = {
  state: 'OPEN',
  title: 'Add durable sagas',
  url: 'https://github.com/acme/app/pull/12',
  reviewDecision: 'CHANGES_REQUESTED',
  mergeStateStatus: 'BEHIND',
  headRefOid: 'aaaaaaa1111',
  statusCheckRollup: [{ name: 'lint', status: 'COMPLETED', conclusion: 'FAILURE' }],
  comments: [],
  reviews: [{ author: { login: 'bob' }, state: 'CHANGES_REQUESTED', body: 'Please journal the compensation.' }],
}

describe('notre runs timeline / children and notre pr-steward', () => {
  live(
    'an agent turn’s timeline, its (empty) child tree, then a PR steward watching a fake gh: one recorded session',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        const scriptFile = yield* withScript(dirs, [{ text: ['Release notes outline ready.'] }, { text: ['On it: fixing lint and the review.'] }])
        const bin = path.join(dirs.root, 'bin')
        yield* fs.makeDirectory(bin)
        const gh = path.join(bin, 'gh')
        yield* fs.writeFileString(gh, fakeGh)
        yield* fs.chmod(gh, 0o755)
        yield* fs.writeFileString(path.join(bin, 'pr.json'), JSON.stringify(pr))

        const transcript: Array<string> = []
        const notre = (args: ReadonlyArray<string>, record = true) =>
          Effect.gen(function* () {
            const result: CliResult = yield* runCliIn({ home: dirs.home, project: dirs.project, args, env: scriptFile })

            const rendered = result.failure === undefined ? result.output : `${result.output}error: ${result.failure.message}\nhint: ${result.failure.hint}\n`
            if (record) transcript.push(`$ notre ${args.map(arg => (arg.includes(' ') ? `'${arg}'` : arg)).join(' ')}\n${rendered}`)
            return result
          })

        const chat = yield* notre(['chat', 'new', 'Draft the release notes'])
        assert.isTrue(chat.success, chat.output)
        const listed = yield* notre(['runs', 'list', '--json'], false)
        const run = (yield* Schema.decodeUnknownEffect(Runs)(listed.stdout))[0]
        const runId = run?.runId ?? ''
        const threadId = run?.threadId ?? ''

        const timeline = yield* notre(['runs', 'timeline', runId])
        assert.isTrue(timeline.success, timeline.output)
        assert.match(timeline.stdout, /^run \S+ · agent\.turn · completed · \S+/)
        assert.match(timeline.stdout, /state\s+running/)
        const children = yield* notre(['runs', 'children', runId])
        // An empty tree names itself and the one command that fills it, instead of a bare "no child runs.".
        assert.deepStrictEqual(
          children.stdout.split('\n').filter(line => line !== ''),
          ['no child runs under this run', 'next: notre runs show <id> — a run started with runChild appears here'],
        )

        const enabled = yield* notre(['plugins', 'enable', 'pr-steward'])
        assert.isTrue(enabled.success, enabled.output)
        const watched = yield* notre(['pr-steward', 'watch', 'acme/app', '--number', '12', '--thread', threadId, '--gh', gh, '--every', '5m'])
        assert.isTrue(watched.success, watched.output)
        assert.include(watched.stdout, 'PR acme/app#12 "Add durable sagas": OPEN · review CHANGES_REQUESTED · checks failing (lint) · behind base')
        assert.include(watched.stdout, 'updated-branch')
        assert.include(watched.stdout, 'woke-agent')
        yield* notre(['pr-steward', 'list'])
        const merge = yield* notre(['pr-steward', 'merge', 'acme/app#12'])
        assert.isFalse(merge.success, 'merging needs --approved')

        let text = transcript.join('\n')
        text = text.replaceAll(runId, '<run>').replaceAll(threadId, '<thread>').replaceAll(gh, '<fake-gh>').replaceAll(dirs.root, '<tmp>')
        text = text.replace(/[+]\d+(\.\d)?m?s\b/g, '+<t>').replace(/\b\d+(\.\d)?m?s\b/g, '<d>')
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'runs-inspector-session',
          command: 'notre runs timeline / runs children / pr-steward (one session)',
          text,
          replace: [],
        })
      }),
    // Several one-shot CLI boots, two scripted agent turns and a fake `gh` per poll: 21.3 s measured on a machine with
    // other agents building, over the 20 s this test used to allow.
    30_000,
  )
})
