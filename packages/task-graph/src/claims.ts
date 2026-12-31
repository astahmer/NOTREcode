/**
 * Exact, disjoint file ownership, written once: the rule an executor order, a swarm task and anything else that claims
 * paths before landing obeys. A claim is a declaration, never an enforcement: a landing still checks the paths a task
 * actually changed against the paths it claimed (D4 of plans/work/swarm.md).
 *
 * The refusals are data so each caller words them for its own noun; `PathClaims.describe` is the one wording used by
 * both today, so the message a person reads is the same whichever packet refused it.
 */

/** One claimant: the key its refusal and retry name, and the exact POSIX files it may write. */
interface PathClaim {
  readonly key: string
  readonly own: ReadonlyArray<string>
}

/** Both sides of an overlap: whose claim, and the path it named. */
interface Claimant {
  readonly key: string
  readonly path: string
}

/** Why one path is not a file a claim may own. */
type ClaimPathRule = 'whitespace' | 'control' | 'nfc' | 'absolute' | 'windows' | 'glob' | 'directory' | 'empty-segment' | 'traversal' | 'reserved'

/** Why a set of claims is not exact and disjoint. */
type ClaimRefusal =
  | { readonly _tag: 'DuplicateKey'; readonly key: string }
  | { readonly _tag: 'EmptyOwn'; readonly key: string }
  | { readonly _tag: 'Path'; readonly key: string; readonly path: string; readonly rule: ClaimPathRule; readonly segment?: string }
  | { readonly _tag: 'SameFile'; readonly first: Claimant; readonly second: Claimant }
  | { readonly _tag: 'Nested'; readonly outer: Claimant; readonly inner: Claimant; readonly how: 'file-of-directory' | 'directory-of-file' }
  | { readonly _tag: 'CaseFold'; readonly first: Claimant; readonly second: Claimant }

/** The words a refusal uses for one claimant: `order` / `orders`, `task` / `tasks`. */
interface ClaimNouns {
  readonly one: string
  readonly many: string
}

/** One refusal as a person reads it: what is wrong, and the edit or command that fixes it. */
interface ClaimDescription {
  readonly message: string
  readonly hint: string
}

/** A path segment no claim may own: NOTREcode's own state lives there, and it is nobody's work file. */
const reservedSegments = new Set(['.git', '.jj', '.notrecode'])

const overlapHint = (nouns: ClaimNouns) =>
  `Give every path one owning ${nouns.one}: a file two executors write is a conflict the landing has to resolve by hand.`

type RefusalByTag = { readonly [Tag in ClaimRefusal['_tag']]: Extract<ClaimRefusal, { readonly _tag: Tag }> }

/** One wording per refusal tag: a new tag without its wording does not compile. */
type RefusalWordings = { readonly [Tag in keyof RefusalByTag]: (refusal: RefusalByTag[Tag]) => ClaimDescription }

const wordingOf = <Tag extends keyof RefusalByTag>(wordings: RefusalWordings, tag: Tag, refusal: RefusalByTag[Tag]): ClaimDescription => wordings[tag](refusal)

/** The DAG-independent claim rules both an orders batch and a swarm apply. */
export class PathClaims {
  /**
   * Why one exact path cannot be owned, or null when it can: no whitespace, no control character, NFC, relative, POSIX,
   * exact (no glob, no directory, no traversal) and outside NOTREcode's own state.
   */
  static readonly pathRefusalOf = (key: string, raw: string): ClaimRefusal | null => {
    const refusal = (rule: ClaimPathRule, segment?: string): ClaimRefusal =>
      segment === undefined ? { _tag: 'Path', key, path: raw, rule } : { _tag: 'Path', key, path: raw, rule, segment }
    if (raw !== raw.trim()) return refusal('whitespace')
    if (/\p{Cc}/u.test(raw)) return refusal('control')
    if (raw.normalize('NFC') !== raw) return refusal('nfc')
    if (raw.startsWith('/')) return refusal('absolute')
    if (/^[A-Za-z]:/u.test(raw) || raw.includes('\\')) return refusal('windows')
    if (/[*?[\]{}]/u.test(raw)) return refusal('glob')
    if (raw.endsWith('/')) return refusal('directory')
    const segments = raw.split('/')
    if (segments.some(segment => segment === '')) return refusal('empty-segment')
    if (segments.some(segment => segment === '.' || segment === '..')) return refusal('traversal')
    const reserved = segments.find(segment => reservedSegments.has(segment.toLowerCase()))
    if (reserved !== undefined) return refusal('reserved', reserved)
    return null
  }

