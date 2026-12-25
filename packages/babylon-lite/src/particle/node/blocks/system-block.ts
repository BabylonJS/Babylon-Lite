import type { Color4, Vec2 } from "../../../math/types.js";
import { captureInitialRenderDirection } from "../../particle-render-direction.js";
import type { NpeBlockEvaluator, NpeInitializer } from "../npe-context.js";
import { numberOr } from "../npe-value.js";

/**
 * `SystemBlock` — the graph root. Applies update speed, blend mode, emit rate, target stop duration, and the
 * particle texture onto the {@link ParticleSystem} built by the upstream `particle` chain. A connected emit-rate
 * graph installs a per-step getter. The lifecycle settings (manual emit count, pre-warm, start delay, doNoStart,
 * dispose-on-stop) are copied onto the system, and so are the render settings (billboard mode, translation pivot,
 * texture mask) that the particle billboard shader draws. A connected texture source loads as a build promise, so the
 * set is only ready once it settles. Babylon.js uses offset.y for ordinary particle UVs but 1 - offset.y for
 * sprite sheets. Only sheets already match Lite's top-down billboard UVs, so they preserve the source upload flip.
 */
export const npeBlock: NpeBlockEvaluator = {
    build(block, ctx) {
        const system = ctx.state.system!;
        // A partial reference must reach validation too; editor-exported empty sockets have only a name.
        const triggers = block.inputs.some((input) => (input.name === "onStart" || input.name === "onEnd") && (input.targetBlockId != null || input.targetConnectionName != null))
            ? import("./system-triggers.js").then((m) => m.withTriggers(block, ctx._plans!, initialize))
            : undefined;
        if (system.createLifeTime && !system.createPosition) {
            return Promise.all([import("./default-point.js"), triggers]).then(([m, apply]) => m.withDefaultPoint(ctx.state.isLocal, apply ?? initialize));
        }
        if (triggers) {
            return triggers;
        }
        initialize(block, ctx);
    },
};

const initialize: NpeInitializer = (block, ctx) => {
    const system = ctx.state.system!;

    const serialized = block.serialized;
    system.updateSpeed = numberOr(serialized.updateSpeed, system.updateSpeed);
    system.blendMode = numberOr(serialized.blendMode, system.blendMode);

    // Babylon.js reads the render settings once at build. Connected values are copied, as a getter may reuse its
    // result object; a missing pivot or mask keeps the createParticleSystem default, which is Babylon.js's. A
    // system that is not billboard-based keeps its billboard mode, which the shader then ignores, as Babylon.js does.
    system._billboardMode = numberOr(serialized.billBoardMode, system._billboardMode);
    system._renderingGroupId = numberOr(serialized.renderingGroupId, system._renderingGroupId);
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

    const emitRate = ctx.input(block, "emitRate");
    if (ctx.isConnected(block, "emitRate")) {
        system._emitRateGetter = () => numberOr(emitRate(0), system.emitRate);
    } else {
        // Babylon.js migrates the legacy field onto the socket after restoring its literal.
        system.emitRate = numberOr(serialized.emitRate, numberOr(emitRate(0), system.emitRate));
    }
    system.targetStopDuration = numberOr(ctx.input(block, "targetStopDuration")(0), system.targetStopDuration);

    // Missing lifecycle settings keep the createParticleSystem defaults, which are Babylon.js's.
    system._manualEmitCount = numberOr(serialized.manualEmitCount, system._manualEmitCount);
    system._preWarmCycles = numberOr(serialized.preWarmCycles, system._preWarmCycles);
    system._preWarmStepOffset = numberOr(serialized.preWarmStepOffset, system._preWarmStepOffset);
    system._startDelay = numberOr(serialized.startDelay, system._startDelay);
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
                    system.texture = await loadTexture2D(ctx.engine, texture.url, { invertY: system._spriteSheet ? texture.invertY : !texture.invertY });
                } catch {
                    // Texture failures do not prevent CPU simulation; billboard creation still requires a texture.
                }
            })()
        );
    }
};
