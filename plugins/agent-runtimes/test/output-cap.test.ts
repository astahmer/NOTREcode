import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { cutOutput, launchOutputCap, outputCapAnswer } from '../src/output-cap.ts'

const path = '/scratch/output-cap/s1/0001.txt'
/** The start, the marker line and the end of a cut: the marker is the one line that starts with `[CUT:`. */
const partsOf = (text: string) => {
  const start = text.indexOf('[CUT:')
  const end = text.indexOf('\n', start)
  // The head keeps its own line end: the test data cuts at line ends, so the cut adds none before the marker.
  return { head: text.slice(0, start), marker: text.slice(start, end), tail: text.slice(end + 1) }
}
const lines = (count: number, width: number) => Array.from({ length: count }, (_, index) => `line ${index + 1} ${'x'.repeat(width)}`).join('\n')

describe('a Bash result over the cap is cut to its start and its end', () => {
  it('is left as it is at the cap and below it', () => {
    assert.isUndefined(cutOutput('short\n', 4000, path))
    const atCap = 'a'.repeat(4000)
    assert.isUndefined(cutOutput(atCap, 4000, path))
  })

  it('keeps the first three eighths and the last five eighths of the cap, cut at line ends, with one marker line between', () => {
    const text = lines(400, 40)
    const cut = cutOutput(text, 4000, path)
    assert.isDefined(cut)
    if (cut === undefined) return
    const { head, marker, tail } = partsOf(cut.text)
    assert.isTrue(text.startsWith(head), 'the head is the start of the result, cut at a line end')
    assert.isTrue(text.endsWith(`\n${tail}`), 'the tail is the end of the result')
    assert.isAtMost(head.length, (3 * 4000) / 8)
    assert.isAtLeast(head.length, (3 * 4000) / 8 - 60)
    assert.isAtMost(tail.length, (5 * 4000) / 8)
    assert.match(
      marker,
      /^\[CUT: \d+ characters \(lines \d+-\d+\) left out here\. Start and end are shown\. Full text: \/scratch\/output-cap\/s1\/0001\.txt\. Do not read the whole file\. Search it: grep -n "<word>" \/scratch\/output-cap\/s1\/0001\.txt, or read up to 80 lines: sed -n '\d+,\d+p' \/scratch\/output-cap\/s1\/0001\.txt\]$/,
    )
  })

  it('states the true count of characters and lines left out', () => {
    const text = lines(400, 40)
    const cut = cutOutput(text, 4000, path)
    assert.isDefined(cut)
    if (cut === undefined) return
    const { head, marker, tail } = partsOf(cut.text)
    const left = text.length - head.length - tail.length
    assert.include(marker, `[CUT: ${left} characters`)
    assert.strictEqual(cut.characters, left)
    const first = Number(/\(lines (\d+)-/.exec(marker)?.[1])
    const last = Number(/-(\d+)\) left out/.exec(marker)?.[1])
    assert.deepStrictEqual(cut.lines, [first, last])
    assert.strictEqual(text.split('\n')[first - 1]?.startsWith(head.split('\n').pop() ?? '\u0000'), true)
  })

  it('cuts one line of 100,000 characters inside the line', () => {
    const text = 'y'.repeat(100_000)
    const cut = cutOutput(text, 4000, path)
    assert.isDefined(cut)
    if (cut === undefined) return
    assert.deepStrictEqual(cut.lines, [1, 1])
    assert.strictEqual(cut.characters, 100_000 - 4000)
    assert.isAtMost(cut.text.length, 4000 + 400)
  })

  it('never cuts a character in two, at either cut', () => {
    const emoji = '😀'
    const text = `${emoji.repeat(3000)}\n${'é'.repeat(3000)}`
    const cut = cutOutput(text, 4001, path)
    assert.isDefined(cut)
    if (cut === undefined) return
    for (const unit of cut.text) assert.isFalse(unit.length === 1 && unit.charCodeAt(0) >= 0xd800 && unit.charCodeAt(0) <= 0xdfff, 'a lone surrogate')
    assert.isTrue(cut.text.startsWith(emoji))
    assert.isTrue(cut.text.endsWith('é'))
  })

  it('cuts at the cap plus one just the same', () => {
    const text = lines(400, 40).slice(0, 4001)
    assert.isDefined(cutOutput(text, 4000, path))
  })
})

/** A Bash hook payload with the fields Claude Code sends; every `tool_response` field must come back. */
const payloadOf = (stdout: string, command = 'cat big.log') =>
  JSON.stringify({ tool_input: { command }, tool_response: { stdout, stderr: '', interrupted: false, isImage: false, noOutputExpected: false } })
const folder = '/scratch/output-cap/s1'

describe('the hook answers a Bash result only after its full text is written', () => {
  it.effect('a failed write passes the result through untouched', () =>
    Effect.gen(function* () {
      const answer = yield* outputCapAnswer(payloadOf('a'.repeat(5000)), { cap: 4000, folder }, () => Effect.fail(new Error('disk full')))
      assert.isUndefined(answer, 'no full text, no cut')
    }),
  )

  it.effect('the full text is written first, and the answer names the file it went to', () =>
    Effect.gen(function* () {
      const text = lines(200, 40)
      const written: string[] = []
      const answer = yield* outputCapAnswer(payloadOf(text), { cap: 4000, folder }, full =>
        Effect.sync(() => {
          written.push(full)
          return `${folder}/0001.txt`
        }),
      )
      assert.deepStrictEqual(written, [text], 'the whole result is saved, unchanged')
      assert.isDefined(answer)
      if (answer === undefined) return
      const response = answer.hookSpecificOutput.updatedToolOutput
      assert.include(response.stdout, `Full text: ${folder}/0001.txt`)
      // SAFETY: the hook keeps every field of the tool response; the test checks the two fields it was given.
      const kept = response as unknown as { readonly isImage: boolean; readonly stderr: string }
      assert.deepStrictEqual(
        { isImage: kept.isImage, stderr: kept.stderr },
        { isImage: false, stderr: '' },
        'the other fields of the response are given back as they were',
      )
    }),
  )

  it.effect('a result under the cap, or a command that already reads the folder, is not cut and not saved', () =>
    Effect.gen(function* () {
      const saved: string[] = []
      const save = (full: string) => Effect.sync(() => (saved.push(full), '/x'))
      assert.isUndefined(yield* outputCapAnswer(payloadOf('short'), { cap: 4000, folder }, save))
      assert.isUndefined(yield* outputCapAnswer(payloadOf('b'.repeat(9000), `sed -n 1,80p ${folder}/0001.txt`), { cap: 4000, folder }, save))
      assert.deepStrictEqual(saved, [], 'nothing is written for them')
    }),
  )
})