  /** The one wording of a claim refusal both callers read: its message names both sides, its hint the edit that fixes it. */
  static readonly describe = (refusal: ClaimRefusal, nouns: ClaimNouns): ClaimDescription => {
    const wordings: RefusalWordings = {
      DuplicateKey: refusal => {
        return {
          message: `two ${nouns.many} share the key ${refusal.key}`,
          hint: `Give every ${nouns.one} its own \`key\`: it is how a refusal, a retry and a finished result name the ${nouns.one} they are about.`,
        }
      },
      EmptyOwn: refusal => {
        return {
          message: `${nouns.one} ${refusal.key} owns no file`,
          hint: `Name the exact files this ${nouns.one} may write in \`own\`: one that owns nothing has nothing to do and nothing to check before landing.`,
        }
      },
      Path: refusal => {
        const named = `${nouns.one} ${refusal.key} names ${JSON.stringify(refusal.path)}`
        switch (refusal.rule) {
          case 'whitespace':
            return {
              message: `${named} with surrounding whitespace`,
              hint: 'Name the file exactly as the repository spells it, with no spaces around the path.',
            }
          case 'control':
            return {
              message: `${named} with a control character`,
              hint: 'Delete the invisible character: a path is printed, compared and handed to a shell, so it carries no control codes.',
            }
          case 'nfc':
            return {
              message: `${named} in a decomposed (non-NFC) form`,
              hint: 'Write the path in Unicode NFC: a decomposed name is a different string to git and to a case-sensitive filesystem.',
            }
          case 'absolute':
            return {
              message: `${named} as an absolute path`,
              hint: 'Own paths are relative to the repository root, like `plugins/plans/src/orders.ts`: an absolute path names one machine’s disk, not the project.',
            }
          case 'windows':
            return {
              message: `${named} as a Windows path`,
              hint: 'Use POSIX separators and no drive letter (`plugins/plans/src/orders.ts`): one claim must mean the same file on every machine it may run on.',
            }
          case 'glob':
            return {
              message: `${named} as a glob`,
              hint: 'List every file it may write: ownership is a set of exact paths, so a pattern asserts nothing a landing can check.',
            }
          case 'directory':
            return {
              message: `${named} as a folder`,
              hint: 'Name the files inside it: a folder is not exact ownership, and a claim that owns one has not said what it changes.',
            }
          case 'empty-segment':
            return { message: `${named} with an empty segment`, hint: 'Write one separator between each segment: `plugins/plans/src/orders.ts`.' }
          case 'traversal':
            return {
              message: `${named} with a traversal segment`,
              hint: 'Name the resolved file inside the repository: `.` and `..` escape the workspace the claim was given.',
            }
          case 'reserved':
            return {
              message: `${named} inside ${refusal.segment ?? ''}, which is reserved`,
              hint: 'Leave `.git`, `.jj` and `.notrecode` alone: a claim writes the project, never NOTREcode’s or the repository’s own state.',
            }
        }
      },
      SameFile: refusal => {
        return {
          message:
            refusal.first.key === refusal.second.key
              ? `${nouns.one} ${refusal.first.key} lists ${refusal.first.path} twice`
              : `${nouns.many} ${refusal.first.key} and ${refusal.second.key} both own ${refusal.first.path}`,
          hint: overlapHint(nouns),
        }
      },
      Nested: refusal => {
        return {
          message:
            refusal.outer.key === refusal.inner.key
              ? `${nouns.one} ${refusal.outer.key} owns both ${refusal.outer.path} and ${refusal.inner.path}, one inside the other`
              : `${nouns.many} ${refusal.outer.key} and ${refusal.inner.key} overlap: ${refusal.outer.key} owns ${refusal.outer.path}, ${refusal.inner.key} owns ${refusal.inner.path}`,
          hint: `${overlapHint(nouns)} ${
            refusal.how === 'file-of-directory'
              ? `Name the files inside a folder, never the folder: a folder claim covers every file another ${nouns.one} writes.`
              : `Give the inner file to the ${nouns.one} that owns its folder, or move it out: one ${nouns.one} may not own a file and the files inside it.`
          }`,
        }
      },
      CaseFold: refusal => {
        return {
          message: `${nouns.many} ${refusal.first.key} and ${refusal.second.key} own ${refusal.first.path} and ${refusal.second.path}, which differ only by case`,
          hint: 'Spell each path the way the repository does: a case-insensitive filesystem would hand one claim the other’s file.',
        }
      },
    }
    return wordingOf(wordings, refusal._tag, refusal)
  }

