# How should an agent hand a person downloadable files in a thread? (2026-12-24)

Owner request: a way to make downloadable files available in the chat, like Claude's interface, with a preview that opens at the side (a README, for example), reusing NOTREui components where they fit.

**Answer.** One explicit, server-checked call, `artifacts.deliver`, drawn as a compact card under its tool row. The row opens a File preview panel beside the thread; Download is its own button. It reuses the artifact store, the shared Markdown renderer, the sandboxed page frame, the code view and the kit's buttons. It is not a NOTREui program.

## Why not a NOTREui component

NOTREui draws a card from text the agent writes at the end of a reply. Its 96 components have none for a file or a download. A file needs what that text cannot give: bytes stored before the card shows, a name and size the server vouches for, a refusal when a file holds a credential, and a link signed on press. A thin `File(id)` that points at a delivered file can come later.

## References

Anatomy is from the pages linked and from recall of the products. No official page describing Claude's card for generated files was found.

| Product                                                                                                                                                                                                                                                                         | Copied                                                                                           | Skipped                                       | Proposed by           |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | --------------------------------------------- | --------------------- |
| Claude artifacts ([help](https://support.claude.com/en/articles/17153992-what-are-artifacts-and-how-do-i-use-them), [download guide](https://backrun.co/blog/download-claude-artifacts), [walkthrough](https://albato.com/blog/publications/how-to-use-claude-artifacts-guide)) | Card in the conversation, preview at the side, rendered or source, Copy and Download in the pane | Publish, version stepper, editing in the pane | the owner, both seats |
| Slack file messages ([help](https://slack.com/help/articles/201330736-Add-files-to-Slack), [PDF preview, third party](https://slack.green/en/blog/slack-pdf-preview))                                                                                                           | Several files in one message, kind and size on each                                              | A blank viewer for a file it cannot show      | both seats            |
| ChatGPT file chips and Canvas                                                                                                                                                                                                                                                   | One press to download                                                                            | Links that expire                             | both seats            |
| Lovable and v0 file lists                                                                                                                                                                                                                                                       | One grouped list with a fold                                                                     | A whole project tree                          | both seats            |
| Cursor and Claude Code file links                                                                                                                                                                                                                                               | The source path stays visible                                                                    | A bare path as the only way to a file         | both seats            |

## Council

Seats: Claude Opus and DeepSeek Flash. The Astra and Gemini Hydrogen seats had no account, so two model families judged this.

Decision round: Opus 7/10, Flash 8/10. Adopted from it: every refusal named with its limit, the real path behind a link checked, a content scan for keys, a size cap on the whole call, Download beside the row and never inside it, images in Markdown not fetched, SVG not drawn as an image, a phone falling back to Download for a PDF, a notice when text is shortened. The rest is in [plans/31](../plans/31-deferred.md#files-handed-over-in-a-thread-2026-12-24).

## The visual council

Four pictures of ours next to the closest reference picture, labelled a and b: Claude's artifact pane (from a third-party article) and Slack's file cards and viewer. The bar is a median of 8. Pairs of the decision round's two models; two more seats had no signed-in account.

| Screen (ours, reference in brackets)   | Round 1, Opus | Round 1, Flash | Round 2, Opus | Round 2, Flash |
| -------------------------------------- | ------------- | -------------- | ------------- | -------------- |
| Files in the thread, 1280 px           | 8 [4]         | 8.5 [4.5]      | 8 [4]         | 8.4 [5]        |
| README open beside the thread, 1280 px | 8 [6]         | 8.5 [7.5]      | 7 [6]         | 8.6 [8.2]      |
| A file with no preview, 1280 px        | 8 [3]         | 8 [3]          | 8 [3]         | 8 [4.5]        |
| Files in the thread, 390 px            | 7 [5]         | 8 [5]          | 8 [4]         | 8 [4]          |

Overall: 8 and 8 in both rounds.

- After round 1 a row says "Preview ›" (the chevron alone on a phone): both seats said nothing showed that a row opens.
- After round 2 five files all show, and the fold starts at six: both seats said "Show 1 more" hid one file to save no room. The pictures in the repository are from after that change; it was not scored again.
- Not taken: the pane has no close button of its own, because its tab carries one (the crop left the tab strip out). A zip does not list its files; its row says Download only.

## What the build changed outside the plugin

1. A link or a reload on a phone that names a panel beside the thread now keeps that panel in front (`apps/web/src/web/layout-url.ts`). It was lost for every such panel.
2. Markdown task lists draw as read-only checkboxes everywhere (`packages/web-plugin/src/markdown.ts`).

## Limits

The credential check reads names and the first 10 MiB of text. It does not open archives, PDFs or images. A PDF shows inside the pane only where the browser has its own viewer.