describe('what the hook never cuts, and what it keeps of a cut', () => {
  const failedPayload = (stdout: string, event = 'PostToolUse') =>
    JSON.stringify({
      hook_event_name: event,
      tool_input: { command: 'failing | tail' },
      tool_response: { stdout, stderr: 'boom', interrupted: false, isImage: false, noOutputExpected: false },
    })

  it.effect('a failed command over the cap comes back unchanged: its failure event is never cut', () =>
    Effect.gen(function* () {
      const saved: string[] = []
      const save = (full: string) => Effect.sync(() => (saved.push(full), '/x'))
      const failed = lines(200, 40)
      assert.isUndefined(yield* outputCapAnswer(failedPayload(failed, 'PostToolUseFailure'), { cap: 4000, folder }, save), 'a failure is left whole')
      assert.deepStrictEqual(saved, [], 'nothing is written for a failed command')
    }),
  )

  it.effect('an interrupted command over the cap is left whole too', () =>
    Effect.gen(function* () {
      const interrupted = JSON.stringify({
        hook_event_name: 'PostToolUse',
        tool_input: { command: 'sleep-forever' },
        tool_response: { stdout: lines(200, 40), stderr: '', interrupted: true, isImage: false, noOutputExpected: false },
      })
      assert.isUndefined(yield* outputCapAnswer(interrupted, { cap: 4000, folder }, () => Effect.succeed('/x')))
    }),
  )

  it.effect('a command that prints an error and still exits 0 is cut, and the last lines survive the cut', () =>
    Effect.gen(function* () {
      const text = `${lines(180, 40)}\nERROR: the last step failed\nfinal line`
      const answer = yield* outputCapAnswer(failedPayload(text), { cap: 4000, folder }, () => Effect.succeed(`${folder}/0001.txt`))
      assert.isDefined(answer)
      if (answer === undefined) return
      const stdout = String(answer.hookSpecificOutput.updatedToolOutput.stdout)
      assert.include(stdout, 'ERROR: the last step failed\nfinal line', 'the end of the output is kept, last lines included')
      assert.isTrue(stdout.length < text.length, 'and the middle is cut')
    }),
  )

  it.effect('a result the CLI already saved to a file is left alone', () =>
    Effect.gen(function* () {
      const saved: string[] = []
      const own = `${lines(200, 40)}\n<persisted-output>Full output saved to /x/1.txt</persisted-output>`
      assert.isUndefined(yield* outputCapAnswer(payloadOf(own), { cap: 4000, folder }, full => Effect.sync(() => (saved.push(full), '/x'))))
      assert.deepStrictEqual(saved, [], 'the CLI kept it: nothing is written or cut')
    }),
  )
})

describe('the cap a launch runs with, per session', () => {
  it('with the trial running: the thread’s own value, then the cap the session kept, then the cap drawn for a new session, then the installation’s', () => {
    assert.strictEqual(launchOutputCap({ thread: 8000, trial: true, stored: 4000, drawn: 12000, installation: 0 }), 8000)
    assert.strictEqual(launchOutputCap({ trial: true, stored: 4000, drawn: 12000, installation: 0 }), 4000)
    assert.strictEqual(launchOutputCap({ trial: true, drawn: 12000, installation: 0 }), 12000)
    assert.strictEqual(launchOutputCap({ trial: true, installation: 6000 }), 6000)
    assert.strictEqual(launchOutputCap({ trial: false }), 0, 'off when nothing says otherwise')
  })

  it('a thread value of 0 wins over a drawn value', () => {
    assert.strictEqual(launchOutputCap({ thread: 0, trial: true, drawn: 12000, installation: 8000 }), 0)
  })

  it('trial removed or stopped (trial false): a session that drew 12000 runs without that cap, and a later installation value reaches it', () => {
    // The turn passes `trial: false` when the trial is removed or stopped, so a kept value counts for nothing.
    assert.strictEqual(launchOutputCap({ trial: false, stored: 12000, installation: 0 }), 0)
    assert.strictEqual(launchOutputCap({ trial: false, stored: 12000, installation: 8000 }), 8000)
  })

  it('no trial and no thread value: the installation’s value reaches the session, and a drawn value is never used', () => {
    assert.strictEqual(launchOutputCap({ trial: false, installation: 8000 }), 8000)
    assert.strictEqual(launchOutputCap({ trial: false, drawn: 12000, installation: 0 }), 0)
  })

  it('a drawn 0 is a cap of 0 (off) that the session keeps', () => {
    assert.strictEqual(launchOutputCap({ trial: true, drawn: 0, installation: 8000 }), 0)
    assert.strictEqual(launchOutputCap({ trial: true, drawn: 8000, installation: 0 }), 8000)
  })
})
