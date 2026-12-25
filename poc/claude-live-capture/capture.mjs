/* oxlint-disable no-restricted-imports, no-restricted-properties -- capture tool: a loopback HTTP model and the real CLI as a child, outside any Effect runtime */
// Claude Code live stream-json capture harness (S0 spike, plans/work/claude-runtime.md).
// Runs the real `claude` binary against a loopback Anthropic Messages API whose answers are scripted and gated on
// events, and records every stdin/stdout/stderr line and model request as NDJSON. Not product code: it lives outside the
// repository because it needs node:http and node:child_process; the captures it writes are the committed fixtures.
//
// usage: node capture.mjs <scenario> <outDir> [--real]   (--real: no loopback, the profile in CLAUDE_CONFIG_DIR pays)
import http from 'node:http'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

const [scenario, outArg = '.', sanitizedArg] = process.argv.slice(2)
const outDir = path.resolve(outArg)
// ---------- sanitize: `node capture.mjs --sanitize <raw.ndjson> <fixture.ndjson> <meta json>` ----------
// Paths become `~`/`<tmp>`, thinking signatures and account-specific lists are dropped, and model requests keep only the
// text a person typed or a tool returned (no system reminders, no environment block). Ids and timings stay as captured.
const sanitizeLine = (record, meta) => {
  const text = JSON.stringify(record)
    .replace(/(?:\/private)?(?:\/var\/folders\/[^"\\]*?\/T\/|\/tmp\/)claude-\d+\/[^"\\\s]*/g, '<tmp>')
    .replace(/\/tmp\/cc-socks\/\d+\.sock/g, '<tmp>/cc.sock')
    .replace(/\/(?:home|Users)\/[a-z][\w-]*\/scratch\/claude-spike-d3\/out\/[\w-]+/g, '<work>')
    .replace(/\/(?:home|Users)\/[a-z][\w-]*\/\.dsh\/plugins\/ai-accounts\/homes\/[\w-]+/g, '<profile>')
    .replace(/\/nix\/store\/[\w.-]+\/bin\/claude|\/(?:home|Users)\/[a-z][\w-]*\/\.local\/share\/claude\/versions\/[\d.]+/g, `claude@${meta.claude}`)
    .replace(/\/(?:home|Users)\/[a-z][\w-]*/g, '~')
  const next = JSON.parse(text)
  const data = next.data
  if (next.dir === 'note' && data?.scenario) return { ...next, data: { ...meta, scenario: data.scenario } }
  if (next.dir === 'note' && data?.agentSchema) return null
  if (next.dir === 'stdout' && data?.type === 'system' && data.subtype === 'init')
    for (const key of ['slash_commands', 'terminal_slash_commands', 'agents', 'skills', 'plugins', 'mcp_servers', 'memory_paths'])
      if (key in data) data[key] = Array.isArray(data[key]) ? [`<${data[key].length} redacted>`] : '<redacted>'
  const withoutMcp = tools => [
    ...tools.filter(name => !name.startsWith('mcp__')),
    ...(tools.some(name => name.startsWith('mcp__')) ? [`<${tools.filter(name => name.startsWith('mcp__')).length} account MCP tools redacted>`] : []),
  ]
  if (Array.isArray(data?.tools)) data.tools = withoutMcp(data.tools)
  if (next.dir === 'stdout' && data?.type === 'system' && data.subtype === 'commands_changed') data.commands = [`<${data.commands?.length ?? 0} redacted>`]
  if (next.dir === 'stdout' && data?.type === 'rate_limit_event')
    next.data = { type: data.type, rate_limit_info: { status: data.rate_limit_info?.status }, session_id: data.session_id, uuid: data.uuid }
  if (next.dir === 'stdout' && data?.type === 'assistant')
    for (const block of data.message?.content ?? [])
      if (block.type === 'thinking') {
        block.thinking = ''
        block.signature = '<redacted>'
      }
  if (next.dir === 'model-request')
    data.messages = data.messages.map(message => ({
      role: message.role,
      text: message.text
        .replace(/<system-reminder>[\s\S]*?(<\/system-reminder>|$)/g, '')
        .trim()
        .slice(0, 400),
    }))
  return next
}
if (scenario === '--sanitize') {
  const meta = JSON.parse(process.argv[5] ?? '{}')
  const lines = fs
    .readFileSync(outArg, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map(line => sanitizeLine(JSON.parse(line), meta))
    .filter(Boolean)
  fs.writeFileSync(path.resolve(sanitizedArg), `${lines.map(line => JSON.stringify(line)).join('\n')}\n`)
  process.exit(0)
}
const real = process.argv.includes('--real')
const claudeBin = process.env.CLAUDE_BIN ?? 'claude'
const work = fs.mkdtempSync(path.join(outDir, `${scenario}-`))
const cwd = path.join(work, 'cwd')
fs.mkdirSync(cwd)
fs.writeFileSync(path.join(cwd, 'hello.txt'), 'hello from the fixture\n')
const out = fs.createWriteStream(path.join(outDir, `${scenario}.ndjson`))
const t0 = Date.now()
const record = (dir, data) => out.write(`${JSON.stringify({ t: Date.now() - t0, dir, data })}\n`)
const events = []
const waiters = []
const emit = event => {
  events.push(event)
  for (const waiter of waiters.slice())
    if (waiter.pred(event)) {
      waiters.splice(waiters.indexOf(waiter), 1)
      waiter.resolve(event)
    }
}
const waitFor = (pred, ms = 30_000, label = 'event') =>
  new Promise((resolve, reject) => {
    const found = events.find(pred)
    if (found) return resolve(found)
    const waiter = { pred, resolve }
    waiters.push(waiter)
    setTimeout(() => {
      if (!waiters.includes(waiter)) return
      waiters.splice(waiters.indexOf(waiter), 1)
      record('note', { timeout: label, ms })
      reject(new Error(`timeout waiting for ${label}`))
    }, ms)
  })
const soft = promise => promise.catch(error => ({ error: error.message }))

// ---------- loopback model ----------
const gates = new Map()
const gate = name => {
  let release
  const promise = new Promise(resolve => {
    release = resolve
  })
  gates.set(name, { promise, release })
}
const release = name => {
  record('note', { release: name })
  gates.get(name)?.release()
}
let requestCount = 0
const textOf = content =>
  Array.isArray(content)
    ? content
        .map(block =>
          block.type === 'text'
            ? block.text
            : block.type === 'tool_result'
              ? `[tool_result ${JSON.stringify(block.content).slice(0, 200)}]`
              : `[${block.type}]`,
        )
        .join('\n')
    : String(content ?? '')
const lastUser = body => [...(body.messages ?? [])].reverse().find(message => message.role === 'user')
const hasToolResult = message => Array.isArray(message?.content) && message.content.some(block => block.type === 'tool_result')
let toolId = 0
const tool = (name, input) => ({ type: 'tool_use', id: `toolu_loop_${++toolId}`, name, input })
const text = value => ({ type: 'text', text: value })

/** Answers a scenario lined up itself: the next requests that carry the Bash tool take them in order. */
const linedUp = []
/** What the scripted model answers, and the gate it waits on first. */
const script = body => {
  if (linedUp.length > 0 && (body.tools ?? []).some(each => each.name === 'Bash')) return { blocks: linedUp.shift() }
  const user = lastUser(body)
  const said = textOf(user?.content)
  const all = (body.messages ?? []).map(message => textOf(message.content)).join('\n')
  const isSub = /SUBAGENT-TASK/.test(textOf(body.messages?.[0]?.content))
  if (isSub) return { gate: 'sub', blocks: [text('subagent finished its task')] }
  // nested-agent: the main turn starts `outer`, whose subagent starts `inner`, whose subagent runs `echo inner`.
  const first = textOf(body.messages?.[0]?.content)
  if (/INNER-TASK/.test(first))
    return hasToolResult(user) ? { blocks: [text('inner')] } : { blocks: [tool('Bash', { command: 'echo inner', description: 'say inner' })] }
  if (/OUTER-TASK/.test(first))
    return hasToolResult(user)
      ? { blocks: [text('outer heard: inner')] }
      : { blocks: [tool('Agent', { description: 'inner', prompt: 'INNER-TASK: run `echo inner`', subagent_type: 'general-purpose' })] }
  if (/NESTED-AGENT/.test(first) && !body.messages.some(message => message.role === 'assistant'))
    return { blocks: [tool('Agent', { description: 'outer', prompt: 'OUTER-TASK: start one agent', subagent_type: 'general-purpose' })] }
  if (hasToolResult(user)) {
    const steers = [...said.matchAll(/STEER-[A-Z]+/g)].map(match => match[0])
    return { gate: 'after-tool', blocks: [text(`tool done${steers.length ? `; I also read ${steers.join(', ')}` : ''}`)] }
  }
  if (/TOOL-READ/.test(said)) return { blocks: [text('reading'), tool('Read', { file_path: path.join(cwd, 'hello.txt') })] }
  if (/TOOL-GATED/.test(said))
    return {
      blocks: [
        tool('Bash', {
          command: `touch ${path.join(work, 'tool-started')}; while [ ! -f ${path.join(work, 'tool-release')} ]; do sleep 0.1; done; echo released`,
          description: 'gated',
        }),
      ],
    }
  if (/TOOL-SLEEP/.test(said))
    return { blocks: [tool('Bash', { command: `touch ${path.join(work, 'tool-started')}; sleep 30; echo slept`, description: 'sleep' })] }
  if (/TOOL-WRITE/.test(said)) return { blocks: [tool('Write', { file_path: path.join(cwd, 'out.txt'), content: 'x\n' })] }
  if (/BG-AGENT/.test(said) && !/launched/.test(all.slice(-400)))
    return {
      blocks: [
        tool('Agent', {
          description: 'background fixture task',
          prompt: 'SUBAGENT-TASK: reply done',
          subagent_type: 'general-purpose',
          run_in_background: true,
        }),
      ],
    }
  const steers = [...said.matchAll(/STEER-[A-Z]+/g)].map(match => match[0])
  return {
    gate: steers.length ? 'steer-answer' : undefined,
    blocks: [
      text(
        `echo: ${said
          .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
          .trim()
          .slice(0, 120)}`,
      ),
    ],
  }
}

const sse = (res, event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`)
const server = http.createServer((req, res) => {
  let raw = ''
  req.on('data', chunk => (raw += chunk))
  req.on('end', async () => {
    const index = ++requestCount
    let body = {}
    try {
      body = JSON.parse(raw || '{}')
    } catch {}
    const summary = {
      index,
      method: req.method,
      url: req.url,
      model: body.model,
      stream: body.stream,
      tools: (body.tools ?? []).map(each => each.name),
      messages: (body.messages ?? []).map(message => ({ role: message.role, text: textOf(message.content).slice(0, 600) })),
      system: textOf(body.system).slice(0, 120),
    }
    record('model-request', summary)
    if (scenario === 'probe-tools' && index === 1) record('note', { agentSchema: (body.tools ?? []).find(each => each.name === 'Agent')?.input_schema })
    if (!req.url.startsWith('/v1/messages') || req.url.includes('count_tokens')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify(req.url.includes('count_tokens') ? { input_tokens: 10 } : {}))
    }
    const plan = script(body)
    emit({ kind: 'request', index, summary, plan })
    if (plan.gate && gates.has(plan.gate)) {
      record('note', { held: plan.gate, request: index })
      await gates.get(plan.gate).promise
    }
    const stopReason = plan.blocks.some(block => block.type === 'tool_use') ? 'tool_use' : 'end_turn'
    const id = `msg_loop_${index}`
    const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
    if (!body.stream) {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(
        JSON.stringify({
          id,
          type: 'message',
          role: 'assistant',
          model: body.model,
          content: plan.blocks,
          stop_reason: stopReason,
          stop_sequence: null,
          usage,
        }),
      )
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    sse(res, 'message_start', {
      message: {
        id,
        type: 'message',
        role: 'assistant',
        model: body.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { ...usage, output_tokens: 1 },
      },
    })
    plan.blocks.forEach((block, at) => {
      if (block.type === 'text') {
        sse(res, 'content_block_start', { index: at, content_block: { type: 'text', text: '' } })
        sse(res, 'content_block_delta', { index: at, delta: { type: 'text_delta', text: block.text } })
      } else {
        sse(res, 'content_block_start', { index: at, content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} } })
        sse(res, 'content_block_delta', { index: at, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } })
      }
      sse(res, 'content_block_stop', { index: at })
    })
    sse(res, 'message_delta', { delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 5 } })
    sse(res, 'message_stop', {})
    res.end()
  })
})

// ---------- the CLI ----------
let child
let stdoutBuffer = ''
const start = async (extra = []) => {
  const args = [
    '-p',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--replay-user-messages',
    '--setting-sources',
    '',
    ...extra,
  ]
  const configDir = real ? process.env.CLAUDE_CONFIG_DIR : path.join(work, 'config')
  if (!real) fs.mkdirSync(configDir, { recursive: true })
  const env = {
    ...process.env,
    CLAUDE_CONFIG_DIR: configDir,
    DISABLE_AUTOUPDATER: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_TELEMETRY: '1',
    CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
  }
  if (!real) {
    env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${server.address().port}`
    env.ANTHROPIC_API_KEY = 'sk-ant-loopback-not-a-key'
    delete env.ANTHROPIC_AUTH_TOKEN
    delete env.CLAUDE_CODE_OAUTH_TOKEN
  }
  record('spawn', { args, real })
  child = spawn(claudeBin, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })
  // oxlint-disable-next-line antislop/no-passthrough-variable -- a snapshot: `child` is replaced when a scenario resumes
  const me = child
  record('note', { pid: me.pid })
  me.stdout.on('data', chunk => {
    stdoutBuffer += chunk
    let at
    while ((at = stdoutBuffer.indexOf('\n')) >= 0) {
      const line = stdoutBuffer.slice(0, at)
      stdoutBuffer = stdoutBuffer.slice(at + 1)
      if (line.trim() === '') continue
      let parsed = null
      try {
        parsed = JSON.parse(line)
      } catch {}
      record('stdout', parsed ?? { raw: line })
      if (parsed) emit({ kind: 'stdout', line: parsed, pid: me.pid })
    }
  })
  me.stderr.on('data', chunk => record('stderr', String(chunk).slice(0, 2000)))
  me.on('exit', (code, signal) => {
    record('exit', { pid: me.pid, code, signal })
    emit({ kind: 'exit', pid: me.pid, code, signal })
  })
  return me
}
const write = message => {
  record('stdin', message)
  child.stdin.write(`${JSON.stringify(message)}\n`)
}
const send = (value, options = {}) => {
  const uuid = options.uuid ?? crypto.randomUUID()
  const message = { type: 'user', message: { role: 'user', content: [{ type: 'text', text: value }] }, parent_tool_use_id: null, session_id: '', uuid }
  if (options.priority) message.priority = options.priority
  write(message)
  return uuid
}
/** The second name a message gets when it is taken now: its own id with version 8 (runtime: `SessionLines.takenNow`). */
const takenNow = uuid => `${uuid.slice(0, 14)}8${uuid.slice(15)}`
const interrupt = () => {
  const requestId = `req_${crypto.randomUUID().slice(0, 8)}`
  write({ type: 'control_request', request_id: requestId, request: { subtype: 'interrupt' } })
  return requestId
}
const isResult = event => event.kind === 'stdout' && event.line.type === 'result'
const resultAfter = count => event => isResult(event) && events.filter(isResult).indexOf(event) >= count
const exited = pid => event => event.kind === 'exit' && event.pid === pid
const waitFile = (file, ms) =>
  new Promise((resolve, reject) => {
    const until = Date.now() + ms
    const tick = () => (fs.existsSync(file) ? resolve() : Date.now() > until ? reject(new Error(`no ${file}`)) : setTimeout(tick, 100))
    tick()
  })

