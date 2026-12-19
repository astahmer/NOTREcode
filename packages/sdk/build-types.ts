// Emits the declarations of `@notrecode/sdk/bundled` next to `dist/index.mjs`, so a project outside the workspace types
// a script against the bundle with nothing but `dist/`. Only the façade and the generated registry it reads are emitted,
// each by oxc's isolated declarations (no type checker, no per-package build): they import nothing outside themselves,
// which `test/bundled-types.system.test.ts` proves. `build.ts` runs it after the bundle.
import { Effect, FileSystem, Path, Schema } from 'effect'
import { isolatedDeclarationSync } from 'rolldown/experimental'

class DeclarationEmitFailed extends Schema.TaggedError<DeclarationEmitFailed>()('DeclarationEmitFailed', {
  file: Schema.String,
  errors: Schema.Array(Schema.String),
}) {
  override get message(): string {
    return `${this.file} is not isolated-declarations clean: ${this.errors.join('; ')}. Annotate the export it names.`
  }
}

/** Each source of the declared surface and the `.d.mts` it becomes under `dist/`. */
const declaredSurface = [
  { source: 'src/bundled.ts', output: 'index.d.mts' },
  { source: 'src/registry.ts', output: 'registry.d.mts' },
  { source: 'src/generated/operations.ts', output: 'generated/operations.d.mts' },
] as const

/** `./registry.ts` → `./registry.mjs`: TypeScript resolves it to the emitted `registry.d.mts`. */
const relinked = (code: string) => code.replaceAll(/(from\s+['"]\.{1,2}\/[^'"]+)\.ts(['"])/gu, '$1.mjs$2')

export const emitBundledTypes = Effect.fn('sdk types emit')(function* (input: { readonly dist: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = path.dirname(yield* path.fromFileUrl(new URL(import.meta.url)))
  yield* Effect.forEach(declaredSurface, entry =>
    Effect.gen(function* () {
      const file = path.join(root, entry.source)
      const emitted = isolatedDeclarationSync(file, yield* fs.readFileString(file))
      if (emitted.errors.length > 0) return yield* new DeclarationEmitFailed({ file: entry.source, errors: emitted.errors.map(error => error.message) })
      const target = path.join(input.dist, entry.output)
      yield* fs.makeDirectory(path.dirname(target), { recursive: true })
      yield* fs.writeFileString(target, relinked(emitted.code))
    }),
  )
})
