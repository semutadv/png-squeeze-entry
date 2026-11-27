# png-squeeze — squeeze screenshots into the smallest PNG

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/semutadv/png-squeeze-entry/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/semutadv/png-squeeze-entry/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

An entry for make.fun's **png-squeeze-01** bounty: re-encode each 1280×720
screenshot as a lossless PNG — every pixel, including the colour of fully
transparent pixels, decoding exactly as it was — in as few bytes as possible.

## How it squeezes

`main.ts` is a self-contained PNG codec (Node's built-ins only) that races
several lossless encodings of each image and keeps the smallest file:

1. **Study the pixels.** One pass learns whether alpha is uniformly opaque,
   whether transparency is binary, whether every pixel is grey, the distinct
   colours (while a palette stays possible), and which colours appear fully
   transparent.
2. **Reduce the colour model, only when provably exact.** An indexed palette
   (two orderings race: by frequency, by luminance; translucent entries first
   so `tRNS` stays short) when there are at most 256 distinct colours; grey or
   grey+alpha when `r = g = b` everywhere; plain RGB when nothing is
   transparent; RGB or grey with a `tRNS` key when transparency is a single
   colour no opaque pixel uses; RGBA otherwise.
3. **Screen filters cheaply, finish strongly.** For each form, every fixed
   filter (None, Sub, Up, Paeth) and two per-row adaptive rules — least signed
   byte sum, and fewest distinct adjacent byte pairs — are weighed by a fast
   zlib pass at level 6. Screenshots repeat whole rows verbatim, so leaving
   data unfiltered is always a candidate: it keeps those repeats exact for
   the compressor, and it wins more often than filtering folklore suggests.
4. **Finals at level 9.** The screen's winner (and a close runner-up) is
   re-deflated at level 9 under zlib's default strategy and, for filtered
   data, the filtered-data strategy. The smallest whole file is written, with
   only the chunks a strict reader accepts: IHDR, PLTE, tRNS, IDAT, IEND, bit
   depth 8, never interlaced.

The search effort is a pure function of the pixels — never of the clock — so
two runs over the same set write byte-identical files.

On the kit's practice set this writes **561,530 bytes** in total against the
house baseline's (fixed-paeth 1.0.0) **708,151 bytes**, scoring **702,423**
of 1,000,000 to the baseline's 420,399 under the contest's own checker.

## Run it locally

```sh
mkdir -p out
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

In the contest sandbox the program reads `/input/<id>/image.png` and writes
`/output/<id>/image.png`, creating each output directory itself.

## Licence

MIT — see `LICENSE`.
