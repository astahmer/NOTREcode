// A stand-in for `vibe -p --output streaming --output-dir <dir>` (Vibe 3.x): it prints one completed history entry per
// line and writes `export.json`, so the runtime's parsing, message posting, usage, session resume, cancel and refusal
// paths are tested without the real CLI (it spends the user's Mistral usage and needs a signed-in profile). Mode comes
// from argv (`--fake-hang`, `--fake-exhausted`, `--fake-api-key-login`); the protocol's own flags are still passed
// through, so `--model`, `--resume`, `--auto-approve` and `--output-dir` are observable.
import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'

const argv = process.argv.slice(2)
const flag = name => {
  const index = argv.indexOf(name)
  return index >= 0 ? argv[index + 1] : null
}
const prompt = flag('-p') ?? ''
const entry = (type, fields) => process.stdout.write(`${JSON.stringify({ type, id: `${type}-1`, generationStatus: 'completed', ...fields })}\n`)
const text = value => entry('message', { role: 'assistant', content: [{ type: 'text', text: value }] })

// The account's profile, as ai-accounts selects it: `VIBE_HOME` per account, `MISTRAL_API_KEY` removed when unset.
const profile = process.env.VIBE_HOME ?? 'default'
const sessionId = flag('--resume') ?? 'vibe-sess-1'
const outputDir = flag('--output-dir')

/** The report Vibe writes whichever way the run ends; `outcome` and `error` decide what the runtime reads. */
const writeExport = async exportFields => {
  if (outputDir === null) return
  const body = JSON.stringify({
    schema_version: 1,
    vibe_version: '3.1.5',
    outcome: 'finished',
    stop_reason: null,
    error: null,
    session_id: sessionId,
    usage: { input_tokens: 100, output_tokens: 20, cached_input_tokens: 10, total_tokens: 120 },
    cost_usd: 0.0012,
    steps: 1,
    exit_code: 0,
    ...exportFields,
  })
  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      yield* fs.makeDirectory(outputDir, { recursive: true })
      yield* fs.writeFileString(`${outputDir}/export.json`, body)
    }).pipe(Effect.provide(NodeFileSystem.layer)),
  )
}

const toolPair = () =>
  entry('effect', {
    toolCallId: 'call-1',
    detail: { kind: 'tool', toolName: 'bash', input: { command: 'ls' } },
    state: { status: 'completed', output: { stdout: 'README.md' }, outputText: 'README.md', error: null, display: { success: true } },
  })

const run = async () => {
  // A login that is an API key (no browser sign-in) needs the key in its environment, and says so when it is gone.
  if (argv.includes('--fake-api-key-login') && !Object.hasOwn(process.env, 'MISTRAL_API_KEY')) {
    process.stderr.write('Missing MISTRAL_API_KEY environment variable for mistral provider\n')
    process.exitCode = 1
    return
  }
  if (argv.includes('--fake-exhausted') || profile.endsWith('/exhausted')) {
    await writeExport({
      outcome: 'infrastructure_failure',
      usage: null,
      cost_usd: null,
      error: { message: 'You have reached your usage limit.', code: 'usage_limit' },
      exit_code: 2,
    })
    process.exitCode = 2
    return
  }
  text(`prompt:${prompt} resume:${flag('--resume') ?? 'none'} model:${flag('--model') ?? 'none'} thinking:${flag('--thinking') ?? 'none'}`)
  text(
    `oidc:${process.env.VIBE_CLI_OIDC_ENABLED === '1'} inheritedMistralKey:${Object.hasOwn(process.env, 'MISTRAL_API_KEY')} output:${flag('--output')} export:${outputDir !== null}`,
  )
  // The login the run was told to use, and whether its key is the value (an unresolved reference would sign in nowhere).
  text(
    `mechanism:${process.env.VIBE_AUTH_MECHANISM ?? 'none'} keyResolved:${process.env.MISTRAL_API_KEY !== undefined && !process.env.MISTRAL_API_KEY.startsWith('secret:')}`,
  )
  text(`pwd:${process.env.PWD ?? 'none'} cwd:${process.cwd()} profile:${profile} autoApprove:${argv.includes('--auto-approve')}`)
  entry('reasoning', { text: 'weighing the request' })
  toolPair()
  text('done')
  await writeExport({})
}

/**
 * A turn Vibe ends itself, as it does when the process group is stopped: it keeps the answer it already wrote, writes a
 * report with no error, and prints the stop on its last stderr line before exiting 3 (run 0e2208a5, 2026-12-20).
 * `--fake-stop` answers first; `--fake-stop-silent` is stopped before the model wrote anything.
 */
const stop = async answered => {
  if (answered) {
    text(`prompt:${prompt}`)
    toolPair()
    text('done')
  }
  await writeExport({ outcome: 'terminated', stop_reason: 'terminated', exit_code: 3 })
  process.stderr.write(`Warning: ${process.cwd()} is not trusted; project configuration (.agents/, AGENTS.md) will be ignored.\n`)
  process.stderr.write('Stopped: terminated\n')
  process.exitCode = 3
}

if (argv.includes('--fake-stop') || argv.includes('--fake-stop-silent')) {
  await stop(argv.includes('--fake-stop'))
} else if (argv.includes('--fake-finished-hang')) {
  // A turn the CLI finished while the drive that dispatched it was lost (run 61dc5a6c, 2026-12-20): the answer and the
  // report that says the turn finished are on disk, and the process stays in its window long enough for a test to kill
  // the drive with the `external` step still in flight.
  text(`prompt:${prompt}`)
  toolPair()
  text('done')
  await writeExport({})
  text('report written')
  process.on('SIGTERM', () => process.exit(0))
  setInterval(() => {}, 1_000)
} else if (argv.includes('--fake-hang')) {
  toolPair()
  text('working')
  // Keep running until the runtime stops the process group, then write the report and exit, as Vibe does on SIGTERM.
  process.on('SIGTERM', async () => {
    await writeExport({ outcome: 'terminated', exit_code: 3 })
    process.exit(0)
  })
  setInterval(() => {}, 1_000)
} else {
  await run()
}
