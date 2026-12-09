import type { GsShaderFragment } from "../mesh/GaussianSplatting/gaussian-splatting-mesh.js";
import { wgsl } from "../shader/wgsl.js";

/** Reconstruct antialiased-trained SPZ splats without adding projected Gaussian energy.
 *  Runs before the shared 0.3 px low-pass kernel; pre-subtracting 0.2 leaves SPZ's 0.1 px kernel. */
export const gsSpzCompensationFragment: GsShaderFragment = {
    id: "spzCompensation",
    _vertexSlots: {
        GS_VERTEX_KERNEL: wgsl`
let spzOffDiagonal = cov2d[0][1] * cov2d[0][1];
let spzDetOriginal = cov2d[0][0] * cov2d[1][1] - spzOffDiagonal;
let spzDetBlurred = (cov2d[0][0] + 0.1) * (cov2d[1][1] + 0.1) - spzOffDiagonal;
color.a *= sqrt(max(0.0, spzDetOriginal / spzDetBlurred));
cov2d[0][0] -= 0.2;
cov2d[1][1] -= 0.2;
`,
    },
};
