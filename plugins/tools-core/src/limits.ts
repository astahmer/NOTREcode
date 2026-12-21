/** Every bound the tools apply. Defaults follow opencode and DSH, which tuned them against model context use. */
export interface ToolLimits {
  /** Lines fs.read returns when no `limit` is given. */
  readonly readLines: number
  /** Characters kept per line in fs.read and fs.grep output. */
  readonly lineChars: number
  /** Bytes of numbered text fs.read returns at most; the window shrinks to fit. */
  readonly readBytes: number
  /** Files larger than this are refused by fs.read and fs.edit. */
  readonly fileBytes: number
  /** fs.grep skips files larger than this. */
  readonly grepFileBytes: number
  readonly globResults: number
  /** Files fs.glob, fs.grep and fs.mentions walk at most: past it the answer says it is cut instead of listing a whole home folder. */
  readonly walkFiles: number
  /** Paths fs.mentions offers a composer's `@` completion: a menu, not a listing. */
  readonly mentionResults: number
  /** Entries fs.list returns for one folder: a tree draws them all, so the cap only stops a runaway folder. */
  readonly listEntries: number
  readonly grepMatches: number
  /** Bytes kept per stream (stdout, stderr) of a shell command: the tail. */
  readonly shellOutputBytes: number
  readonly shellTimeoutMs: number
  readonly shellMaxTimeoutMs: number
  /** Background shell jobs allowed to run at once; another shell.run past it fails with JobLimitReached. */
  readonly shellMaxBackgroundJobs: number
}

export const defaultLimits: ToolLimits = {
  readLines: 2000,
  lineChars: 2000,
  readBytes: 50 * 1024,
  fileBytes: 10 * 1024 * 1024,
  grepFileBytes: 1024 * 1024,
  globResults: 100,
  walkFiles: 100_000,
  mentionResults: 50,
  listEntries: 2000,
  grepMatches: 100,
  shellOutputBytes: 30_000,
  shellTimeoutMs: 120_000,
  shellMaxTimeoutMs: 600_000,
  shellMaxBackgroundJobs: 16,
}

/** NUL in the first 8 KiB: the heuristic git and ripgrep use. */
export const isBinary = (bytes: Uint8Array): boolean => bytes.subarray(0, 8192).includes(0)
