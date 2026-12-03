import { U8 } from "../engine/typed-arrays.js";

/** Lazily load the bundled, pre-baked RGBD BRDF PNG as a Blob. */
export async function loadDefaultBrdfBlob(): Promise<Blob> {
    const dataUrl = (await import("../../assets/brdf-lut.png?inline")).default;
    const binary = atob(dataUrl.slice(dataUrl.indexOf(",") + 1));
    return new Blob([U8.from(binary, (char) => char.charCodeAt(0))], { type: "image/png" });
}
