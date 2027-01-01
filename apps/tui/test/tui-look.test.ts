import { assert, describe, it } from '@effect/vitest'
import { ComposerCommands } from '@notrecode/cli-plugin/composer-commands'
import type { TuiLook } from '@notrecode/runtime-contracts/cli-settings'
import { step } from '../src/app/loop.ts'
import { Look } from '../src/app/look.ts'
import { type Command, type Model, type Msg, TuiModel } from '../src/app/model.ts'
import { darkTheme } from '../src/app/theme.ts'
import { view } from '../src/app/view.ts'
import { Canvas } from '../src/render/screen.ts'

/**
 * `tui.look` is data: the same TUI draws one column with a prompt between two rules, a numbered approval menu and a dim
 * footer when a pack asks for it, and its boxed panes when nothing does.
 */

const look: TuiLook = {
  frame: 'column',
  startPane: 'transcript',
  prompt: '❯ ',
  speakers: 'marks',
  toolRows: 'verbs',
  approval: 'menu',
  status: 'footer',
  hint: '? for shortcuts',
  modeLabels: { ask: '⏸ manual mode on' },
  tools: { 'shell.run': { name: 'Bash', title: 'Bash command', verb: 'Ran', noun: 'shell command' }, 'fs.read': { verb: 'Read', noun: 'file' } },
}

const ready = (preset: TuiLook): Model => {
  const initial = TuiModel.initial({ width: 80, height: 24, channel: 'local' })
  return {
    ...initial,
    connection: 'ready',
    me: 'local',
    selected: 't1',
    look: preset,
    panes: { ...initial.panes, intent: 'transcript' },
    statusFacts: { ...initial.statusFacts, approval: 'ask' },
  }
}

const waiting = (preset: TuiLook): Model => ({
  ...ready(preset),
  run: { runId: 'r1', state: 'waitingApproval', step: 1 },
  pending: { runId: 'r1', key: 'approval:shell:1', reason: 'touch hello.txt', request: 'd-1', tool: 'shell.run' },
  focus: 'card',
})

const drive = (start: Model) => {
  let model = start
  const commands: Array<Command> = []
  const send = (msg: Msg) => {
    const next = step(model, msg, [])
    model = next.model
    commands.push(...next.commands)
  }
  return {
    get model() {
      return model
    },
    get screen() {
      return Canvas.toPlainText(view(model, darkTheme).screen)
    },
    commands,
    press: (text: string) => send({ _tag: 'Input', event: { _tag: 'Key', key: { id: 'char', text } } }),
    send,
    key: (id: 'up' | 'down' | 'left' | 'right' | 'return' | 'escape' | 'shift+tab') => send({ _tag: 'Input', event: { _tag: 'Key', key: { id, text: '' } } }),
  }
}

