import type { EngineContext } from "../../engine/engine.js";
import type { DrawBinding } from "../../render/renderable.js";
import type { MaterialPlugin } from "../plugin/material-plugin.js";

/** @internal Resource and matching draw operation for a PBR binding. */
export type PbrTaskDraw = (pass: GPURenderPassEncoder | GPURenderBundleEncoder) => number;

/** @internal Either a fixed group or a task draw that refreshes its group on demand. */
export type PbrBindingResource = GPUBindGroup | PbrTaskDraw;

/** @internal The factory and draw operation travel together through plugin resource versioning. */
export interface PbrBindingDraw {
    /** @internal */
    _makeResource(): PbrTaskDraw;
    /** @internal */
    _drawResource(pass: GPURenderPassEncoder | GPURenderBundleEncoder, resource: PbrBindingResource): number;
}

/** @internal Optional resource-only decoration, installed by an explicit material feature. */
export type PbrBindingDecorator = (
    binding: DrawBinding,
    engine: EngineContext,
    plugins: readonly MaterialPlugin[] | undefined,
    fragmentKey: string,
    features: number,
    features2: number,
    makeResource: () => PbrBindingResource,
    drawResource: PbrBindingDraw["_drawResource"],
    disposers: (() => void)[],
    scope?: object
) => DrawBinding;

/** @internal Construction-only selection of scene-local plugin resources. */
export interface ScopedPbrBindingDecorator {
    (...args: Parameters<PbrBindingDecorator>): DrawBinding;
    /** @internal Select the consuming scope before collecting or binding resources. */
    _prepare(plugins: readonly MaterialPlugin[] | undefined, scope: object): void;
}

/** @internal The unused live binding is constant null after tree-shaking. */
export let pbrBindingDecorator: ScopedPbrBindingDecorator | null = null;

/** @internal Isolated from the lazy builder's namespace exports. */
export function installPbrBindingDecorator(decorator: ScopedPbrBindingDecorator): void {
    pbrBindingDecorator = decorator;
}
