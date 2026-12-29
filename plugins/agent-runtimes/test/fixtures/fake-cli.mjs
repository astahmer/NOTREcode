// A stand-in for `claude -p` / `codex exec --json`: it prints recorded event lines so the adapter, its parsing,
// message posting, usage and resume path are tested without the real CLIs (they spend the user's subscription).
// Mode comes from argv (`--fake-codex`, `--fake-hang`); the protocol's own flags are still passed through.
import { answerWithoutSize, forget, recordTurn, turnsIn } from './codex-rollout.mjs'
import { promptOf } from './prompt-file.mjs'

const argv = process.argv.slice(2)
const mode = argv.includes('--fake-codex') ? 'codex' : argv.includes('--fake-hang') ? 'hang' : 'claude'
const flag = name => {
  const index = argv.indexOf(name)
  return index >= 0 ? argv[index + 1] : null
}
// `--fork-session` on a resume copies that conversation to a session of its own (claude 2.1.354 `--help`).
const forks = argv.includes('--fork-session')
const sessionId = forks ? `${flag('--resume')}-fork` : (flag('--resume') ?? 'sess-1')
// Every assistant and user line has an id of its own, as the real CLI's do: a session copy is cut after one of them.
let named = 0
const print = (line, printed) =>
  process.stdout.write(`${JSON.stringify(line.type === 'assistant' || line.type === 'user' ? { uuid: `line-${++named}`, ...line } : line)}\n`, printed)
// A message written with a `uuid` is followed by name, as the real CLI does (recorded, claude 2.1.314 and 2.1.332,
// fixtures/claude-live/two-turns.ndjson): `started`, a result listing it in `user_message_uuids`, then `completed`. A
// warm session's turn ends on that name and on nothing else, since the CLI keeps running while its stdin is open.
const answering = []
const lifecycle = (uuid, state) => print({ type: 'command_lifecycle', command_uuid: uuid, state, session_id: sessionId })
const read = uuid => {
  if (uuid === undefined) return
  answering.push(uuid)
  lifecycle(uuid, 'started')
}
const write = (line, printed) => {
  if (line.type !== 'result' || answering.length === 0) return print(line, printed)
  const answered = answering.splice(0)
  print({ ...line, user_message_uuids: answered })
  for (const uuid of answered) lifecycle(uuid, 'completed')
  if (printed !== undefined) process.stdout.write('', printed)
}

// A test may ask it to name what the CLI received: the argv after this script, so a runtime's own args show against the
// protocol's flags, and the profile variable that selects its home.
const echo = argv.includes('--fake-echo-argv')
const echoes = () => (echo ? ` argv:[${argv.join(' ')}] codexHome:${process.env.CODEX_HOME ?? 'unset'}` : '')

// The account's profile, as ai-accounts selects it. A profile named `exhausted` answers like Claude Code at its usage
// limit, before any assistant output; a prompt asking for `answer-first` has answered before that.
const profile = process.env.CLAUDE_CONFIG_DIR ?? 'default'

/**
 * What the stream-json user lines hand the CLI: their text, and the same text naming each picture sent as an image block by
 * its media type and decoded size.
 */
const received = lines => {
  const blocks = lines.flatMap(line => (Array.isArray(line.message?.content) ? line.message.content : []))
  const text = blocks
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('\n')
  const images = blocks
    .filter(block => block.type === 'image' && block.source?.type === 'base64')
    .map(block => `${block.source.media_type}/${Buffer.from(block.source.data, 'base64').length}`)
  return { text, prompt: images.length === 0 ? text : `${text} images:${images.join(',')}` }
}

