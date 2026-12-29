// A fake warm `claude -p --input-format stream-json`, shaped after the claude-live captures (two-turns.ndjson): it answers
// every user line it reads with an init, an assistant echo and a result naming that line's uuid
// (`user_message_uuids`), and exits when its stdin closes, once no background task runs (claude 2.1.332 runs on under one,
// measured 2026-12-24 on 16 sessions). Unlike fake-claude.mjs it is not bound to one recording, so a
// test can drive any number of turns, reaps and resumes.
//
// FAKE_CLI_SPAWNS=<file>  one line per start: the pid and the arguments (a resume shows as `--resume <id>`)
// FAKE_WARM_PROFILES=<file> one line per start: the profile it runs in (`CLAUDE_CONFIG_DIR`, `default` when unset)
// FAKE_WARM_GATE=<file>   when set, each result waits until this file exists (a turn held running)
// FAKE_WARM_LATE_GATE=<file> the result of a message containing LATE waits until this file exists, so a turn of several
//                         messages can stop between two results
// FAKE_WARM_START_GATE=<file> when set, each read message stays queued until this file exists (nothing printed for it yet)
// FAKE_WARM_INPUTS=<file> one line per user message read: its uuid, so a test sees nothing was sent twice; and in
//                         `<file>.replies` one line per answer read to what the CLI asked
// FAKE_WARM_SUBAGENT_GATE=<file> a message containing SUBAGENT launches a background subagent (`Agent` call, then its
//                         `task_started`) before its result; the subagent prints a line of its own once this file exists,
//                         while no turn of the CLI runs, and keeps running
// FAKE_WARM_EXIT_GATE=<file> once its stdin closed, the CLI writes `<file>.closing` and ends only when this file exists
// FAKE_WARM_INTERRUPTS=<file> one line per interrupt `control_request` read: the request id, so a test proves no press
//                         cut a command it had nothing to do with
// FAKE_WARM_WITHDRAW_GATE=<file> holds the answer to a `cancel_async_message` request until this file exists
// FAKE_WARM_ALIVE_MS=<ms> prints a `keep_alive` line this often for as long as the CLI runs, as claude does while idle
// FAKE_WARM_BACKGROUNDS=<file> one line per `background_tasks` `control_request` read: the request id. A turn held at the
//                         gate then says its command moved and ends its wait, unless its message contains WRITES: the
//                         model is writing, and the CLI answers with nothing moved (a CLI that does not know the request, as
//                         without this variable, answers with an error and goes on)
// FAKE_WARM_COMMAND=<line> every turn starts this command (a `Bash` call, nothing is run) and stays in it; a turn whose
//                         command moved answers that call with its task id, as claude does
// FAKE_WARM_IMAGES=<file> one line per user message read: its uuid and the base64 of each image block it carries
// FAKE_WARM_TASK_GATE=<file> a message containing BACKGROUND starts a background task (`task_started`) before its result;
//                         the task reports once this file exists: its output, `task_notification`, and the CLI's own
//                         result answering no message (background-agent-late.ndjson, claude 2.1.332); a message
//                         containing BACKGROUND2 starts two, and the second reports once `<file>-2` exists, in a second
//                         turn of the CLI's own (incident 2026-12-12-warm-unposted); one containing POLLS too starts the
//                         task from a shell loop that only waits
// FAKE_WARM_TASK_NAME=<text> what that task's `task_started` describes it as; `background task` when unset
// FAKE_WARM_TASK_OUTPUT=<file> the call that started the task is answered, as claude does, with the file its output goes to
// FAKE_WARM_REPORT_GATE=<file> holds the report's own output lines (assistant text and result) after its
//                         `task_notification` until this file exists, so a wake turn can be caught waiting for them
// FAKE_WARM_WORK_GATE=<file> holds the CLI's own turn (the report's) after its `init` until this file exists: a tool that
//                         stays silent in the middle of it
// FAKE_WARM_CALL_GATE=<file> the CLI's own turn after a message containing BACKGROUND CALLS starts a command and stays in it
//                         until this file exists; a message read meanwhile stays queued behind that turn
// FAKE_WARM_HELD=<file>  a `--resume`d CLI holds the uuids this file lists (one per line, as FAKE_WARM_INPUTS writes them):
//                         a user line naming one is echoed and completed, never started or answered, as a resumed claude
//                         did in resume-same-uuid.ndjson (claude 2.1.332)
// FAKE_WARM_TOOL=<file>  a message containing TOOL starts a tool that never ends, in a process group of its own as claude
//                         starts a command, and writes its pid here, unless this process resumed a session; a resumed one
//                         writes to `<file>.seen` whether that tool still ran when it started
// FAKE_WARM_STUBBORN=1    the CLI and that tool ignore SIGTERM
// FAKE_WARM_JOBS=<file>   the background tasks are commands that run (`sleep 300`, each in a process group of its own, named
//                         `pnpm dev` and `tail -f server.log`): their pids go here, one per line. An interrupt leaves them;
//                         SIGTERM to the CLI ends them, with one `stopped` notification each, and exits 143
//                         A `stop_task` `control_request` ends the one it names and starts no turn; it answers `success`
//                         for a task that is not there too (stop-one-task-2.1.354.ndjson)
// FAKE_WARM_NO_STOP=1     does not know `stop_task`, as an older claude
// FAKE_WARM_DEAF=1        reads an interrupt and never answers it
// FAKE_WARM_JOINS=<state>  a message read while a turn runs joins that turn, whose result does not name it, as claude leaves
//                         out what goes beyond 64 messages: `completed` says it is done, `started` never does. With
//                         FAKE_WARM_INPUTS, each answered message is listed in `<file>.answered` once the CLI is idle
// FAKE_WARM_LEDGER=1     each result carries the process's cumulative `modelUsage` (and no `model_usage_since_last_result`),
//                         as an older warm CLI did: every turn's whole prompt is cached (reads) plus a small write
// FAKE_WARM_REPORT_USAGE=1 a background task's report carries its own `model_usage_since_last_result` too, as claude's does
// FAKE_WARM_PROMPT=<n>   the first answer of a message and the report of a background task name a prompt of n tokens in
//                         their `usage`, as claude's answers do
// FAKE_WARM_TOTALS=<file> keeps that ledger here: a `--resume`d CLI goes on from it, as claude restores a session's totals.
//                         A message containing REFUSED is refused for quota in a profile named `spent`, its spend counted
//
// A message containing ASKS sends a `can_use_tool` request before its result, as claude does for a command its own parser
// cannot analyse, and prints nothing more until the `control_response` naming that request arrives. A message containing
// WAKE-ASK does so in the CLI's own turn, once its background task (BACKGROUND) reported, and reads no message until that
// turn ended. A message containing QUESTIONS
// asks the person a question the same way (`AskUserQuestion` on the permission channel). A message containing EXITS ends
// the process with code 0 in the middle of its turn, unless this process resumed a session.
// A message containing STEPS prints a turn of every kind of line at once, up to its question: text, a command and its
// result, a running subagent, spend. STEPS<n> first prints n commands with their results. Once the question is answered it
// says so and stops at FAKE_WARM_LATE_GATE before its last words.
//
// A line read while a turn runs waits its turn (`command_lifecycle` queued). An interrupt `control_request` answers with
// the messages still queued (`still_queued`), ends the running turn `aborted_tools` and goes on with the queue, as
// interrupt-with-queued-later.ndjson recorded (claude 2.1.332). The command of its running step (TOOL) then says it was
// stopped, without what it had printed, and the CLI ends it; one that ignores the signal is killed 1.5 s later
// (interrupt-beside-background-commands-2.1.354.ndjson, interrupt-step-ignores-signals-2.1.354.ndjson). A user line whose uuid it already read is dropped without a
// word, as claude 2.1.314 did in incident 2026-12-12-stuck-warm (a second write of an answered message: no lifecycle, no
// result).
/* oxlint-disable no-restricted-imports -- a child script tests spawn, with no Effect runtime */
import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'

