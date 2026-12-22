import { Option, Schema } from 'effect'
import { emptyLeaseBook, StoreCommand, type StoreEvent, StoreModel, StoreState } from './landing-store-model.ts'

/**
 * The landing store's server side, for any host that keeps the state in one serialized cell (a Durable Object, later a
 * notrecode server): decode the posted command, apply it at the server's clock, save state and rows in one synchronous
 * step, answer with the command's own result schema. Synchronous on purpose: a Durable Object runs it with no await
 * between the read and the write, so two hosts' commands never interleave. Only `effect` and the model are imported.
 */

/** Where one queue's state lives: the encoded state, and an append-only log of the ledger rows it wrote. */
export interface StoreCell {
  readonly load: () => string | undefined
  readonly save: (input: { readonly state: string; readonly events: ReadonlyArray<StoreEvent>; readonly now: number }) => void
}

const decodeCommand = Schema.decodeUnknownOption(Schema.fromJsonString(StoreCommand))
const decodeState = Schema.decodeUnknownSync(Schema.fromJsonString(StoreState))
const encodeState = Schema.encodeSync(Schema.fromJsonString(StoreState))

const initialState: StoreState = { lines: [], nextSeq: 1, book: emptyLeaseBook }

export const answerCommand = (input: { readonly cell: StoreCell; readonly now: number; readonly body: string }) => {
  const command = decodeCommand(input.body)
  if (Option.isNone(command)) return { status: 400, body: JSON.stringify({ message: 'the body is not a landing store command' }) }
  const stored = input.cell.load()
  const step = StoreModel.applyCommand(stored === undefined ? initialState : decodeState(stored), input.now, command.value)
  input.cell.save({ state: encodeState(step.state), events: step.events, now: input.now })

  return { status: 200, body: JSON.stringify(step.result) }
}
