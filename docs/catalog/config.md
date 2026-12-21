---
readme: plugins/config/README.md
screenshots: plugins/config/artifacts/config-desktop-01-general.png, plugins/config/artifacts/config-desktop-02-modified.png, plugins/config/artifacts/portable-desktop-02-exported.png, plugins/config/artifacts/config-phone-02-modified.png, plugins/config/artifacts/portable-phone-03-preview.png
recordings: plugins/config/artifacts/config-session.txt
---

Settings as operations: every setting with its schema, default and scopes; what differs from defaults; validated writes; and a versioned, shareable export without secrets.

## Use cases

1. **See what you changed**: `notre config diff` lists every non-default with where it comes from.
2. **Share your setup**: `notre config export --share` prints a `notre1.` string; `notre config import` previews and applies it (the profile builder makes one too).

## Key settings

1. `config.shareMaxBytes`: the largest export that also gets a pasteable share string.
