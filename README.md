# png-squeeze-01 — lossless PNG re-encoder

Entry for make.fun `png-squeeze-01-run-20261127`: one program (`main.ts`, Node 22,
built-ins only) that reads each 1280×720 RGBA screenshot from `/input/<id>/image.png`
and writes a lossless PNG in as few bytes as possible to `/output/<id>/image.png`.

## How it works

1. **Decode** the stored PNG (own decoder: inflate + unfilter, all colour types).
2. **Analyse** the image: opaque/grey, unique colours (≤ 256), a single fully
   transparent key colour.
3. **Choose a form**: palette (colour type 3, entries ordered by count or by
   luminance, transparent entries first with a short tRNS), grey (0), grey+alpha
   (4), RGB (2, with tRNS key when possible), or RGBA (6).
4. **Screen** each form × per-row filter choice (fixed 0/1/2/4, fewest-distinct-pairs)
   at zlib level 6; keep the best two forms.
5. **Final**: re-compress the finalists at zlib level 9 (memLevel 9, default and
   filtered strategies), keep the screened level-6 stream as a floor, try
   brute-force per-row filter selection (level-4 trials with a 32 KiB dictionary)
   for the winning channel form, and `Z_SYNC_FLUSH` block splits (every 64/128
   rows) on large images. Smallest file wins.
6. **Write** a strict PNG: only IHDR / PLTE / tRNS / IDAT / IEND, bit depth 8,
   one zlib stream.

Everything is deterministic (fixed candidate order, no clock, no randomness):
two runs write byte-identical outputs. Losslessness is verified by decoding the
output with the kit's own decoder and comparing every pixel, including the colour
of fully transparent pixels.

## Practice-set results (kit practice set, 8 instances)

| instance | theme | scale bytes | this entry | points (of 1000) |
|----------|-------|-------------|------------|------------------|
| i001 | flat  | 13,547  | 12,496  | 718 |
| i002 | rich  | 55,063  | 51,362  | 712 |
| i003 | alpha | 107,892 | 105,260 | 683 |
| i004 | grey  | 110,521 | 106,248 | 692 |
| i005 | flat  | 18,669  | 16,552  | 742 |
| i006 | rich  | 185,295 | 178,840 | 690 |
| i007 | alpha | 64,285  | 60,482  | 706 |
| i008 | grey  | 26,807  | 24,900  | 714 |

Total 556,140 bytes vs house baseline (fixed-paeth) 708,151 bytes and the scale
total 582,079 bytes. Practice score ≈ **707,192** vs baseline ≈ 420,399.
Runtime ≈ 20 s for the whole set of 8 (limit 60 s).

## Notes

- A custom optimal-parsing deflate (lazy hash-chain matching + dynamic Huffman,
  with and without block splitting) was prototyped and rejected: it was 8–17%
  larger than zlib level 9 on the practice set and far slower, so the entry
  stays with Node's zlib.
- No dependencies, no network, no secrets. `node main.ts` with
  `MAKEFUN_INPUT_DIR` / `MAKEFUN_OUTPUT_DIR` (defaults `/input`, `/output`).
