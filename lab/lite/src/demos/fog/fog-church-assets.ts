/** The stained-glass church, by its path in the BabylonJS/Assets repository (served from assets.babylonjs.com):
 *  "Church" by stereoscopic (CC0), rebuilt as a light-tight romanesque nave with Poly Haven surfaces (CC0) and ten
 *  stained-glass panes cut from The Met's Boppard lancets (CC0). Each pane node carries its light-cookie rectangle in
 *  `extras.lightCookie` (glTF space). See docs/lite/architecture/56-volumetric-fog.md. */
export const CHURCH_FILE = "meshes/RomanesqueChurch/romanesque-church.glb";

const ASSETS_URL = "https://assets.babylonjs.com/";

export function churchAssetUrl(file: string): string {
    return ASSETS_URL + file;
}
