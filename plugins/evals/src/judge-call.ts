import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { modelsInvoke } from '@notrecode/models/contracts'
import { Data, Duration, Effect, FileSystem, Option, Path, Schema, Stream } from 'effect'
import { ChildProcess, type ChildProcessSpawner } from 'effect/process'

/** What one judge call answered: its text, what it spent, and whether it stopped at the output cap. */
interface JudgeAnswer {
  readonly text: string
  readonly costMicros: number
  readonly cutShort: boolean
}

class JudgeCallFailed extends Data.TaggedError('JudgeCallFailed')<{ readonly message: string }> {}

/** One judge turn: a system prompt and one user message in, the answer's text out. */
export type JudgeCall = (request: { readonly system: string; readonly content: string }) => Effect.Effect<JudgeAnswer, JudgeCallFailed>

/** A judge on an API model: one `models.invoke` call, priced by the provider. */
export const modelCall =
  (kernel: KernelShape, model: string): JudgeCall =>
  request =>
    kernel
      .stream(modelsInvoke, {
        model,
        system: request.system,
        messages: [{ role: 'user', content: request.content }],
        maxOutputTokens: 2_000,
        reasoningEffort: 'low',
      })
      .pipe(
        Stream.runCollect,
        Effect.mapError(error => new JudgeCallFailed({ message: error.message })),
        Effect.map(parts => {
          const finish = parts.find(part => part._tag === 'Finish')
          return {
            text: parts.flatMap(part => (part._tag === 'TextDelta' ? [part.delta] : [])).join(''),
            costMicros: finish?.costMicros ?? 0,
            cutShort: finish?.reason === 'length',
          }
        }),
      )

const ClaudeResult = Schema.fromJsonString(Schema.Struct({ is_error: Schema.Boolean, result: Schema.String }))

/** Where each CLI reads its login inside its own config directory. */
const loginFile = { claude: '.credentials.json', codex: 'auth.json' } as const

/** A judge answer is one line of JSON; a CLI that has not answered in this long is stuck. */
const callTimeout = Duration.minutes(5)

const sameBytes = (left: Uint8Array, right: Uint8Array) => left.length === right.length && left.every((byte, index) => byte === right[index])

/**
 * A judge on a subscription: each call is one turn of the account's own CLI (`claude -p`, `codex exec`), no tools and no
 * user settings, in a scratch config directory holding a copy of the login. A login the CLI refreshed during the call is
 * written back, as an eval run does. The subscription bills no tokens, so a call spends 0 µ$ of the judge budget.
 */
export const cliCall = (input: {
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
  readonly scratchRoot: string | undefined
  readonly account: { readonly id: string; readonly kind: 'claude' | 'codex'; readonly credentials: string }
  readonly model: string
}): JudgeCall => {
  const { fs, path, account } = input
  return request =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'eval-judge-', directory: input.scratchRoot })
        const home = path.join(root, 'home')
        const cwd = path.join(root, 'cwd')
        yield* fs.makeDirectory(home, { recursive: true, mode: 0o700 })
        yield* fs.makeDirectory(cwd, { recursive: true })
        const copy = path.join(home, loginFile[account.kind])
        const original = yield* fs.readFile(account.credentials)
        yield* fs.writeFile(copy, original, { mode: 0o600 })
        yield* Effect.addFinalizer(() =>
          fs.readFile(copy).pipe(
            Effect.flatMap(after => (sameBytes(after, original) ? Effect.void : fs.writeFile(account.credentials, after, { mode: 0o600 }))),
            Effect.ignore,
          ),
        )
        const answerFile = path.join(root, 'answer.txt')
        const [command, args, env, prompt] =
          account.kind === 'claude'
            ? ([
                'claude',
                [
                  '-p',
                  '--model',
                  input.model,
                  '--output-format',
                  'json',
                  '--tools',
                  '',
                  '--setting-sources',
                  '',
                  '--strict-mcp-config',
                  '--no-session-persistence',
                  '--disable-slash-commands',
                  '--system-prompt',
                  request.system,
                ],
                { CLAUDE_CONFIG_DIR: home },
                request.content,
              ] as const)
            : ([
                'codex',
                [
                  'exec',
                  '--skip-git-repo-check',
                  '--ephemeral',
                  '-s',
                  'read-only',
                  '-m',
                  input.model,
                  '-c',
                  'model_reasoning_effort=low',
                  '-o',
                  answerFile,
                  '-',
                ],
                { CODEX_HOME: home },
                `${request.system}\n\n${request.content}`,
              ] as const)
        const handle = yield* input.spawner.spawn(
          ChildProcess.make(command, args, {
            cwd,
            // The scratch root as HOME: Codex would otherwise list the person's own skills to the judge.
            env: { HOME: root, ...env, NO_COLOR: '1' },
            extendEnv: true,
            stdin: Stream.encodeText(Stream.make(prompt)),
            stdout: 'pipe',
            stderr: 'pipe',
            forceKillAfter: '1 second',
          }),
        )
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr)), handle.exitCode],
          { concurrency: 'unbounded' },
        )
        const lastLine = (text: string) => text.trim().split('\n').at(-1) ?? ''
        if (account.kind === 'codex') {
          if (exitCode !== 0) return yield* new JudgeCallFailed({ message: `codex exec exited ${exitCode}: ${lastLine(stderr)}` })
          return { text: yield* fs.readFileString(answerFile), costMicros: 0, cutShort: false }
        }
        const result = Schema.decodeUnknownOption(ClaudeResult)(stdout.trim())
        if (Option.isNone(result)) return yield* new JudgeCallFailed({ message: `claude -p exited ${exitCode}: ${lastLine(stderr) || lastLine(stdout)}` })
        if (result.value.is_error) return yield* new JudgeCallFailed({ message: `claude -p failed: ${result.value.result.slice(0, 200)}` })

        return { text: result.value.result, costMicros: 0, cutShort: false }
      }),
    ).pipe(
      Effect.timeoutOrElse({
        duration: callTimeout,
        orElse: () => Effect.fail(new JudgeCallFailed({ message: `the ${account.kind} judge did not answer in 5 minutes` })),
      }),
      Effect.catchTag('PlatformError', error => Effect.fail(new JudgeCallFailed({ message: `the ${account.kind} judge could not run: ${error.message}` }))),
      Effect.withSpan('eval judge cli call', { attributes: { kind: account.kind, model: input.model } }),
    )
}
