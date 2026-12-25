// A stand-in for `copilot -p --output-format json`: it prints recorded session events so the runtime, its parsing,
// message posting, usage, session resume, cancel and refusal paths are tested without the real CLI (it spends the
// user's Copilot subscription and needs an interactive login). Mode comes from argv (`--fake-hang`); the protocol's own
// flags are still passed through, so `--allow-all-tools` and `--resume` are observable.
import { promptOf } from './prompt-file.mjs'

const argv = process.argv.slice(2)
const flag = name => {
  const index = argv.indexOf(name)
  return index >= 0 ? argv[index + 1] : null
}
const prompt = promptOf(flag('-p') ?? '')
const time = '2026-11-26T00:00:00.000Z'
const write = (type, data) => process.stdout.write(`${JSON.stringify({ type, data, id: `evt-${type}`, timestamp: time })}\n`)

// The account's profile, as ai-accounts selects it: `COPILOT_HOME` per account. A profile ending `/exhausted` answers
// like Copilot at its quota limit, before any assistant output.
const profile = process.env.COPILOT_HOME ?? 'default'
const sessionId = flag('--resume') ?? 'sess-1'

const head = () => write('session.start', { sessionId, version: 1, producer: 'copilot-agent', copilotVersion: '1.0.98', startTime: time })

const run = () => {
  if (profile.endsWith('/exhausted') || prompt.includes('usage-limit')) {
    write('session.error', { errorType: 'quota', message: 'You have exceeded your quota.' })
    process.exitCode = 1
    return
  }
  head()
  // A prompt that needs a tool: prompt mode has no user to ask, so without the flag Copilot refuses it.
  if (prompt.includes('needs-a-tool') && !argv.includes('--allow-all-tools')) {
    write('session.error', { errorType: 'permission', message: 'Permission denied and could not request permission from user' })
    process.exitCode = 2
    return
  }
  write('assistant.reasoning', { reasoningId: 'r-1', content: 'weighing the request' })
  write('assistant.message', {
    messageId: 'm-1',
    content: `prompt:${prompt} resume:${flag('--resume') ?? 'none'} cwd:${process.cwd()} pwd:${process.env.PWD ?? 'none'} profile:${profile} allowAll:${argv.includes('--allow-all-tools')}`,
  })
  write('tool.execution_start', { toolCallId: 'call-1', toolName: 'shell', arguments: { command: 'ls' } })
  write('tool.execution_complete', { toolCallId: 'call-1', success: true, result: { content: 'README.md' } })
  // copilot 1.0.98 drops `assistant.usage` from its JSONL (its `dto` filter), but the mapping stays forward-compatible:
  // a later CLI that prints it must not be silently uncounted.
  write('assistant.usage', { model: 'gpt-5', inputTokens: 120, outputTokens: 30, cacheReadTokens: 20 })
  write('assistant.message', { messageId: 'm-2', content: 'done' })
  write('session.idle', {})
}

if (argv.includes('--fake-hang')) {
  head()
  write('assistant.message', { messageId: 'm-hang', content: 'working' })
  // Keep running until the runtime kills the process group.
  process.on('SIGTERM', () => process.exit(0))
  setInterval(() => {}, 1_000)
} else {
  run()
}
