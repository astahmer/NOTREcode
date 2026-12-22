---
readme: plugins/tracing/README.md
screenshots: plugins/tracing/artifacts/traces-desktop-02-list.png, plugins/tracing/artifacts/traces-desktop-03-waterfall.png, plugins/tracing/artifacts/traces-phone-03-waterfall.png
recordings: plugins/tracing/artifacts/traces-list.txt, plugins/tracing/artifacts/traces-get.txt, plugins/runs/artifacts/runs-inspect.txt
---

One span per operation call in a local trace store, a waterfall view of each run, and optional export to an OpenTelemetry collector. Off by default.

## Use cases

1. **Find the slow step of an agent turn**: turn tracing on, run the turn, then `notre traces list` and the web waterfall show which tool call or model call took the time.
2. **Ship traces to Honeycomb or Grafana**: set `tracing.otlp` to an OTLP/HTTP endpoint (the key stays a `secret:` reference).
3. **Inspect one run end to end**: `notre runs inspect <id>` joins the run journal, its spans and its usage in one report.

## Key settings

1. `tracing.includeDatabase`: also record a span per SQL statement; useful to debug storage, noisy otherwise.
