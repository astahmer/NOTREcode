import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { PullRequestFileStatus, RepositoryFilePath } from '../domain/pull-request-files.ts'
import {
  ChangedImageUnavailableReason,
  PullRequestImageMediaType,
  PullRequestImageRef,
  PullRequestImageUnavailableReason,
} from '../domain/pull-request-image.ts'
import { PullRequestTarget } from '../domain/pull-request-target.ts'
import { PullRequestShownDiff } from './pull-request-shown-diff.ts'
import { pullRequestReadFailures } from './pull-request-read-outcomes.ts'

export const PullRequestImageInput = Schema.Struct({ pullRequest: PullRequestTarget, ...PullRequestImageRef.fields })
export type PullRequestImageInput = typeof PullRequestImageInput.Type

export const PullRequestImageOutput = Schema.TaggedUnion({
  Found: { mediaType: PullRequestImageMediaType, bytes: Schema.Uint8ArrayFromBase64 },
  Unavailable: { reason: PullRequestImageUnavailableReason },
  ...pullRequestReadFailures,
})
export type PullRequestImageOutput = typeof PullRequestImageOutput.Type

export const prCockpitPullRequestsImage = defineOperation({
  id: 'prCockpit.pullRequests.image',
  kind: 'query',
  exposure: ['ui'],
  description:
    'One image shown in the named text of a pull request: its description, or a comment with its id. For the PR Cockpit Pull request panel, whose page may load no other server’s images. The address only says which image of that text is meant: the forge’s own rendering of the text says where it is downloaded from, without credentials, from a closed list of servers. Unavailable with the reason from a closed list when the named text shows no such image or the download is refused; or a sign-in, not-found or forge failure outcome. Read-only.',
  input: PullRequestImageInput,
  output: PullRequestImageOutput,
})

export const ChangedImageShownDiff = PullRequestShownDiff
export type ChangedImageShownDiff = PullRequestShownDiff

export const PullRequestChangedImageInput = Schema.Struct({
  pullRequest: PullRequestTarget,
  shownDiff: ChangedImageShownDiff,
  path: RepositoryFilePath,
  previousPath: Schema.NullOr(RepositoryFilePath),
  status: PullRequestFileStatus,
})
export type PullRequestChangedImageInput = typeof PullRequestChangedImageInput.Type

export const PullRequestChangedImageSide = Schema.TaggedUnion({
  Image: { mediaType: PullRequestImageMediaType, bytes: Schema.Uint8ArrayFromBase64, byteSize: Schema.Int },
  Absent: {},
  Unavailable: { reason: ChangedImageUnavailableReason },
})
export type PullRequestChangedImageSide = typeof PullRequestChangedImageSide.Type

export const PullRequestChangedImageOutput = Schema.TaggedUnion({
  Found: { before: PullRequestChangedImageSide, after: PullRequestChangedImageSide },
  ...pullRequestReadFailures,
})
export type PullRequestChangedImageOutput = typeof PullRequestChangedImageOutput.Type

export const prCockpitPullRequestsChangedImage = defineOperation({
  id: 'prCockpit.pullRequests.changedImage',
  kind: 'query',
  exposure: ['ui'],
  description:
    'Both sides of an image file a pull request adds, changes, renames or deletes, for the PR Cockpit Files changed list: the old side at the merge base of all changes (or the parent of one commit) and the new side at the commit of the shown diff, each read from the pull request’s own repository and typed from its bytes, as an image, absent or unavailable with a reason; a sign-in, not-found or forge failure outcome when the whole read cannot run. Read-only.',
  input: PullRequestChangedImageInput,
  output: PullRequestChangedImageOutput,
})