if (process.env.FAKE_WARM_STUBBORN !== undefined) process.on('SIGTERM', () => {})
const spawns = process.env.FAKE_CLI_SPAWNS
if (spawns !== undefined) appendFileSync(spawns, `${process.pid} ${process.argv.slice(2).join(' ')}\n`)
const profiles = process.env.FAKE_WARM_PROFILES
if (profiles !== undefined) appendFileSync(profiles, `${process.env.CLAUDE_CONFIG_DIR ?? 'default'}\n`)
const resumed = process.argv.indexOf('--resume')
const session = resumed >= 0 ? process.argv[resumed + 1] : 'warm-1'
const toolFile = process.env.FAKE_WARM_TOOL
const alive = pid => {
  try {
    return process.kill(pid, 0)
  } catch {
    return false
  }
}
if (resumed >= 0 && toolFile !== undefined && existsSync(toolFile))
  writeFileSync(`${toolFile}.seen`, alive(Number(readFileSync(toolFile, 'utf8'))) ? 'running' : 'gone')
const write = line => process.stdout.write(`${JSON.stringify(line)}\n`)
if (process.env.FAKE_WARM_ALIVE_MS !== undefined) setInterval(() => write({ type: 'keep_alive' }), Number(process.env.FAKE_WARM_ALIVE_MS)).unref()
const gate = process.env.FAKE_WARM_GATE
// Looks for the file itself: on macOS `fs.watch` starts listening after it returns, and a gate written in that gap was never
// seen, so the turn stayed held (3 of 20 missed 100 ms after the call, 2026-12-24).
const gated = file =>
  file === undefined || existsSync(file)
    ? Promise.resolve()
    : new Promise(resolve => {
        const look = setInterval(() => {
          if (!existsSync(file)) return
          clearInterval(look)
          resolve()
        }, 10)
      })
