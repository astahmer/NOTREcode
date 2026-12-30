# t3code palette provenance

- Source: <https://github.com/pingdotgg/t3code>, `packages/shared/src/themePalettes.ts`
- Revision: `4ecc20bc96aaa95690cf0ad85d0d86a61ee68baa` (2026-12-30)
- Licence: MIT, Copyright (c) 2026 T3 Tools Inc. (full text below)
- Ported: the five built-in palettes' colour roles (`t3-chat`, `grove`, `ocean`, `ember`, `iris`, light and dark) as
  plain palette documents (`palettes/<id>.json`) loaded by the generic palette loader. Ids are `notret3-*` and names are
  Chat, Grove, Ocean, Ember and Iris; no logos, marks or code beyond the colour values are taken. The two status colours
  t3code keeps fixed outside the palette (`success`, `info`) are recorded in the README.
- Changes: colours are expressed as opaque `#rrggbb` (OKLCH converted to sRGB), one document per theme with its dark
  variant, and the mapping onto NOTREcode's seventeen roles lives in `src/palette.ts` rather than in the data. No artwork
  or decoration is taken.

```text
MIT License

Copyright (c) 2026 T3 Tools Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
