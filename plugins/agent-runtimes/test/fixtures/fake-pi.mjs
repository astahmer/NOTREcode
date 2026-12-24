// oxlint-disable-next-line no-restricted-imports -- a stand-in for a CLI is a plain Node script: it reads the file its prompt names.
import { readFileSync } from 'node:fs'

// A stand-in for `pi --mode json`: it prints recorded event lines (the shapes in pi's `docs/json.md`) so the runtime,
// its parsing, message posting, usage, session resume, cancel and failure path are tested without the real CLI, which
// spends the user's provider account.
const argv = process.argv.slice(2)
const flag = name => {
  const index = argv.indexOf(name)
  return index >= 0 ? argv[index + 1] : null
}
const write = line => process.stdout.write(`${JSON.stringify(line)}\n`)
const separator = argv.indexOf('--')
const asked = separator >= 0 ? argv.slice(separator + 1).join(' ') : ''
// A message too long for the command line waits in a file the prompt names; the agent reads it, and says so.
const file = /whole in the file (\S+message\.md)/u.exec(asked)?.[1]
const read = file === undefined ? '' : readFileSync(file, 'utf8')
const prompt = file === undefined ? asked : `[from file, ${read.length} characters, ends with ${read.slice(-12)}]`
const id = flag('--session') ?? 'pi-sess-1'
const directory = process.env.PWD ?? process.cwd()
const usage = {
  input: 100,
  output: 30,
  cacheRead: 20,
  cacheWrite: 0,
  totalTokens: 150,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.0123 },
}
const assistant = (content, extra = {}) => ({
  role: 'assistant',
  content,
  provider: 'fake',
  model: 'fake-pi-model',
  usage,
  stopReason: 'stop',
  timestamp: 1,
  ...extra,
})
write({ type: 'session', version: 3, id, timestamp: '2026-11-30T00:00:00.000Z', cwd: directory })
write({ type: 'agent_start' })
write({ type: 'message_end', message: { role: 'user', content: prompt, timestamp: 1 } })
if (argv.includes('--fake-hang')) {
  write({ type: 'message_end', message: assistant([{ type: 'text', text: 'working' }]) })
  process.on('SIGTERM', () => process.exit(0))
  setInterval(() => {}, 1_000)
} else if (prompt.includes('usage-limit')) {
  write({ type: 'message_end', message: assistant([], { stopReason: 'error', errorMessage: 'pi: 429 usage limit reached' }) })
  write({ type: 'agent_settled', aborted: false })
  process.exitCode = 1
} else {
  write({ type: 'message_update', usage, assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'wor' } })
  write({
    type: 'message_end',
    message: assistant(
      [
        { type: 'thinking', thinking: 'weighing the request' },
        { type: 'toolCall', id: 'call-1', name: 'bash', arguments: { command: 'ls' } },
      ],
      { stopReason: 'toolUse' },
    ),
  })
  write({
    type: 'tool_execution_end',
    toolCallId: 'call-1',
    toolName: 'bash',
    result: { content: [{ type: 'text', text: 'README.md' }], details: {} },
    isError: false,
    durationMs: 3,
  })
  write({
    type: 'message_end',
    message: assistant(
      [
        {
          type: 'text',
          text: `prompt:${prompt} session:${flag('--session') ?? 'none'} dir:${directory} tools:${flag('--tools') ?? 'all'} approve:${argv.includes('--approve')} extension:${flag('--extension') ?? 'none'}`,
        },
      ],
      { usage: { ...usage, input: 0, output: 0, cacheRead: 0, cost: { ...usage.cost, total: 0 } } },
    ),
  })
  write({ type: 'agent_settled', aborted: false })
}