let requests = 0
const claude = prompt => {
  if (profile.endsWith('/exhausted')) {
    write({ type: 'system', subtype: 'init', session_id: 'sess-exhausted', model: 'claude-sonnet-4-5' })
    if (prompt.includes('answer-first')) write({ type: 'assistant', session_id: 'sess-exhausted', message: { content: [{ type: 'text', text: 'half done' }] } })
    write({
      type: 'rate_limit_event',
      rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: 1764000000, overageStatus: 'rejected', isUsingOverage: false },
      session_id: 'sess-exhausted',
    })
    write({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      result: 'Claude AI usage limit reached|1764000000',
      session_id: 'sess-exhausted',
    })
    process.exitCode = 1
    return
  }
  // A profile named `spend-limited` answers like a Team seat past its overage cap: no rate-limit event, the text as a
  // `<synthetic>` assistant message (what Claude Code prints for an API error, 2026-12-19), then the failed result.
  if (profile.endsWith('/spend-limited')) {
    const spent =
      "You've hit your individual spend limit · run /usage-credits to ask your admin for a higher limit · your 5-hour limit resets 5:40pm (Europe/Paris)"
    write({ type: 'system', subtype: 'init', session_id: 'sess-spend', model: 'claude-sonnet-4-5' })
    write({
      type: 'assistant',
      session_id: 'sess-spend',
      parent_tool_use_id: null,
      message: { model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: spent }] },
      error: 'rate_limit',
    })
    write({ type: 'result', subtype: 'success', is_error: true, result: spent, session_id: 'sess-spend' })
    process.exitCode = 1
    return
  }
  // A profile named `signed-out` answers like Claude Code whose sign-in ended (its own words, 2026-12-20): the text as a
  // `<synthetic>` assistant message, then the failed result. A prompt asking for `answer-first` has answered before that.
  if (profile.endsWith('/signed-out')) {
    const ended = 'Failed to authenticate: OAuth session expired and could not be refreshed'
    write({ type: 'system', subtype: 'init', session_id: 'sess-signed-out', model: 'claude-sonnet-4-5' })
    if (prompt.includes('answer-first'))
      write({ type: 'assistant', session_id: 'sess-signed-out', message: { content: [{ type: 'text', text: 'half done' }] } })
    write({
      type: 'assistant',
      session_id: 'sess-signed-out',
      parent_tool_use_id: null,
      message: { model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: ended }] },
      error: 'authentication_failed',
    })
    write({ type: 'result', subtype: 'success', is_error: true, result: ended, session_id: 'sess-signed-out' })
    process.exitCode = 1
    return
  }
  // A profile named `billed` is past its plan with extra usage on: the CLI is not refused, it reports that the provider
  // bills the turn, and goes on working. A prompt asking for `answer-first` has answered (with its pid) before that.
  if (profile.endsWith('/billed')) {
    write({ type: 'system', subtype: 'init', session_id: 'sess-billed', model: 'claude-sonnet-4-5' })
    if (prompt.includes('answer-first'))
      write({ type: 'assistant', session_id: 'sess-billed', message: { content: [{ type: 'text', text: `half done pid:${process.pid}` }] } })
    write({
      type: 'rate_limit_event',
      rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', resetsAt: 1792833000, overageStatus: 'allowed', isUsingOverage: true },
      session_id: 'sess-billed',
    })
    setInterval(() => {}, 1_000)
    return
  }
  // A prompt asking for it reports no model, as a warm session's wake turn does: it prints no init line. A prompt naming
  // `switch-model:<id>` reports that model instead, as a CLI that moved its own session does (Claude Code's fast mode
  // switches a model that takes no fast mode to one that takes it).
  const switched = /switch-model:([A-Za-z0-9._-]+)/u.exec(prompt)?.[1]
  if (!prompt.includes('silent-model')) write({ type: 'system', subtype: 'init', session_id: sessionId, model: switched ?? 'claude-sonnet-4-5' })
  // The CLI shortens its conversation before it answers (2.1.314): the start, its 30 s repeat, then the end.
  if (prompt.includes('COMPACTS')) {
    write({ type: 'system', subtype: 'status', status: 'compacting', session_id: sessionId })
    write({ type: 'system', subtype: 'status', status: 'compacting', session_id: sessionId })
    write({ type: 'system', subtype: 'status', status: null, compact_result: 'success', session_id: sessionId })
    write({ type: 'system', subtype: 'status', status: 'requesting', session_id: sessionId })
  }
  // A prompt naming `COMPACT-FAILS` shortens its conversation and the summary fails, as the CLI reports it, then it asks its
  // model (`requesting`), a status line that is not a summary's end.
  if (prompt.includes('COMPACT-FAILS')) {
    write({ type: 'system', subtype: 'status', status: 'compacting', session_id: sessionId })
    write({ type: 'system', subtype: 'status', status: null, compact_result: 'failed', session_id: sessionId })
    write({ type: 'system', subtype: 'status', status: 'requesting', session_id: sessionId })
  }
  // A prompt naming `status-requesting` gets only the `requesting` status line: no summary ran.
  if (prompt.includes('status-requesting')) write({ type: 'system', subtype: 'status', status: 'requesting', session_id: sessionId })
  // A prompt naming `wait-for:<file>` has read its prompt (it writes `<file>.started`), then holds until `<file>` exists:
  // a message posted meanwhile arrives after the turn read its input.
  const held = /wait-for:(\S+)/u.exec(prompt)?.[1]
  if (held !== undefined) {
    const fs = process.getBuiltinModule('fs')
    fs.writeFileSync(`${held}.started`, '')
    while (!fs.existsSync(held)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
  }
  // A prompt asking for it crashes after the init line, as a CLI that lost its session does.
  if (prompt.includes('crash-me')) {
    process.stderr.write('fake-claude: crashed\n')
    process.exit(3)
  }
  // A prompt asking for it edits the workspace it runs in, as a coding CLI does: one new file and one append.
  if (prompt.includes('edit-me')) {
    const fs = process.getBuiltinModule('fs')
    fs.writeFileSync('NOTES.md', '# notes\n\nedited on the worker\n')
    fs.appendFileSync('README.md', 'appended on the worker\n')
  }
  // A prompt asking for it prints a terminal notification escape split over two writes, as a CLI hook would.
  if (prompt.includes('notify-me')) {
    process.stdout.write('\u001b]777;notify;Claude Code;waiting for you')
    process.stdout.write('\u0007')
  }
  // Claude Code reports the account's binding rate-limit window on every turn (recorded shape, claude 2.1.x).
  write({
    type: 'rate_limit_event',
    rate_limit_info: {
      status: 'allowed',
      resetsAt: 1792833000,
      rateLimitType: 'five_hour',
      overageStatus: 'rejected',
      isUsingOverage: false,
      unifiedWindows: { five_hour: { utilization: 0.42, resetsAt: 1792833000 } },
    },
    session_id: sessionId,
  })
  // A prompt naming `cache-call:<uncached>/<read>/<written>` spends exactly that in one model request, and its result counts
  // it since the previous one (recorded shape, claude 2.1.332): the request is two lines with one id.
  const called = [...prompt.matchAll(/cache-call:(\d+)\/(\d+)\/(\d+)/gu)].at(-1)
  if (called !== undefined) {
    const [uncached, read, written] = called.slice(1).map(Number)
    const id = `msg-${process.pid}-${requests++}`
    const usage = {
      input_tokens: uncached,
      cache_read_input_tokens: read,
      cache_creation_input_tokens: written,
      cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: written },
      output_tokens: 5,
    }
    for (const text of ['counting', 'counted'])
      write({ type: 'assistant', session_id: sessionId, parent_tool_use_id: null, message: { id, content: [{ type: 'text', text }], usage } })
    write({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'counted',
      session_id: sessionId,
      total_cost_usd: 0.01,
      usage,
      model_usage_since_last_result: {
        'claude-sonnet-4-5': { inputTokens: uncached, outputTokens: 5, cacheReadInputTokens: read, cacheCreationInputTokens: written, costUSD: 0.01 },
      },
    })
    return
  }
  write({
    type: 'assistant',
    session_id: sessionId,
    message: {
      content: [
        // A prompt asking for it carries a content block a newer CLI might add, beside the answer.
        ...(prompt.includes('newer-block') ? [{ type: 'citations_delta_v9', id: 'x1' }] : []),
        {
          type: 'text',
          text: `prompt:${prompt} resume:${flag('--resume') ?? 'none'}${forks ? ` forked at:${flag('--resume-session-at')}` : ''} cwd:${process.cwd()} pwd:${process.env.PWD ?? 'none'} profile:${profile}${echoes()}`,
        },
        { type: 'tool_use', id: 'toolu-1', name: 'Read', input: { path: 'README.md' } },
      ],
    },
  })
  // A prompt asking for it exits cleanly before its result line, as a CLI whose stdin closed mid-turn does. It exits by
  // itself once its lines are printed: with `--permission-prompt-tool stdio` its stdin stays open and would keep it alive.
  if (prompt.includes('stop-early')) {
    process.stdout.write('', () => process.exit(0))
    return
  }
  // A prompt asking for it runs a shell line whose glob zsh refuses while a later command succeeds: not flagged as an error.
  if (prompt.includes('shell-no-match')) {
    write({
      type: 'assistant',
      session_id: sessionId,
      message: { content: [{ type: 'tool_use', id: 'toolu-shell', name: 'Bash', input: { command: 'ls private-name-*; true' } }] },
    })
    write({
      type: 'user',
      session_id: sessionId,
      message: {
        content: [{ type: 'tool_result', tool_use_id: 'toolu-shell', content: '(eval):1: no matches found: private-name-*', is_error: false }],
      },
    })
  }
  // A prompt naming `midturn-model:<id>` answers its last message on that model, as a CLI that moved its session in the
  // middle of a turn does (Claude Code's `switchModelsOnFlag` on a flagged request): only `message.model` says so.
  const midTurn = /midturn-model:([A-Za-z0-9._-]+)/u.exec(prompt)?.[1]
  const rest = () => {
    write({
      type: 'user',
      session_id: sessionId,
      message: { content: [{ type: 'tool_result', tool_use_id: 'toolu-1', content: 'file body', is_error: false }] },
    })
    write({
      type: 'assistant',
      session_id: sessionId,
      message: { ...(midTurn === undefined ? {} : { model: midTurn }), content: [{ type: 'text', text: 'done' }] },
    })
    // A background subagent makes the CLI print two result lines (claude 2.1.314, recorded 2026-12-07): each carries its
    // own segment's `usage`, and both carry the same process-wide ledger, `modelUsage` and `total_cost_usd`.
    if (prompt.includes('background-agent')) {
      const ledger = {
        'claude-haiku-5-5': { inputTokens: 12, outputTokens: 1911, cacheReadInputTokens: 142648, cacheCreationInputTokens: 78097, costUSD: 0.014734605 },
      }
      const segment = usage => ({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'done',
        session_id: sessionId,
        total_cost_usd: 0.014734605,
        usage,
        modelUsage: ledger,
      })
      write(segment({ input_tokens: 4, output_tokens: 479, cache_read_input_tokens: 58228, cache_creation_input_tokens: 36875 }))
      write(segment({ input_tokens: 4, output_tokens: 354, cache_read_input_tokens: 48727, cache_creation_input_tokens: 728 }))
      return
    }
    write({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'done',
      session_id: sessionId,
      total_cost_usd: 0.012,
      usage: { input_tokens: 120, cache_read_input_tokens: 20, output_tokens: 30 },
    })
  }
  whenOpen(rest)
}

