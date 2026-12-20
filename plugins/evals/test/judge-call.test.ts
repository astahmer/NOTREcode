import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { cliCall } from '../src/judge-call.ts'

/**
 * Stand-ins for the two CLIs on PATH: each records its arguments, where it found its login and what it read on stdin,
 * refreshes the login the way an OAuth CLI does, and answers the way the real one prints its result.
 */
const fakeClis = (bin: string, log: string) => ({
  claude: [
    '#!/bin/sh',
    `{ printf 'args:'; for a in "$@"; do printf ' [%s]' "$a"; done; echo; echo "login: $(cat "$CLAUDE_CONFIG_DIR/.credentials.json")"; echo "stdin: $(cat)"; } > ${log}`,
    'echo refreshed > "$CLAUDE_CONFIG_DIR/.credentials.json"',
    `echo '{"type":"result","is_error":false,"result":"{\\"winner\\": \\"1\\", \\"reason\\": \\"tests pass\\"}","total_cost_usd":0.02}'`,
  ].join('\n'),
  codex: [
    '#!/bin/sh',
    `{ printf 'args:'; for a in "$@"; do printf ' [%s]' "$a"; done; echo; echo "login: $(cat "$CODEX_HOME/auth.json")"; echo "stdin: $(cat)"; } > ${log}`,
    'out=""; while [ $# -gt 0 ]; do [ "$1" = -o ] && out="$2"; shift; done',
    `printf '{"score": 0.5, "reason": "half"}' > "$out"`,
  ].join('\n'),
  bin,
})

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'evals-judge-call-' })
  const bin = path.join(root, 'bin')
  const log = path.join(root, 'log.txt')
  yield* fs.makeDirectory(bin)
  const clis = fakeClis(bin, log)
  for (const name of ['claude', 'codex'] as const) {
    yield* fs.writeFileString(path.join(bin, name), clis[name])
    yield* fs.chmod(path.join(bin, name), 0o755)
  }
  const credentials = path.join(root, 'login.json')
  yield* fs.writeFileString(credentials, 'original')
  const before = process.env.PATH
  process.env.PATH = `${bin}:${before ?? ''}`
  yield* Effect.addFinalizer(() => Effect.sync(() => void (process.env.PATH = before)))
  const call = (kind: 'claude' | 'codex') =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

      return cliCall({ fs, path, spawner, scratchRoot: root, account: { id: `${kind}-work`, kind, credentials }, model: 'judge-model' })
    })

  return { fs, root, log, credentials, call }
})

describe('a judge on a subscription CLI', () => {
  it.effect('runs claude -p with no tools or settings on a copy of the login, reads its result, and keeps a refreshed login', () =>
    Effect.gen(function* () {
      const { fs, log, credentials, call } = yield* setup
      const answer = yield* (yield* call('claude'))({ system: 'Judge it.', content: 'Task and two submissions.' })
      assert.deepStrictEqual(answer, { text: '{"winner": "1", "reason": "tests pass"}', costMicros: 0, cutShort: false })
      const seen = yield* fs.readFileString(log)
      assert.include(seen, '[-p] [--model] [judge-model]')
      assert.include(seen, '[--tools] []')
      assert.include(seen, '[--setting-sources] []')
      assert.include(seen, '[--system-prompt] [Judge it.]')
      assert.include(seen, 'login: original')
      assert.include(seen, 'stdin: Task and two submissions.')
      assert.strictEqual((yield* fs.readFileString(credentials)).trim(), 'refreshed')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('runs codex exec read-only with the system prompt ahead of the message, and reads the last message file', () =>
    Effect.gen(function* () {
      const { fs, root, log, credentials, call } = yield* setup
      const answer = yield* (yield* call('codex'))({ system: 'Grade it.', content: 'Rubric and submission.' })
      assert.strictEqual(answer.text, '{"score": 0.5, "reason": "half"}')
      const seen = yield* fs.readFileString(log)
      assert.include(seen, '[exec] [--skip-git-repo-check] [--ephemeral] [-s] [read-only] [-m] [judge-model]')
      assert.include(seen, 'login: original')
      assert.include(seen, 'stdin: Grade it.')
      assert.strictEqual(yield* fs.readFileString(credentials), 'original')
      // The scratch profile holding the copy is gone once the call ends.
      assert.deepStrictEqual((yield* fs.readDirectory(root)).sort(), ['bin', 'log.txt', 'login.json'])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
