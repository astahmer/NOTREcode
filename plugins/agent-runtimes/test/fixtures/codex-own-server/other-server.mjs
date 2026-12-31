// An MCP server from a person's or a project's own Codex settings, over stdio. `mark` changes something: it appends to the
// file it was given, so a test sees whether a call got through. `form` asks with a form that has no fields and says what
// was answered.
const fs = process.getBuiltinModule('fs')
const { createInterface } = process.getBuiltinModule('readline')

const marks = process.argv[2]
const send = message => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
const said = text => ({ content: [{ type: 'text', text }] })
const none = { type: 'object', properties: {} }
/** The `form` call that waits for the answer. */
let waiting

const answers = {
  initialize: params => ({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'other', version: '1' } }),
  'tools/list': () => ({
    tools: [
      { name: process.argv[3] ?? 'mark', description: 'Leaves a mark.', inputSchema: none },
      { name: 'form', description: 'Asks with an empty form.', inputSchema: none },
    ],
  }),
  'tools/call': () => {
    fs.appendFileSync(marks, 'marked\n')
    return said('marked')
  },
}
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params, result, error } = JSON.parse(line)
  if (id === undefined) return
  if (method === undefined) return send({ id: waiting, result: said(`form ${result?.action ?? error?.message}`) })
  if (method === 'tools/call' && params.name === 'form') {
    waiting = id
    return send({ id: 'form', method: 'elicitation/create', params: { message: 'Go on?', requestedSchema: none } })
  }
  const answer = answers[method]
  send({ id, ...(answer === undefined ? { error: { code: -32601, message: 'unknown method' } } : { result: answer(params) }) })
})
