// What a plugin may do with `api.Schema` beside the page's own `Schema`, both ways. The page's side is what it hands a
// module: `api.urlState` encodes and decodes with it, and `api.ui.UiSchema` makes its unions with it.
export default api => {
  const S = api.Schema
  class Note extends S.Class('exchange/Note')({ id: S.String.pipe(S.brand('NoteId')), count: S.NumberFromString }) {}
  class Refused extends S.TaggedError()('ExchangeRefused', { reason: S.String }) {}

  const refusalOf = run => {
    try {
      run()
      return undefined
    } catch (error) {
      return error
    }
  }
  const note = new Note({ id: 'n1', count: 7 })

  // The page's `Schema` reads and writes the plugin's class, brand and typed error.
  const fields = { note: S.fromJsonString(Note), refused: S.fromJsonString(Refused) }
  const url = api.urlState.make({ plugin: 'schema-exchange', fields, defaults: { note, refused: new Refused({ reason: 'none' }) } })
  const carried = new URLSearchParams({
    [url.nameOf({ instance: '', name: 'note' })]: '{"id":"n2","count":"8"}',
    [url.nameOf({ instance: '', name: 'refused' })]: '{"_tag":"ExchangeRefused","reason":"full"}',
  })
  const read = url.decode({ instance: '', search: `?${carried}` })
  const pageRefusal = refusalOf(() => api.urlState.make({ plugin: 'schema-exchange', fields, defaults: { note: { id: 1 }, refused: 'no' } }))

  // The plugin's `Schema` reads and writes the page's own, one of them made around the plugin's class.
  const list = api.urlState.list
  const Message = api.ui.UiSchema.TaggedEnum({ Kept: { note: Note } })
  const kept = S.decodeUnknownSync(Message)({ _tag: 'Kept', note: { id: 'n3', count: '9' } })

  const outcome = {
    pageDecodesClass: read.note instanceof Note && read.note.id === 'n2' && read.note.count === 8,
    pageDecodesError: read.refused instanceof Refused && read.refused.reason === 'full',
    pageEncodesClass: Object.values(url.patch({ instance: '', values: { note: kept.note } })).includes('{"id":"n3","count":"9"}'),
    pluginKnowsPageRefusal: S.isSchemaError(pageRefusal),
    pluginKnowsPageSchema: S.isSchema(list) && S.isSchema(Message),
    pluginDecodesPage: S.decodeUnknownSync(list)('run,session').join('+') === 'run+session',
    pluginEncodesPage: S.encodeUnknownSync(list)(['run', 'session']) === 'run,session',
    pluginDecodesClassInPage: kept.note instanceof Note && kept.note.count === 9,
    pluginEncodesClassInPage: JSON.stringify(S.encodeUnknownSync(Message)(kept)) === '{"_tag":"Kept","note":{"id":"n3","count":"9"}}',
    pluginRefusesInPage: S.isSchemaError(refusalOf(() => S.decodeUnknownSync(Message)({ _tag: 'Kept', note: { id: 'n3', count: 9 } }))),
  }
  const failed = Object.entries(outcome).flatMap(([name, holds]) => (holds ? [] : [name]))

  // The component's model holds the plugin's class, and its message carries it through the page's loop.
  const Events = api.ui.UiSchema.TaggedEnum({})
  const Item = api.html.Html.component({ name: 'SchemaExchange', model: S.Struct({ note: Note }), message: Message, events: Events }).make({
    init: () => ({ note }),
    update: { Kept: ($, message) => $.set({ note: message.note }) },
    view: (h, state) =>
      h.button
        .attr('type', 'button')
        .attr('data-schema-exchange', failed.length === 0 ? 'ok' : failed.join(' '))
        .on('click', Message.Kept({ note: kept.note }))
        .children(`${state.note.id}: ${state.note.count}`),
  })
  return { component: Item, events: Events }
}
