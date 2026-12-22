import { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect, FileSystem, Option, type Path, PathFilter, Record, Schema } from 'effect'
import { WorkspaceIoFailure, WorkspaceRecipeInvalid } from './contracts.ts'

/** One named port in a recipe. Each workspace gets `base + slot`, so two workspaces of a project never clash. */
const Port = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 }))

/**
 * What `.notrecode/workspace.json` holds. `setup` runs in every new workspace, in order; `copy` lists globs of the
 * project's untracked files (local settings, certificates) that a fresh checkout would otherwise lack; `ports` are base
 * ports offset per workspace; `env` is extra environment for the setup commands and for processes started with this
 * recipe; `allowSecrets` is the explicit opt-in that lets a copy rule carry an env file or key material.
 */
const WorkspaceRecipe = Schema.Struct({
  setup: Schema.optionalKey(Schema.Array(Schema.Trimmed.check(Schema.isNonEmpty()))).annotate({
    description: 'Shell commands run in the new workspace, in order.',
  }),
  copy: Schema.optionalKey(Schema.Array(Schema.Trimmed.check(Schema.isNonEmpty()))).annotate({
    description: 'Globs of untracked project files to copy into the workspace, relative to the project root.',
  }),
  ports: Schema.optionalKey(Schema.Record(Schema.String.check(Schema.isPattern(/^[A-Za-z][A-Za-z0-9_]*$/u)), Port)).annotate({
    description: 'Base ports; the workspace slot is added to each and exported as `NOTRECODE_PORT_<NAME>`.',
  }),
  env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)).annotate({ description: 'Extra environment for setup commands and for processes.' }),
  allowSecrets: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      'Also copy the `.env*` files and key material a `copy` rule matches. Off unless set to true: a carried secret is written to every new workspace.',
  }),
})
type WorkspaceRecipe = typeof WorkspaceRecipe.Type

/** The effective recipe: defaults filled in, `.worktreeinclude` patterns merged into `copy`. */
export interface RecipeDefinition {
  readonly setup: ReadonlyArray<string>
  readonly copy: ReadonlyArray<string>
  readonly ports: Record.ReadonlyRecord<string, number>
  readonly env: Record.ReadonlyRecord<string, string>
  /** `true` only when the project set it: absent means secrets a copy rule matches stay in the project. */
  readonly allowSecrets: boolean
}

/**
 * What a recipe withheld because its project is not trusted: `.notrecode/workspace.json` is a cloned repository's to write,
 * so the shell it asks for stays un-run until a person grants trust. A row rather than an error, because the workspace
 * itself is still created: only the commands and variables are withheld.
 */
export interface RecipeRefusal {
  /** The project directory the trust verdict is about. */
  readonly project: string
  /** `untrusted` (no grant), `changed` (granted, then edited), or `failed` (the trust verdict could not be read). */
  readonly status: 'untrusted' | 'changed' | 'failed'
  /** The setup commands that did not run. */
  readonly setup: ReadonlyArray<string>
  /** The names of the environment variables the recipe would have exported. */
  readonly env: ReadonlyArray<string>
  readonly reason: string
  /** What a person does next, in their words: the one command that loads the recipe. */
  readonly hint: string
}

interface LoadedRecipe {
  readonly definition: RecipeDefinition
  /** The recipe file that was read, or `undefined` when the project has none and defaults apply. */
  readonly source: string | undefined
  /** Present only when the recipe asked for commands or variables in a project the runtime does not trust. */
  readonly refusal?: RecipeRefusal
}

const emptyRecipe: RecipeDefinition = { setup: [], copy: [], ports: {}, env: {}, allowSecrets: false }

const recipeFailure = (file: string | undefined, problem: string) =>
  new WorkspaceRecipeInvalid({
    file: file ?? null,
    problem,
    hint: 'Fix `.notrecode/workspace.json`: it is a JSON object with optional `setup` (strings), `copy` (globs), `ports` (name → port), `env` (name → value) and `allowSecrets` (boolean). Remove it to use the defaults.',
  })

const readLines = (text: string): ReadonlyArray<string> =>
  text
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0 && !line.startsWith('#'))

/** The part of the runtime's `trust.status` report the recipe reads. */
const TrustVerdict = Schema.Struct({ status: Schema.Literals(['trusted', 'untrusted', 'changed']) })
const decodeTrustVerdict = Schema.decodeUnknownOption(TrustVerdict)

type TrustRead = 'trusted' | 'untrusted' | 'changed' | 'failed'

