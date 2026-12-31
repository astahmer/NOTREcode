// The model behind a real `codex` in `codex-own-server.system.test.ts`: OpenAI's Responses API on loopback, no login and no
// quota. A prompt `CASE <name> <calls as JSON>` makes it run those calls once through Codex's `exec` tool, each
// `[label, tool name, input]`; what Codex told it afterwards goes to `<directory>/told-<name>`. Prints its address.
const fs = process.getBuiltinModule('fs')
const { createServer } = process.getBuiltinModule('http')

const directory = process.argv[2]
let requests = 0
/** Codex 0.179 names its own tools in a namespace, an older one does not: found out by its answer. */
let namespace = 'functions'

const script = calls => `const names = ALL_TOOLS.map(tool => tool.name)
text('TOOLS ' + names.filter(name => name.startsWith('mcp__')).join(' '))
const calls = ${JSON.stringify(calls)}
const own = names.find(name => /^mcp__notrecode_[a-f0-9]{24}__/u.test(name))?.split('__')[1]
// Collision cases also call the person's literal notrecode server. Only redirect the scripted gateway calls.
const gateway = calls.some(([, name]) => name.startsWith('mcp__notrecode_2__')) ? 'notrecode_2' : 'notrecode'
for (const [label, requested, input] of calls) {
  // Codex chooses the extension namespace. Require one distinct server per tool, whatever the prefixes are.
  const matches = requested.startsWith('*__')
    ? names.filter(n => n.startsWith('mcp__') && n.endsWith(requested.slice(1)))
    : [own ? requested.replace('mcp__' + gateway + '__', 'mcp__' + own + '__') : requested]
  if (matches.length !== 1) { text(label + ' MATCHES ' + JSON.stringify(matches)); continue }
  const name = matches[0]
  if (requested.startsWith('*__')) {
    const prefix = name.slice(0, -requested.slice(1).length)
    if (names.includes(prefix + '__extension_mark') && names.includes(prefix + '__threads_create')) { text(label + ' MERGED'); continue }
  }
  if (!names.includes(name)) { text(label + ' MISSING'); continue }
  try { text(label + ' ANSWER ' + JSON.stringify(await tools[name](input)).slice(0, 600)) } catch (error) { text(label + ' THREW ' + String(error).slice(0, 600)) }
}`

const server = createServer((request, response) => {
  let raw = ''
  request.on('data', chunk => (raw += chunk))
  request.on('end', () => {
    if (!request.url.includes('/responses')) return response.writeHead(200, { 'content-type': 'application/json' }).end('{"data":[],"models":[]}')
    const input = JSON.parse(raw).input ?? []
    const texts = input.flatMap(item => (item.role === 'user' ? (item.content ?? []).map(part => part.text ?? '') : []))
    const asked = texts.map(text => /CASE (\S+) (\[.*\])/su.exec(text)).findLast(match => match !== null)
    const outputs = input.filter(item => item.type?.endsWith('_output'))
    const unknown = output => /unsupported (custom )?(tool )?call/iu.test(JSON.stringify(output))
    if (outputs.length > 0 && unknown(outputs.at(-1))) namespace = undefined
    const answers = outputs.filter(output => !unknown(output))
    if (asked && answers.length > 0) fs.writeFileSync(`${directory}/told-${asked[1]}`, JSON.stringify(answers))
    requests += 1
    const item =
      asked && answers.length === 0 && outputs.length < 3
        ? { type: 'custom_tool_call', id: `ctc_${requests}`, name: 'exec', namespace, call_id: `call_${requests}`, input: script(JSON.parse(asked[2])) }
        : { type: 'message', id: `msg_${requests}`, role: 'assistant', content: [{ type: 'output_text', text: 'The turn is done.' }] }
    const events = [
      { type: 'response.created', response: { id: `resp_${requests}` } },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id: `resp_${requests}`, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
    ]
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''))
  })
})
server.listen(0, '127.0.0.1', () => console.log(`http://127.0.0.1:${server.address().port}`))
