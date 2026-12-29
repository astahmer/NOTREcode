import '../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Schema } from 'effect'
import { PullRequestTextEdit } from '../../src/domain/pull-request-text-edit.ts'
import { PullRequestTextEditOutput, prCockpitPullRequestsEditText } from '../../src/contracts/pull-request-text-edit-contract.ts'

const decodeInput = Schema.decodeUnknownSync(Schema.toCodecJson(prCockpitPullRequestsEditText.input))
const decodeEdit = Schema.decodeUnknownSync(Schema.toCodecJson(PullRequestTextEdit))
const decodeOutput = Schema.decodeUnknownSync(Schema.toCodecJson(PullRequestTextEditOutput))

const target = { host: 'github.com', repository: 'octo-org/octo-repo', number: 7 }

describe('prCockpit.pullRequests.editText contract', () => {
  it('takes a pull request and a title or description edit with the exact text the person started from', () => {
    expect(decodeInput({ pullRequest: target, edit: { _tag: 'Title', title: 'New title', expectedTitle: 'Old title' } })).toEqual({
      pullRequest: target,
      edit: { _tag: 'Title', title: 'New title', expectedTitle: 'Old title' },
    })
    expect(decodeInput({ pullRequest: target, edit: { _tag: 'Description', body: '', expectedBody: 'Old body' } })).toEqual({
      pullRequest: target,
      edit: { _tag: 'Description', body: '', expectedBody: 'Old body' },
    })
  })

  it('refuses an empty title after trimming, and allows an empty description', () => {
    for (const title of ['', '   ', '\n\t']) {
      expect(() => decodeEdit({ _tag: 'Title', title, expectedTitle: '' })).toThrow()
    }
    expect(decodeEdit({ _tag: 'Description', body: '', expectedBody: '' })).toEqual({ _tag: 'Description', body: '', expectedBody: '' })
  })

  it('keeps GitHub’s length limits: title 256 characters and body 65536', () => {
    expect(decodeEdit({ _tag: 'Title', title: 'a'.repeat(256), expectedTitle: '' })).toMatchObject({ title: 'a'.repeat(256) })
    expect(() => decodeEdit({ _tag: 'Title', title: 'a'.repeat(257), expectedTitle: '' })).toThrow()
    expect(decodeEdit({ _tag: 'Description', body: 'a'.repeat(65_536), expectedBody: '' })).toMatchObject({ body: 'a'.repeat(65_536) })
    expect(() => decodeEdit({ _tag: 'Description', body: 'a'.repeat(65_537), expectedBody: '' })).toThrow()
  })

  it('keeps CRLF exactly as given, on both the new text and the expected text', () => {
    const edit = { _tag: 'Description' as const, body: 'one\r\ntwo', expectedBody: 'zero\r\none' }
    expect(decodeEdit(edit)).toEqual(edit)
  })

  it('carries each outcome as plain JSON', () => {
    for (const outcome of [
      { _tag: 'Done' as const },
      { _tag: 'ChangedOnForge' as const, current: 'Other text' },
      { _tag: 'NotPermitted' as const, message: 'no' },
      { _tag: 'Blocked' as const, message: 'not now' },
      { _tag: 'NotFound' as const, message: 'gone' },
    ]) {
      expect(decodeOutput(outcome)).toEqual(outcome)
    }
  })
})
