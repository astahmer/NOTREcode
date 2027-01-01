---
readme: plugins/voice/README.md
---

Voice dictation for NOTREcode: `voice.transcribe` turns a recording of speech into text through an OpenAI-compatible
`/audio/transcriptions` endpoint, and `/voice` in the terminal UI records with the machine's own microphone and inserts
the transcript into the composer without sending it.

## Use cases

1. **Dictate a prompt in the terminal**: `/voice` starts recording with `arecord`, `sox` or `ffmpeg`, a second `/voice`
   stops and transcribes it, and the text lands at the caret in the composer for review before Enter sends it.
2. **Transcribe a recording from the CLI**: `notre voice transcribe --path clip.wav --mime audio/wav` answers the text,
   with the same operation on the web palette, MCP and agents.
3. **Use a local or different transcription service**: set `voice.baseUrl` to an OpenAI-compatible server and keep the
   key as a `secret:ALIAS`, or replace the default `impl` contribution with another plugin's backend.
4. **Keep the feature quiet until wanted**: the plugin is off by default because it sends audio to a provider and spends
   its quota; `notre plugins enable voice` or the NOTREcodex pack turns it on.

## Key settings

1. `voice.enabled`: off by default; turns the plugin on (the NOTREcodex pack turns it on).
2. `voice.baseUrl`: the OpenAI-compatible API base; default `https://api.openai.com/v1`, reads
   `/audio/transcriptions`.
3. `voice.model`: the transcription model; default `gpt-4o-mini-transcribe`.
4. `voice.apiKey`: a `secret:ALIAS` reference (default `secret:OPENAI_API_KEY`), resolved server-side, never the key
   itself.
5. `voice.language`: optional ISO-639-1 language hint.