const opened = () => gated(gate)

const inputs = process.env.FAKE_WARM_INPUTS
const interrupts = process.env.FAKE_WARM_INTERRUPTS
const joins = process.env.FAKE_WARM_JOINS
const backgrounds = process.env.FAKE_WARM_BACKGROUNDS
const queue = []
const read = new Set()
const heldFile = process.env.FAKE_WARM_HELD
const held = new Set(resumed >= 0 && heldFile !== undefined && existsSync(heldFile) ? readFileSync(heldFile, 'utf8').split('\n').filter(Boolean) : [])
let running = null
/** The CLI's own turn waits for a permission or stays in a command: a message read meanwhile stays queued behind it. */
let ownAsk = false
/** The CLI's own turn while it holds: an interrupt cuts it, and its result names no message. */
let ownTurn = null
let stdinEnded = false

/** The permission requests still waiting for an answer: the request id and what goes on once it arrives. */
const asked = new Map()
const permission = (uuid, tool_name = 'Bash', input = { command: 'echo ${(u)HOME}' }) =>
  new Promise(resolve => {
    const id = `ask-${uuid}`
    asked.set(id, resolve)
    write({
      type: 'control_request',
      request_id: id,
      request: { subtype: 'can_use_tool', tool_name, tool_use_id: `toolu-${id}`, input },
    })
  })

/** The background commands that really run (FAKE_WARM_JOBS), by task id: what claude calls each, and its process. */
const jobsFile = process.env.FAKE_WARM_JOBS
const jobs = new Map()
const names = { 'task-1': 'pnpm dev', 'task-2': 'tail -f server.log' }
const signalGroup = (pid, signal) => {
  try {
    process.kill(-pid, signal)
  } catch {
    // Already ended.
  }
}
const described = task_id => (jobs.has(task_id) ? { task_id, task_type: 'local_bash', description: names[task_id] } : { task_id })
if (jobsFile !== undefined && process.env.FAKE_WARM_STUBBORN === undefined)
  process.on('SIGTERM', () => {
    for (const [task_id, pid] of jobs) {
      signalGroup(pid, 'SIGTERM')
      write({ type: 'system', subtype: 'task_notification', task_id, status: 'stopped', output_file: '', summary: names[task_id] })
    }
    write({ type: 'system', subtype: 'background_tasks_changed', tasks: [] })
    process.stdout.write('', () => process.exit(143))
  })

