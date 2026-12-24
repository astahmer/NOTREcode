import { assert, describe, it } from '@effect/vitest'
import type { Command } from '@effect/ui'
import { ThreadViewMessage, ThreadViewPart, openThread } from '@notrecode/threads/web/thread-view-part'
import { maxPending } from '@notrecode/threads/web/attachments'

/**
 * Owner 2026-12-12: a message copied with its attachments and annotations, pasted back into the composer, puts its files in
 * the tray (their bytes, not the Markdown that names them) and its quoted passages back as annotations. The words are the
 * field's own paste; this is what the view does with the rest.
 */

/** What a Command was issued with; an `Interrupt` carries none. */
const argsOf = (command: Command.Command<unknown, unknown> | undefined) => (command === undefined || command._tag === 'Interrupt' ? undefined : command.args)

const thread = () => openThread(ThreadViewPart.init().model, 't1', 'Fix login', undefined)

const copied = (over: Partial<{ readonly files: ReadonlyArray<{ uri: string; name: string; mediaType: string; size: number }> }> = {}) => ({
  version: 1 as const,
  text: 'Here it is.',
  files: over.files ?? [{ uri: 'artifact:sha256:abc', name: 'shot.png', mediaType: 'image/png', size: 2048 }],
  quotes: [],
})

describe('files pasted into the composer', () => {
  const shot = new File(['a'], 'shot.png', { type: 'image/png' })
  const log = new File(['b'], 'log.txt', { type: 'text/plain' })
  const names = (model: ReturnType<typeof thread>) => model.arriving.map(entry => entry.file.name)

  const item = (name: string, mediaType: string) => ({ name, mediaType, size: 1, dataUrl: `data:${mediaType};base64,Yg==` })
  const pasted = (...files: ReadonlyArray<File>) =>
    files.reduce((model, file) => ThreadViewPart.update(model, ThreadViewMessage.GotFiles({ files: [file] })).model, thread())
  const landed = (model: ReturnType<typeof thread>, read: number, file: ReturnType<typeof item>) =>
    ThreadViewPart.update(model, ThreadViewMessage.AddedFiles({ read, items: [file], tooLarge: [], unreadable: [] })).model
  const pending = (model: ReturnType<typeof thread>) => model.pending.map(file => file.name)

  it('keep the order they were pasted in when a later one is read first', () => {
    const both = pasted(shot, log)
    assert.deepStrictEqual(names(both), ['shot.png', 'log.txt'])
    const early = landed(both, 2, item('log.txt', 'text/plain'))
    assert.deepStrictEqual(names(early), ['shot.png', 'log.txt'], 'the picture pasted first keeps the first place')
    assert.strictEqual(early.preparing, 2, 'a Send still waits for both')
    const done = landed(early, 1, item('shot.png', 'image/png'))
    assert.deepStrictEqual(names(done), [])
    assert.deepStrictEqual(pending(done), ['shot.png', 'log.txt'])
    assert.strictEqual(done.preparing, 0)
  })

  it('keep the number each picture showed while it was read', () => {
    const done = landed(
      landed(pasted(shot, new File(['c'], 'later.png', { type: 'image/png' })), 2, item('later.png', 'image/png')),
      1,
      item('shot.png', 'image/png'),
    )
    assert.deepStrictEqual(
      done.pending.map(file => [file.name, file.imageRef]),
      [
        ['shot.png', '@Image1'],
        ['later.png', '@Image2'],
      ],
    )
  })

  it('come in when the read before theirs fails', () => {
    const early = landed(pasted(shot, log), 2, item('log.txt', 'text/plain'))
    const failed = ThreadViewPart.update(early, ThreadViewMessage.FilesFailed({ read: 1, message: 'could not read the file' })).model
    assert.deepStrictEqual(names(failed), [])
    assert.deepStrictEqual(pending(failed), ['log.txt'])
    assert.strictEqual(failed.preparing, 0)
    assert.strictEqual(failed.error, 'could not read the file', 'the reason stays on screen')
  })

  const removed = (model: ReturnType<typeof thread>, file: File) => ThreadViewPart.update(model, ThreadViewMessage.RemovedArriving({ file })).model

  it('stay out when they are removed before their read ends, and a Send no longer waits for them', () => {
    const one = removed(pasted(shot, log), shot)
    assert.deepStrictEqual(names(one), ['log.txt'])
    assert.strictEqual(one.preparing, 1, 'only the text is still awaited')
    const late = landed(one, 1, item('shot.png', 'image/png'))
    assert.deepStrictEqual(pending(late), [])
    assert.strictEqual(late.preparing, 1, 'the late read ends nothing twice')
    const done = landed(late, 2, item('log.txt', 'text/plain'))
    assert.deepStrictEqual([pending(done), done.preparing, done.dropped], [['log.txt'], 0, []])
  })

  it('let a later one in when the one before it is removed', () => {
    const done = removed(landed(pasted(shot, log), 2, item('log.txt', 'text/plain')), shot)
    assert.deepStrictEqual([pending(done), done.preparing], [['log.txt'], 0])
  })

  it('say nothing of a failed read whose file was removed', () => {
    const failed = ThreadViewPart.update(removed(pasted(shot), shot), ThreadViewMessage.FilesFailed({ read: 1, message: 'could not read the file' })).model
    assert.deepStrictEqual([failed.error, failed.preparing], ['', 0])
  })

  it('leave the others of the same paste when one of them is removed', () => {
    const both = ThreadViewPart.update(thread(), ThreadViewMessage.GotFiles({ files: [shot, log] })).model
    const one = removed(both, shot)
    assert.strictEqual(one.preparing, 1)
    const items = [item('shot.png', 'image/png'), item('log.txt', 'text/plain')]
    const done = ThreadViewPart.update(one, ThreadViewMessage.AddedFiles({ read: 1, items, sources: [shot, log], tooLarge: [], unreadable: [] })).model
    assert.deepStrictEqual([pending(done), done.preparing, done.dropped], [['log.txt'], 0, []])
  })
})

describe('a message copied from this app and pasted into the composer', () => {
  it('reads its files back as pending attachments, and holds a Send pressed meanwhile like a paste of the files', () => {
    const stepped = ThreadViewPart.update(thread(), ThreadViewMessage.PastedCopy({ message: copied() }))
    assert.strictEqual(stepped.commands[0]?.name, 'RestoreCopied')
    assert.deepStrictEqual(argsOf(stepped.commands[0]), {
      threadId: 't1',
      files: [{ uri: 'artifact:sha256:abc', name: 'shot.png', mediaType: 'image/png', size: 2048 }],
    })
    assert.strictEqual(stepped.model.preparing, 1, 'the read is outstanding, so Send waits for it')
  })

  it('adds nothing for a copy that named no files, and no more than the composer still holds', () => {
    assert.deepStrictEqual(ThreadViewPart.update(thread(), ThreadViewMessage.PastedCopy({ message: copied({ files: [] }) })).commands, [])
    const full = {
      ...thread(),
      pending: Array.from({ length: maxPending }, () => ({ name: 'a.png', mediaType: 'image/png', size: 1, dataUrl: 'data:image/png;base64,AA==' })),
    }
    assert.deepStrictEqual(ThreadViewPart.update(full, ThreadViewMessage.PastedCopy({ message: copied() })).commands, [])
  })
})
