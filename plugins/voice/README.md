# @notrecode/voice

Voice dictation for NOTREcode: `voice.transcribe` turns a recording of speech into text, and `/voice` in the terminal UI
records with the microphone this machine already has and puts the transcript in the composer.

Off by default: transcribing sends the recording to a provider and spends its quota. Turn it on with
`notre plugins enable voice` (or `notre config set voice.enabled true`), or install the NOTREcodex pack, which turns it
on and sets the Codex-style command surface.

## What it does

- **`voice.transcribe`** takes `path` (a file on the server) or `base64` (the audio bytes) plus `mime`
  (`audio/wav`, `audio/mpeg`, `audio/mp4`, `audio/webm`, `audio/ogg` or `audio/flac`) and optional `language`. It returns
  `{ text }`.
- The first backend is an **OpenAI-compatible `/audio/transcriptions` endpoint** (default `https://api.openai.com/v1`,
  model `gpt-4o-mini-transcribe`): it posts `multipart/form-data` with the `file` part (`audio.<ext>`), `model`,
  `response_format=json` and the optional `language`, sending `Authorization: Bearer` with the key resolved from a
  `secret:ALIAS` reference. The key is never stored in configuration and never printed.
- The backend is a **contribution** on `voice.transcribe` (`name: 'openai-transcription'`, `strength: 'default'`):
  another plugin can replace it by contributing its own `impl` with `strength: 'normal'` or `'force'`, without changing
  the TUI, CLI, MCP or web callers.
- **`/voice` in `notre tui`** toggles dictation. It reads `voice.enabled` first (when off it names the setting and the
  NOTREcodex pack), detects a recorder at run time among `arecord`, `sox` and `ffmpeg` through the Effect process service
  (when none is found it names the install command for each), records a 16 kHz mono WAV to a temporary file, stops on the
  second `/voice`, and calls `voice.transcribe`. The transcript is **inserted into the composer at the caret and never
  sent**: the person reviews it and presses Enter themselves. If the recorder, the microphone or the provider fails,
  the banner names what failed and the next step.
- One tracing span per transcription (`voice transcribe`, with the byte count only — never the audio, key or text) and
  one per recording in the TUI (`voice record`, byte count only).

## Settings

| Setting          | Default                     | Meaning                                                              |
| ---------------- | --------------------------- | -------------------------------------------------------------------- |
| `voice.enabled`  | `false`                     | The plugin switch; off by default because it spends provider quota.  |
| `voice.baseUrl`  | `https://api.openai.com/v1` | Base URL of an OpenAI-compatible API; reads `/audio/transcriptions`. |
| `voice.model`    | `gpt-4o-mini-transcribe`    | Model sent as the multipart `model` field.                           |
| `voice.apiKey`   | `secret:OPENAI_API_KEY`     | Key as a `secret:ALIAS` reference, resolved server-side.             |
| `voice.language` | unset                       | ISO-639-1 language hint (for example `fr`); unset detects speech.    |

Set the key with `notre secrets set OPENAI_API_KEY` (or export `NOTRECODE_SECRET_OPENAI_API_KEY`).
The API key is used only against the configured endpoint; NOTREcode never takes a token from another program.

## From the command line

```sh
notre voice transcribe --path clip.wav --mime audio/wav
notre voice transcribe --base64 "$(base64 -w0 clip.ogg)" --mime audio/ogg --language fr
```

Every failure carries a `message` and a `hint`: an unreadable file, an empty recording, invalid base64, a recording over
25 MB, a missing secret, a refused key (`401`/`403`), a wrong endpoint (`404`), a rate limit (`429`) and an unexpected
provider answer each name what to change and retry.

## Limits

- Dictation is the terminal UI only in this slice; the web composer's microphone button is a follow-up.
- The recorder writes WAV (`audio/wav`); the TUI sends that format. `voice.transcribe` itself accepts the common audio
  containers.
- A real microphone capture is not tested on a host without one; the recorder probe is proven against a real executable
  fixture and the operation is proven against a real local HTTP endpoint and fixture audio.
