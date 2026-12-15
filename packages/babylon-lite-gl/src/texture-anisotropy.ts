import type { GLTexture } from "./texture.js";
import { bindTextureForUpload } from "./texture.js";

const TEXTURE_MAX_ANISOTROPY_EXT = 0x84fe;
const MAX_TEXTURE_MAX_ANISOTROPY_EXT = 0x84ff;

/**
 * Set a texture's anisotropic filtering level — the lite-gl equivalent of
 * Babylon's `texture.anisotropicFilteringLevel`. The level is clamped to the
 * device maximum (`Infinity` / `-Infinity` clamp to the maximum / `1`) and
 * `NaN` is treated as `1`. It is a no-op when `EXT_texture_filter_anisotropic`
 * is unavailable, on a lost/disposed context, on a disposed texture or on a
 * texture whose target is not `TEXTURE_2D` (e.g. a `GLTexture3D`). Like
 * Babylon's `ThinEngine`, the level is forced to `1` unless sampling is fully
 * linear (a `LINEAR` mag filter and a `LINEAR` / `LINEAR_MIPMAP_*` min filter),
 * because anisotropic filtering would otherwise blur `NEAREST` textures. The
 * check reads the texture's current filters, so set the sampling mode first.
 *
 * Like `updateTextureSamplingMode`, this binds for upload (unit 0) and leaves
 * the texture bound there: configure anisotropy before binding the textures
 * an effect draws with, or rebind them before drawing.
 *
 * Kept in its own module (the extension is queried here, not in the engine
 * caps) so bundles that never call it pay nothing. Like
 * `updateTextureSamplingMode`, the change is not replayed on
 * `webglcontextrestored`; call it again after a restore.
 *
 * @param tex - The texture to update.
 * @param level - The requested anisotropy (`1` disables it).
 * @returns The level applied, or `0` when nothing was applied.
 */
export function setTextureAnisotropy(tex: GLTexture, level: number): number {
    const engine = tex._engine;
    const gl = engine.gl;
    // Checked before binding: a 3D texture would fail to bind to TEXTURE_2D and
    // the previously bound 2D texture would be updated instead.
    if (engine._isLost || engine._disposed || tex._disposed || tex.target !== gl.TEXTURE_2D) {
        return 0;
    }
    if (gl.getExtension("EXT_texture_filter_anisotropic") === null) {
        return 0;
    }
    bindTextureForUpload(engine, tex.handle);
    const min = gl.getTexParameter(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER) as number;
    const linear =
        gl.getTexParameter(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER) === gl.LINEAR && (min === gl.LINEAR || min === gl.LINEAR_MIPMAP_NEAREST || min === gl.LINEAR_MIPMAP_LINEAR);
    // `level || 1` maps NaN (and 0, which clamps to 1 anyway) to 1.
    const applied = linear ? Math.max(1, Math.min(level || 1, (gl.getParameter(MAX_TEXTURE_MAX_ANISOTROPY_EXT) as number) || 1)) : 1;
    gl.texParameterf(gl.TEXTURE_2D, TEXTURE_MAX_ANISOTROPY_EXT, applied);
    return applied;
}