/**
 * Whether this project's recipe may run, from the runtime's own `trust.status` operation through the kernel: the trust
 * store is the runtime's to read, not this plugin's. A kernel that registers no `trust.status` has no trust model at all
 * (a plugin test, an embedding), so nothing is withheld there; every runtime registers it.
 */
const projectTrust = Effect.fn('project trust')(function* (project: string): Effect.fn.Return<TrustRead, never, Kernel> {
  const kernel = yield* Kernel
  if (Option.isNone(yield* Effect.option(kernel.operation('trust.status')))) return 'trusted' satisfies TrustRead
  const report = yield* kernel.invokeEncoded('trust.status', { project }).pipe(Effect.option)

  if (Option.isNone(report)) return 'failed' satisfies TrustRead
  return Option.match(decodeTrustVerdict(report.value), {
    onNone: (): TrustRead => 'failed',
    onSome: verdict => verdict.status,
  })
})

/** The row that says what a recipe withheld, why, and the one command that loads it. */
const refusalOf = (options: {
  readonly project: string
  readonly status: Exclude<TrustRead, 'trusted'>
  readonly definition: RecipeDefinition
}): RecipeRefusal => {
  const read = options.status === 'failed' ? 'could not read whether the project is trusted' : `reports the project as ${options.status}`
  return {
    project: options.project,
    status: options.status,
    setup: options.definition.setup,
    env: Object.keys(options.definition.env),
    reason: `the runtime ${read}, so the recipe's setup commands and environment did not run`,
    hint:
      options.status === 'changed'
        ? 'See what changed with `notre trust status`, then run `notre trust grant` in the project and call workspaces.create again: the recipe applies from then on.'
        : 'Run `notre trust grant` in the project (or `notre trust` first, to read what it would load), then call workspaces.create again: the recipe applies from then on.',
  }
}

/**
 * Holds a recipe's commands and variables back in a project the runtime does not trust, so cloning a repository and
 * opening a thread on it cannot run its shell. Nothing to run and nothing to export means no trust query at all: a plain
 * create stays as fast as before.
 */
const gateRecipe = Effect.fn('gate recipe')(function* (options: {
  readonly project: string
  readonly definition: RecipeDefinition
}): Effect.fn.Return<RecipeRefusal | undefined, never, Kernel> {
  const { definition } = options
  if (definition.setup.length === 0 && Object.keys(definition.env).length === 0) return undefined
  const status = yield* projectTrust(options.project)
  if (status === 'trusted') return undefined
  const refusal = refusalOf({ project: options.project, status, definition })
  yield* Effect.logWarning(`${refusal.reason}: ${refusal.hint}`)

  return refusal
})

/**
 * Reads the project's recipe. `.notrecode/workspace.json` is the source; `.worktreeinclude` next to it (the file Claude
 * Code uses) adds copy patterns. A missing recipe means the defaults: nothing to run, nothing to copy, no ports. The
 * commands and the environment are withheld in a project the runtime does not trust, with a row saying so.
 */
const loadRecipe = Effect.fn('recipe load')(function* (options: {
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly project: string
}): Effect.fn.Return<LoadedRecipe, WorkspaceRecipeInvalid, Kernel> {
  const { fs, path, project } = options
  const recipeFile = path.join(project, '.notrecode', 'workspace.json')
  const includeFile = path.join(project, '.worktreeinclude')
  const decodeRecipe = Schema.decodeUnknownEffect(Schema.fromJsonString(WorkspaceRecipe))
  const parsed = yield* Effect.gen(function* () {
    if (!(yield* fs.exists(recipeFile).pipe(Effect.orElseSucceed(() => false)))) return { source: undefined, recipe: emptyRecipe }
    const text = yield* fs.readFileString(recipeFile).pipe(Effect.mapError(error => recipeFailure(recipeFile, error.message)))
    const decoded = yield* decodeRecipe(text, { onExcessProperty: 'error' }).pipe(Effect.mapError(error => recipeFailure(recipeFile, error.message)))

    return { source: recipeFile, recipe: decoded }
  })
  const includes = yield* Effect.gen(function* () {
    if (!(yield* fs.exists(includeFile).pipe(Effect.orElseSucceed(() => false)))) return []
    const text = yield* fs.readFileString(includeFile).pipe(Effect.orElseSucceed(() => ''))

    return readLines(text)
  })
  const recipe = parsed.recipe
  const definition: RecipeDefinition = {
    setup: recipe.setup ?? [],
    copy: [...new Set([...(recipe.copy ?? []), ...includes])],
    ports: recipe.ports ?? {},
    env: recipe.env ?? {},
    allowSecrets: recipe.allowSecrets ?? false,
  }
  const refusal = yield* gateRecipe({ project, definition })

  if (refusal === undefined) return { source: parsed.source, definition }
  // The workspace is still created: only the commands and the exported variables are withheld, and the row says why.
  return {
    source: parsed.source,
    definition: { ...definition, setup: [], env: {} },
    refusal,
  }
})

