# Spec-gloss occlusion fixture

`spec-gloss-occlusion-ktx2.ts` generates an original synthetic linear UASTC
texture in memory for the readback test, with no external artwork. Level 0
is 8×8 straight RGBA `(220, 31, 91, 0)`; level 1 is 4×4 straight RGBA
`(53, 171, 91, 0)`. Uniform colors make the lower mip impossible to
recover by filtering level 0. Red remains nonzero at zero alpha and green
is not a neutral roughness multiplier.

The helper writes the KTX2 header, level index, and format and writer
metadata, then assembles the levels from two encoded 4×4 blocks. To
reproduce the blocks, encode a solid straight RGBA PNG at each level's
dimensions using Basis Universal 1.16.3:
`basisu -ktx2 -uastc -ktx2_no_zstandard -linear -force_alpha`.
Extract the 16-byte block at the offset recorded in the first level-index
entry (byte 80). Level 0 uses four copies of its block; level 1 uses one.
