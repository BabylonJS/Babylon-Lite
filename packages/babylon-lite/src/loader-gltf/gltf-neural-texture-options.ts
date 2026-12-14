import type { EngineContext } from "../engine/engine.js";
import type { NeuralTextureOptions } from "./neural-types.js";

/** @internal */
export const NEURAL_TEXTURE_EXTENSION = "BABYLON_materials_neural_texture";

/**
 * Configure neural texture decoding for subsequent glTF loads on this engine.
 * The extension is discovered automatically; ordinary assets never load its decoder.
 * In-flight loads and existing materials are unchanged. Options are copied.
 */
export function setGltfNeuralTextureOptions(engine: EngineContext, options: NeuralTextureOptions): void {
    engine._gltfFeatureOptions = { ...engine._gltfFeatureOptions, [NEURAL_TEXTURE_EXTENSION]: { ...options } };
}
