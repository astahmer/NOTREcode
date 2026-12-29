import { Effect, Stream } from 'effect'
import type { FileSystem } from 'effect'
import { ChildProcess } from 'effect/process'
import type { ChildProcessSpawner } from 'effect/process'

// Only retain a digest. Command lines can contain private arguments.
export const listenerIdentity = (fs: FileSystem.FileSystem, spawner: ChildProcessSpawner.ChildProcessSpawner['Service']) => {
  const output = (program: string, args: string[]) =>
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(program, args, {
            stdin: 'ignore',
            stdout: 'pipe',
            stderr: 'ignore',
            extendEnv: false,
            env: { LC_ALL: 'C', PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
          }),
        )
        const result = yield* handle.stdout.pipe(Stream.decodeText(), Stream.mkString)

        return Number(yield* handle.exitCode) === 0 ? result.trim() : ''
      }),
    )
  return (pid: number, port: number) =>
    Effect.gen(function* () {
      if (pid <= 0 || port <= 0 || port > 65535) return null
      let identity: string
      if (yield* fs.exists('/proc/self/stat')) {
        const root = '/proc/' + pid
        const stat = yield* fs.readFileString(root + '/stat')
        const start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]
        const command = yield* fs.readFileString(root + '/cmdline')
        if (!start || !command) return null
        const address = '0100007F:' + port.toString(16).toUpperCase().padStart(4, '0')
        const table = yield* fs.readFileString(root + '/net/tcp')
        const inode = table
          .split('\n')
          .map(line => line.trim().split(/\s+/u))
          .find(row => row[1] === address && row[3] === '0A')?.[9]
        if (!inode) return null
        const descriptors = yield* fs.readDirectory(root + '/fd')
        const owned = yield* Effect.forEach(descriptors, fd => fs.readLink(root + '/fd/' + fd).pipe(Effect.orElseSucceed(() => '')), { concurrency: 8 })
        if (!owned.includes('socket:[' + inode + ']')) return null
        identity = start + ':' + command
      } else {
        const listener = yield* output('/usr/sbin/lsof', ['-nP', '-a', '-p', String(pid), '-i4TCP:' + port, '-sTCP:LISTEN', '-Fpn'])
        const fields = listener.split('\n')
        if (fields[0] !== 'p' + pid || !fields.includes('n127.0.0.1:' + port)) return null
        identity = yield* output('/bin/ps', ['-ww', '-p', String(pid), '-o', 'lstart=,command='])
        if (!identity) return null
      }
      const digest = yield* Effect.promise(() => globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([pid, port, identity]))))

      return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
    }).pipe(Effect.orElseSucceed(() => null))
}