/** The lowest slot no other workspace of this project holds; a removed workspace frees its slot for reuse. */
const nextSlot = (used: ReadonlyArray<number>): number => {
  const taken = new Set(used)
  let slot = 0
  while (taken.has(slot)) slot += 1
  return slot
}

/** Named ports resolved for a slot: `app: 3000` in slot 2 is 3002. */
const resolvedPorts = (ports: Record.ReadonlyRecord<string, number>, slot: number): Record.ReadonlyRecord<string, number> =>
  Record.map(ports, port => port + slot)

/** `app` and `api_server` become `NOTRECODE_PORT_APP` / `NOTRECODE_PORT_API_SERVER`, the same names `processes.start` exports. */
const portEnvironment = (ports: Record.ReadonlyRecord<string, number>): Record.ReadonlyRecord<string, string> =>
  Record.mapEntries(ports, (port, name) => [`NOTRECODE_PORT_${name.toUpperCase().replace(/[^A-Z0-9]+/gu, '_')}`, String(port)])

/**
 * The environment the recipe exports to setup commands and to processes started in the workspace. `PORT` names the
 * first declared port, because most dev servers read it; the named variables stay available for the others.
 */
const recipeEnvironment = (options: {
  readonly definition: RecipeDefinition
  readonly slot: number
  readonly workspacePath: string
  readonly thread: string
}) => {
  const ports = resolvedPorts(options.definition.ports, options.slot)
  const [first] = Object.values(ports)
  return Object.assign(
    {},
    options.definition.env,
    portEnvironment(ports),
    {
      NOTRECODE_WORKSPACE_SLOT: String(options.slot),
      NOTRECODE_WORKSPACE_PATH: options.workspacePath,
      NOTRECODE_WORKSPACE_THREAD: options.thread,
    },
    first === undefined ? {} : { PORT: String(first) },
  )
}

/** Directories a copy glob never walks: they are large, generated, or the VCS metadata itself. */
const defaultCopyExcludes: ReadonlyArray<string> = ['node_modules', '**/node_modules', '.git', '**/.git', '.jj', '**/.jj', '.hg', '**/.hg', '.svn', '**/.svn']

/**
 * The suffixes of an `.env` file that hold key names instead of values, so a template is not a secret and a project can
 * keep shipping `copy: ['.env.example']` (or a `.worktreeinclude` naming it) unchanged.
 */
const envTemplates: ReadonlySet<string> = new Set(['example', 'sample', 'template', 'dist', 'defaults'])

/**
 * File names that are a credential, not a setting: a copy rule matching one needs the recipe's `allowSecrets`. Compared
 * lowercased, so `.ENV` and `.Aws/Credentials` are the same file as `.env` and `.aws/credentials`.
 */
const secretNames: ReadonlySet<string> = new Set([
  '.dev.vars',
  '.env',
  '.envrc',
  '.git-credentials',
  '.htpasswd',
  '.netrc',
  '.npmrc',
  '.pgpass',
  '.pypirc',
  'application_default_credentials.json',
  'credentials',
  'credentials.json',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  'id_rsa',
  'kubeconfig',
])

/** Extensions of private keys and keystores, matched on the file name so a glob cannot widen around them. */
const secretExtensions: ReadonlyArray<string> = ['.jks', '.key', '.keystore', '.p12', '.pem', '.pfx', '.ppk']

/**
 * Whether a copy match holds a value a workspace should not get by default: an `.env` with values in it, a private key,
 * a credential store. Withheld rather than refused, because refusing would break every project whose
 * `.worktreeinclude` names `.env`; `allowSecrets: true` is the one way past it.
 */
const isSecretFile = (file: string): boolean => {
  const name = file.slice(file.lastIndexOf('/') + 1).toLowerCase()
  // A template holds key names rather than values, so `.env.example` and `.dev.vars.example` stay copyable. Checked
  // first, because every other `.env` and `.dev.vars` file below is withheld.
  const isTemplate = (prefix: string) => name.startsWith(prefix) && envTemplates.has(name.slice(prefix.length))
  if (isTemplate('.env.') || isTemplate('.dev.vars.')) return false
  if (secretNames.has(name)) return true
  // An `.env` that is not a template, whatever its case, and the same file named for a stage (`prod.env`).
  if (name.startsWith('.env') || name.endsWith('.env')) return true
  return secretExtensions.some(extension => name.endsWith(extension))
}

