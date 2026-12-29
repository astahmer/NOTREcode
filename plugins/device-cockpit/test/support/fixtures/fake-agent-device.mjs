/* oxlint-disable no-restricted-imports -- a child script tests spawn, with no Effect runtime: it writes its daemon registration */
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
const logPath = process.env.FAKE_AGENT_DEVICE_LOG

const record = extra => {
  if (!logPath) {
    return
  }
  appendFileSync(logPath, `${JSON.stringify({ argv: args, env: process.env, ...extra })}\n`)
}

const flagValue = name => {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : undefined
}

if (args[0] === 'devices') {
  const exitCode = Number(process.env.FAKE_AGENT_DEVICES_EXIT ?? '0')
  record({ kind: 'devices' })
  if (exitCode !== 0) {
    process.exit(exitCode)
  }
  const stateDir = process.env.AGENT_DEVICE_STATE_DIR
  const port = process.env.FAKE_AGENT_DAEMON_PORT
  const token = process.env.FAKE_AGENT_DAEMON_TOKEN
  if (!stateDir || !port || !token) {
    process.exit(2)
  }
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  writeFileSync(
    join(stateDir, 'daemon.json'),
    JSON.stringify({
      pid: Number(process.env.FAKE_AGENT_DAEMON_PID ?? String(process.pid)),
      httpPort: Number(port),
      port: 0,
      transport: 'http',
      processStartTime: 'fake-start-time',
      stateDir,
      token,
      version: process.env.FAKE_AGENT_VERSION ?? '0.22.0',
    }),
    { mode: 0o600 },
  )
  process.stdout.write('{"success":true,"data":{}}\n')
  process.exit(0)
}

if (args[0] === 'daemon' && args[1] === 'stop') {
  const stateDir = flagValue('--state-dir') ?? process.env.AGENT_DEVICE_STATE_DIR
  record({ kind: 'daemon-stop' })
  const exitCode = Number(process.env.FAKE_AGENT_STOP_EXIT ?? '0')
  if (exitCode === 0 && stateDir) {
    rmSync(join(stateDir, 'daemon.json'), { force: true })
  }
  process.exit(exitCode)
}

record({ kind: 'command' })
const hangMs = Number(process.env.FAKE_AGENT_HANG_MS ?? '0')
if (Number.isFinite(hangMs) && hangMs > 0) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, hangMs)
}
if (process.env.FAKE_AGENT_PRINT) {
  process.stdout.write(`${JSON.stringify({ argv: args })}\n`)
}
process.exit(Number(process.env.FAKE_AGENT_EXIT ?? '0'))
