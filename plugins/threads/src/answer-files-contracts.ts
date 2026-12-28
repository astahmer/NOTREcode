import { Schema } from 'effect'
import { maxAttachmentsPerMessage, MessagePart } from './follow-contracts.ts'

/** Only uploaded references can accompany an answer. Keep this projection out of the SDK's thread client. */
const parts = Schema.Union(MessagePart.members).pipe(Schema.toTaggedUnion('_tag'))
export const AnswerFile = parts.cases.AttachmentRef
export type AnswerFile = typeof AnswerFile.Type
/** One message carries an answer to its agent, so an answer takes as many files as a message. */
export const maxAnswerFiles = maxAttachmentsPerMessage
export const AnswerFileList = Schema.Array(AnswerFile).check(Schema.isMaxLength(maxAnswerFiles))
export const AnswerFiles = Schema.optionalKey(AnswerFileList)
