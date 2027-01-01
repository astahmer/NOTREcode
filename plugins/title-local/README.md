# @notrecode/title-local

Local titles: a small T5 model run on this machine names threads, with no account and no cost per title. It replaces the title source of [`thread-titles`](../thread-titles/README.md) (`threads.suggestTitle`, overriding `thread-titles/model`), so automatic titles after the first answer use it.

A built-in, **off by default**: it needs a model folder and `onnxruntime-node`, which notrecode does not install. Enable it with `notre plugins enable title-local` once both are there.

## Setup

1. Put the title model in a subfolder named after it: `<folder>/large` or `<folder>/small`. Each holds what the notre-title export writes: `encoder_model.onnx`, `decoder_model_merged.onnx`, `weights.bin`, `spiece.model` and `config.json`. The models are not offered for download yet, and nothing is downloaded.
2. Install `onnxruntime-node` where the server can import it.
3. `notre config set plugins.builtin.title-local.config.folder <folder>`, or Settings › Plugins › Local titles › Folder.
4. With only the small model there, `notre config set plugins.builtin.title-local.config.size small`.
5. `notre plugins enable title-local`.

## Settings

| Setting   | Default | Notes                                                                                 |
| --------- | ------- | ------------------------------------------------------------------------------------- |
| `folder`  | none    | The folder with the subfolders `large` and `small`. Without it no title is suggested. |
| `size`    | `large` | The title model: `large` or `small` (below).                                          |
| `threads` | 4       | Processor threads one title may use (1–16).                                           |

## Large or small

| Model   | Size on disk | Memory while it writes a title | Memory kept after the first title | Time per title | Blind score on 175 invented messages |
| ------- | ------------ | ------------------------------ | --------------------------------- | -------------- | ------------------------------------ |
| `large` | 809 MB       | about 2.3 GB                   | about 2.1 GB                      | about 0.5 s    | 6.5 of 10, 6 % bad titles            |
| `small` | 280 MB       | about 1.1 GB                   | about 1.0 GB                      | about 0.2 s    | 6.1 of 10, 12 % bad titles           |

Memory of a Node process running only the model, and the median time of 30 titles, measured on an Apple M4 with four threads. Two rounds of a blind judge; a title is bad at 3 or less.

## How a title is made

1. The first message a person wrote in the thread (the text the model was trained on) is cut to its head and tail and tokenized with the model's SentencePiece pieces.
2. A four-beam search over the ONNX encoder and merged decoder returns the candidate titles.
3. The picker keeps the first candidate that repeats no word, reads as the message's language and fits the limit, repairing a word the model broke from the message; when none passes it cuts the first.
4. The answer is `{ title, suggestedBy: 'title-local/model', model: null, costMicros: 0 }`. Titles run one at a time.

The tokenizer, the beam search and the picker are TypeScript ports of the notre-title Python code, checked against fixtures it wrote (`test/fixtures/`).

## Failures

- No folder: `ThreadTitleUnavailable` names the setting to fill, and nothing is loaded.
- The chosen model is not in the folder: `ThreadTitleUnavailable` names the missing subfolder and the setting that uses the other model. The plugin never switches model on its own.
- A folder or runtime that cannot be loaded: `ThreadTitleUnavailable` with what failed and the fix. The load is tried again on the next title, so installing the runtime needs no restart.
- Each of these also shows in Health and tells the inbox once a day at most, since an automatic title fails with nobody watching. The entry closes when the model loads.

## Known gaps

- Generate title still asks for a title model when none is chosen, even with Local titles on.
- The unit tests run a fake session; the real `onnxruntime-node` run is periodic check TTM1 in plans/17 (last run 2027-01-01, both models: the reference's title for 30 of 30 messages).