const stopTask = line => {
  const answer = response => write({ type: 'control_response', response: { request_id: line.request_id, ...response } })
  if (process.env.FAKE_WARM_NO_STOP !== undefined) return answer({ subtype: 'error', error: 'Unsupported control request subtype: stop_task' })
  const { task_id } = line.request
  if (backgroundTasks.delete(task_id)) {
    signalGroup(jobs.get(task_id), 'SIGTERM')
    jobs.delete(task_id)
    const summary = `${names[task_id]} was stopped`
    write({ type: 'system', subtype: 'task_updated', task_id, patch: { status: 'killed' } })
    write({ type: 'system', subtype: 'task_notification', task_id, tool_use_id: `toolu-${task_id}`, status: 'stopped', output_file: '', summary })
    write({ type: 'system', subtype: 'background_tasks_changed', tasks: [...backgroundTasks].map(described) })
  }
  answer({ subtype: 'success', response: {} })
}

const lifecycle = (uuid, state) => write({ type: 'command_lifecycle', command_uuid: uuid, state, session_id: session })

/** The process-wide ledger a `FAKE_WARM_LEDGER` result carries: each turn adds one prompt of 10 uncached, 90 read, 4 written. */
const ledger = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0 }
const sized =
  process.env.FAKE_WARM_PROMPT === undefined
    ? {}
    : { usage: { input_tokens: 0, cache_read_input_tokens: Number(process.env.FAKE_WARM_PROMPT), output_tokens: 1 } }
const totals = process.env.FAKE_WARM_TOTALS
if (totals !== undefined && resumed >= 0 && existsSync(totals)) Object.assign(ledger, JSON.parse(readFileSync(totals, 'utf8')))

/** Ends the CLI once its stdin closed and nothing is left to do; the exit gate holds it open. */
const leaveIfDone = () => {
  if (stdinEnded && running === null && queue.length === 0 && backgroundTasks.size === 0)
    void gated(process.env.FAKE_WARM_EXIT_GATE).then(() => process.exit(0))
}

