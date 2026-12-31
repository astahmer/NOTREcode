import { Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { AddMachineDialogNoDeps, AddMachineEvents, AddMachineMessage, CopyCommand, ListPaired, Probe, Suggest, Test } from '../src/ui/add-machine.ts'

/**
 * Add a machine… as data (`src/ui/add-machine.ts`): the address is tested first (`servers.check`, nothing spent),
 * the test names the pairing, a bare address asks for the one-time code, and pairing (`servers.add`) hands the page the
 * machine's name. The operations themselves are `servers-pairing.test.ts`.
 */
describe('Add a machine…', () => {
  const blank = { address: '', code: '', name: '' }
  const link = 'http://box.tail1234.ts.net:7340/#login=abcdefghijklmnopqrstu'

  it.effect('two open instances keep their own address, checks and error', () =>
    Effect.gen(function* () {
      const first = yield* Story.make(AddMachineDialogNoDeps, { id: 'machine-a', anchor: 'start-host', draft: blank, error: '' })
      const second = yield* Story.make(AddMachineDialogNoDeps, { id: 'machine-b', anchor: 'start-host', draft: blank, error: '' })
      first.resolve(Suggest, AddMachineMessage.Suggested({ machines: [], notes: [] }))
      first.resolve(ListPaired, AddMachineMessage.Listed({ servers: [] }))
      second.resolve(Suggest, AddMachineMessage.Suggested({ machines: [], notes: [] }))
      second.resolve(ListPaired, AddMachineMessage.Listed({ servers: [] }))
      first.send(AddMachineMessage.TypedAddress({ value: link }))
      first.send(AddMachineMessage.PressedTest()).expectExact(Test.make({ url: link }))
      first.resolve(Test, AddMachineMessage.Tested({ result: { url: 'http://box.tail1234.ts.net:7340', code: true, name: 'box' }, error: '' }))
      second.send(AddMachineMessage.PressedTest()).expectNone()
      assert.deepStrictEqual({ address: first.model.address, name: first.model.name, error: first.model.error }, { address: link, name: 'box', error: '' })
      assert.deepStrictEqual(
        { address: second.model.address, name: second.model.name, checked: second.model.checked },
        { address: '', name: '', checked: null },
        'the second popover kept its own empty draft',
      )
      assert.include(second.model.error, 'Paste the address')
    }),
  )

  it.effect('a pasted pairing link is tested, named after its host and paired without asking for a code', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(AddMachineDialogNoDeps, { id: 'machine', anchor: 'start-host', draft: blank, error: '' })
      s.resolve(Suggest, AddMachineMessage.Suggested({ machines: [], notes: [] }))
      s.resolve(ListPaired, AddMachineMessage.Listed({ servers: [] }))
      s.send(AddMachineMessage.TypedAddress({ value: link }))
      s.send(AddMachineMessage.PressedTest()).expectExact(Test.make({ url: link }))
      s.resolve(Test, AddMachineMessage.Tested({ result: { url: 'http://box.tail1234.ts.net:7340', code: true, name: 'box' }, error: '' }))
      assert.strictEqual(s.model.name, 'box')
      // Connect hands the pairing to the page, which runs it in the background (the add-flow council, r37 #7).
      s.send(AddMachineMessage.PressedPair()).emitted(
        AddMachineEvents.Connecting({ name: 'box', url: link, code: '', token: '', draft: { address: link, code: '', name: 'box' } }),
      )
    }),
  )

  it.effect('a bare address asks for its one-time code; a refused test or pairing stays open with the reason', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(AddMachineDialogNoDeps, { id: 'machine', anchor: 'start-host', draft: blank, error: '' })
      s.resolve(Suggest, AddMachineMessage.Suggested({ machines: [], notes: [] }))
      s.resolve(ListPaired, AddMachineMessage.Listed({ servers: [] }))
      s.send(AddMachineMessage.TypedAddress({ value: 'http://box:9' }))
      s.send(AddMachineMessage.PressedTest()).expectExact(Test.make({ url: 'http://box:9' }))
      s.resolve(Test, AddMachineMessage.Tested({ result: null, error: 'WebServerFailure: could not reach http://box:9' }))
      assert.include(s.model.error, 'could not reach')
      s.send(AddMachineMessage.TypedAddress({ value: 'http://box:7340' }))
      s.send(AddMachineMessage.PressedTest()).expectExact(Test.make({ url: 'http://box:7340' }))
      s.resolve(Test, AddMachineMessage.Tested({ result: { url: 'http://box:7340', code: false, name: 'box' }, error: '' }))
      s.send(AddMachineMessage.PressedPair()).expectNone()
      assert.include(s.model.error, 'one-time code')
      s.send(AddMachineMessage.TypedCode({ value: 'spent-code' }))
      s.send(AddMachineMessage.TypedName({ value: 'studio' }))
      s.send(AddMachineMessage.PressedPair()).emitted(
        AddMachineEvents.Connecting({
          name: 'studio',
          url: 'http://box:7340',
          code: 'spent-code',
          token: '',
          draft: { address: 'http://box:7340', code: 'spent-code', name: 'studio' },
        }),
      )
      // Closing (✕, Escape or a press outside the popover) keeps what was typed for the next open (r37 item 7).
      s.send(AddMachineMessage.PressedClose()).emitted(
        AddMachineEvents.Closed({ name: '', draft: { address: 'http://box:7340', code: 'spent-code', name: 'studio' } }),
      )
    }),
  )

  it.effect('a deployed Worker connects with its token: masked, handed to the page, and never kept in the draft', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(AddMachineDialogNoDeps, { id: 'machine', anchor: 'start-host', draft: blank, error: '' })
      s.resolve(Suggest, AddMachineMessage.Suggested({ machines: [], notes: [] }))
      s.resolve(ListPaired, AddMachineMessage.Listed({ servers: [] }))
      s.send(AddMachineMessage.TypedAddress({ value: 'https://threads.example.com' }))
      s.send(AddMachineMessage.PressedTest()).expectExact(Test.make({ url: 'https://threads.example.com' }))
      s.resolve(Test, AddMachineMessage.Tested({ result: { url: 'https://threads.example.com', code: false, name: 'threads' }, error: '' }))
      s.send(AddMachineMessage.PressedCredential({ kind: 'token' }))
      s.send(AddMachineMessage.PressedPair()).expectNone()
      assert.include(s.model.error, 'token the server was deployed with')
      s.send(AddMachineMessage.TypedToken({ value: ' deploy-token ' }))
      const draft = { address: 'https://threads.example.com', code: '', name: 'threads' }
      s.send(AddMachineMessage.PressedPair()).emitted(
        AddMachineEvents.Connecting({ name: 'threads', url: 'https://threads.example.com', code: '', token: 'deploy-token', draft }),
      )
      s.send(AddMachineMessage.PressedClose()).emitted(AddMachineEvents.Closed({ name: '', draft }))
      // Back to a code: the token is not sent with it.
      s.send(AddMachineMessage.PressedCredential({ kind: 'code' }))
      s.send(AddMachineMessage.TypedCode({ value: 'one-time' }))
      s.send(AddMachineMessage.PressedPair()).emitted(
        AddMachineEvents.Connecting({
          name: 'threads',
          url: 'https://threads.example.com',
          code: 'one-time',
          token: '',
          draft: { ...draft, code: 'one-time' },
        }),
      )
    }),
  )

  const tailnet = {
    machines: [
      { name: 'box-b', url: 'http://box-b.tail0000.ts.net:7340', source: 'tailscale', online: true, os: 'linux' },
      { name: 'box-c', url: 'http://box-c.tail0000.ts.net:7340', source: 'tailscale', online: false, os: 'windows' },
    ],
    notes: [],
  }

  it.effect('pressing a tailnet row fills address and name and tests the connection', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(AddMachineDialogNoDeps, { id: 'machine', anchor: 'start-host', draft: blank, error: '' })
      s.resolve(Suggest, AddMachineMessage.Suggested(tailnet))
      s.resolve(ListPaired, AddMachineMessage.Listed({ servers: [] }))
      assert.deepStrictEqual(
        s.model.suggestions.map(machine => machine.name),
        ['box-b', 'box-c'],
      )
      s.send(AddMachineMessage.PickedSuggestion({ url: 'http://box-b.tail0000.ts.net:7340', name: 'box-b' })).expectExact(
        Test.make({ url: 'http://box-b.tail0000.ts.net:7340' }),
      )
      assert.strictEqual(s.model.address, 'http://box-b.tail0000.ts.net:7340')
      assert.strictEqual(s.model.name, 'box-b')
      s.resolve(Test, AddMachineMessage.Tested({ result: { url: 'http://box-b.tail0000.ts.net:7340', code: false, name: 'box-b' }, error: '' }))
      assert.strictEqual(s.model.name, 'box-b', 'the picked name is kept')
    }),
  )

  it.effect('a source that cannot answer shows its note; opened with an address, the dialog tests it at once', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(AddMachineDialogNoDeps, { id: 'machine', anchor: 'start-host', draft: blank, error: '' })
      s.resolve(Suggest, AddMachineMessage.Suggested({ machines: [], notes: [{ source: 'tailscale', message: 'Tailscale is not installed here.' }] }))
      s.resolve(ListPaired, AddMachineMessage.Listed({ servers: [] }))
      assert.deepStrictEqual(s.model.notes, ['Tailscale is not installed here.'])
      const opened = yield* Story.make(AddMachineDialogNoDeps, {
        id: 'machine',
        anchor: 'start-host',
        draft: { ...blank, address: 'http://box-b.tail0000.ts.net:7340' },
        error: '',
      })
      assert.strictEqual(opened.model.address, 'http://box-b.tail0000.ts.net:7340')
      assert.strictEqual(opened.model.busy, 'testing')
      opened.resolve(Suggest, AddMachineMessage.Suggested({ machines: [], notes: [] }))
      opened.resolve(ListPaired, AddMachineMessage.Listed({ servers: [] }))
      opened.resolve(Test, AddMachineMessage.Tested({ result: { url: 'http://box-b.tail0000.ts.net:7340', code: false, name: 'box-b' }, error: '' }))
      assert.strictEqual(opened.model.name, 'box-b')
    }),
  )

  // Owner round 35 #1 (VS Code Remote-SSH's recent hosts, Tailscale's machine list, t3code's Add environment): the
  // dialog leads with the machines already paired, each with a live dot, then the tailnet's others, then the address.
  it.effect('lists the paired machines with a reachability dot; picking one closes on it, and the tailnet leaves them out', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(AddMachineDialogNoDeps, { id: 'machine', anchor: 'start-host', draft: blank, error: '' })
      s.resolve(Suggest, AddMachineMessage.Suggested(tailnet))
      s.resolve(ListPaired, AddMachineMessage.Listed({ servers: [{ name: 'box-b', url: 'http://box-b.tail0000.ts.net:7340' }] })).expectExact(
        Probe.make({ urls: ['http://box-b.tail0000.ts.net:7340'] }),
      )
      assert.deepStrictEqual(
        s.model.suggestions.map(machine => machine.name),
        ['box-c'],
        'a paired machine is listed once, under Your machines',
      )
      s.resolve(Probe, AddMachineMessage.Probed({ reached: [{ url: 'http://box-b.tail0000.ts.net:7340', ok: true }] }))
      assert.deepStrictEqual(s.model.reach, { 'http://box-b.tail0000.ts.net:7340': 'ok' })
      s.send(AddMachineMessage.PickedPaired({ name: 'box-b' })).emitted(AddMachineEvents.Closed({ name: 'box-b', draft: blank }))
    }),
  )

  it.effect('a pasted address is tested at once, and the other machine’s command copies from the dialog', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(AddMachineDialogNoDeps, { id: 'machine', anchor: 'start-host', draft: blank, error: '' })
      s.resolve(Suggest, AddMachineMessage.Suggested({ machines: [], notes: [] }))
      s.resolve(ListPaired, AddMachineMessage.Listed({ servers: [] }))
      s.send(AddMachineMessage.PastedAddress({ value: ` ${link} ` })).expectExact(Test.make({ url: link }))
      assert.strictEqual(s.model.busy, 'testing')
      s.resolve(Test, AddMachineMessage.Tested({ result: { url: 'http://box.tail1234.ts.net:7340', code: true, name: 'box' }, error: '' }))
      s.send(AddMachineMessage.PressedCopyCommand()).expectExact(CopyCommand.make({ text: 'notre web sign-in' }))
      s.resolve(CopyCommand, AddMachineMessage.CopiedCommand({ ok: true }))
      assert.isTrue(s.model.copied)
    }),
  )

  it.effect('reopened with the draft a dismissal kept, it restores the code and the name and tests the address again', () =>
    Effect.gen(function* () {
      const draft = { address: 'http://box:7340', code: 'spent-code', name: 'studio' }
      const s = yield* Story.make(AddMachineDialogNoDeps, { id: 'machine', anchor: 'start-host', draft, error: '' })
      assert.deepStrictEqual({ address: s.model.address, code: s.model.code, name: s.model.name, busy: s.model.busy }, { ...draft, busy: 'testing' })
      s.resolve(Suggest, AddMachineMessage.Suggested({ machines: [], notes: [] }))
      s.resolve(ListPaired, AddMachineMessage.Listed({ servers: [] }))
      s.resolve(Test, AddMachineMessage.Tested({ result: { url: 'http://box:7340', code: false, name: 'box' }, error: '' }))
      assert.strictEqual(s.model.name, 'studio', 'the name typed before is kept over the machine’s own')
      s.send(AddMachineMessage.PressedPair()).emitted(
        AddMachineEvents.Connecting({ name: 'studio', url: 'http://box:7340', code: 'spent-code', token: '', draft }),
      )
    }),
  )

  it.effect('opened after a background pairing was refused, it shows the refusal with the draft; Back keeps the draft', () =>
    Effect.gen(function* () {
      const draft = { address: 'http://box:7340', code: 'spent-code', name: 'studio' }
      const s = yield* Story.make(AddMachineDialogNoDeps, { id: 'machine', anchor: 'start-host', draft, error: 'WebServerFailure: refused the code' })
      assert.deepStrictEqual(
        { error: s.model.error, busy: s.model.busy },
        { error: 'WebServerFailure: refused the code', busy: '' },
        'no test hides the refusal',
      )
      s.resolve(Suggest, AddMachineMessage.Suggested({ machines: [], notes: [] }))
      s.resolve(ListPaired, AddMachineMessage.Listed({ servers: [] }))
      s.send(AddMachineMessage.PressedBack()).emitted(AddMachineEvents.WentBack({ draft }))
    }),
  )
})
