import { Option, Schema } from 'effect'

/**
 * What a warm session's CLI waits on: each `control_request` it printed that nobody answered yet. The keeper ends a CLI
 * left with one and with nobody attached (`unansweredMs`): its answer can only come from a server.
 */

const Frame = Schema.Struct({
  type: Schema.Literals(['control_request', 'control_cancel_request', 'control_response', 'result']),
  request_id: Schema.optionalKey(Schema.String),
  response: Schema.optionalKey(Schema.Struct({ request_id: Schema.optionalKey(Schema.String) })),
})
const decodeFrame = Schema.decodeUnknownOption(Schema.fromJsonString(Frame))

export const makeOpenAsks = () => {
  const open = new Set<string>()

  return {
    /** A line the CLI printed: it asks, takes an ask back, or ended the turn it asked in. */
    printed: (line: string) => {
      const frame = Option.getOrUndefined(decodeFrame(line))
      if (frame?.type === 'result') open.clear()
      if (frame?.request_id === undefined) return
      if (frame.type === 'control_request') open.add(frame.request_id)
      if (frame.type === 'control_cancel_request') open.delete(frame.request_id)
    },
    /** What a server wrote to the CLI's stdin, one or more lines: an answer closes its ask. */
    written: (text: string) => {
      if (open.size === 0) return
      for (const line of text.split('\n')) {
        const frame = Option.getOrUndefined(decodeFrame(line))
        if (frame?.type === 'control_response' && frame.response?.request_id !== undefined) open.delete(frame.response.request_id)
      }
    },
    waiting: () => open.size > 0,
  }
}
