import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import type { Reporter, TestModule } from 'vitest/node'
import type { FileReport } from './detached.ts'

/**
 * One line per finished test file, as it finishes: a detached run that is cut keeps what it already proved, and a green
 * exit code is only believed when every requested file is here with its number of tests (detached.ts reads them).
 */
export default class DetachedReporter implements Reporter {
  onTestModuleStart(module: TestModule): void {
    this.write({ file: module.relativeModuleId, state: 'started', at: WallClock.currentTimeMillis() })
  }

  onTestModuleEnd(module: TestModule): void {
    const counts = { passed: 0, failed: 0, skipped: 0 }
    const reds: Array<string> = []
    for (const test of module.children.allTests()) {
      const state = test.result().state
      if (state === 'passed') counts.passed += 1
      else if (state === 'failed') {
        counts.failed += 1
        reds.push(test.fullName)
      } else counts.skipped += 1
    }
    const state = module.state() === 'failed' || counts.failed > 0 ? 'failed' : 'passed'
    this.write({ file: module.relativeModuleId, state, at: WallClock.currentTimeMillis(), ms: Math.round(module.diagnostic().duration), ...counts, reds })
  }

  private write(line: FileReport): void {
    process.stdout.write(`\n@@notre-file ${JSON.stringify(line)}\n`)
  }
}