// ---------- the commands a turn starts, watched as processes ----------
const watched = new Map()
/** A command that writes its shell's pid to `<role>.pid`, then runs `body`. */
const command = (role, body, options = {}) => tool('Bash', { command: `echo $$ > ${path.join(work, `${role}.pid`)}; ${body}`, description: role, ...options })
const commandStarted = async role => {
  const file = path.join(work, `${role}.pid`)
  await waitFile(file, 60_000)
  await waitUntil(() => fs.readFileSync(file, 'utf8').trim() !== '', 5_000)
  watched.set(role, Number(fs.readFileSync(file, 'utf8').trim()))
}
const waitUntil = async (test, ms) => {
  const until = Date.now() + ms
  while (!test() && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 20))
  return test()
}
/** Every watched command with its parent and process group; a command that ended has no row. */
const processes = when => {
  const rows = execFileSync('ps', ['-axo', 'pid=,ppid=,pgid=,stat='], { encoding: 'utf8' })
    .split('\n')
    .map(line => line.trim().split(/\s+/))
  const alive = [...watched].flatMap(([role, pid]) =>
    rows.filter(row => Number(row[0]) === pid && !row[3].startsWith('Z')).map(row => ({ role, pid, ppid: Number(row[1]), pgid: Number(row[2]) })),
  )
  record('note', { processes: when, alive })
  return new Set(alive.map(each => each.role))
}
const gone = pid => {
  try {
    process.kill(pid, 0)
    return false
  } catch {
    return true
  }
}
/** Notes when each watched command ended, looking for `ms`. */
const noteEnds = ms =>
  Promise.all(
    [...watched].map(async ([role, pid]) => {
      const ended = await waitUntil(() => gone(pid), ms)
      record('note', ended ? { ended: role } : { stillRunning: role, afterMs: ms })
    }),
  )
