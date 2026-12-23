import { assert, describe, it } from '@effect/vitest'
import { nodeImports, type NodeReach } from '../rules/node-imports.ts'

const reaches = (part: keyof NodeReach, text: string, path = 'plugins/a/src/b.ts') => (nodeImports.scan({ path, text })?.[part].length ?? 0) > 0

describe('what a source reaches of Node', () => {
  it('the platform-node pattern sees an import, a dynamic import and a require', () => {
    const flagged = [
      "import * as NodeSocket from '@effect/platform-node/NodeSocket'",
      "import type { HttpAgentOptions } from '@effect/platform-node/NodeHttpClient'",
      "const socket = await import('@effect/platform-node/NodeSocketServer')",
      'const runtime = require("@effect/platform-node/NodeRuntime")',
    ]
    const allowed = [
      "// Defaults to `@effect/platform-node`'s WebSocket server.",
      "import * as Host from '@notrecode/host'",
      "import { NodeSocket } from './node.ts'",
    ]
    assert.deepStrictEqual(
      flagged.filter(text => !reaches('platform', text)),
      [],
    )
    assert.deepStrictEqual(
      allowed.filter(text => reaches('platform', text)),
      [],
    )
  })
  it('the process pattern tells the global from a child-process handle', () => {
    const flagged = [
      'globalThis.process.env',
      'process.argv.slice(2)',
      'process.exit(1)',
      'globalThis.process.exitCode = 1',
      "process.on('SIGINT', f)",
      'process.cwd()',
    ]
    const allowed = [
      'handle.process.kill()',
      'process.kill({ killSignal })',
      'process.stdin',
      'process.pid ?? null',
      'record.process.status',
      'process.exitCode.pipe(f)',
    ]
    assert.deepStrictEqual(
      flagged.filter(text => !reaches('process', text)),
      [],
    )
    assert.deepStrictEqual(
      allowed.filter(text => reaches('process', text)),
      [],
    )
  })
  it('the import pattern sees a bare built-in, not only a `node:` name', () => {
    const flagged = [`node -p 'require("os").arch()'`, "import { readFileSync } from 'fs'", "const vm = require('vm')", "await import('node:path')"]
    const allowed = ["import { readFile } from './fs.ts'", 'process.arch', "from '@notrecode/host'"]
    assert.deepStrictEqual(
      flagged.filter(text => !reaches('builtins', text)),
      [],
    )
    assert.deepStrictEqual(
      allowed.filter(text => reaches('builtins', text)),
      [],
    )
  })
  it('a pty binding counts, by either name', () => {
    assert.isTrue(reaches('pty', "await import('@lydell/node-pty')"))
    assert.isTrue(reaches('pty', "import { spawn } from 'node-pty'"))
    assert.isFalse(reaches('pty', "import { openPty } from './pty.ts'"))
  })

  it('tests may read the process global, and only plugin library code is held to the platform-node list', () => {
    assert.isFalse(reaches('process', 'process.argv', 'plugins/a/test/b.ts'))
    const socket = "import * as NodeSocket from '@effect/platform-node/NodeSocket'"
    for (const path of ['plugins/a/src/worker-main.ts', 'plugins/a/src/node.ts', 'plugins/a/test/b.ts', 'packages/a/src/b.ts'])
      assert.isFalse(reaches('platform', socket, path), path)
  })
})
