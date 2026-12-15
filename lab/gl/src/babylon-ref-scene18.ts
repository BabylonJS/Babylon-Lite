import { ThinEngine } from "@babylonjs/core/Engines/thinEngine.js";
import { Constants } from "@babylonjs/core/Engines/constants.js";
import { Effect } from "@babylonjs/core/Materials/effect.js";
import { RawTexture } from "@babylonjs/core/Materials/Textures/rawTexture.js";
// Side-effect import: ThinEngine.createRawTexture lives in an engine extension.
import "@babylonjs/core/Engines/Extensions/engine.rawTexture.js";
import {
    ANISOTROPY,
    BIAS,
    CHECKER_SIZE,
    CHECKER_TEXELS,
    CLEAR_COLOR,
    DRAW_CALLS,
    INDICES,
    QUAD,
    QUAD_INDEX_COUNT,
    STRIDE_BYTES,
    TINT,
    VERTICES,
} from "./_shared/depth-bias-anisotropy-content";

/**
 * Babylon.js reference for GL Scene 18 — Depth Bias + Anisotropy.
 *
 * Reproduces lab/gl/src/scene18.ts with ThinEngine:
 *   - `RawTexture.CreateRGBATexture(…, generateMipMaps = true, …, TRILINEAR)`
 *     with WRAP addressing and `anisotropicFilteringLevel` 1 / 16 — ThinEngine
 *     clamps it to `caps.maxAnisotropy` when the texture is bound, exactly like
 *     lite-gl's `setTextureAnisotropy`.
 *   - `depthCullingState.zOffset` / `zOffsetUnits` — ThinEngine applies them as
 *     `gl.polygonOffset(zOffset, zOffsetUnits)` (enabling POLYGON_OFFSET_FILL when
 *     either is non-zero), the analogue of lite-gl's `setDepthBias`.
 *
 * Geometry, texels and tints come from the same shared module as the lite-gl
 * scene. `?seekTime=<seconds>` renders one frame and halts.
 */

const VERTEX_SHADER = `
attribute vec4 a_position;
attribute vec2 a_uv;
varying vec2 vUV;
void main(void) {
    vUV = a_uv;
    gl_Position = a_position;
}`;

const FRAGMENT_SHADER = `
precision highp float;
uniform sampler2D uTexture;
uniform vec4 uTint;
varying vec2 vUV;
void main(void) {
    gl_FragColor = vec4(mix(texture2D(uTexture, vUV).rgb, uTint.rgb, uTint.w), 1.0);
}`;

/** Parse the parity harness's `?seekTime=<seconds>` query param (null when absent). */
function parseSeekTime(): number | null {
    const raw = new URLSearchParams(window.location.search).get("seekTime");
    if (raw === null) {
        return null;
    }
    const seconds = Number.parseFloat(raw);
    return Number.isFinite(seconds) ? seconds : null;
}

(function () {
    const initStart = performance.now();
    const canvas = document.getElementById("renderCanvas") as HTMLCanvasElement;

    // Same construction as the other GL references (antialias off, opaque, no
    // device-ratio adaptation). ThinEngine requests a depth buffer by default.
    const engine = new ThinEngine(canvas, false, { alpha: false, premultipliedAlpha: false, stencil: false }, false);
    const gl = engine._gl;

    const effect = new Effect({ vertexSource: VERTEX_SHADER, fragmentSource: FRAGMENT_SHADER }, ["a_position", "a_uv"], ["uTint"], ["uTexture"], engine, "");

    const checkerTexture = (anisotropy: number): RawTexture => {
        const tex = RawTexture.CreateRGBATexture(
            CHECKER_TEXELS,
            CHECKER_SIZE,
            CHECKER_SIZE,
            engine,
            true,
            false,
            Constants.TEXTURE_TRILINEAR_SAMPLINGMODE,
            Constants.TEXTURETYPE_UNSIGNED_BYTE
        );
        tex.wrapU = Constants.TEXTURE_WRAP_ADDRESSMODE;
        tex.wrapV = Constants.TEXTURE_WRAP_ADDRESSMODE;
        tex.anisotropicFilteringLevel = anisotropy;
        return tex;
    };
    const leftTexture = checkerTexture(ANISOTROPY.left);
    const rightTexture = checkerTexture(ANISOTROPY.right);
    const vertexBuffer = engine.createVertexBuffer(VERTICES);
    const indexBuffer = engine.createIndexBuffer(INDICES);

    const seekTime = parseSeekTime();
    let firstFrameDrawn = false;
    // Per-draw vertex layout and per-frame viewport, allocated once.
    const VERTEX_LAYOUT = [4, 2];
    const FULL_VIEWPORT = { x: 0, y: 0, width: 1, height: 1 };

    const drawQuad = (quad: number, texture: RawTexture, tint: readonly number[], factor: number, units: number): void => {
        engine.depthCullingState.zOffset = factor;
        engine.depthCullingState.zOffsetUnits = units;
        effect.setFloat4("uTint", tint[0]!, tint[1]!, tint[2]!, tint[3]!);
        effect.setTexture("uTexture", texture);
        engine.bindBuffersDirectly(vertexBuffer, indexBuffer, VERTEX_LAYOUT, STRIDE_BYTES, effect);
        engine.drawElementsType(Constants.MATERIAL_TriangleFillMode, quad * QUAD_INDEX_COUNT, QUAD_INDEX_COUNT);
    };

    engine.runRenderLoop(() => {
        if (!effect.isReady() || !leftTexture.isReady() || !rightTexture.isReady()) {
            return;
        }
        engine.resize();
        engine.setViewport(FULL_VIEWPORT);

        // Set directly on depthCullingState (not setState) so the front face stays GL-default CCW.
        engine.depthCullingState.cull = false;
        engine.depthCullingState.depthTest = true;
        engine.depthCullingState.depthMask = true;
        engine.depthCullingState.depthFunc = gl.LESS;
        engine.clear(CLEAR_COLOR, true, true);
        engine.enableEffect(effect);

        drawQuad(QUAD.leftStrip, leftTexture, TINT.strip, 0, 0);
        drawQuad(QUAD.rightStrip, rightTexture, TINT.strip, 0, 0);
        drawQuad(QUAD.leftDecal, leftTexture, TINT.decal, BIAS.decal.factor, BIAS.decal.units);
        drawQuad(QUAD.rightDecal, rightTexture, TINT.decal, BIAS.decal.factor, BIAS.decal.units);
        drawQuad(QUAD.card, leftTexture, TINT.card, 0, 0);
        drawQuad(QUAD.cardStripe, leftTexture, TINT.stripe, BIAS.stripe.factor, BIAS.stripe.units);
        engine.depthCullingState.zOffset = 0;
        engine.depthCullingState.zOffsetUnits = 0;

        if (!firstFrameDrawn) {
            firstFrameDrawn = true;
            canvas.dataset.drawCalls = String(DRAW_CALLS);
            canvas.dataset.initMs = String(performance.now() - initStart);
            canvas.dataset.ready = "true";
            if (seekTime !== null) {
                canvas.dataset.animationFrozen = "true";
                engine.stopRenderLoop();
            }
        }
    });

    window.addEventListener("resize", () => engine.resize());
})();
