# Spec-gloss occlusion fixture

`spec-gloss-occlusion.ktx2` is an original synthetic linear UASTC texture,
with no external artwork. Level 0 is 8×8 straight RGBA `(220, 31, 91, 0)`;
level 1 is 4×4 straight RGBA `(53, 171, 91, 0)`. Uniform colors make the
lower mip impossible to recover by filtering level 0. Red remains nonzero
at zero alpha and green is not a neutral roughness multiplier.

To reproduce, encode straight RGBA PNGs with those pixels using Basis
Universal 1.16.3: `basisu -ktx2 -uastc -ktx2_no_zstandard -linear
-force_alpha`. For level 0 add `-mipmap -mip_smallest 4`. Encode level 1
separately without `-mipmap`, then replace the 16-byte UASTC payload for
level 1 in the first file with level 0's 16-byte payload from the second
file. Use the byte offsets from the KTX2 level index (24 bytes per entry,
starting at byte 80) and keep the first file's header and index.
