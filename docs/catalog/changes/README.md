# Authored change notes

One file per plugin, `<id>.md`, named after the plugin id in `notre plugins list`. `plugins.whatsNew` reads them, the What's
new panel (`@notrecode/plugin-manager/ui/whats-new`) lists them with the running build's own changes and puts a dot on
what this person has not seen, and `plugins.whatsNewAck` marks them read. `notre plugins whats-new` answers the same list
on the command line, and an agent calls the same operation.

Notes say what changed **for a person**, in their words. A host generation event says which plugin versions loaded in
this process, which is not a release note and not something a person can act on.

A change a person would notice says so in its revision description, one trailer per line of note (the author's call;
a fix nobody sees, a refactor or a test writes nothing, so the panel never holds one entry per tiny change):

```text
feat(keep-awake): name the run that holds the machine awake

Whats-New: keep-awake: The status chip names the run holding the machine awake.
```

`node tooling/whats-new/main.ts` writes every such trailer on `::@` into its plugin's file (a `## <version> — <day>`
section, the plugin's package version and the day it landed; a second run changes nothing), and `--check` fails naming
the files a run would change. Hand-written sections stay as they are.

```markdown
---
plugin: watchtower
---

## 0.2.0 — 2026-11-29

- A panel lists the watched projects, the gaps and the changes since the last report.
- A status chip appears only while the last report is behind the last scan.
```

1. `plugin:` (required): the plugin the file belongs to; it must match the file name, and a mismatch fails the read with
   the line to fix.
2. `## <version> — <YYYY-MM-DD>`: one section per release, newest first. The version is the released one a person is
   running; a note about a version newer than the installed plugin is left out, so a rollback does not claim changes it
   left behind.
3. `- ` lines: one person-facing change each, at least one per section.

Reading is once per plugin and per participant: an installation records where it starts on its first boot (the versions
its lockfile installed), so a fresh install is never told about changes it never had, and it sees a note once — after that
the cursor in `<home>/whats-new.json` holds it. `NOTRECODE_WHATS_NEW_DIR` names another folder (a test's fixture, a
packaged installation that ships the notes elsewhere); a plugin without a file simply has no notes.