const next = async () => {
  if (running !== null || ownAsk) return
  const line = queue.shift()
  if (line === undefined) return leaveIfDone()
  const turn = { uuid: line.uuid, aborted: false }
  running = turn
  await gated(process.env.FAKE_WARM_START_GATE)
  lifecycle(line.uuid, 'started')
  const text = line.message.content.find(block => block.type === 'text')?.text ?? ''
  write({ type: 'system', subtype: 'init', session_id: session, model: 'claude-opus-5-5' })
  const refused = text.includes('REFUSED') && (process.env.CLAUDE_CONFIG_DIR ?? '').endsWith('/spent')
  if (!refused)
    write({ type: 'assistant', uuid: `reply-${line.uuid}`, session_id: session, message: { ...sized, content: [{ type: 'text', text: `echo: ${text}` }] } })
  const subagent = text.includes('SUBAGENT')
  if (subagent) {
    const input = { description: 'helper', prompt: 'look around', run_in_background: true }
    write({ type: 'assistant', session_id: session, message: { content: [{ type: 'tool_use', id: 'toolu-sub', name: 'Agent', input }] } })
    write({ type: 'system', subtype: 'task_started', task_id: 'task-sub', tool_use_id: 'toolu-sub', task_type: 'local_agent', is_backgrounded: true })
  }
  const tasks = text.includes('BACKGROUND2') ? ['task-1', 'task-2'] : text.includes('BACKGROUND') ? ['task-1'] : []
  for (const task of tasks) {
    if (text.includes('POLLS')) {
      const input = { command: 'until test -e done; do sleep 30; done', run_in_background: true }
      write({ type: 'assistant', session_id: session, message: { content: [{ type: 'tool_use', id: `toolu-${task}`, name: 'Bash', input }] } })
    }
    if (jobsFile !== undefined) {
      const job = spawn('/bin/sh', ['-c', 'sleep 300 & wait'], { detached: true, stdio: 'ignore' })
      jobs.set(task, job.pid)
      appendFileSync(jobsFile, `${job.pid}\n`)
    }
    write({
      type: 'system',
      subtype: 'task_started',
      tool_use_id: `toolu-${task}`,
      description: process.env.FAKE_WARM_TASK_NAME ?? 'background task',
      ...described(task),
      task_id: task,
    })
    backgroundTasks.add(task)
    if (process.env.FAKE_WARM_TASK_OUTPUT !== undefined) {
      const content = `Command running in background with ID: ${task}. Output is being written to: ${process.env.FAKE_WARM_TASK_OUTPUT}. You will be notified when it completes.`
      write({ type: 'user', session_id: session, message: { content: [{ type: 'tool_result', tool_use_id: `toolu-${task}`, content, is_error: false }] } })
    }
  }
  if (tasks.length > 0) write({ type: 'system', subtype: 'background_tasks_changed', tasks: [...backgroundTasks].map(described) })
  if (text.includes('TOOL') && resumed < 0 && toolFile !== undefined) {
    const stubborn = process.env.FAKE_WARM_STUBBORN === undefined ? '' : "trap '' TERM; "
    const tool = spawn('/bin/sh', ['-c', `${stubborn}sleep 300 & wait`], { detached: true, stdio: 'ignore' })
    turn.tool = tool.pid
    writeFileSync(toolFile, String(tool.pid))
    const input = { command: 'sleep 300' }
    write({ type: 'assistant', session_id: session, message: { content: [{ type: 'tool_use', id: 'toolu-long', name: 'Bash', input }] } })
  }
  const steps = /STEPS(\d*)/.exec(text)
  if (steps !== null) {
    const say = (type, content, more = {}) => write({ type, session_id: session, ...more, message: { content: [content], ...more.message } })
    const call = (id, input, name = 'Bash') => ({ type: 'tool_use', id, name, input })
    const result = (id, content) => ({ type: 'tool_result', tool_use_id: id, content, is_error: false })
    for (let at = 0; at < Number(steps[1]); at++) {
      say('assistant', call(`toolu-old-${at}`, { command: `echo ${at}` }))
      say('user', result(`toolu-old-${at}`, `old output ${at}`))
    }
    say('assistant', { type: 'text', text: 'first words' })
    say('assistant', call('toolu-step', { command: 'make' }))
    say('user', result('toolu-step', 'made'))
    say('assistant', call('toolu-helper', { description: 'helper', prompt: 'look around', run_in_background: true }, 'Agent'))
    write({ type: 'system', subtype: 'task_started', task_id: 'task-helper', tool_use_id: 'toolu-helper', task_type: 'local_agent', is_backgrounded: true })
    say('assistant', { type: 'text', text: 'helper looks' }, { parent_tool_use_id: 'toolu-helper' })
    say('assistant', { type: 'text', text: 'words beside the helper' })
    say('assistant', { type: 'text', text: 'helper found it' }, { parent_tool_use_id: 'toolu-helper' })
    await permission(line.uuid, 'AskUserQuestion', {
      questions: [
        {
          question: 'Which one?',
          header: 'Pick',
          options: [
            { label: 'A', description: 'a' },
            { label: 'B', description: 'b' },
          ],
          multiSelect: false,
        },
      ],
    })
    say('assistant', { type: 'text', text: 'words after the answer' })
    await gated(process.env.FAKE_WARM_LATE_GATE)
    say('assistant', { type: 'text', text: 'last words' })
    write({ type: 'system', subtype: 'task_notification', task_id: 'task-helper', tool_use_id: 'toolu-helper', status: 'completed', summary: 'found' })
  }
  const command = process.env.FAKE_WARM_COMMAND
  const commandId = `toolu-command-${line.uuid}`
  if (command !== undefined)
    write({ type: 'assistant', session_id: session, message: { content: [{ type: 'tool_use', id: commandId, name: 'Bash', input: { command } }] } })
  if (text.includes('ASKS')) {
    const behavior = await permission(line.uuid)
    write({ type: 'assistant', session_id: session, message: { content: [{ type: 'text', text: `permission: ${behavior}` }] } })
  }
  if (text.includes('QUESTIONS'))
    await permission(line.uuid, 'AskUserQuestion', {
      questions: [
        {
          question: 'Which one?',
          header: 'Pick',
          options: [
            { label: 'A', description: 'a' },
            { label: 'B', description: 'b' },
          ],
          multiSelect: false,
        },
      ],
    })
  // Once its lines are out: a pipe keeps what `process.exit` would drop.
  if (text.includes('EXITS') && resumed < 0) return process.stdout.write('', () => process.exit(0))
  await Promise.race([opened(), new Promise(resolve => (turn.move = text.includes('WRITES') ? undefined : resolve))])
  if (text.includes('LATE')) await gated(process.env.FAKE_WARM_LATE_GATE)
  if (turn.aborted) return
  if (command !== undefined) {
    const content = [{ type: 'tool_result', tool_use_id: commandId, content: 'Command running in background with ID: task-moved.', is_error: false }]
    write({ type: 'user', session_id: session, message: { content } })
  }
  if (process.env.FAKE_WARM_LEDGER !== undefined) {
    ledger.inputTokens += 10
    ledger.outputTokens += 5
    ledger.cacheReadInputTokens += 90
    ledger.cacheCreationInputTokens += 4
    ledger.costUSD += 0.0001
    if (totals !== undefined) writeFileSync(totals, JSON.stringify(ledger))
    write({
      type: 'result',
      subtype: refused ? 'error_during_execution' : 'success',
      is_error: refused,
      terminal_reason: 'completed',
      result: refused ? 'Claude AI usage limit reached|1764000000' : 'done',
      session_id: session,
      user_message_uuids: [line.uuid],
      total_cost_usd: ledger.costUSD,
      modelUsage: { 'claude-opus-5-5': { ...ledger } },
    })
  } else
    write({
      type: 'result',
      subtype: 'success',
      is_error: false,
      terminal_reason: 'completed',
      result: 'done',
      session_id: session,
      user_message_uuids: [line.uuid],
      model_usage_since_last_result: { 'claude-opus-5-5': { inputTokens: 10, outputTokens: 5, costUSD: 0.0001 } },
    })
  lifecycle(line.uuid, 'completed')
  running = null
  if (joins !== undefined && inputs !== undefined) appendFileSync(`${inputs}.answered`, `${line.uuid}\n`)
  for (const task of tasks)
    void reportLater(task, {
      asks: text.includes('WAKE-ASK'),
      calls: text.includes('CALLS'),
      compacts: text.includes('WAKE-COMPACTS') ? (text.includes('WAKE-COMPACTS-TWICE') ? 2 : 1) : 0,
    })
  if (subagent) void subagentSaysLater()
  void next()
}

