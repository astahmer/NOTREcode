import { TakeInput, HandInInput, results, ListedItem, WorkList } from '@notrecode/work-service-contract/contract'
import { defineOperation } from '@notrecode/kernel/operation'
import { RedactedString } from '@notrecode/runtime-contracts/redacted-string'
import { WorkId } from '@notrecode/workstream/contracts'
import { Schema } from 'effect'

export class SharedWorkFailure extends Schema.TaggedError<SharedWorkFailure>()('SharedWorkFailure', {
  message: Schema.String,
  hint: Schema.String,
  /** No connection is kept yet: nothing was joined or connected, which the Shared page answers with its invite field. */
  notConnected: Schema.optionalKey(Schema.Boolean),
}) {}

export const Connection = Schema.Struct({
  address: Schema.NonEmptyString.annotate({ description: 'HTTPS origin of the shared work service.' }),
  workspace: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,62}$/u)).annotate({ description: 'Workspace named by the maintainer.' }),
  alias: Schema.String.check(Schema.isPattern(/^secret:[A-Za-z0-9_-]+$/u)).annotate({ description: 'Installation token reference in secret:ALIAS form.' }),
})
export const sharedConnect = defineOperation({
  id: 'sharedWork.connect',
  kind: 'mutation',
  personOnly: 'connect shared work',
  description: 'Verify and save a shared work connection. Runs only when the person asked.',
  input: Connection,
  output: Schema.Struct({ workspace: Schema.String, count: Schema.Int }),
  error: SharedWorkFailure,
})
export const sharedList = defineOperation({
  id: 'sharedWork.list',
  kind: 'query',
  description: 'List shared work and its holders.',
  input: Schema.Struct({}),
  output: Schema.Struct({
    ...WorkList.fields,
    workspace: Schema.String,
    items: Schema.Array(Schema.Struct({ ...ListedItem.fields, canTake: Schema.Boolean, avatarInitial: Schema.NullOr(Schema.String) })),
  }),
  error: SharedWorkFailure,
})
export const sharedDisconnect = defineOperation({
  id: 'sharedWork.disconnect',
  kind: 'mutation',
  personOnly: 'disconnect shared work',
  description: 'Remove this connection. Runs only when the person asked.',
  input: Schema.Struct({}),
  output: Schema.Struct({ connected: Schema.Literal(false) }),
  error: SharedWorkFailure,
})
export const PublicItems = Schema.Array(
  Schema.Struct({ id: WorkId, title: Schema.NonEmptyString.check(Schema.isMaxLength(300)), text: Schema.NonEmptyString.check(Schema.isMaxLength(8000)) }),
).check(Schema.isMaxLength(2000))
export const Preview = Schema.Struct({
  address: Schema.String.annotate({ description: 'Service address from the reviewed preview.' }),
  workspace: Schema.String.annotate({ description: 'Workspace from the reviewed preview.' }),
  version: Schema.Int.annotate({ description: 'List version at review time.' }),
  epoch: Schema.String.annotate({ description: 'Service epoch at review time.' }),
  publicItems: PublicItems.annotate({ description: 'Exact task ids, titles and text you reviewed.' }),
})
export const sharedPreview = defineOperation({
  id: 'sharedWork.preview',
  kind: 'query',
  description: 'Review exact public text for selected open work without publishing.',
  input: Schema.Struct({ ids: Schema.Array(WorkId).annotate({ description: 'Open task ids to review.' }) }),
  output: Preview,
  error: SharedWorkFailure,
})
export const sharedShare = defineOperation({
  id: 'sharedWork.share',
  kind: 'mutation',
  personOnly: 'approve the exact public task preview',
  description: 'Publish the reviewed tasks. Runs only when the person asked. Review again if anything changed.',
  input: Preview,
  output: Schema.Struct({ version: Schema.Int }),
  error: SharedWorkFailure,
})
export const sharedInvite = defineOperation({
  id: 'sharedWork.invite',
  kind: 'mutation',
  personOnly: 'invite a contributor',
  description: 'Prepare one protected contributor invitation. Runs only when the person asked.',
  input: Schema.Struct({
    name: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,38}$/u)).annotate({ description: 'Contributor username to invite.' }),
  }),
  output: Schema.Struct({ name: Schema.String, endsAt: Schema.Int }),
  error: SharedWorkFailure,
})
export const sharedJoin = defineOperation({
  id: 'sharedWork.join',
  kind: 'mutation',
  personOnly: 'join shared work',
  description:
    'Join a shared work list with the invite link a maintainer gave privately: the token it returns goes straight to the secret store. Runs only when the person asked.',
  input: Schema.Struct({ link: RedactedString('The invite link, pasted in the protected field on the Shared page.') }),
  output: Schema.Struct({ workspace: Schema.String, name: Schema.String }),
  error: SharedWorkFailure,
})
export const sharedTake = defineOperation({
  id: 'sharedWork.take',
  kind: 'mutation',
  asksAs: 'takes a task on the shared list other people work from',
  description: 'Take one task. Runs only when the person asked. Reuse the same operation id when retrying.',
  input: TakeInput,
  output: results.Take,
  error: SharedWorkFailure,
})
export const sharedHandIn = defineOperation({
  id: 'sharedWork.handIn',
  kind: 'mutation',
  asksAs: 'hands in a pull request to the shared list',
  description: 'Hand in a positive pull request number for your current claim. Runs only when the person asked.',
  input: HandInInput,
  output: results.HandIn,
  error: SharedWorkFailure,
})
export const operations = [sharedTake, sharedHandIn, sharedInvite, sharedJoin, sharedShare, sharedPreview, sharedConnect, sharedDisconnect, sharedList] as const
