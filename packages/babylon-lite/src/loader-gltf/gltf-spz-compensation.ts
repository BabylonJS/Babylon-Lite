import type { GsShaderFragment } from "../mesh/GaussianSplatting/gaussian-splatting-mesh.js";
import { wgsl } from "../shader/wgsl.js";

/** Reconstruct antialiased-trained SPZ splats without adding projected Gaussian energy. */
export const gsSpzCompensationFragment: GsShaderFragment = {
    id: "spzCompensation",
    fragmentSlots: {
        GS_VERTEX_BEFORE_KERNEL: wgsl`
kernelSize = 0.1;
let spzDetOriginal = cov2d[0][0] * cov2d[1][1] - cov2d[0][1] * cov2d[0][1];
`,
        GS_VERTEX_AFTER_KERNEL: wgsl`
let spzDetBlurred = cov2d[0][0] * cov2d[1][1] - cov2d[0][1] * cov2d[0][1];
color.a *= sqrt(max(0.0, spzDetOriginal / spzDetBlurred));
`,
    },
};
