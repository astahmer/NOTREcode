import { Console, Effect } from 'effect'
import { spawnPty } from '../../src/supervisor/pty.ts'

/**
 * One terminal session through the supervisor's pty adapter, in whatever runtime runs this file (`node` or `bun`): the
 * shell prints its size, waits for a line, prints what it read and its size again, and exits 7. The keys and the resize
 * are sent only once the first size arrived, so they prove input and a resize after spawn reach the child. Prints one
 * JSON line `{ runtime, output, exitCode }`.
 */
const script = 'stty size; read line; echo "got:$line"; stty size; [ -t 0 ] && [ -t 1 ] && echo both-tty; exit 7'

const session = Effect.gen(function* () {
  const pty = yield* spawnPty({ command: script, cwd: '/', env: { PATH: '/usr/bin:/bin' }, cols: 91, rows: 33 })
  let output = ''
  let answered = false
  const exitCode = yield* Effect.callback<number | null>(resume => {
    pty.onData(data => {
      output += data
      if (answered || !output.includes('33 91')) return
      answered = true
      pty.resize({ cols: 100, rows: 40 })
      pty.write('hello\r')
    })
    pty.onExit(exit => resume(Effect.succeed(exit.exitCode)))
  })
  yield* Console.log(JSON.stringify({ runtime: 'Bun' in globalThis ? 'bun' : 'node', output, exitCode }))
})

Effect.runPromise(Effect.scoped(session)).catch(error => Effect.runPromise(Console.error(String(error))))
