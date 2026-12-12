import type { EngineContext } from "../engine/engine.js";
import type { NeuralTextureOptions } from "./neural-types.js";

let optionsByDocument: WeakMap<object, NeuralTextureOptions> | undefined;

/**
 * Configure neural texture decoding for subsequent glTF loads on this engine.
 * The extension is discovered automatically; ordinary assets never load its decoder.
 * In-flight loads and existing materials are unchanged. Options are copied.
 */
export function setGltfNeuralTextureOptions(engine: EngineContext, options: NeuralTextureOptions): void {
    const snapshot = { ...options };
    engine._prepareGltfDocument = (document) => {
        (optionsByDocument ??= new WeakMap()).set(document, snapshot);
    };
}

/** @internal Settings in effect when this document's load started. */
export function getGltfNeuralTextureOptions(document: object): NeuralTextureOptions | undefined {
    return optionsByDocument?.get(document);
}
