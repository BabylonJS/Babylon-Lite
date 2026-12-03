import type { EnvironmentTextures } from "./load-env.js";
import { polynomialToPreScaledHarmonics } from "./load-env.js";
import type { EngineContext } from "../engine/engine.js";
import { U8 } from "../engine/typed-arrays.js";
import { getBilinearSampler, getTrilinearSampler } from "../resource/samplers.js";

const RAW_RGBD_DECODE: ImageBitmapOptions = { premultiplyAlpha: "none", colorSpaceConversion: "none" };

/**
 * Lazily load the bundled, pre-baked RGBD BRDF PNG as a Blob. The inlined `data:` URL is decoded
 * locally rather than fetched, so a `connect-src 'self'` Content Security Policy cannot block it.
 */
export async function loadDefaultBrdfBlob(): Promise<Blob> {
    const dataUrl = (await import("../../assets/brdf-lut.png?inline")).default;
    const binary = atob(dataUrl.slice(dataUrl.indexOf(",") + 1));
    return new Blob([U8.from(binary, (char) => char.charCodeAt(0))], { type: "image/png" });
}

/**
 * Join two independently prepared inputs. Rejects as soon as either input fails, keeps the other
 * branch's rejection observed, and releases resources a successful branch produces after a failure.
 */
export function joinOwned<A, B>(a: Promise<A>, b: Promise<B>, releaseA: (value: A) => void, releaseB: (value: B) => void): Promise<[A, B]> {
    return Promise.all([a, b]).catch((error: unknown) => {
        a.then(releaseA, () => {});
        b.then(releaseB, () => {});
        throw error;
    });
}

/**
 * Decode `.env` face images with raw RGBD bytes. If any face fails, close every face that decoded
 * before rethrowing, so a corrupt face cannot leak its siblings' bitmaps.
 */
export async function decodeEnvFaces(blobs: readonly Blob[]): Promise<ImageBitmap[]> {
    const results = await Promise.allSettled(blobs.map((blob) => createImageBitmap(blob, RAW_RGBD_DECODE)));
    const failed = results.find((result) => result.status === "rejected");
    if (failed) {
        for (const result of results) {
            if (result.status === "fulfilled") {
                result.value.close();
            }
        }
        throw failed.reason;
    }
    return results.map((result) => (result as PromiseFulfilledResult<ImageBitmap>).value);
}

/** Decode the bundled BRDF lookup texture, or fetch and decode an override with URL-specific diagnostics. */
export async function loadBrdfImage(url?: string): Promise<ImageBitmap> {
    if (url === undefined) {
        return createImageBitmap(await loadDefaultBrdfBlob(), RAW_RGBD_DECODE);
    }
    const response = await fetch(url);
    // A non-OK status is rejected without reading the body, so a 404 placeholder image cannot
    // silently stand in for the LUT and an SPA error page is never buffered just for diagnostics.
    if (response.ok) {
        try {
            // A bare `createImageBitmap` rejects as an opaque `InvalidStateError` naming nothing, so
            // every decode failure — SPA 200 HTML fallback, text/plain, corrupt PNG — funnels into
            // the diagnostic below.
            return await createImageBitmap(await response.blob(), RAW_RGBD_DECODE);
        } catch {
            // Fall through to the shared diagnostic.
        }
    }
    throw new Error(`BRDF LUT '${url}' is not an image (${response.status} ${response.headers.get("content-type") ?? ""}).`);
}

/**
 * Assemble the EnvironmentTextures object from pre-computed components.
 *
 * `sphericalHarmonics` may be supplied to reuse the array from a previous assembly — device-lost
 * recovery re-parses the same source file, so recomputing would only rebuild an identical array.
 */
export function assembleEnvironmentTextures(
    specularCube: GPUTexture,
    brdfLut: GPUTexture,
    irradianceSH: Float32Array,
    lodGenerationScale: number,
    engine: EngineContext,
    sphericalHarmonics?: Float32Array
): EnvironmentTextures {
    return {
        specularCube,
        specularCubeView: specularCube.createView({ dimension: "cube" }),
        brdfLut,
        brdfLutView: brdfLut.createView(),
        cubeSampler: getTrilinearSampler(engine),
        brdfSampler: getBilinearSampler(engine),
        irradianceSH,
        sphericalHarmonics: sphericalHarmonics ?? polynomialToPreScaledHarmonics(irradianceSH),
        lodGenerationScale,
    };
}
