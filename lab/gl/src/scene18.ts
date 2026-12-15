import {
    clearEngine,
    createEffect,
    createGLEngine,
    createIndexBuffer,
    createMeshVao,
    createRawTexture,
    createVertexBuffer,
    drawMesh,
    generateTextureMipMaps,
    isEffectReady,
    resizeGLEngine,
    runRenderLoop,
    setCullState,
    setDepthBias,
    setDepthState,
    setEffectFloat4,
    setEffectTexture,
    setTextureAnisotropy,
    setViewport,
    stopRenderLoop,
    useEffect,
    type GLMeshVao,
    type GLTexture,
} from "babylon-lite-gl";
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
    TINT,
    UV_OFFSET_BYTES,
    VERTICES,
} from "./_shared/depth-bias-anisotropy-content";

/**
 * Scene 18 — Depth Bias + Anisotropy.
 *
 * Exercises the two opt-in lite-gl state helpers against a ThinEngine reference
 * (lab/gl/src/babylon-ref-scene18.ts):
 *   - `setTextureAnisotropy`: two receding, trilinear-mipmapped checker strips —
 *     the left one at anisotropy 1, the right one at 16 (clamped to the device
 *     max) — so the far end of the right strip keeps more checker detail.
 *   - `setDepthBias`: a decal stripe is drawn on each strip's own plane and a
 *     stripe on the flat card's own plane, all with depth func LESS. They are
 *     only visible because of the bias: slope + constant on the oblique strips,
 *     constant units only on the screen-parallel card (zero slope).
 *
 * Geometry is authored in clip space (shared with the reference), so no camera
 * convention can differ. `?seekTime=<seconds>` renders one frame and halts; the
 * scene is static, so the perf harness simply redraws it every frame.
 */

const VERTEX_SHADER = `#version 300 es
in vec4 a_position;
in vec2 a_uv;
out vec2 vUV;
void main() {
    vUV = a_uv;
    gl_Position = a_position;
}`;

const FRAGMENT_SHADER = `#version 300 es
precision highp float;
uniform sampler2D uTexture;
uniform vec4 uTint;
in vec2 vUV;
out vec4 glFragColor;
void main() {
    glFragColor = vec4(mix(texture(uTexture, vUV).rgb, uTint.rgb, uTint.w), 1.0);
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

const initStart = performance.now();
const canvas = document.getElementById("renderCanvas") as HTMLCanvasElement;
const engine = createGLEngine(canvas, { alpha: false, depth: true });
const gl = engine.gl;

const effect = createEffect(engine, {
    name: "gl-scene18-depth-bias-anisotropy",
    vertexSource: VERTEX_SHADER,
    fragmentSource: FRAGMENT_SHADER,
    uniformNames: ["uTint"],
    samplerNames: ["uTexture"],
    attributeNames: ["a_position", "a_uv"],
});

/** Trilinear, repeating checker with a full mip chain, then the requested anisotropy. */
function checkerTexture(anisotropy: number): GLTexture {
    const tex = createRawTexture(engine, CHECKER_TEXELS, CHECKER_SIZE, CHECKER_SIZE, {
        minFilter: gl.LINEAR_MIPMAP_LINEAR,
        magFilter: gl.LINEAR,
        wrapS: gl.REPEAT,
        wrapT: gl.REPEAT,
    });
    generateTextureMipMaps(tex);
    // Filters must be set first: anisotropy is forced to 1 unless sampling is fully linear.
    setTextureAnisotropy(tex, anisotropy);
    return tex;
}

const leftTexture = checkerTexture(ANISOTROPY.left);
const rightTexture = checkerTexture(ANISOTROPY.right);
const vertexBuffer = createVertexBuffer(engine, VERTICES);
const indexBuffer = createIndexBuffer(engine, INDICES);

const seekTime = parseSeekTime();
let firstFrameDrawn = false;
let vao: GLMeshVao | null = null;
// Fixed per-frame options, allocated once.
const DEPTH_STATE = { test: true, write: true, func: gl.LESS };
const CLEAR_OPTIONS = { color: CLEAR_COLOR, depth: true };

function drawQuad(quad: number, texture: GLTexture, tint: readonly number[], factor: number, units: number): void {
    setDepthBias(engine, factor, units);
    setEffectFloat4(effect, "uTint", tint[0]!, tint[1]!, tint[2]!, tint[3]!);
    setEffectTexture(effect, "uTexture", texture);
    drawMesh(vao!, 0, quad * QUAD_INDEX_COUNT, QUAD_INDEX_COUNT);
}

runRenderLoop(engine, () => {
    if (!isEffectReady(effect)) {
        return;
    }
    vao ??= createMeshVao(
        engine,
        [
            {
                buffer: vertexBuffer,
                attributes: [
                    { name: "a_position", size: 4, offset: 0, divisor: 0 },
                    { name: "a_uv", size: 2, offset: UV_OFFSET_BYTES, divisor: 0 },
                ],
                computeStride: true,
            },
        ],
        indexBuffer,
        effect
    );
    resizeGLEngine(engine);
    setViewport(engine);

    setCullState(engine, false);
    setDepthState(engine, DEPTH_STATE);
    clearEngine(engine, CLEAR_OPTIONS);
    useEffect(effect);

    drawQuad(QUAD.leftStrip, leftTexture, TINT.strip, 0, 0);
    drawQuad(QUAD.rightStrip, rightTexture, TINT.strip, 0, 0);
    drawQuad(QUAD.leftDecal, leftTexture, TINT.decal, BIAS.decal.factor, BIAS.decal.units);
    drawQuad(QUAD.rightDecal, rightTexture, TINT.decal, BIAS.decal.factor, BIAS.decal.units);
    drawQuad(QUAD.card, leftTexture, TINT.card, 0, 0);
    drawQuad(QUAD.cardStripe, leftTexture, TINT.stripe, BIAS.stripe.factor, BIAS.stripe.units);
    setDepthBias(engine, 0, 0);

    if (!firstFrameDrawn) {
        firstFrameDrawn = true;
        canvas.dataset.drawCalls = String(DRAW_CALLS);
        canvas.dataset.initMs = String(performance.now() - initStart);
        canvas.dataset.ready = "true";
        if (seekTime !== null) {
            canvas.dataset.animationFrozen = "true";
            stopRenderLoop(engine);
        }
    }
});