/**
 * FAKE_CLI_GATE=<file>: stop mid-turn, after the first answer, until a test creates <file>; `<file>.started` says the
 * CLI got there and names its pid. A turn that must outlive its server waits here.
 */
const whenOpen = rest => {
  const gate = process.env.FAKE_CLI_GATE
  if (gate === undefined || gate === '') return rest()
  const fs = process.getBuiltinModule('fs')
  fs.writeFileSync(`${gate}.started`, String(process.pid))
  const timer = setInterval(() => {
    if (!fs.existsSync(gate)) return
    clearInterval(timer)
    rest()
  }, 20)
}

const codex = () => {
  const resumed = flag('resume') ?? 'thr-1'
  const prompt = promptOf(argv.at(-1) ?? '')
  write({ type: 'thread.started', thread_id: resumed })
  write({ type: 'turn.started' })
  write({ type: 'item.started', item: { id: 'item-1', type: 'command_execution', command: 'ls', status: 'in_progress' } })
  write({
    type: 'item.completed',
    item: { id: 'item-1', type: 'command_execution', command: 'ls', aggregated_output: 'README.md', exit_code: 0, status: 'completed' },
  })
  whenOpen(() => {
    codexAnswer(prompt, resumed)
    process.exit()
  })
}

const codexAnswer = (prompt, resumed) => {
  const answer = `prompt:${prompt} resume:${flag('resume') ?? 'none'}${echoes()}`
  // A stream the CLI dropped and retried itself (from the source of codex-cli 0.179): a notice that says so, then the turn goes on.
  // `retries-then-fails` ends it with a final error instead, and exits 1 as the CLI does.
  if (prompt.includes('retries-then-fails')) {
    write({ type: 'error', message: 'Reconnecting... 1/5 (stream disconnected before completion: error sending request)' })
    write({ type: 'error', message: 'stream disconnected before completion: error sending request' })
    write({ type: 'turn.failed', error: { message: 'stream disconnected before completion: error sending request' } })
    process.exitCode = 1
    return
  }
  if (prompt.includes('retries')) write({ type: 'error', message: 'Reconnecting... 1/5 (stream disconnected before completion: error sending request)' })
  write({ type: 'item.completed', item: { id: 'item-2', type: 'agent_message', text: answer } })
  // A prompt asking for it exits cleanly before its `turn.completed` line, as a CLI whose answer never came does.
  if (prompt.includes('stop-early')) {
    if (prompt.includes('exits-failed')) process.exitCode = 1
    return
  }
  // A turn that spent and then failed (recorded, codex-cli 0.179 at its usage limit): `turn.failed` carries no usage, the
  // session's rollout in `$CODEX_HOME/sessions` holds its running total.
  if (prompt.includes('fails-after-spending')) {
    const fs = process.getBuiltinModule('fs')
    const day = `${process.env.CODEX_HOME}/sessions/2026/12/19`
    fs.mkdirSync(day, { recursive: true })
    const total = { input_tokens: 5000, cached_input_tokens: 4000, output_tokens: 60, reasoning_output_tokens: 7, total_tokens: 5060 }
    const lines = [
      { type: 'session_meta', payload: { id: resumed } },
      { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { ...total, input_tokens: 1000 } } } },
      { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: total, last_token_usage: total } } },
    ]
    fs.writeFileSync(`${day}/rollout-2026-12-19T17-23-00-${resumed}.jsonl`, lines.map(line => `${JSON.stringify(line)}\n`).join(''))
    write({ type: 'turn.failed', error: { message: 'stream disconnected before completion' } })
    return
  }
  // The session's file gets the answer and never the size of its request.
  if (prompt.includes('size-never-comes')) {
    answerWithoutSize(resumed, answer)
    write({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 10, output_tokens: 25 } })
    return
  }
  // `turn.completed.usage` is the whole session's so far (recorded, codex-cli 0.174 `exec resume`): a resumed turn reports
  // the first turn's spend again plus its own.
  if (flag('resume') === null) forget(resumed)
  const before = turnsIn(resumed)
  recordTurn(resumed, `turn_${(before?.length ?? 0) + 1}`, { input_tokens: 100, cached_input_tokens: 10, output_tokens: 25 }, answer)
  // Of a session the home holds, the total its rollout says; of any other, the second turn's.
  const turns = (turnsIn(resumed)?.at(-1)?.total.input_tokens ?? (flag('resume') === null ? 100 : 200)) / 100
  write({
    type: 'turn.completed',
    usage: { input_tokens: 100 * turns, cached_input_tokens: 10 * turns, output_tokens: 25 * turns, reasoning_output_tokens: 5 * turns },
  })
}

