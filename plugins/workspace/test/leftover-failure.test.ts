import { assert, describe, it } from '@effect/vitest'
import { leftoverFailure } from '@notrecode/leftovers/contracts'
import { GitCommandFailed, JjCommandFailed } from '../src/command-errors.ts'
import { WorkspaceInUse } from '../src/contracts.ts'

describe('leftoverFailure on workspace removal errors', () => {
  it('names what git said when its error carries no message', () => {
    const failure = leftoverFailure(
      new GitCommandFailed({
        command: 'git worktree remove /tmp/thread-x',
        exitCode: 128,
        stderr: "fatal: '/tmp/thread-x' contains modified or untracked files, use --force to delete it\n",
        hint: 'Check the worktree with `git status`.',
      }),
    )
    assert.strictEqual(failure.message, "fatal: '/tmp/thread-x' contains modified or untracked files, use --force to delete it")
    assert.strictEqual(failure.hint, 'Check the worktree with `git status`.')
  })

  it('names what jj said when its error carries no message', () => {
    const failure = leftoverFailure(
      new JjCommandFailed({
        command: 'jj workspace forget thread-x',
        exitCode: 1,
        stderr: 'Error: No such workspace: thread-x\n',
        hint: 'Run `jj workspace list`.',
      }),
    )
    assert.strictEqual(failure.message, 'Error: No such workspace: thread-x')
  })

  it('names the error itself when it has neither message nor output', () => {
    const failure = leftoverFailure(new WorkspaceInUse({ thread: 'x', path: '/tmp/thread-x', holders: ['run r1'], hint: 'Wait for the run to settle.' }))
    assert.strictEqual(failure.message, 'WorkspaceInUse')
    assert.strictEqual(failure.hint, 'Wait for the run to settle.')
  })

  it('keeps a message the error already has', () => {
    assert.strictEqual(leftoverFailure(new Error('disk full')).message, 'disk full')
  })
})