describe('tui.look', () => {
  it('draws the column frame: no boxes, the prompt between two rules and the mode footer', () => {
    const screen = drive(ready(look)).screen
    const lines = screen.split('\n')
    const prompt = lines.findIndex(line => line.startsWith('❯'))
    assert.isAbove(prompt, 0, screen)
    assert.match(lines[prompt - 1] ?? '', /^─{80}$/u)
    assert.match(lines[prompt + 1] ?? '', /^─{80}$/u)
    assert.include(lines[prompt + 2] ?? '', '⏸ manual mode on · ? for shortcuts')
    assert.notInclude(screen, '┌')
    assert.notInclude(screen, '│')
  })

  it('keeps the boxed panes and the status bar when no look is set', () => {
    const screen = drive(ready({})).screen
    assert.include(screen, '│')
    assert.notInclude(screen, '⏸ manual mode on')
  })

  it('draws an approval as a titled menu over the composer, answered by 1 or 2', () => {
    const tui = drive(waiting(look))
    assert.include(tui.screen, ' Bash command')
    assert.include(tui.screen, ' touch hello.txt')
    assert.include(tui.screen, ' Do you want to proceed?')
    assert.include(tui.screen, ' ❯ 1. Yes')
    assert.include(tui.screen, '   2. No')
    assert.notInclude(tui.screen, '[a] approve', 'the menu replaces the key card')
    assert.notInclude(tui.screen, '⏸ manual mode on', 'the open menu takes the composer and the footer')
    tui.press('1')
    assert.deepStrictEqual(tui.commands, [{ _tag: 'Approve', runId: 'r1', key: 'approval:shell:1', request: 'd-1' }])
  })

  it('moves the menu mark with the arrows and Enter answers the marked row', () => {
    const tui = drive(waiting(look))
    tui.key('down')
    assert.include(tui.screen, ' ❯ 2. No')
    tui.key('return')
    assert.strictEqual(tui.commands.length, 1)
    assert.strictEqual(tui.commands[0]?._tag, 'Reject')
  })

  it('Esc cancels the call, as the menu says', () => {
    const tui = drive(waiting(look))
    tui.key('escape')
    assert.strictEqual(tui.commands[0]?._tag, 'Reject')
  })

  it('folds a run of finished calls into one sentence in the look’s words', () => {
    assert.strictEqual(Look.summary(look, ['shell.run', 'fs.read', 'shell.run']), 'Ran 2 shell commands, read 1 file')
    assert.strictEqual(Look.summary({}, ['x.y']), 'Called 1 tool')
    assert.strictEqual(Look.argument({ command: 'touch  hello.txt', timeout: 5 }), 'touch hello.txt')
  })

  const claude: TuiLook = {
    ...look,
    keys: { 'shift+tab': { operation: 'approvals.cycleMode', input: { thread: '{thread}' } } },
    approvalRows: [
      { label: "Yes, and don't ask again for {tool} commands in this thread", remember: 'thread' },
      { label: 'Yes, and switch to auto mode', mode: 'auto-review' },
    ],
    approvalHint: 'esc to cancel',
    modelPicker: 'inline',
    placeholder: 'Try "fix lint errors"',
    turnVerbs: ['Cogitated'],
    welcome: true,
  }

  it('answers the look’s extra approval rows: remember for the thread, or switch the thread’s mode', () => {
    const remember = drive(waiting(claude))
    assert.include(remember.screen, "   2. Yes, and don't ask again for Bash commands in this thread")
    assert.include(remember.screen, '   3. Yes, and switch to auto mode')
    assert.include(remember.screen, '   4. No')
    remember.press('2')
    assert.deepStrictEqual(remember.commands, [{ _tag: 'Approve', runId: 'r1', key: 'approval:shell:1', request: 'd-1', remember: 'thread' }])
    const auto = drive(waiting(claude))
    auto.press('3')
    assert.deepStrictEqual(auto.commands, [
      { _tag: 'Approve', runId: 'r1', key: 'approval:shell:1', request: 'd-1', switchMode: { thread: 't1', mode: 'auto-review' } },
    ])
  })

  it('runs the operation a look binds to a key, with the open thread filled in', () => {
    const tui = drive({ ...ready(claude), focus: 'composer' })
    tui.key('shift+tab')
    assert.deepStrictEqual(tui.commands, [{ _tag: 'RunBound', operation: 'approvals.cycleMode', input: { thread: 't1' } }])
    const draft = drive({ ...ready(claude), selected: null, focus: 'composer' })
    draft.key('shift+tab')
    assert.deepStrictEqual(draft.commands, [])
    assert.include(draft.model.notice, 'needs an open thread')
  })

  it('shows the placeholder in an empty composer and the welcome folder under ~', () => {
    const tui = drive({ ...ready(claude), selected: null, home: '/home/me', project: '/home/me/code/app', version: '0.0.2' })
    assert.include(tui.screen, '❯ Try "fix lint errors"')
    assert.include(tui.screen, 'NOTREcode v0.0.2')
    assert.include(tui.screen, '~/code/app')
  })

  it('draws /model as a short list under the transcript; Esc keeps the model and leaves the command in the transcript', () => {
    const start: Model = {
      ...ready(claude),
      focus: 'composer',
      agents: [
        {
          id: 'default',
          description: '',
          model: 'anthropic/claude-opus-5-6',
          systemPrompt: '',
          tools: [],
          approvalMode: 'ask',
          maxSteps: null,
          isDefault: true,
        },
      ],
      pickers: [
        {
          feature: 'models',
          rows: [
            { id: 'anthropic/claude-opus-5-6', label: 'model', detail: 'anthropic', available: true, description: 'For complex work' },
            { id: 'anthropic/claude-haiku-5-5', label: 'model', detail: 'anthropic', available: true, description: 'Fastest' },
          ],
        },
      ],
    }
    const tui = drive(start)
    for (const char of '/model') tui.press(char)
    tui.key('return')
    assert.strictEqual(tui.model.overlay._tag, 'ModelMenu', tui.model.notice)
    const screen = tui.screen
    assert.include(screen, '  Select model')
    assert.include(screen, '  ❯ 1.  Default (recommended) ✔')
    assert.include(screen, 'Opus 5.6 · For complex work')
    assert.include(screen, '3.  Haiku 5.5')
    assert.include(screen, '▸   More models')
    assert.include(screen, '←/→ to adjust')
    assert.notInclude(screen, '⏸ manual mode on', 'the list takes the composer and the footer')
    tui.key('escape')
    assert.strictEqual(tui.model.overlay._tag, 'None')
    assert.include(tui.screen, '❯ /model')
    assert.include(tui.screen, '⎿  Kept model as Opus 5.6 (default)')
  })

  it('ends a finished turn with its verb, its length and the time it ended', () => {
    const at = new Date(2026, 11, 31, 11, 54, 0).getTime()
    const message = (id: string, seq: number, kind: 'human' | 'agent', text: string, when: number): Model['messages'][number] => ({
      id,
      thread: 't1',
      seq,
      parts: [{ _tag: 'Text', text }],
      author: { kind, id: kind === 'human' ? 'local' : 'default', installation: null },
      onBehalfOf: null,
      correlationId: 'c',
      at: when,
    })
    const tui = drive({ ...ready(claude), messages: [message('m1', 1, 'human', 'touch it', at - 3000), message('m2', 2, 'agent', 'Created it.', at)] })
    assert.include(tui.screen, '✻ Cogitated for 3s · done 11:54')
    assert.strictEqual(Look.duration(400), '1s')
    assert.strictEqual(Look.duration(65_000), '1m 5s')
    assert.strictEqual(Look.turnVerb(claude, 'any'), 'Cogitated')
  })

  it('records each answered approval above its call, and says lengths as the Codex CLI does', () => {
    const codex: TuiLook = {
      ...claude,
      durations: 'exact',
      approvalRecord: {
        once: '✔ You **approved** codex to run {command} **this time**',
        thread: '✔ You approved codex to run {command} every time this session',
        rejected: '✗ You did not approve codex to run {command}',
      },
    }
    const call: Model['messages'][number] = {
      id: 'm1',
      thread: 't1',
      seq: 1,
      parts: [{ _tag: 'ToolCall', callId: 'c1', tool: 'shell.run', input: { command: 'touch hello.txt' } }],
      author: { kind: 'agent', id: 'default', installation: null },
      onBehalfOf: null,
      correlationId: 'c',
      at: 0,
    }
    const parked = (preset: TuiLook): Model => ({ ...waiting(preset), messages: [call], toolStatus: { c1: 'approval' } })
    const once = drive(parked(codex))
    once.press('1')
    assert.include(once.screen, '✔ You approved codex to run touch hello.txt this time', 'the ** marks draw bold, never as text')
    assert.deepStrictEqual(
      Look.record(codex, 'once', 'shell.run', { command: 'ls' })?.map(part => part.kind),
      ['mark', 'text', 'strong', 'text', 'command', 'text', 'strong'],
    )
    const session = drive(parked(codex))
    session.press('2')
    assert.include(session.screen, '✔ You approved codex to run touch hello.txt every time this session')
    const no = drive(parked(codex))
    no.key('escape')
    assert.include(no.screen, '✗ You did not approve codex to run touch hello.txt')
    const plain = drive(parked(claude))
    plain.press('1')
    assert.notInclude(plain.screen, 'You approved', 'a look without approvalRecord draws no record')
    assert.strictEqual(Look.duration(400, 'exact'), '<1s')
    assert.strictEqual(Look.duration(3_605_000, 'exact'), '1h 0m 5s')
    assert.strictEqual(Look.duration(3_605_000), '1h 0m')
  })

  describe('a look with its own words for every row', () => {
    const worded: TuiLook = {
      frame: 'column',
      startPane: 'transcript',
      prompt: '› ',
      placeholder: 'Ask anything',
      speakers: 'marks',
      answerMark: '• ',
      toolRows: 'verbs',
      toolMark: '▸ ',
      approval: 'menu',
      status: 'lines',
      hint: '? for shortcuts',
      welcome: { mark: ' >_ ', title: 'Demo (v1)', model: false },
      tools: { 'shell.run': { running: 'Running' } },
      approvalLines: ['Would you like to run the following command?', 'Reason: {description}', '$ {request}'],
      approvalYes: { label: 'Yes, proceed (y)', key: 'y' },
      approvalRows: [{ label: 'Yes, and don’t ask again in this thread (p)', remember: 'thread', key: 'p' }],
      approvalNo: { label: 'No, and tell the agent what to do differently (esc)', key: 'esc' },
      approvalHint: 'Press enter to confirm or esc to cancel',
    }
    const home = (model: Model): Model => ({
      ...model,
      project: '/home/me/demo',
      home: '/home/me',
      statusLine: { items: ['model-effort', 'folder'] },
      choice: { ...model.choice, model: 'gpt-x' },
    })

    it('draws the welcome block, the placeholder and two footer rows of bare values', () => {
      const screen = drive(home(ready(worded))).screen
      const lines = screen.split('\n')
      assert.include(lines, '  >_ Demo (v1)', screen)
      assert.include(lines, '     ~/demo', screen)
      const prompt = lines.findIndex(line => line.startsWith('› Ask anything'))
      assert.isAbove(prompt, 0, screen)
      assert.strictEqual((lines[prompt + 2] ?? '').trimEnd(), '  gpt-x default · ~/demo')
      assert.strictEqual((lines[prompt + 3] ?? '').trimEnd(), '  ? for shortcuts')
      assert.strictEqual(lines.length, 24)
    })

    it('draws the request with its own words and answers each row by its key', () => {
      const tui = drive(waiting(worded))
      const screen = tui.screen
      assert.include(screen, '  Would you like to run the following command?', screen)
      assert.include(screen, '› 1. Yes, proceed (y)')
      assert.include(screen, '  2. Yes, and don’t ask again in this thread (p)')
      assert.include(screen, '  Press enter to confirm or esc to cancel')
      assert.notInclude(screen, 'Reason:', 'a call with no description draws no empty reason')
      tui.press('p')
      assert.deepStrictEqual(tui.commands, [{ _tag: 'Approve', runId: 'r1', key: 'approval:shell:1', request: 'd-1', remember: 'thread' }])
    })

    it('Esc presses the row keyed esc', () => {
      const tui = drive(waiting(worded))
      tui.key('escape')
      assert.strictEqual(tui.commands[0]?._tag, 'Reject')
    })
  })

  describe('the reason line and the command-prefix answer', () => {
    const rest: TuiLook = {
      frame: 'column',
      startPane: 'transcript',
      prompt: '› ',
      speakers: 'marks',
      toolRows: 'verbs',
      approval: 'menu',
      status: 'lines',
      approvalLines: ['Would you like to run the following command?', 'Reason: {description}', '$ {request}'],
      approvalYes: { label: 'Yes, proceed (y)', key: 'y' },
      approvalRows: [{ label: "Yes, and don't ask again for commands that start with `{prefix}` (p)", remember: 'prefix', key: 'p' }],
      approvalNo: { label: 'No, and tell NOTREcodex what to do differently (esc)', key: 'esc' },
      approvalHint: 'Press enter to confirm or esc to cancel',
    }
    const parkedWith =
      (part: Model['messages'][number]['parts'][number]) =>
      (preset: TuiLook): Model => ({
        ...waiting(preset),
        messages: [
          {
            id: 'm1',
            thread: 't1',
            seq: 1,
            parts: [part],
            author: { kind: 'agent', id: 'default', installation: null },
            onBehalfOf: null,
            correlationId: 'c',
            at: 0,
          },
        ],
        toolStatus: { c1: 'approval' },
      })
    const call = (params: Readonly<Record<string, string>>): Model['messages'][number]['parts'][number] => ({
      _tag: 'ToolCall',
      callId: 'c1',
      tool: 'shell.run',
      input: params,
    })

    it('prints the call’s own description as the Reason line and the command in the prefix answer', () => {
      const tui = drive(parkedWith(call({ command: "printf 'hello\\n' > notes.txt", description: 'Write notes.txt in the project folder' }))(rest))
      assert.include(tui.screen, 'Reason: Write notes.txt in the project folder', tui.screen)
      const flat = tui.screen.replace(/\s+/gu, ' ')
      assert.include(flat, "2. Yes, and don't ask again for commands that start with `printf 'hello\\n' > notes.txt` (p)")
      tui.press('p')
      assert.deepStrictEqual(tui.commands, [{ _tag: 'Approve', runId: 'r1', key: 'approval:shell:1', request: 'd-1', remember: 'prefix' }])
    })

    it('leaves out a Reason row for a call with no description, and the prefix row for a command with several lines', () => {
      const plain = drive(parkedWith(call({ command: 'ls' }))(rest))
      assert.notInclude(plain.screen, 'Reason:')
      assert.include(plain.screen, "2. Yes, and don't ask again for commands that start with `ls` (p)")
      const multiline = drive(parkedWith(call({ command: 'printf a\nprintf b' }))(rest))
      assert.notInclude(multiline.screen, 'start with', multiline.screen)
      assert.notInclude(multiline.screen, 'Reason:')
    })
  })

  describe('the Codex look’s bottom-pane pickers, transcript notes and footer', () => {
    const { modeLabels: _modeLabels, ...lookRest } = look
    const codex: TuiLook = {
      ...lookRest,
      status: 'lines',
      overlay: 'bottom',
      pickerHint: 'enter select · esc back',
      copyHint: '↑/↓/j/k select · g/G ends · enter copy · esc close',
      modeNote: 'Restart to apply. Launch overrides still apply.',
      notes: { info: '• ', error: '■ ' },
      agentsHint: '← for agents',
      warningsHint: '⚠ {count} warning{s} · f2 to view',
    }
    const keyMsg = (id: string, text = ''): Msg => ({ _tag: 'Input', event: { _tag: 'Key', key: { id, text } } })
    const typeSlash = (start: Model, name: string): Model => {
      let model = start
      for (const character of `/${name}`) model = step(model, keyMsg('char', character), []).model
      return step(model, keyMsg('return'), []).model
    }
    const screenOf = (model: Model) => Canvas.toPlainText(view(model, darkTheme).screen)

    it('draws /tui as borderless numbered rows under a title and its note, without a box', () => {
      const model = typeSlash(ready(codex), 'tui')
      assert.strictEqual(model.overlay._tag, 'TuiModePicker')
      const screen = screenOf(model)
      assert.include(screen, 'TUI mode for next launch', screen)
      assert.include(screen, '› 1. Scrollback')
      assert.include(screen, ' 2. Fullscreen')
      assert.include(screen, 'Restart to apply. Launch overrides still apply.')
      assert.include(screen, 'enter select · esc back')
      assert.notInclude(screen, '┌')
      assert.notInclude(screen, '│')
    })

    it('draws /statusline as borderless numbered rows with the item checkboxes and the picker hint', () => {
      const model = typeSlash({ ...ready(codex), statusLine: { items: ['model', 'folder'] } }, 'statusline')
      assert.strictEqual(model.overlay._tag, 'StatusLinePicker')
      const screen = screenOf(model)
      assert.include(screen, 'Configure Status Line', screen)
      assert.include(screen, 'Select which items to display in the status line.')
      assert.include(screen, '› 1. [x] Model')
      assert.include(screen, 'enter select · esc back')
      assert.notInclude(screen, '┌')
    })

    it('opens /copy as a picker of the whole answer and its code blocks, and copies the marked one', () => {
      const part = (text: string): Model['messages'][number]['parts'][number] => ({ _tag: 'Text', text })
      const message = (seq: number, kind: 'human' | 'agent', text: string): Model['messages'][number] => ({
        id: `m${seq}`,
        thread: 't1',
        seq,
        parts: [part(text)],
        author: { kind, id: kind === 'human' ? 'local' : 'default', installation: null },
        onBehalfOf: null,
        correlationId: 'c',
        at: 0,
      })
      const model = typeSlash(
        {
          ...ready(codex),
          messages: [message(1, 'human', 'show me'), message(2, 'agent', 'Here:\n```ts\nconst a = 1\n```\nDone.')],
        },
        'copy',
      )
      assert.strictEqual(model.overlay._tag, 'CopyPicker')
      const screen = screenOf(model)
      assert.include(screen, '› Copy whole response')
      assert.include(screen, '  Copy ts block')
      assert.include(screen, '↑/↓/j/k select · g/G ends · enter copy · esc close')
      assert.notInclude(screen, '┌')
      const whole = step(model, keyMsg('return'), [])
      assert.deepStrictEqual(whole.copy, { _tag: 'Text', text: 'Here:\n```ts\nconst a = 1\n```\nDone.' })
      const block = step(step(model, keyMsg('down'), []).model, keyMsg('return'), [])
      assert.deepStrictEqual(block.copy, { _tag: 'Text', text: 'const a = 1' })
    })

    it('opens /feedback as the “How was this?” picker and sends the category with installation.feedback', () => {
      const [feedback] = ComposerCommands.read([
        {
          _tag: 'ComposerCommand',
          plugin: 'doctor',
          id: 'doctor.feedback',
          slash: 'feedback',
          title: 'Feedback',
          description: 'Write a local diagnostic bundle for a report',
          section: 'commands',
          run: { _tag: 'Operation', operation: 'installation.feedback', input: {} },
        },
      ])
      const tool = {
        operation: 'installation.feedback',
        kind: 'mutation' as const,
        description: 'Write a local diagnostic bundle.',
        readOnly: false,
        destructive: false,
        inputSchema: { type: 'object', properties: {} },
        outputSchema: {},
      }
      const model = typeSlash({ ...ready(codex), tools: [tool], ...(feedback === undefined ? {} : { composerCommands: [feedback] }) }, 'feedback')
      assert.strictEqual(model.overlay._tag, 'FeedbackPicker')
      const screen = screenOf(model)
      assert.include(screen, 'How was this?')
      assert.include(screen, '› 1. bug')
      assert.include(screen, ' 2. bad result')
      assert.include(screen, ' 5. other')
      assert.include(screen, 'enter select · esc back')
      assert.notInclude(screen, '┌')
      const picked = step(model, keyMsg('return'), [])
      const invoke = picked.commands.find(command => command._tag === 'Invoke')
      assert.strictEqual(invoke?._tag === 'Invoke' ? invoke.operation : '', 'installation.feedback')
      assert.deepStrictEqual(invoke?._tag === 'Invoke' ? JSON.parse(invoke.input) : null, { category: 'bug' })
    })

    it('writes local command answers and failures as transcript notes when the look names their marks', () => {
      const raw = typeSlash({ ...ready(codex), raw: false }, 'raw')
      assert.strictEqual(raw.notice, '', 'no status notice when the answer is a note')
      assert.deepStrictEqual(
        raw.notes.map(note => [note.tone, note.text]),
        [['info', 'Raw output mode on: transcript text is shown for clean terminal selection.']],
      )
      assert.include(screenOf(raw), '• Raw output mode on: transcript text is shown for clean terminal selection.')

      const failed = step(ready(codex), { _tag: 'VoiceFailed', message: 'no recorder found on this machine' }, []).model
      assert.strictEqual(failed.error, '', 'no banner when the failure is a note')
      assert.deepStrictEqual(
        failed.notes.map(note => [note.tone, note.text]),
        [['error', 'no recorder found on this machine']],
      )
      assert.include(screenOf(failed), '■ no recorder found on this machine')

      const invoked = step(
        ready(codex),
        { _tag: 'Invoked', operation: 'catchUp.recap', text: 'Could not generate a recap. Please try again.', isError: true, screen: '', at: null },
        [],
      ).model
      assert.strictEqual(invoked.overlay._tag, 'None', 'a command answer is a note, not a boxed result view')
      assert.deepStrictEqual(
        invoked.notes.map(note => [note.tone, note.text]),
        [['error', 'Could not generate a recap. Please try again.']],
      )
      assert.include(screenOf(invoked), '■ Could not generate a recap. Please try again.')

      const defaultLook = step(ready(look), { _tag: 'VoiceFailed', message: 'no recorder found on this machine' }, []).model
      assert.strictEqual(defaultLook.error, 'no recorder found on this machine', 'a look without notes keeps the error banner')
      assert.lengthOf(defaultLook.notes, 0)
    })

    it('draws the agents key and the warning count on the second footer row, and opens them by key', () => {
      const initial = TuiModel.initial({ width: 100, height: 30, channel: 'local' })
      const start: Model = {
        ...initial,
        connection: 'ready',
        me: 'local',
        selected: 't1',
        look: codex,
        panes: { ...initial.panes, intent: 'transcript' },
        statusFacts: { ...initial.statusFacts, approval: 'ask', warnings: 1 },
      }
      const row = screenOf(start).split('\n').at(-1) ?? ''
      assert.include(row, '  ← for agents · ? for shortcuts', screenOf(start))
      assert.include(row, '⚠ 1 warning · f2 to view')
      assert.isTrue(row.endsWith('f2 to view'), `the warning sits one cell from the right edge: ${JSON.stringify(row)}`)
      assert.strictEqual(row.indexOf('⚠'), 100 - '⚠ 1 warning · f2 to view'.length - 1)
      const two = { ...start, statusFacts: { ...start.statusFacts, warnings: 2 } }
      assert.include(screenOf(two), '⚠ 2 warnings · f2 to view')
      const noWarnings = { ...start, statusFacts: { ...start.statusFacts, warnings: 0 } }
      assert.notInclude(screenOf(noWarnings), 'to view')
      const typed = screenOf({ ...start, composer: { text: 'hi', caret: 2 } })
      assert.notInclude(typed, 'for agents', 'the agents key shows while the composer is empty')
      const left = step(start, keyMsg('left'), [])
      assert.strictEqual(left.model.overlay._tag, 'Picker', 'left on an empty composer opens the agent picker')
      const f2 = step(start, keyMsg('f2'), [])
      assert.strictEqual(f2.model.overlay._tag, 'Screen')
      assert.strictEqual(f2.model.overlay._tag === 'Screen' ? f2.model.overlay.id : '', 'health')
    })
  })
})
