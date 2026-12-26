// A fake Claude Code CLI for title failure tests: it speaks the stream-json lines the real runtime reads.
const args = process.argv.slice(2)
const line = value => process.stdout.write(`${JSON.stringify(value)}\n`)

let input = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => {
  input += chunk
})
process.stdin.on('end', () => {
  const marker = prompt => input.includes(prompt)
  const mode =
    args.includes('--long-exit') || marker('LONG_EXIT_MARKER')
      ? 'long-exit'
      : marker('MULTILINE_EXIT_MARKER')
        ? 'multiline-exit'
        : marker('BLANK_STDERR_MARKER')
          ? 'blank-exit'
          : marker('PLACEHOLDER_INVALID_MARKER')
            ? 'placeholder-error'
            : marker('PLACEHOLDER_FAILED_MARKER')
              ? 'placeholder-failed'
              : 'reported'
  line({ type: 'system', subtype: 'init', session_id: 'sess-title', model: 'claude-haiku-9-9' })
  if (mode === 'long-exit') {
    process.stderr.write(`fake-title-cli: exited after reading ${input.length} bytes: ${'x'.repeat(300)}\n`)
    process.exit(3)
  }
  if (mode === 'multiline-exit') {
    process.stderr.write('fake-title-cli: starting the request\nfake-title-cli: retrying the request\n\nfake-title-cli: the model does not exist\n')
    process.exit(3)
  }
  if (mode === 'blank-exit') {
    process.stderr.write('\n\nfake-title-cli: could not list the models\n')
    process.exit(3)
  }
  if (mode === 'placeholder-error' || mode === 'placeholder-failed') {
    process.stderr.write('fake-title-cli: first diagnostic\nfake-title-cli: second diagnostic\n\nfake-title-cli: the model route is unavailable\n')
    line({
      type: 'result',
      subtype: 'success',
      is_error: true,
      result: mode === 'placeholder-failed' ? 'codex app-server reported the turn failed' : 'the Claude Code result reported an error',
      session_id: 'sess-title',
    })
    process.exitCode = 1
    return
  }
  process.stderr.write('[claude-code:unrecognized_model] {"model":"claude-haiku-9-9","query_source":"sdk"}\n')
  line({
    type: 'result',
    subtype: 'success',
    is_error: true,
    result: "There's an issue with the selected model (claude-haiku-9-9). It may not exist or you may not have access to it.",
    session_id: 'sess-title',
  })
  process.exitCode = 1
})
