import type { EffectWrapper } from "./effect-renderer.js";
import { _getEffectShaderModule } from "./effect-renderer.js";

interface CompilationState {
    ready: boolean;
    error: string | null;
    promise: Promise<void>;
}

let compilations: WeakMap<GPUShaderModule, CompilationState> | undefined;

async function checkCompilation(shader: GPUShaderModule): Promise<void> {
    const { messages } = await shader.getCompilationInfo();
    const errors = messages.filter((message) => message.type === "error");
    if (errors.length) {
        throw new Error(errors.map(({ lineNum, linePos, message }) => (lineNum ? `${lineNum}:${linePos}: ${message}` : message)).join("\n"));
    }
}

function getCompilation(wrapper: EffectWrapper): CompilationState {
    const shader = _getEffectShaderModule(wrapper);
    const cache = (compilations ??= new WeakMap());
    const known = cache.get(shader);
    if (known) {
        return known;
    }
    const state: CompilationState = {
        ready: false,
        error: null,
        promise: checkCompilation(shader).then(
            () => {
                state.ready = true;
            },
            (reason: unknown) => {
                const error = reason instanceof Error ? reason : new Error(String(reason));
                state.error = error.message;
                throw error;
            }
        ),
    };
    cache.set(shader, state);
    // Poll-only callers should not receive an unhandled rejection.
    void state.promise.catch(() => undefined);
    return state;
}

/** Start checking the wrapper's WGSL if needed; return true only after successful module compilation. */
export function isEffectWrapperReady(wrapper: EffectWrapper): boolean {
    return getCompilation(wrapper).ready;
}

/** Await WGSL module compilation, rejecting with an error on failure. Does not prepare any target pipeline. */
export function whenEffectWrapperReady(wrapper: EffectWrapper): Promise<void> {
    return getCompilation(wrapper).promise;
}

/** Start checking the wrapper's WGSL if needed; return the known compilation error message, or null. */
export function getEffectWrapperCompilationError(wrapper: EffectWrapper): string | null {
    return getCompilation(wrapper).error;
}