/**
 * One background command from an earlier turn, one from this turn, and a step running `step` in the foreground; then an
 * interrupt, a look at who lives, a follow-up message, and a SIGTERM to the CLI (what ending the process ends).
 */
const interruptBesideBackground = step => async () => {
  const forever = 'while :; do sleep 0.2; done'
  const me = await start(['--permission-mode', 'bypassPermissions'])
  watched.set('cli', me.pid)
  linedUp.push([command('background-earlier', forever, { run_in_background: true })], [text('started')])
  send('start a background command')
  await waitFor(resultAfter(0), 60_000, 'first result')
  await commandStarted('background-earlier')
  linedUp.push([command('background-this-turn', forever, { run_in_background: true })], [command('step', step)])
  send('start another, then run the slow command')
  await commandStarted('background-this-turn')
  await commandStarted('step')
  // The step's shell has set its trap and started its loop by now.
  await new Promise(resolve => setTimeout(resolve, 1_000))
  processes('before the interrupt')
  const requestId = interrupt()
  const ends = noteEnds(12_000)
  await soft(
    waitFor(
      event => event.kind === 'stdout' && event.line.type === 'control_response' && JSON.stringify(event.line).includes(requestId),
      10_000,
      'interrupt ack',
    ),
  )
  await soft(waitFor(resultAfter(1), 20_000, 'interrupted result'))
  processes('at the interrupted result')
  await ends
  processes('12 s after the interrupt')
  send('after the interrupt')
  await soft(waitFor(resultAfter(2), 60_000, 'follow-up result'))
  processes('after the follow-up')
  record('note', { signal: 'SIGTERM', to: 'cli' })
  me.kill('SIGTERM')
  await soft(waitFor(exited(me.pid), 15_000, 'exit'))
  await noteEnds(3_000)
  processes('after the CLI ended')
  // Whatever outlived the CLI is this capture's own: end it by the pid it wrote.
  for (const [role, pid] of watched)
    if (role !== 'cli' && !gone(pid)) {
      process.kill(pid, 'SIGKILL')
      record('note', { cleanedUp: role })
    }
}

