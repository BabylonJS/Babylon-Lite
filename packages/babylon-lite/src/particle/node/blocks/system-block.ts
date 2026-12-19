import type { Color4, Vec2 } from "../../../math/types.js";
import { captureInitialRenderDirection } from "../../particle-render-direction.js";
import type { NpeBlockEvaluator } from "../npe-build.js";

/**
 * `SystemBlock` — the graph root. Applies update speed, blend mode, emit rate, target stop duration, and the
 * particle texture onto the {@link ParticleSystem} built by the upstream `particle` chain. A connected emit-rate
 * graph installs a per-step getter. The lifecycle settings (manual emit count, pre-warm, start delay, doNoStart,
 * dispose-on-stop) are copied onto the system, and so are the render settings (billboard mode, translation pivot,
 * texture mask) that the particle billboard shader draws. A connected texture source loads as a build promise, so the
 * set is only ready once it settles.
 */
export const npeBlock: NpeBlockEvaluator = {
    build(block, ctx) {
        const system = ctx.state.system!;

        const serialized = block.serialized;
        if (typeof serialized.updateSpeed === "number") {
            system.updateSpeed = serialized.updateSpeed;
        }
        if (typeof serialized.blendMode === "number") {
            system.blendMode = serialized.blendMode;
        }

        // Babylon.js reads the render settings once at build. Connected values are copied, as a getter may reuse its
        // result object; a missing pivot or mask keeps the createParticleSystem default, which is Babylon.js's. A
        // system that is not billboard-based keeps its billboard mode, which the shader then ignores, as Babylon.js does.
        if (typeof serialized.billBoardMode === "number") {
            system._billboardMode = serialized.billBoardMode;
        }
        if (typeof serialized.renderingGroupId === "number") {
            system._renderingGroupId = serialized.renderingGroupId;
        }
        if (serialized.isBillboardBased === false) {
            system._isBillboardBased = false;
            captureInitialRenderDirection(system, ctx.state.isLocal ? ctx.state.emitterWorldMatrix : null);
        }
        const pivot = ctx.input(block, "translationPivot")(0) as Vec2 | null;
        if (pivot) {
            system._translationPivot = { x: pivot.x, y: pivot.y };
        }
        const mask = ctx.input(block, "textureMask")(0) as Color4 | null;
        if (mask) {
            system._textureMask = { r: mask.r, g: mask.g, b: mask.b, a: mask.a };
        }

        if (ctx.isConnected(block, "emitRate")) {
            const emitRateGetter = ctx.input(block, "emitRate");
            system._emitRateGetter = () => {
                const emitRate = emitRateGetter(0);
                return typeof emitRate === "number" ? emitRate : system.emitRate;
            };
        } else {
            const emitRate = ctx.input(block, "emitRate", () => 10)(0);
            if (typeof emitRate === "number") {
                system.emitRate = emitRate;
            }
        }

        const targetStop = ctx.input(block, "targetStopDuration", () => 0)(0);
        if (typeof targetStop === "number") {
            system.targetStopDuration = targetStop;
        }

        // Missing lifecycle settings keep the createParticleSystem defaults, which are Babylon.js's.
        const { manualEmitCount, preWarmCycles, preWarmStepOffset, startDelay } = serialized;
        if (typeof manualEmitCount === "number") {
            system._manualEmitCount = manualEmitCount;
        }
        if (typeof preWarmCycles === "number") {
            system._preWarmCycles = preWarmCycles;
        }
        if (typeof preWarmStepOffset === "number") {
            system._preWarmStepOffset = preWarmStepOffset;
        }
        if (typeof startDelay === "number") {
            system._startDelay = startDelay;
        }
        system._disposeOnStop = !!serialized.disposeOnStop;
        system._doNoStart = !!serialized.doNoStart;

        const texture = ctx.texture(block, "texture");
        if (ctx._template) {
            system.texture = ctx._template.texture;
        } else if (texture?.url) {
            ctx.addBuildPromise(
                (async () => {
                    // A failed loader-module import rejects the build. Any rejection from loadTexture2D itself, including its
                    // own lazy mipmap import, is tolerated below with image failures.
                    const { loadTexture2D } = await import("../../../texture/texture-2d.js");
                    try {
                        // Lite's billboard V runs opposite to Babylon.js, so a block invertY of false maps to an upload flip.
                        system.texture = await loadTexture2D(ctx.engine, texture.url, { invertY: !texture.invertY });
                    } catch {
                        // Texture failures do not prevent CPU simulation; billboard creation still requires a texture.
                    }
                })()
            );
        }
    },
};
