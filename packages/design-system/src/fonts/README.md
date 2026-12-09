# InterVariable.woff2 — a subset

Inter 4, the variable font (weight and optical size), cut down to what an
English-only product renders (later-list item 16): 352,240 bytes as released,
110,136 bytes here. The licence is `LICENSE-Inter.txt`, beside it, unchanged.

Kept:

| Range | What |
|---|---|
| U+0020–007E, U+00A0–00FF | Basic Latin and Latin-1: letters, digits, `·` `×` `§`, no-break space |
| U+0100–017F | Latin Extended-A, for names |
| U+2000–206F | General punctuation: `–` `—` `’` `“` `”` `…` `‹` `›` |
| U+20B9 | `₹` |
| U+2190–2193, U+2212 | arrows, the minus sign |
| U+03A3, U+25B8, U+25C2, U+2713 | `Σ` `▸` `◂` `✓` (Inter has no `◂`; it never came from Inter) |

Every OpenType feature is kept (`tnum` draws the tabular figures money columns
use), and both variable axes. A character outside these ranges falls back to
the system font, as it did for any character Inter never had.

Made from the released `InterVariable.woff2` with fontTools 4.55.3 and
brotli 1.1.0, a local tool, not a dependency of the product:

```sh
pyftsubset InterVariable.woff2 \
  --unicodes="U+0020-007E,U+00A0-00FF,U+0100-017F,U+0131,U+0152-0153,U+02C6,U+02DA,U+02DC,U+03A3,U+2000-206F,U+20B9,U+2190-2193,U+2212,U+25B8,U+25C2,U+2713" \
  --layout-features='*' --flavor=woff2 --output-file=InterVariable.woff2
```

`e2e/font.spec.ts` checks, in the browser, that a rupee figure renders from
this file with no glyph falling back.