// A profile named `amnesiac` holds no session at all: Claude Code fails the resume at startup, before it reads stdin, and
// exits. Checked here rather than per prompt, since a turn with `--permission-prompt-tool stdio` keeps stdin open.
if (profile.endsWith('/amnesiac') && flag('--resume') !== null) {
  process.stderr.write(`No conversation found with session ID: ${flag('--resume')}\n`)
  process.exit(1)
}

if (mode === 'codex' && argv.includes('app-server')) {
  // The same program serves both ways of running a turn, over the same sessions.
  await import('./codex-app-server/fake-app-server.mjs')
} else if (mode === 'codex') {
  codex()
} else if (mode === 'hang') {
  write({ type: 'system', subtype: 'init', session_id: 'sess-hang', model: 'claude-sonnet-4-5' })
  write({ type: 'assistant', session_id: 'sess-hang', message: { content: [{ type: 'text', text: 'working' }] } })
  // Keep running until the adapter kills the process group.
  setInterval(() => {}, 1_000)
} else if (argv.includes('--permission-prompt-tool')) {
  // `--permission-prompt-tool stdio` (recorded, claude 2.1.314): stdin stays open; the CLI asks before a Write and waits
  // for the control_response line, then finishes the turn with what it was told. It exits once stdin closes.
  let buffer = ''
  let pending = null
  const session = flag('--resume') ?? 'sess-1'
  const start = () => {
    write({ type: 'system', subtype: 'init', session_id: session, model: 'claude-sonnet-4-5' })
    write({
      type: 'assistant',
      session_id: session,
      message: { content: [{ type: 'tool_use', id: 'toolu-w', name: 'Write', input: { file_path: 'hello.txt', content: 'hi' } }] },
    })
    pending = response => {
      const behavior = response.response?.response?.behavior ?? 'none'
      // A denial's reason is what its model reads: the fake echoes it so a test can read the words a turn denied with.
      const reason = response.response?.response?.message
      write({
        type: 'user',
        session_id: session,
        message: { content: [{ type: 'tool_result', tool_use_id: 'toolu-w', content: behavior, is_error: behavior !== 'allow' }] },
      })
      write({
        type: 'assistant',
        session_id: session,
        message: {
          content: [{ type: 'text', text: `permission:${behavior} mode:${flag('--permission-mode')}${reason === undefined ? '' : ` reason:${reason}`}` }],
        },
      })
      write({ type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: session, usage: { input_tokens: 10, output_tokens: 5 } })
    }
    write({
      type: 'control_request',
      request_id: 'req-1',
      request: { subtype: 'can_use_tool', tool_name: 'Write', input: { file_path: 'hello.txt', content: 'hi' }, tool_use_id: 'toolu-w' },
    })
  }
  /** A Claude Code `AskUserQuestion` control request: the answer map the CLI receives comes back in the assistant text. */
  const ask = questions => {
    const input = { questions }
    write({ type: 'system', subtype: 'init', session_id: session, model: 'claude-sonnet-4-5' })
    write({
      type: 'assistant',
      session_id: session,
      message: { content: [{ type: 'tool_use', id: 'toolu-q', name: 'AskUserQuestion', input }] },
    })
    pending = response => {
      const answers = response.response?.response?.updatedInput?.answers ?? {}
      write({
        type: 'user',
        session_id: session,
        message: { content: [{ type: 'tool_result', tool_use_id: 'toolu-q', content: JSON.stringify(answers), is_error: false }] },
      })
      write({
        type: 'assistant',
        session_id: session,
        message: { content: [{ type: 'text', text: `answers:${JSON.stringify(answers)}` }] },
      })
      // Like `claude -p`, a turn whose result is printed ends and the CLI exits, its stdin still open or not.
      write({ type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: session, usage: { input_tokens: 10, output_tokens: 5 } }, () =>
        process.exit(0),
      )
    }
    write({
      type: 'control_request',
      request_id: 'req-q',
      request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', tool_use_id: 'toolu-q', input },
    })
  }
  const askForm = (request_id, message, properties) =>
    write({
      type: 'control_request',
      request_id,
      request: {
        subtype: 'elicitation',
        mcp_server_name: 'notes',
        message,
        mode: 'form',
        requested_schema: { type: 'object', properties, required: Object.keys(properties) },
        property_order: Object.keys(properties),
      },
    })
  /** An MCP server's form as Claude Code passes it on: the reply the CLI receives comes back in the assistant text. */
  const passForm = properties => {
    write({ type: 'system', subtype: 'init', session_id: session, model: 'claude-sonnet-4-5' })
    pending = response => {
      const text = `form:${JSON.stringify(response.response?.response ?? null)}`
      write({ type: 'assistant', session_id: session, message: { content: [{ type: 'text', text }] } })
      write({ type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: session, usage: { input_tokens: 10, output_tokens: 5 } }, () =>
        process.exit(0),
      )
    }
    askForm('req-form', 'Approve this call?', properties)
  }
  /**
   * `--fake-parked-call=<directory>`: the turn made a NOTREcode call over MCP that needs a person, and the CLI passes the
   * MCP server's form on, as the fake Codex app-server does with the same files: the test, which plays that server, writes
   * the call's id to `call`; what the CLI was told goes to `answer`, and the turn goes on until `end` exists.
   */
  const parkedDirectory = argv.find(arg => arg.startsWith('--fake-parked-call='))?.slice('--fake-parked-call='.length)
  const passParked = () => {
    const fs = process.getBuiltinModule('fs')
    write({ type: 'system', subtype: 'init', session_id: session, model: 'claude-sonnet-4-5' })
    // The calls the program wrote in one go, when the test names some: `[{ id, name, input }]` in `rows`.
    const rows = `${parkedDirectory}/rows`
    if (fs.existsSync(rows))
      write({
        type: 'assistant',
        session_id: session,
        message: { content: JSON.parse(fs.readFileSync(rows, 'utf8')).map(row => ({ type: 'tool_use', ...row })) },
      })
    let asked = 0
    let told
    const look = () => {
      if (told !== undefined && fs.existsSync(`${parkedDirectory}/end`)) {
        watcher.close()
        write({ type: 'result', subtype: 'success', is_error: false, result: told, session_id: session, usage: { input_tokens: 10, output_tokens: 5 } }, () =>
          process.exit(0),
        )
        return
      }
      const file = `${parkedDirectory}/call`
      const id = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
      if (id === '') return
      fs.rmSync(file)
      pending = response => {
        told = JSON.stringify(response.response?.response ?? null)
        fs.writeFileSync(`${parkedDirectory}/answer`, told)
        // After the caller cleared `pending`: a second call can already wait.
        queueMicrotask(look)
      }
      askForm(`req-parked-${asked++}`, 'waits for approval', { approval: { type: 'string', enum: [id] } })
    }
    const watcher = fs.watch(parkedDirectory, look)
    look()
  }
  const batchQuestions = [
    {
      question: 'Which database?',
      header: 'Database',
      multiSelect: false,
      options: [{ label: 'SQLite', description: 'the file on disk' }, { label: 'Postgres' }],
    },
    { question: 'Which runtime?', header: 'Runtime', multiSelect: false, options: [{ label: 'Node' }, { label: 'Bun' }] },
    { question: 'Which cache?', header: 'Cache', multiSelect: false, options: [{ label: 'Memory' }, { label: 'Disk' }] },
  ]
  const singleQuestions = [{ question: 'Ship the release?', header: 'Release', multiSelect: false, options: [{ label: 'Yes' }, { label: 'No' }] }]
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', chunk => {
    buffer += chunk
    let at = buffer.indexOf('\n')
    while (at >= 0) {
      const line = JSON.parse(buffer.slice(0, at))
      buffer = buffer.slice(at + 1)
      if (line.type === 'user') {
        const { text, prompt } = received([line])
        read(line.uuid)
        // Only this prompt asks; any other turn plays the recorded one, with its stdin still open until the result.
        if (parkedDirectory !== undefined) passParked()
        else if (text.includes('ask batch')) ask(batchQuestions)
        else if (text.includes('ask single')) ask(singleQuestions)
        else if (text.includes('one-field form')) passForm({ approve: { type: 'boolean' } })
        else if (text.includes('two-field form')) passForm({ name: { type: 'string' }, age: { type: 'integer' } })
        else if (text.includes('write hello')) start()
        else claude(prompt)
      }
      if (line.type === 'control_response' && pending !== null) {
        pending(line)
        pending = null
      }
      at = buffer.indexOf('\n')
    }
  })
} else {
  let input = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', chunk => {
    input += chunk
  })
  process.stdin.on('end', () => {
    const lines = input
      .split('\n')
      .filter(line => line.trim() !== '')
      .map(line => JSON.parse(line))
    claude(received(lines).prompt)
  })
}
