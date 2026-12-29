import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { PullRequestAction } from '../../../src/domain/pull-request-action.ts'
import { makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import {
  forgetRunningAction,
  initialRunningPullRequestActions,
  rememberRunningAction,
  runningActionFor,
  samePullRequestAction,
} from '../../../src/ui/pull-request-actions/running-pull-request-actions.ts'

const target = makePullRequestTarget(7)
const otherTarget = makePullRequestTarget(8)
const head = 'f3c2a1b0d9e8f7a6b5c4d3e2f1a0b9c8d7e6f5a4'
const squash = PullRequestAction.cases.merge.make({ method: 'squash', expectedHeadSha: head })
const rebase = PullRequestAction.cases.merge.make({ method: 'rebase', expectedHeadSha: head })
const revert = PullRequestAction.cases.revert.make({})

describe('running pull request actions', () => {
  it('keeps one running action for the pull request it was sent for, and removes only its own answer', () => {
    const afterSeven = rememberRunningAction(initialRunningPullRequestActions, target, squash)
    expect(runningActionFor(afterSeven, target)).toEqual(squash)
    expect(runningActionFor(afterSeven, otherTarget)).toBeNull()

    const afterEight = rememberRunningAction(afterSeven, otherTarget, revert)
    expect(runningActionFor(afterEight, target)).toEqual(squash)
    expect(runningActionFor(afterEight, otherTarget)).toEqual(revert)

    expect(forgetRunningAction(afterEight, target, rebase)).toBe(afterEight)
    const afterAnswer = forgetRunningAction(afterEight, target, squash)
    expect(runningActionFor(afterAnswer, target)).toBeNull()
    expect(runningActionFor(afterAnswer, otherTarget)).toEqual(revert)
    expect(forgetRunningAction(afterAnswer, target, squash)).toBe(afterAnswer)
  })

  it('tells two runs of an action apart when the method or expected head differs', () => {
    expect(samePullRequestAction(squash, squash)).toBe(true)
    expect(samePullRequestAction(squash, rebase)).toBe(false)
    expect(samePullRequestAction(squash, PullRequestAction.cases.ready.make({}))).toBe(false)
    expect(samePullRequestAction(revert, revert)).toBe(true)
  })
})
