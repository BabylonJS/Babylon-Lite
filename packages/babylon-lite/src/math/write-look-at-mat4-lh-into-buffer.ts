import type { Mat4Storage, Vec3 } from "./types.js";

/** Write an LH look-at view matrix into `out` without allocating. Matches
 *  Babylon.js Matrix.LookAtLHToRef. Storage may be F32- or F64-backed.
 *
 *  Degenerate input (eye on target, or the view direction parallel to `up`)
 *  writes a pure identity matrix, matching `createLookAtMat4LH`'s previous
 *  identity-fallback behaviour. This writer fully overwrites all 16 elements
 *  on every path — see the "writers fully overwrite" convention noted in
 *  `write-ortho-off-center-mat4-lh-into-buffer.ts`. */
export function writeLookAtMat4LHIntoBuffer(out: Float32Array | Float64Array, eye: Vec3, target: Vec3, up: Vec3): void {
    // Babylon.js uses LEFT-HANDED coordinate system. Axes live in scalar locals so the
    // non-degenerate path allocates nothing.
    let zx = target.x - eye.x;
    let zy = target.y - eye.y;
    let zz = target.z - eye.z;
    const zLen = Math.sqrt(zx * zx + zy * zy + zz * zz);
    if (zLen < 1e-10) {
        _writeIdentityInto(out);
        return;
    }
    const invZ = 1 / zLen;
    zx *= invZ;
    zy *= invZ;
    zz *= invZ;

    // xAxis = cross(up, zAxis)
    let xx = up.y * zz - up.z * zy;
    let xy = up.z * zx - up.x * zz;
    let xz = up.x * zy - up.y * zx;
    const xLen = Math.sqrt(xx * xx + xy * xy + xz * xz);
    if (xLen < 1e-10) {
        _writeIdentityInto(out);
        return;
    }
    const invX = 1 / xLen;
    xx *= invX;
    xy *= invX;
    xz *= invX;

    // yAxis = cross(zAxis, xAxis)
    const yx = zy * xz - zz * xy;
    const yy = zz * xx - zx * xz;
    const yz = zx * xy - zy * xx;

    out[0] = xx;
    out[1] = yx;
    out[2] = zx;
    out[3] = 0;
    out[4] = xy;
    out[5] = yy;
    out[6] = zy;
    out[7] = 0;
    out[8] = xz;
    out[9] = yz;
    out[10] = zz;
    out[11] = 0;
    out[12] = -(xx * eye.x + xy * eye.y + xz * eye.z);
    out[13] = -(yx * eye.x + yy * eye.y + yz * eye.z);
    out[14] = -(zx * eye.x + zy * eye.y + zz * eye.z);
    out[15] = 1;
}

function _writeIdentityInto(out: Mat4Storage): void {
    out[0] = 1;
    out[1] = 0;
    out[2] = 0;
    out[3] = 0;
    out[4] = 0;
    out[5] = 1;
    out[6] = 0;
    out[7] = 0;
    out[8] = 0;
    out[9] = 0;
    out[10] = 1;
    out[11] = 0;
    out[12] = 0;
    out[13] = 0;
    out[14] = 0;
    out[15] = 1;
}
