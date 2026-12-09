import { _getTextureReferenceCount } from "../resource/texture-reference-store.js";
import type { CubeTexture } from "./cube-texture.js";
import type { HtmlTexture2D } from "./html-texture.js";
import type { Texture2D } from "./texture-2d.js";

/** Whether a Lite texture is initialized and still live, like lite-gl's `isTextureReady`.
 * URL loaders resolve to an already-ready texture; HTML textures can be pending or fail.
 * This is not a GPU fence. To release ownership, use Lite's `releaseTexture` in place of
 * lite-gl's `disposeTexture`. An allocation stops being ready after its last owner releases it
 * or after its dedicated disposer, such as `disposePrefilteredCubeTexture`, destroys it.
 * This checks facade lifetime, not the owning device's status.
 */
export function isTextureReady(texture: Texture2D | CubeTexture): boolean {
    const cube = "_texture" in texture;
    const native = cube ? texture._texture : texture.texture;
    const html = texture as Partial<HtmlTexture2D>;
    const depthTarget = cube ? undefined : texture._depthTarget;
    return (
        !!native &&
        !html._disposed &&
        (html._readyState === undefined || html._readyState === "ready") &&
        (!depthTarget || (!depthTarget._disposed && depthTarget._depthTexture === native)) &&
        _getTextureReferenceCount(native) !== 0
    );
}
