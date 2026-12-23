import { Effect, FileSystem, Option, Schema } from 'effect'

/**
 * Which vitest project (`vitest.config.ts`) runs a `*.system.test.ts` file. The gate's system step and the run after the
 * push start `--project system`, which excludes a quarantined file and never collects an acceptance one: started there,
 * both answer "No test files found" and exit 1 (2026-12-23, 5d27939c: two such files were reported as red on main).
 */
export type SystemProjectName = 'system' | 'acceptance' | 'quarantine'

const Quarantine = Schema.fromJsonString(Schema.Struct({ entries: Schema.Array(Schema.Struct({ file: Schema.String })) }))

export class SystemProject {
  static of(file: string, quarantined: ReadonlySet<string>): SystemProjectName {
    if (quarantined.has(file)) return 'quarantine'

    return file.startsWith('verification/acceptance/') ? 'acceptance' : 'system'
  }

  /** The files the checkout in the working directory quarantines; none when it has no list that reads. */
  static readonly quarantined = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const text = yield* fs.readFileString('tooling/quarantine/quarantine.json').pipe(Effect.orElseSucceed(() => ''))
    const list = Schema.decodeUnknownOption(Quarantine)(text)

    return new Set(Option.isSome(list) ? list.value.entries.map(entry => entry.file) : [])
  })
}
