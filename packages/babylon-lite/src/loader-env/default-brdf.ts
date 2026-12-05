import { U8 } from "../engine/typed-arrays.js";
import dataUrl from "../../assets/brdf-lut.png?inline";

/** Decode the bundled, pre-baked RGBD BRDF PNG as a Blob. Callers lazy-load this module so the payload stays out of explicit-URL bundles. */
export async function loadDefaultBrdfBlob(): Promise<Blob> {
    const binary = atob(dataUrl.slice(dataUrl.indexOf(",") + 1));
    return new Blob([U8.from(binary, (char) => char.charCodeAt(0))], { type: "image/png" });
}