const backgroundTasks = new Set()
const subagentSaysLater = async () => {
  await gated(process.env.FAKE_WARM_SUBAGENT_GATE)
  write({
    type: 'assistant',
    session_id: session,
    parent_tool_use_id: 'toolu-sub',
    message: { content: [{ type: 'text', text: 'subagent says hi between turns' }] },
  })
}
const reportLater = async (task, { asks, calls, compacts }) => {
  const gate = process.env.FAKE_WARM_TASK_GATE
  await gated(task === 'task-1' || gate === undefined ? gate : `${gate}-2`)
  if (!backgroundTasks.has(task)) return
  write({ type: 'assistant', session_id: session, parent_tool_use_id: `toolu-${task}`, message: { content: [{ type: 'text', text: 'background done' }] } })
  write({ type: 'system', subtype: 'task_notification', task_id: task, tool_use_id: `toolu-${task}`, status: 'completed', summary: 'background done' })
  backgroundTasks.delete(task)
  write({ type: 'system', subtype: 'background_tasks_changed', tasks: [...backgroundTasks].map(task_id => ({ task_id })) })
  await gated(process.env.FAKE_WARM_REPORT_GATE)
  write({ type: 'system', subtype: 'init', session_id: session, model: 'claude-opus-5-5' })
  // A message naming WAKE-COMPACTS makes the wake's own turn a summary that ends without failing, as the CLI prints it.
  // WAKE-COMPACTS-TWICE makes it two summaries, one after the other.
  for (let round = 0; round < compacts; round++) {
    write({ type: 'system', subtype: 'status', status: 'compacting', session_id: session })
    write({ type: 'system', subtype: 'status', status: 'compacting', session_id: session })
    write({ type: 'system', subtype: 'status', status: null, compact_result: 'success', session_id: session })
    write({ type: 'system', subtype: 'status', status: 'requesting', session_id: session })
  }
  await gated(process.env.FAKE_WARM_WORK_GATE)
  const holds = asks || calls
  const turn = { aborted: false }
  if (holds) {
    ownAsk = true
    ownTurn = turn
  }
  if (asks) {
    const behavior = await permission(task)
    write({ type: 'assistant', session_id: session, message: { content: [{ type: 'text', text: `wake permission: ${behavior}` }] } })
  }
  if (calls) {
    const input = { command: 'slow' }
    write({ type: 'assistant', session_id: session, message: { content: [{ type: 'tool_use', id: 'toolu-own', name: 'Bash', input }] } })
    await gated(process.env.FAKE_WARM_CALL_GATE)
    if (turn.aborted) return
    const content = [{ type: 'tool_result', tool_use_id: 'toolu-own', content: 'done', is_error: false }]
    write({ type: 'user', session_id: session, message: { content } })
  }
  const noted = task === 'task-1' ? 'noted the background result' : 'noted the second background result'
  // As claude does, each printed line has an id of its own.
  write({ type: 'assistant', uuid: `report-${process.pid}-${task}`, session_id: session, message: { ...sized, content: [{ type: 'text', text: noted }] } })
  write({
    type: 'result',
    subtype: 'success',
    is_error: false,
    terminal_reason: 'completed',
    result: 'done',
    session_id: session,
    ...(process.env.FAKE_WARM_REPORT_USAGE === undefined
      ? {}
      : { model_usage_since_last_result: { 'claude-opus-5-5': { inputTokens: 10, outputTokens: 5, costUSD: 0.0001 } } }),
  })
  if (!holds) return leaveIfDone()
  ownAsk = false
  ownTurn = null
  void next()
}