/** Asks the CLI to stop one task, by the id it gave it; the answer, or `{ error }` when none came. */
const stopTask = async taskId => {
  const requestId = `req_${crypto.randomUUID().slice(0, 8)}`
  write({ type: 'control_request', request_id: requestId, request: { subtype: 'stop_task', task_id: taskId } })
  return soft(
    waitFor(event => event.kind === 'stdout' && event.line.type === 'control_response' && event.line.response?.request_id === requestId, 10_000, 'stop ack'),
  )
}
const taskNamed = role =>
  events.find(event => event.kind === 'stdout' && event.line.subtype === 'task_started' && event.line.description === role)?.line.task_id
/** Stops one background command beside a running step, another with no turn running, then one that is gone and one that never was. */
const stopOneTask = async () => {
  const forever = 'while :; do sleep 0.2; done'
  const me = await start(['--permission-mode', 'bypassPermissions'])
  watched.set('cli', me.pid)
  linedUp.push(
    [command('stopped-in-turn', forever, { run_in_background: true })],
    [command('stopped-idle', forever, { run_in_background: true })],
    [command('kept', forever, { run_in_background: true })],
    [command('step', 'sleep 6; echo slept')],
    [text('done')],
  )
  send('start three background commands, then run a step')
  for (const role of ['stopped-in-turn', 'stopped-idle', 'kept', 'step']) await commandStarted(role)
  processes('before the first stop')
  await stopTask(taskNamed('stopped-in-turn'))
  await waitUntil(() => gone(watched.get('stopped-in-turn')), 5_000)
  processes('after the first stop')
  await soft(waitFor(resultAfter(0), 60_000, 'result'))
  // Whether the CLI starts a turn of its own for the stopped command shows within this.
  await new Promise(resolve => setTimeout(resolve, 3_000))
  record('note', { idle: true })
  await stopTask(taskNamed('stopped-idle'))
  await waitUntil(() => gone(watched.get('stopped-idle')), 5_000)
  await new Promise(resolve => setTimeout(resolve, 5_000))
  processes('5 s after the second stop')
  await stopTask(taskNamed('stopped-idle'))
  await stopTask('no-such-task')
  send('after the stops')
  await soft(waitFor(resultAfter(events.filter(isResult).length), 60_000, 'follow-up result'))
  processes('after the follow-up')
  me.kill('SIGTERM')
  await soft(waitFor(exited(me.pid), 15_000, 'exit'))
  await noteEnds(3_000)
  for (const [role, pid] of watched)
    if (role !== 'cli' && !gone(pid)) {
      process.kill(pid, 'SIGKILL')
      record('note', { cleanedUp: role })
    }
}

