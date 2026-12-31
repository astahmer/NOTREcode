import { artifactIdOf, artifactScheme, artifactsGet } from '@notrecode/artifacts/contracts'
import { CallerGrant, CallerOwner, CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { makeResolver } from '@notrecode/tools-core/workspace'
import { Effect, FileSystem, Option, Path, Schema, type Types } from 'effect'
import { Base64 } from 'effect/encoding'
import { AnimationModel, type SamplingWindow, type ScanSize, type SourceInfo } from './animation-model.ts'
import { type AnimationFrames, AnimationFramesFailed, type AnimationFramesInput, AnimationLimits, type AnimationProblem } from './contracts.ts'
import { boundedInputArgs, type FfmpegFailed, ffmpegMissingHint, type RunFfmpeg } from './ffmpeg.ts'
import { storeImages } from './images.ts'
import { probeSource } from './probe.ts'

/**
 * Timing and key frames of a local animation reference (video or GIF): probe the file, scan the window at low
 * resolution, find still and moving stretches, then extract the frames that show each motion's start, course and end.
 * Ported from `@dshfiles/tweet-context` 0.1.0 `src/animation-frames.ts` (MIT); key frames go to `artifacts.put`.
 */

const isFrameName = Schema.is(Schema.String.check(Schema.isPattern(/^frame-\d{2}\.jpg$/u)))

interface ProblemText {
  readonly message: string
  readonly hint: string
}

const problems = {
  'not-found': path => ({ message: `no file at ${path}`, hint: 'Check the path; a relative path resolves from the workspace.' }),
  'outside-workspace': path => ({
    message: `${path} is outside the workspace`,
    hint: 'Agents and remote callers read files inside the workspace only: copy the clip into the workspace, then pass that path.',
  }),
  inaccessible: path => ({ message: `the server cannot open ${path}`, hint: 'Check that the server can read the file and its folders, then retry.' }),
  'not-a-file': path => ({ message: `${path} is not a regular file`, hint: 'Pass a video or GIF file, not a folder.' }),
  'too-large': path => ({
    message: `${path} is over the 100 MB limit`,
    hint: 'Trim it first, for example `ffmpeg -ss <start> -t <seconds> -i <input> -c copy clip.mp4`, then pass the clip.',
  }),
  unreadable: path => ({ message: `ffmpeg could not read ${path} as a video or GIF`, hint: 'Export it as MP4, WebM, MOV or GIF and retry.' }),
  'no-video': path => ({ message: `${path} has no video stream`, hint: 'Pass a screen recording, a video or an animated GIF.' }),
  'invalid-window': () => ({
    message: 'the window does not fit the clip',
    hint: 'Pass startSeconds inside the clip and endSeconds after it, at most 60 seconds apart; leave both out to read the whole clip.',
  }),
  'ffmpeg-missing': () => ({ message: 'ffmpeg could not be started', hint: ffmpegMissingHint }),
  'probe-failed': () => ({ message: 'ffmpeg could not inspect this file within its time limit', hint: 'Retry, or export a shorter clip.' }),
  'scan-failed': () => ({
    message: 'ffmpeg could not scan this window within its time and memory limits',
    hint: 'Narrow startSeconds/endSeconds, or export a smaller clip.',
  }),
  'decode-failed': () => ({
    message: 'ffmpeg could not extract the key frames within its limits',
    hint: 'Narrow startSeconds/endSeconds or lower maxFrames, then retry.',
  }),
  'no-frames': () => ({ message: 'ffmpeg decoded no frames in this window', hint: 'Check startSeconds/endSeconds against the clip duration.' }),
  'frames-unreadable': () => ({
    message: 'the extracted frames could not be read from the temporary folder',
    hint: 'Retry; if it persists, check free space in the temporary folder.',
  }),
  'images-unavailable': () => ({
    message: 'the key frames could not be stored',
    hint: 'Turn the artifacts plugin on with `notre plugins enable artifacts`, then retry.',
  }),
  'artifact-unavailable': () => ({
    message: 'the stored video could not be read',
    hint: 'Pass the path of the video file instead, or check that the artifacts plugin is on, that you may read that file, and that its store still holds it.',
  }),
} satisfies { readonly [Reason in AnimationProblem]: (path: string) => ProblemText }

const windowMessages = {
  negative: 'startSeconds and endSeconds count from the start of the clip; use 0 or more',
  'start-after-end': 'endSeconds must be after startSeconds',
  'start-outside-clip': 'startSeconds is at or past the end of the clip',
  'too-long': 'the window is longer than 60 seconds',
} as const

const failure = (reason: AnimationProblem, path: string, extra: { readonly message?: string; readonly hint?: string } = {}) => {
  const problem = problems[reason](JSON.stringify(path))
  return new AnimationFramesFailed({
    reason,
    path,
    message: extra.message ?? problem.message,
    hint: extra.hint ?? problem.hint,
  })
}

/** The scan and extraction passes share one timeline: seek, trim to the window, resample to the scan rate. */
const windowFilter = (window: SamplingWindow) =>
  `trim=duration=${String(window.endSeconds - window.startSeconds)},setpts=PTS-STARTPTS,fps=${String(window.scanFps)}:eof_action=pass`

export const makeAnimationFrames = Effect.fn('animation frames make')(function* (runFfmpeg: RunFfmpeg) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const resolveInWorkspace = yield* makeResolver

  /**
   * A stored video reaches ffmpeg through a folder scoped to this call: `artifacts.get` answers the bytes and holds the
   * answer to who may read that file, as it does for every caller, so nothing is read around it into the workspace.
   * Nothing is guessed either: a URI that is not an artifact reference is refused.
   */
  const readArtifact = Effect.fnUntraced(function* (uri: string) {
    const id = artifactIdOf(uri)
    if (id === undefined)
      return yield* failure('artifact-unavailable', uri, {
        message: `${uri} is not an artifact reference`,
        hint: 'Pass an `artifact:sha256:…` URI that animations.save answered, or the path of a video file.',
      })
    const kernel = yield* Kernel
    const read = yield* kernel.invoke(artifactsGet, { id, include: 'base64' }).pipe(
      Effect.mapError(cause =>
        // A guard's refusal carries its reason and next step in `reason` and `hint`, not in `message`: keep both.
        cause._tag === 'OperationDenied'
          ? failure('artifact-unavailable', uri, {
              message: `you may not read the stored video: ${cause.reason}`,
              ...(cause.hint === undefined ? {} : { hint: cause.hint }),
            })
          : failure('artifact-unavailable', uri, { message: `the stored video could not be read: ${cause.message}` }),
      ),
    )
    // Refused before the bytes are decoded: a file over the limit is not one this call reads.
    if (read.artifact.size > AnimationLimits.maxFileBytes) return yield* failure('too-large', uri)
    const bytes = yield* Effect.fromResult(Base64.decode(read.base64 ?? '')).pipe(
      Effect.mapError(() => failure('artifact-unavailable', uri, { message: `the stored video could not be read: ${uri} holds no bytes` })),
    )
    const directory = yield* fs
      .makeTempDirectoryScoped({ prefix: 'notrecode-animation-read-' })
      .pipe(Effect.mapError(() => failure('artifact-unavailable', uri, { message: 'could not prepare a folder for the stored video' })))
    const file = path.join(directory, (read.artifact.name ?? 'video').replace(/[^\w.-]+/gu, '-'))
    yield* fs
      .writeFile(file, bytes)
      .pipe(Effect.mapError(() => failure('artifact-unavailable', uri, { message: `the stored video could not be written to read it` })))

    return file
  })

  /**
   * The person at this machine (a local process, or the owner over a transport) reads any file, relative to the
   * workspace when one is served; agents and restricted remote callers read inside the workspace only.
   */
  const resolveSource = Effect.fnUntraced(function* (given: string) {
    if (given.startsWith(artifactScheme)) return { file: yield* readArtifact(given), shown: given }
    const caller = (yield* CurrentInvocation).participant
    const grant = yield* CallerGrant
    const owner = yield* CallerOwner
    const trusted = caller.kind !== 'agent' && (grant === undefined || owner)
    const confined = resolveInWorkspace(given).pipe(Effect.map(resolved => resolved.absolute))
    if (!trusted) {
      const absolute = yield* confined.pipe(
        Effect.mapError(error =>
          error._tag === 'PathOutsideWorkspace'
            ? failure('outside-workspace', given)
            : failure('not-found', given, {
                hint: 'The workspace could not be resolved: enable the tools-core plugin (it serves workspace.root), or ask the person to run this.',
              }),
        ),
      )
      return { file: absolute, shown: absolute }
    }
    if (path.isAbsolute(given)) {
      const absolute = path.normalize(given)
      return { file: absolute, shown: absolute }
    }
    const absolute = yield* confined.pipe(Effect.orElseSucceed(() => path.resolve(given)))

    return { file: absolute, shown: absolute }
  })

  const samplingFailure = (reason: 'probe-failed' | 'scan-failed' | 'decode-failed', file: string) => (cause: FfmpegFailed) =>
    failure(cause.reason === 'missing' ? 'ffmpeg-missing' : reason, file)

  const checkFile = Effect.fnUntraced(function* (file: string) {
    const info = yield* fs.stat(file).pipe(Effect.mapError(cause => failure(cause.reason._tag === 'NotFound' ? 'not-found' : 'inaccessible', file)))
    if (info.type !== 'File') return yield* failure('not-a-file', file)
    if (Number(info.size) > AnimationLimits.maxFileBytes) return yield* failure('too-large', file)
  })

  const probe = (file: string): Effect.Effect<SourceInfo, AnimationFramesFailed> =>
    probeSource(runFfmpeg, file).pipe(
      Effect.withSpan('ffmpeg probe', { kind: 'client', attributes: { 'process.executable.name': 'ffmpeg' } }),
      Effect.mapError(cause =>
        cause.reason === 'exit'
          ? failure(AnimationModel.lacksVideoStream(cause.stderr ?? '') ? 'no-video' : 'unreadable', file)
          : samplingFailure('probe-failed', file)(cause),
      ),
      Effect.flatMap(read =>
        Option.isSome(read.source)
          ? Effect.succeed(read.source.value)
          : Effect.fail(failure(AnimationModel.lacksVideoStream(read.stderr) ? 'no-video' : 'unreadable', file)),
      ),
    )

  const scan = (input: { readonly file: string; readonly window: SamplingWindow; readonly size: ScanSize }) =>
    runFfmpeg({
      args: [
        ...boundedInputArgs({ inputPath: input.file, startSeconds: input.window.startSeconds }),
        '-t',
        String(input.window.endSeconds - input.window.startSeconds),
        '-vf',
        `${windowFilter(input.window)},scale=${String(input.size.width)}:${String(input.size.height)},format=rgb24`,
        '-frames:v',
        String(AnimationLimits.maxScanFrames),
        '-f',
        'rawvideo',
        '-pix_fmt',
        'rgb24',
        'pipe:1',
      ],
      maxOutputBytes: input.size.width * input.size.height * 3 * AnimationLimits.maxScanFrames + 1_000,
    }).pipe(
      Effect.withSpan('ffmpeg scan', {
        kind: 'client',
        attributes: { 'process.executable.name': 'ffmpeg', 'tweet_context.candidate_limit': AnimationLimits.maxScanFrames },
      }),
      Effect.map(result => AnimationModel.splitFrames(result.stdout, input.size)),
      Effect.mapError(samplingFailure('scan-failed', input.file)),
    )

  const extract = Effect.fnUntraced(function* (input: {
    readonly file: string
    readonly window: SamplingWindow
    readonly frameIndexes: ReadonlyArray<number>
    readonly directory: string
  }) {
    const select = input.frameIndexes.map(index => `eq(n\\,${String(index)})`).join('+')
    const edge = String(AnimationLimits.frameEdge)
    yield* runFfmpeg({
      args: [
        ...boundedInputArgs({ inputPath: input.file, startSeconds: input.window.startSeconds }),
        '-t',
        String(input.window.endSeconds - input.window.startSeconds),
        '-vf',
        `${windowFilter(input.window)},select='${select}',scale='min(${edge},iw)':'min(${edge},ih)':force_original_aspect_ratio=decrease,setsar=1`,
        '-fps_mode',
        'passthrough',
        '-frames:v',
        String(input.frameIndexes.length),
        '-q:v',
        '3',
        '-y',
        path.join(input.directory, 'frame-%02d.jpg'),
      ],
      maxOutputBytes: 1_000_000,
    }).pipe(
      Effect.withSpan('ffmpeg sample', {
        kind: 'client',
        attributes: { 'process.executable.name': 'ffmpeg', 'tweet_context.frames': input.frameIndexes.length },
      }),
      Effect.mapError(samplingFailure('decode-failed', input.file)),
    )
    const names = yield* fs.readDirectory(input.directory).pipe(Effect.mapError(() => failure('frames-unreadable', input.file)))
    return yield* Effect.forEach(names.filter(isFrameName).toSorted(), name =>
      fs.readFile(path.join(input.directory, name)).pipe(Effect.mapError(() => failure('frames-unreadable', input.file))),
    )
  })

  return Effect.fn('animation frames sample')(function* (request: AnimationFramesInput) {
    const reference = yield* resolveSource(request.path)
    const file = reference.file
    yield* checkFile(file)
    const source = yield* probe(file)
    const planned = AnimationModel.samplingWindow({ source, startSeconds: request.startSeconds, endSeconds: request.endSeconds })
    if ('problem' in planned)
      return yield* failure('invalid-window', file, {
        message: `${windowMessages[planned.problem]}${source.durationSeconds === undefined ? '' : `; the clip lasts ${String(source.durationSeconds)} s`}`,
      })
    const size = AnimationModel.scanSize(source)
    const frames = yield* scan({ file, window: planned.window, size })
    if (frames.length === 0) return yield* failure('no-frames', file)
    const window = AnimationModel.settledWindow({ window: planned.window, source, frameCount: frames.length })
    const analysis = AnimationModel.analyse(frames, size)
    const selection = AnimationModel.selectFrames(analysis, Math.min(AnimationLimits.maxFrames, request.maxFrames ?? AnimationLimits.defaultFrames))
    const directory = yield* fs
      .makeTempDirectoryScoped({ prefix: 'notrecode-animation-frames-' })
      .pipe(Effect.mapError(() => failure('frames-unreadable', file)))
    const images = selection.frames.length === 0 ? [] : yield* extract({ file, window, frameIndexes: selection.frames.map(frame => frame.index), directory })
    if (images.length !== selection.frames.length) return yield* failure('decode-failed', file)
    const stem =
      path
        .basename(file, path.extname(file))
        .replace(/[^\w.-]+/gu, '-')
        .slice(0, 48) || 'animation'
    const stored = yield* storeImages(
      selection.frames.map((frame, index) => ({
        data: images[index] ?? new Uint8Array(),
        mediaType: 'image/jpeg',
        name: `${stem}-${AnimationModel.frameTime(window, frame.index).toFixed(3)}s.jpg`,
      })),
    ).pipe(Effect.mapError(error => failure('images-unavailable', file, { message: error.message, hint: error.hint })))
    const described = AnimationModel.describeMotions({ analysis, window, size })
    const warnings: Array<string> = []
    if (AnimationModel.scanBudgetReached({ window: planned.window, source, frameCount: frames.length }))
      warnings.push(
        source.durationSeconds === undefined
          ? `The clip does not report its length; the analysis stopped at ${String(window.endSeconds)} s (300 scan frames). Call again with startSeconds: ${String(window.endSeconds)} to read on.`
          : 'The scan reached its 300-frame budget before the end of the window; narrow startSeconds/endSeconds for the rest.',
      )
    if (selection.omittedMotions > 0)
      warnings.push(
        `${String(selection.omittedMotions)} later motion(s) have timings but no frames within maxFrames; raise maxFrames (up to 24) or narrow the window.`,
      )
    if (window.scanFps < 10) warnings.push('A long window lowers the scan rate; narrow it around one animation for finer timings.')
    yield* Effect.annotateCurrentSpan({ 'tweet_context.frames': stored.length, 'tweet_context.motions': described.motions.length })

    const output: AnimationFrames = {
      source: { path: reference.shown, ...source },
      window: { ...window, timingPrecisionSeconds: Math.round(1_000 / window.scanFps) / 1_000 },
      timeline: described.timeline,
      motions: described.motions,
      frames: selection.frames.flatMap((frame, index) => {
        const image = stored[index]
        if (image === undefined) return []
        const entry: Types.Mutable<AnimationFrames['frames'][number]> = {
          atSeconds: AnimationModel.frameTime(window, frame.index),
          role: frame.role,
          image: image.uri,
        }
        if (frame.motion !== undefined) entry.motion = frame.motion
        return [entry]
      }),
      images: stored,
      warnings,
      untrusted: true,
    }
    return output
  }, Effect.scoped)
})