const interrupt = request => {
  write({
    type: 'control_response',
    response: { subtype: 'success', request_id: request.request_id, response: { still_queued: queue.map(line => line.uuid) } },
  })
  if (running === null && ownTurn !== null) {
    ownTurn.aborted = true
    ownTurn = null
    ownAsk = false
    write({ type: 'result', subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_tools', session_id: session })
    setImmediate(() => void next())
  }
  if (running === null) return
  running.aborted = true
  asked.delete(`ask-${running.uuid}`)
  const tool = running.tool
  if (tool !== undefined) {
    const text =
      "The user doesn't want to proceed with this tool use. The tool use was rejected. Correction to the text above: this call was stopped while running, not refused before it ran."
    write({ type: 'user', session_id: session, message: { content: [{ type: 'tool_result', tool_use_id: 'toolu-long', content: text, is_error: true }] } })
    write({ type: 'user', session_id: session, message: { content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] } })
    signalGroup(tool, 'SIGTERM')
    // oxlint-disable-next-line notrecode/no-wall-clock-in-tests -- as recorded, claude reports the stop first and ends a command that ignored its signal a moment later
    if (process.env.FAKE_WARM_STUBBORN !== undefined) setTimeout(() => signalGroup(tool, 'SIGKILL'), 1500)
  }
  write({
    type: 'result',
    subtype: 'error_during_execution',
    is_error: true,
    terminal_reason: 'aborted_tools',
    session_id: session,
    user_message_uuids: [running.uuid],
  })
  lifecycle(running.uuid, 'cancelled')
  running = null
  // The recorded CLI needs tens of milliseconds to stop its command and reads its stdin meanwhile: a line written right
  // behind the interrupt is in the queue before the next message is picked.
  setImmediate(() => void next())
}

// Gives a message it did not start back (interrupt-with-second-first.ndjson); its name stays read, so the same uuid sent
// again is dropped. FAKE_WARM_WITHDRAW_GATE holds the answer, as a CLI too busy to read its stdin does.
const withdraw = async request => {
  await gated(process.env.FAKE_WARM_WITHDRAW_GATE)
  const uuid = request.request.message_uuid
  const at = queue.findIndex(line => line.uuid === uuid)
  if (at >= 0) {
    queue.splice(at, 1)
    lifecycle(uuid, 'cancelled')
  }
  write({
    type: 'control_response',
    response: { subtype: 'success', request_id: request.request_id, response: { cancelled: at >= 0, message_uuid: uuid } },
  })
}

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => {
  buffer += chunk
  let at
  while ((at = buffer.indexOf('\n')) >= 0) {
    const line = JSON.parse(buffer.slice(0, at))
    buffer = buffer.slice(at + 1)
    if (line.type === 'control_response' && inputs !== undefined) appendFileSync(`${inputs}.replies`, `${JSON.stringify(line.response)}\n`)
    if (line.type === 'control_request' && line.request?.subtype === 'interrupt') {
      if (interrupts !== undefined) appendFileSync(interrupts, `${line.request_id}\n`)
      if (process.env.FAKE_WARM_DEAF === undefined) interrupt(line)
      continue
    }
    if (line.type === 'control_request' && line.request?.subtype === 'cancel_async_message') {
      void withdraw(line)
      continue
    }
    if (line.type === 'control_request' && line.request?.subtype === 'stop_task') {
      stopTask(line)
      continue
    }
    if (line.type === 'control_request' && line.request?.subtype === 'background_tasks') {
      const known = backgrounds !== undefined
      if (known) appendFileSync(backgrounds, `${line.request_id}\n`)
      const move = known ? running?.move : undefined
      // The recorded order (claude 2.1.354): the command says it moved, then the request is answered.
      if (move !== undefined) write({ type: 'system', subtype: 'task_updated', task_id: 'task-moved', patch: { is_backgrounded: true } })
      const response = known ? { subtype: 'success', response: {} } : { subtype: 'error', error: 'Unsupported control request subtype: background_tasks' }
      write({ type: 'control_response', response: { ...response, request_id: line.request_id } })
      move?.()
      continue
    }
    if (line.type === 'control_response') {
      const id = line.response?.request_id
      asked.get(id)?.(line.response?.response?.behavior ?? 'none')
      asked.delete(id)
      continue
    }
    if (line.type !== 'user') continue
    if (held.has(line.uuid)) {
      write({ type: 'user', uuid: line.uuid, session_id: session, message: line.message })
      lifecycle(line.uuid, 'completed')
      continue
    }
    if (inputs !== undefined) appendFileSync(inputs, `${line.uuid}\n`)
    const images = process.env.FAKE_WARM_IMAGES
    if (images !== undefined) {
      const data = line.message.content.filter(block => block.type === 'image').map(block => block.source.data)
      appendFileSync(images, `${[line.uuid, ...data].join(' ')}\n`)
    }
    if (read.has(line.uuid)) continue
    read.add(line.uuid)
    if (joins !== undefined && running !== null) {
      for (const state of joins === 'completed' ? ['queued', 'started', 'completed'] : ['queued', 'started']) lifecycle(line.uuid, state)
      continue
    }
    if (line.priority === 'now') queue.unshift(line)
    else queue.push(line)
    lifecycle(line.uuid, 'queued')
    void next()
  }
})
process.stdin.on('end', () => {
  stdinEnded = true
  const exitGate = process.env.FAKE_WARM_EXIT_GATE
  if (exitGate !== undefined) writeFileSync(`${exitGate}.closing`, '')
  leaveIfDone()
})