  /** Unique keys and at least one owned file each, before any path is read. */
  static readonly identityRefusalOf = (claims: ReadonlyArray<PathClaim>): ClaimRefusal | null => {
    const keys = new Set<string>()
    for (const claim of claims) {
      if (keys.has(claim.key)) return { _tag: 'DuplicateKey', key: claim.key }
      keys.add(claim.key)
      if (claim.own.length === 0) return { _tag: 'EmptyOwn', key: claim.key }
    }
    return null
  }

  /**
   * The paths alone: exact, no path twice, no file inside another claim's path, no directory holding another claim's
   * file, and no two paths a case-insensitive filesystem would fold into one. A shared file is the failure a batch
   * landing cannot survive, so it is refused before any executor starts, not discovered during integration.
   */
  static readonly ownershipRefusalOf = (claims: ReadonlyArray<PathClaim>): ClaimRefusal | null => {
    const files = new Map<string, Claimant>()
    /** Every ancestor directory of an owned file, so a later claim cannot own the directory one file lives in. */
    const directories = new Map<string, Claimant>()
    /** The case-folded spelling of each owned path, to catch two claims whose paths collide on a case-insensitive disk. */
    const folds = new Map<string, Claimant>()
    for (const claim of claims) {
      for (const raw of claim.own) {
        const problem = PathClaims.pathRefusalOf(claim.key, raw)
        if (problem !== null) return problem
        const path = raw.normalize('NFC')
        const claimant: Claimant = { key: claim.key, path }
        const held = files.get(path)
        if (held !== undefined) return { _tag: 'SameFile', first: held, second: claimant }
        const directory = directories.get(path)
        if (directory !== undefined) return { _tag: 'Nested', outer: directory, inner: claimant, how: 'file-of-directory' }
        const fold = path.toLowerCase()
        const folded = folds.get(fold)
        if (folded !== undefined && folded.key !== claim.key && folded.path !== path) return { _tag: 'CaseFold', first: folded, second: claimant }
        files.set(path, claimant)
        if (folded === undefined) folds.set(fold, claimant)
        const segments = path.split('/')
        for (let depth = 1; depth < segments.length; depth++) {
          const ancestor = segments.slice(0, depth).join('/')
          const owner = files.get(ancestor)
          if (owner !== undefined) return { _tag: 'Nested', outer: owner, inner: claimant, how: 'directory-of-file' }
          if (!directories.has(ancestor)) directories.set(ancestor, claimant)
        }
      }
    }
    return null
  }

  /** Identity then ownership, in the order a packet's planner can fix them: the rule both an orders batch and a swarm apply. */
  static readonly refusalOf = (claims: ReadonlyArray<PathClaim>): ClaimRefusal | null =>
    PathClaims.identityRefusalOf(claims) ?? PathClaims.ownershipRefusalOf(claims)
}