const scenarios = {
  // Does stopping one background command end only that one, with and without a turn running?
  'stop-one-task': stopOneTask,
  // Does an interrupt end the background commands with the step?
  'interrupt-beside-background-commands': interruptBesideBackground('echo first line; sleep 45; echo slept'),
  // The same while the step's command ignores the signals a program can ignore.
  'interrupt-step-ignores-signals': interruptBesideBackground(
    "echo first line; trap '' INT TERM HUP; i=0; while [ $i -lt 200 ]; do sleep 0.2; i=$((i+1)); done; echo slept",
  ),
  'probe-tools': async () => {
    const me = await start(['--permission-mode', 'bypassPermissions'])
    send('hello')
    await waitFor(resultAfter(0), 60_000, 'result')
    me.stdin.end()
    await soft(waitFor(exited(me.pid), 15_000, 'exit'))
  },
  'two-turns': async () => {
    const me = await start(['--permission-mode', 'bypassPermissions'])
    send('first message')
    await waitFor(resultAfter(0), 60_000, 'result A')
    send('second message')
    await waitFor(resultAfter(1), 60_000, 'result B')
    me.stdin.end()
    await soft(waitFor(exited(me.pid), 15_000, 'exit'))
  },
  // Steers with each priority sent while the turn is held between a tool's result and the model's next answer.
  ...Object.fromEntries(
    ['next', 'later', 'now'].map(priority => [
      `priority-${priority}-during-final-request`,
      async () => {
        gate('after-tool')
        const me = await start(['--permission-mode', 'bypassPermissions'])
        send('TOOL-READ please read the file')
        await waitFor(event => event.kind === 'request' && event.plan.gate === 'after-tool', 60_000, 'request holding the tool result')
        const steer = send(`STEER-${priority.toUpperCase()} also mention this`, { priority })
        await soft(
          waitFor(
            event => event.kind === 'stdout' && JSON.stringify(event.line).includes(steer) && event.line.type !== 'user',
            5_000,
            'lifecycle for the steer',
          ),
        )
        release('after-tool')
        await soft(waitFor(event => isResult(event) && JSON.stringify(event.line).includes(steer), 60_000, 'a result listing the steer'))
        await soft(waitFor(resultAfter(1), 10_000, 'second result'))
        me.stdin.end()
        await soft(waitFor(exited(me.pid), 15_000, 'exit'))
      },
    ]),
  ),
  // Steers with each priority sent while a tool runs, so the next tool barrier is still ahead of the turn.
  ...Object.fromEntries(
    ['next', 'later', 'now'].map(priority => [
      `priority-${priority}-during-running-tool`,
      async () => {
        const me = await start(['--permission-mode', 'bypassPermissions'])
        send('TOOL-GATED run the gated command')
        await waitFile(path.join(work, 'tool-started'), 60_000)
        record('note', { toolStarted: true })
        const steer = send(`STEER-${priority.toUpperCase()} also mention this`, { priority })
        await soft(
          waitFor(
            event => event.kind === 'stdout' && event.line.type === 'command_lifecycle' && event.line.command_uuid === steer,
            5_000,
            'lifecycle for the steer',
          ),
        )
        fs.writeFileSync(path.join(work, 'tool-release'), '')
        record('note', { release: 'tool' })
        await soft(waitFor(event => isResult(event) && (event.line.user_message_uuids ?? []).includes(steer), 60_000, 'a result listing the steer'))
        await soft(
          waitFor(
            event =>
              event.kind === 'stdout' &&
              event.line.type === 'command_lifecycle' &&
              event.line.command_uuid === steer &&
              ['completed', 'cancelled'].includes(event.line.state),
            10_000,
            'steer settled',
          ),
        )
        me.stdin.end()
        await soft(waitFor(exited(me.pid), 15_000, 'exit'))
      },
    ]),
  ),
  // `now` while a 30 s tool runs and is never released: does it cancel the tool or wait for it?
  'priority-now-during-sleep': async () => {
    const me = await start(['--permission-mode', 'bypassPermissions'])
    send('TOOL-SLEEP run the slow command')
    await waitFile(path.join(work, 'tool-started'), 60_000)
    record('note', { toolStarted: true })
    const steer = send('STEER-NOW stop and read this', { priority: 'now' })
    await soft(waitFor(event => isResult(event) && (event.line.user_message_uuids ?? []).includes(steer), 60_000, 'a result listing the steer'))
    me.stdin.end()
    await soft(waitFor(exited(me.pid), 15_000, 'exit'))
  },
  // Two messages wait on a running tool and a person takes the second one: what a bare interrupt starts, and what it starts
  // once the second is withdrawn (`cancel_async_message`) and written again as `now`, under its own uuid or a new one.
  ...Object.fromEntries(
    [
      ['interrupt-with-two-next', 'next', 'none'],
      ['interrupt-with-second-same-uuid', 'next', 'same'],
      ['interrupt-with-second-first', 'next', 'new'],
      ['interrupt-after-second-now', 'next', 'now-before-interrupt'],
    ].map(([name, priority, again]) => [
      name,
      async () => {
        const me = await start(['--permission-mode', 'bypassPermissions'])
        send('TOOL-SLEEP run the slow command')
        await waitFile(path.join(work, 'tool-started'), 60_000)
        const older = send('OLDER the one that waited longer', priority === undefined ? {} : { priority })
        let pressed = send('PRESSED the one a person takes', { priority: 'next' })
        await soft(
          waitFor(
            event => event.kind === 'stdout' && event.line.type === 'command_lifecycle' && event.line.command_uuid === pressed,
            5_000,
            'queued lifecycle',
          ),
        )
        if (again !== 'none') {
          const requestId = `req_${crypto.randomUUID().slice(0, 8)}`
          write({ type: 'control_request', request_id: requestId, request: { subtype: 'cancel_async_message', message_uuid: pressed } })
          await soft(
            waitFor(
              event => event.kind === 'stdout' && event.line.type === 'control_response' && JSON.stringify(event.line).includes(requestId),
              5_000,
              'withdraw ack',
            ),
          )
        }
        // The interrupt goes first: with a `now` message already waiting, it lets the running tool end by itself.
        if (again !== 'now-before-interrupt') interrupt()
        if (again !== 'none')
          pressed = send('PRESSED the one a person takes', {
            priority: 'now',
            ...(again === 'same' ? { uuid: pressed } : again === 'new' ? { uuid: takenNow(pressed) } : {}),
          })
        if (again === 'now-before-interrupt') interrupt()
        for (const uuid of [pressed, older])
          await soft(waitFor(event => isResult(event) && (event.line.user_message_uuids ?? []).includes(uuid), 8_000, `${uuid} answered`))
        me.stdin.end()
        await soft(waitFor(exited(me.pid), 15_000, 'exit'))
      },
    ]),
  ),
  // An interrupt while a `later` message waits: what `still_queued` reports and whether the queued one still runs.
  'interrupt-with-queued-later': async () => {
    const me = await start(['--permission-mode', 'bypassPermissions'])
    send('TOOL-SLEEP run the slow command')
    await waitFile(path.join(work, 'tool-started'), 60_000)
    const queued = send('QUEUED-LATER run after', { priority: 'later' })
    await soft(
      waitFor(event => event.kind === 'stdout' && event.line.type === 'command_lifecycle' && event.line.command_uuid === queued, 5_000, 'queued lifecycle'),
    )
    const requestId = interrupt()
    await soft(
      waitFor(
        event => event.kind === 'stdout' && event.line.type === 'control_response' && JSON.stringify(event.line).includes(requestId),
        10_000,
        'interrupt ack',
      ),
    )
    await soft(waitFor(event => isResult(event) && (event.line.user_message_uuids ?? []).includes(queued), 30_000, 'the queued message answered'))
    me.stdin.end()
    await soft(waitFor(exited(me.pid), 15_000, 'exit'))
  },
  'interrupt-held-permission': async () => {
    const me = await start(['--permission-mode', 'default', '--permission-prompt-tool', 'stdio'])
    send('TOOL-WRITE write the file')
    await waitFor(event => event.kind === 'stdout' && event.line.type === 'control_request', 60_000, 'permission ask')
    const requestId = interrupt()
    await soft(
      waitFor(
        event => event.kind === 'stdout' && event.line.type === 'control_response' && JSON.stringify(event.line).includes(requestId),
        10_000,
        'interrupt ack',
      ),
    )
    await soft(waitFor(resultAfter(0), 20_000, 'interrupted result'))
    send('after the interrupt')
    await soft(waitFor(resultAfter(1), 60_000, 'follow-up result'))
    me.stdin.end()
    await soft(waitFor(exited(me.pid), 15_000, 'exit'))
  },
  'interrupt-running-tool': async () => {
    const me = await start(['--permission-mode', 'bypassPermissions'])
    send('TOOL-SLEEP run the slow command')
    await waitFile(path.join(work, 'tool-started'), 60_000)
    record('note', { toolStarted: true })
    const requestId = interrupt()
    await soft(
      waitFor(
        event => event.kind === 'stdout' && event.line.type === 'control_response' && JSON.stringify(event.line).includes(requestId),
        10_000,
        'interrupt ack',
      ),
    )
    await soft(waitFor(resultAfter(0), 20_000, 'interrupted result'))
    send('after the interrupt')
    await soft(waitFor(resultAfter(1), 60_000, 'follow-up result'))
    me.stdin.end()
    await soft(waitFor(exited(me.pid), 15_000, 'exit'))
  },
  // The same with the follow-up written right behind the interrupt as `now`, the way the server's `now` steer writes both.
  'interrupt-running-tool-now': async () => {
    const me = await start(['--permission-mode', 'bypassPermissions'])
    send('TOOL-SLEEP run the slow command')
    await waitFile(path.join(work, 'tool-started'), 60_000)
    record('note', { toolStarted: true })
    interrupt()
    send('after the interrupt', { priority: 'now' })
    await soft(waitFor(resultAfter(1), 60_000, 'follow-up result'))
    me.stdin.end()
    await soft(waitFor(exited(me.pid), 15_000, 'exit'))
  },
  'resume-same-uuid': async () => {
    const first = await start(['--permission-mode', 'bypassPermissions'])
    const uuid = send('UUID-ONCE first send')
    const result = await waitFor(resultAfter(0), 60_000, 'first result')
    first.stdin.end()
    await soft(waitFor(exited(first.pid), 15_000, 'exit 1'))
    const second = await start(['--permission-mode', 'bypassPermissions', '--resume', result.line.session_id])
    send('UUID-ONCE sent again with the same uuid', { uuid })
    await soft(waitFor(resultAfter(1), 20_000, 'result for the repeated uuid'))
    send('a new uuid after the repeat')
    await soft(
      waitFor(event => (isResult(event) && JSON.stringify(event.line).includes('new uuid')) || resultAfter(2)(event), 60_000, 'result for the new uuid'),
    )
    second.stdin.end()
    await soft(waitFor(exited(second.pid), 15_000, 'exit 2'))
  },
  // A background Agent whose subagent answers only after the launching turn's result.
  'background-agent-late': async () => {
    gate('sub')
    const me = await start(['--permission-mode', 'bypassPermissions'])
    send('BG-AGENT start the background task')
    await waitFor(resultAfter(0), 60_000, 'launching turn result')
    record('note', { phase: 'turn settled, subagent still held' })
    release('sub')
    await soft(
      waitFor(event => event.kind === 'stdout' && event.line.type === 'system' && event.line.subtype === 'task_notification', 60_000, 'task_notification'),
    )
    await soft(waitFor(resultAfter(1), 60_000, 'wake result'))
    me.stdin.end()
    await soft(waitFor(exited(me.pid), 30_000, 'exit'))
  },
  // Today's per-turn shape: stdin closes right after the result while the background subagent is still held.
  'background-agent-stdin-closed': async () => {
    gate('sub')
    const me = await start(['--permission-mode', 'bypassPermissions'])
    send('BG-AGENT start the background task')
    await waitFor(resultAfter(0), 60_000, 'launching turn result')
    me.stdin.end()
    record('note', { phase: 'stdin closed, subagent still held' })
    const early = await soft(waitFor(exited(me.pid), 5_000, 'exit while held'))
    record('note', { exitedWhileHeld: !early.error })
    release('sub')
    await soft(waitFor(exited(me.pid), 60_000, 'exit'))
  },
  // The same with the subagent held for 11 min: how long a CLI whose stdin closed waits for background work (F3).
  'background-agent-stdin-closed-long': async () => {
    gate('sub')
    const me = await start(['--permission-mode', 'bypassPermissions'])
    send('BG-AGENT start the background task')
    await waitFor(resultAfter(0), 60_000, 'launching turn result')
    me.stdin.end()
    record('note', { phase: 'stdin closed, subagent held for 11 min' })
    await soft(waitFor(exited(me.pid), 660_000, 'exit while held'))
    release('sub')
    await soft(waitFor(exited(me.pid), 30_000, 'exit'))
  },
  // A subagent that starts its own subagent (depth 2), forwarded on stdout keyed by the inner Agent call.
  'nested-agent': async () => {
    process.env.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH = '2'
    const me = await start(['--permission-mode', 'bypassPermissions', '--forward-subagent-text'])
    send('NESTED-AGENT start the outer agent')
    await waitFor(resultAfter(0), 120_000, 'launching turn result')
    await soft(waitFor(resultAfter(1), 120_000, 'wake result'))
    me.stdin.end()
    await soft(waitFor(exited(me.pid), 15_000, 'exit'))
  },
  // Real subscription (with --real): a background Agent through the real model, late notification on a live process.
  'real-background-agent': async () => {
    const me = await start(['--permission-mode', 'bypassPermissions', '--model', 'haiku'])
    send(
      'Use the Agent tool exactly once with run_in_background set to true, subagent_type general-purpose, description "count", prompt "Run the Bash command `sleep 20; echo counted` and reply with its output only." Do not wait for it. Then reply with the single word: launched.',
    )
    await waitFor(resultAfter(0), 180_000, 'launching turn result')
    record('note', { phase: 'turn settled' })
    await soft(
      waitFor(event => event.kind === 'stdout' && event.line.type === 'system' && event.line.subtype === 'task_notification', 180_000, 'task_notification'),
    )
    await soft(waitFor(resultAfter(1), 120_000, 'wake result'))
    me.stdin.end()
    await soft(waitFor(exited(me.pid), 30_000, 'exit'))
  },
  // Real subscription (with --real): a subagent that starts its own subagent, forwarded keyed by the inner Agent call.
  'real-nested-agent': async () => {
    process.env.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH = '2'
    const me = await start(['--permission-mode', 'bypassPermissions', '--model', 'haiku', '--forward-subagent-text'])
    send(
      "Use the Agent tool once (description outer, model haiku); tell it to use the Agent tool once (description inner) to run `echo inner`; answer with inner's output only.",
    )
    await waitFor(resultAfter(0), 240_000, 'launching turn result')
    record('note', { phase: 'turn settled' })
    if (events.some(event => event.kind === 'stdout' && event.line.type === 'system' && event.line.subtype === 'task_started' && event.line.is_backgrounded))
      await soft(waitFor(resultAfter(1), 240_000, 'wake result'))
    me.stdin.end()
    await soft(waitFor(exited(me.pid), 30_000, 'exit'))
  },
}

server.listen(0, '127.0.0.1', async () => {
  const run = scenarios[scenario]
  if (!run) {
    console.error(`unknown scenario; known: ${Object.keys(scenarios).join(' ')}`)
    process.exit(2)
  }
  record('note', { scenario, claudeBin, pid: process.pid })
  const watchdog = setTimeout(
    () => {
      record('note', { watchdog: true })
      child?.kill('SIGKILL')
      process.exit(3)
    },
    real || scenario.endsWith('-long') ? 900_000 : 240_000,
  )
  try {
    await run()
  } catch (error) {
    record('note', { error: error.message })
  }
  clearTimeout(watchdog)
  for (const gateEntry of gates.values()) gateEntry.release()
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill('SIGTERM')
    record('note', { killed: child.pid })
  }
  out.end(() => {
    server.close()
    fs.rmSync(work, { recursive: true, force: true })
    process.exit(0)
  })
})
