---
readme: plugins/pr-cockpit-github/README.md
---

Connects PR Cockpit to GitHub on `github.com`: its pull requests, reviews and actions through your signed-in `gh` CLI. It needs PR Cockpit (`pr-cockpit`) and is off by default because it reads GitHub on its own with your `gh` sign-in.

## Use cases

1. **Keep GitHub support on for PR Cockpit**: `notre plugins enable pr-cockpit-github`, or use the switch in **Settings › Plugins**. Enabling it enables PR Cockpit with it; if PR Cockpit was already on before this plugin existed, turn this one on once. Your settings, thread links, drafts and saved views stay, because they belong to PR Cockpit. While it is off, PR Cockpit says: PR Cockpit has no code host to read. Enable PR Cockpit for GitHub with `notre plugins enable pr-cockpit-github` or in Settings › Plugins, then select Refresh.
2. **Review and act on GitHub pull requests**: PR Cockpit's panels read GitHub through your `gh` sign-in, and send only the comments, reviews, labels, edits and actions a person confirms.
3. **Keep your links, drafts and saved views**: thread links stay in NOTREcode's store, and unsubmitted review comments and saved views stay in this browser.

## Key settings

1. The plugin has no settings of its own: enable it with `notre plugins enable pr-cockpit-github`, and sign in with `gh auth login`. To disable it, run `notre plugins disable pr-cockpit-github`; to disable PR Cockpit too, run `notre plugins disable pr-cockpit --with-dependents`.