const maxCopiedFiles = 1_000

/** What a copy rule brings: the files a new workspace gets, and the matches withheld because they hold a secret. */
interface CopyMatches {
  readonly files: ReadonlyArray<string>
  readonly withheld: ReadonlyArray<string>
}

/**
 * The files a recipe would copy: matches of the `copy` globs that the project's VCS does not track. Copying only
 * untracked files is what keeps a workspace isolated: a modified tracked file stays a change of the project checkout,
 * while local settings still reach the workspace. A match that holds a secret is withheld unless the recipe allows it,
 * and listed as withheld so the preview can say what stayed behind. Sorted and capped, so one broad glob cannot copy a
 * whole disk.
 */
const matchCopy = Effect.fn('match copy')(function* (options: {
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly project: string
  readonly patterns: ReadonlyArray<string>
  readonly tracked: ReadonlySet<string>
  readonly allowSecrets: boolean
}): Effect.fn.Return<CopyMatches, WorkspaceIoFailure> {
  const { fs, path, project, patterns, tracked, allowSecrets } = options
  if (patterns.length === 0) return { files: [], withheld: [] } satisfies CopyMatches
  const matches = yield* Effect.forEach(
    patterns,
    pattern =>
      fs.glob(PathFilter.select([pattern, ...defaultCopyExcludes.map(exclude => `!${exclude}`)], { dot: true }), { root: project }).pipe(
        Effect.mapError(
          error =>
            new WorkspaceIoFailure({
              path: project,
              message: `could not match copy pattern ${pattern}: ${error.message}`,
              hint: 'Patterns are relative to the project root and use glob syntax (`**/*.pem`). Fix the recipe and retry.',
            }),
        ),
      ),
    { concurrency: 'unbounded' },
  )
  const unique = [...new Set(matches.flat())].sort()
  const eligible = yield* Effect.forEach(
    unique,
    relative =>
      Effect.map(fs.stat(path.join(project, relative)), info => (info.type === 'File' && !tracked.has(relative) ? relative : undefined)).pipe(
        Effect.orElseSucceed(() => undefined),
      ),
    { concurrency: 8 },
  )

  const found = eligible.filter(file => file !== undefined)
  if (allowSecrets) return { files: found.slice(0, maxCopiedFiles), withheld: [] } satisfies CopyMatches
  const secrets = found.filter(isSecretFile)
  return { files: found.filter(file => !isSecretFile(file)).slice(0, maxCopiedFiles), withheld: secrets } satisfies CopyMatches
})

/** Copies matched files into the workspace, creating parents. Returns the relative paths written. */
const copyInto = Effect.fn('copy into')(function* (options: {
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly project: string
  readonly workspacePath: string
  readonly files: ReadonlyArray<string>
}): Effect.fn.Return<ReadonlyArray<string>, WorkspaceIoFailure> {
  const { fs, path, project, workspacePath, files } = options
  const failure = (file: string, message: string) =>
    new WorkspaceIoFailure({
      path: path.join(workspacePath, file),
      message,
      hint: 'Check that the workspace directory is writable and that the project still has the file; fix the recipe or the copy pattern and retry.',
    })
  yield* Effect.forEach(
    files,
    file =>
      Effect.gen(function* () {
        const target = path.join(workspacePath, file)
        const bytes = yield* fs.readFile(path.join(project, file)).pipe(Effect.mapError(error => failure(file, error.message)))
        yield* fs.makeDirectory(path.dirname(target), { recursive: true }).pipe(Effect.mapError(error => failure(file, error.message)))
        yield* fs.writeFile(target, bytes).pipe(Effect.mapError(error => failure(file, error.message)))
      }),
    { concurrency: 8, discard: true },
  )

  return files
})

/**
 * Recipe provisioning, grouped so the package exports a capability instead of a bag of helpers. `create` and
 * `workspaces.recipe` share `load`/`nextSlot`/`matchCopy`, so a preview and the real run cannot disagree.
 */
export const WorkspaceRecipes = {
  load: loadRecipe,
  nextSlot,
  resolvedPorts,
  portEnvironment,
  environment: recipeEnvironment,
  matchCopy,
  copyInto,
}
