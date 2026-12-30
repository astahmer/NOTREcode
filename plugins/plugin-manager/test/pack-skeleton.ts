import { Effect, FileSystem, Path, Schema } from 'effect'
import { PackDocument } from '../src/contracts.ts'

/** The folder of a pack the repository ships under `packs/`: a configuration of built-in plugins, never a fork. */
export const packFolder = (path: Path.Path, name: string) => path.join(import.meta.dirname, '..', '..', '..', 'packs', name)

/** Reads a shipped pack's document and README together, so a test can assert the two say the same thing. */
export const decodePack = Effect.fn('decode shipped pack')(function* (folder: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const text = yield* fs.readFileString(path.join(folder, 'notrecode.pack.json'))
  const readme = yield* fs.readFileString(path.join(folder, 'README.md'))
  const document = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(PackDocument))(text)

  return { document, readme }
})
