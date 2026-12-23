import { Schema } from 'effect'

export class RemoteTestFailure extends Schema.TaggedError<RemoteTestFailure>()('RemoteTestFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}
