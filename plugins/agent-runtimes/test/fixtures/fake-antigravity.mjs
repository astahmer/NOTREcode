// A stand-in for `agy -p --output-format stream-json`: it prints the line shapes Antigravity CLI 1.5.32 wrote, so the
// runtime, its parsing, message posting, usage, conversation resume, cancel and refusal paths are tested without the real
// CLI (it spends the user's Google subscription and needs an interactive login). Mode comes from argv (`--fake-hang`);
// the protocol's own flags are still passed through, so `--dangerously-skip-permissions` and `--conversation` are observable.
/* oxlint-disable-next-line no-restricted-imports -- a child script leaves a command running, with no Effect runtime */
import { spawn } from 'node:child_process'
import { promptOf } from './prompt-file.mjs'

const argv = process.argv.slice(2)
const flag = name => {
  const index = argv.indexOf(name)
  return index >= 0 ? argv[index + 1] : null
}
const prompt = promptOf(argv.includes('--print') ? argv[argv.indexOf('--print') + 1] : '')
const resumed = flag('--conversation')
const conversation = resumed ?? 'conv-1'
const skips = argv.includes('--dangerously-skip-permissions')
const write = line => process.stdout.write(`${JSON.stringify(line)}\n`)
const step = fields => write({ event: 'step_update', step_update: { conversation_id: conversation, ...fields } })
const usage = { input_tokens: 120, output_tokens: 30, thinking_tokens: 10, cache_read_tokens: 20, total_tokens: 150 }
const zero = { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 }

const head = () => {
  const model = flag('--model')
  write({
    event: 'init',
    conversation_id: conversation,
    init: { cwd: process.cwd(), tools: ['run_command'], permission_mode: 'always-proceed', ...(model === null ? {} : { model }) },
  })
  step({ step_index: 0, state: 'DONE', step_type: 'user_input' })
}

const run = () => {
  head()
  if (prompt.includes('usage-limit')) {
    step({ step_index: 1, state: 'DONE', step_type: 'error_message' })
    write({
      event: 'result',
      result: {
        conversation_id: conversation,
        status: 'ERROR',
        response: '',
        error: 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 26h21m26s.',
        num_turns: 1,
        usage: zero,
        finished_reason: 'error',
      },
    })
    process.exitCode = 3
    return
  }
  const parameters = { CommandLine: 'ls' }
  step({ step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters } })
  // Headless agy cannot ask: without the flag it denies the tool and ends the turn with no answer.
  if (prompt.includes('needs-a-tool') && !skips) {
    step({
      step_index: 1,
      state: 'ERROR',
      step_type: 'tool',
      tool_name: 'run_command',
      tool_info: { name: 'run_command', parameters, error: { type: 'TOOL_ERROR', message: 'permission check failed for run_command: user denied permission' } },
    })
    write({
      event: 'result',
      result: {
        conversation_id: conversation,
        status: 'SUCCESS',
        response: '',
        num_turns: 1,
        usage,
        denied_actions: [{ action: 'run_command', display_name: 'Run' }],
      },
    })
    return
  }
  step({ step_index: 1, state: 'DONE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters, output: 'README.md' } })
  const text = `prompt:${prompt} resume:${resumed ?? 'none'} cwd:${process.cwd()} pwd:${process.env.PWD ?? 'none'} skips:${skips} effort:${flag('--effort') ?? 'none'}`
  step({ step_index: 2, state: 'ACTIVE', step_type: 'agent_response', text_delta: text })
  step({ step_index: 2, state: 'DONE', step_type: 'agent_response', text_delta: '\n', usage })
  write({ event: 'result', result: { conversation_id: conversation, status: 'SUCCESS', response: `${text}\ndone\n`, num_turns: 1, usage } })
}

if (argv.includes('--fake-hang')) {
  head()
  const parameters = { CommandLine: 'echo working' }
  step({ step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters } })
  step({ step_index: 1, state: 'DONE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters, output: 'working' } })
  // Keep running until the runtime kills the process group: the signal ends it, as it ends the real CLI.
  setInterval(() => {}, 1_000)
} else if (argv.includes('--fake-leftover') || argv.includes('--fake-leftover-stuck')) {
  // The agent answered and left a command running, in a process group of its own: agy says so on stderr, again and again,
  // and prints its answer only once that command ended (antigravity-cli#2541). The stuck one never prints it.
  head()
  const lasts = prompt.includes('short command') ? 700 : 20_000
  const command = spawn(process.execPath, ['-e', `setTimeout(() => {}, ${lasts})`], { detached: true, stdio: 'ignore' })
  const notice = () => process.stderr.write('root agent idle; waiting for 1 background task(s) to finish\n')
  notice()
  const waiting = setInterval(notice, 100)
  command.on('exit', () => {
    if (argv.includes('--fake-leftover-stuck')) return
    clearInterval(waiting)
    run()
  })
} else {
  run()
}
