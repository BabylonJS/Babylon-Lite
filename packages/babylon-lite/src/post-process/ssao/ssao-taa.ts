import type { GeometryRendererTask } from "../../frame-graph/geometry-renderer-task.js";
import type { SsaoTask } from "../ssao.js";
import { _jitterProjection } from "../taa-geometry.js";
import type { TaaPostProcessTask } from "../taa.js";
import type { SsaoGpuParameters } from "./ssao-gpu.js";
import { _getPbrSsaoPlugin } from "./ssao-pbr.js";
import { getSsaoTemporalEntry } from "./ssao-temporal.js";
import type { XegtaoTemporalGpu } from "./ssao-xegtao-gpu.js";
import { xegtaoTemporalWGSL } from "./ssao-xegtao-wgsl.js";

let linked: WeakSet<GeometryRendererTask | TaaPostProcessTask> | undefined;

/** Right-multiply the inverse VP by the inverse clip translation. */
function jitterInverse(data: Float32Array, offset: number, x: number, y: number): void {
    for (let i = offset; i < offset + 4; i++) {
        data[i + 12] = data[i + 12]! - x * data[i]! - y * data[i + 4]!;
    }
}

/** Make PBR SSAO reconstruct from the TAA projection of its depth producer.
 * Add the tasks in geometry, SSAO, color, TAA order before calling this function. */
export function enableSsaoTaa(ao: SsaoTask, geometry: GeometryRendererTask, taa: TaaPostProcessTask): void {
    const color = taa._sourceRenderTask;
    const scene = color.scene;
    const engine = color.engine;
    const camera = ao.camera;
    const depth = geometry.geometryDepthTexture;
    if (geometry.scene !== scene || ao.scene !== scene || (taa.scene && taa.scene !== scene) || geometry.engine !== engine || ao.engine !== engine || taa.engine !== engine) {
        throw new Error("SSAO and TAA must use the same scene and engine.");
    }
    if (scene._built || ao.temporal._temporalShader || linked?.has(geometry) || linked?.has(taa)) {
        throw new Error("Link SSAO to TAA once, before registering the scene.");
    }
    if (engine.useFloatingOrigin) {
        throw new Error("Linked SSAO and TAA do not support floating origin.");
    }
    const tasks = scene._frameGraph._tasks;
    const g = tasks.indexOf(geometry);
    const a = tasks.indexOf(ao);
    const c = tasks.indexOf(color);
    const t = tasks.indexOf(taa);
    if (g < 0 || g >= a || a >= c || c >= t) {
        throw new Error("Link SSAO to TAA after adding geometry, SSAO, color, and TAA in that order.");
    }
    const velocity = getSsaoTemporalEntry(ao)?.velocity;
    if (ao.depthTexture !== depth || (velocity && velocity !== geometry.geometryLinearVelocityTexture)) {
        throw new Error("Linked SSAO must use depth and any velocity from its geometry pass.");
    }

    const filter = ao._filter;
    const plugin = _getPbrSsaoPlugin(ao);
    if (!filter || !plugin?._prepareDraw) {
        throw new Error("Enable PBR SSAO before linking its TAA pass.");
    }
    (linked ??= new WeakSet()).add(geometry).add(taa);
    const prepareDraw = plugin._prepareDraw;
    const neutralDraw = { targetWidth: 0, targetHeight: 0, _camera: null };
    plugin._prepareDraw = (context) => {
        prepareDraw(context === color._updateContext || taa.executionEnabled === false ? context : neutralDraw);
    };

    let x = 0;
    let y = 0;
    let previousX = 0;
    let previousY = 0;
    const settings = ao.temporal;
    const prepareGpu = settings._prepareGpu;
    let owner: XegtaoTemporalGpu | undefined;
    settings._prepareGpu = (gpu, velocityView) => {
        prepareGpu?.(gpu, velocityView);
        owner = gpu;
    };
    settings._temporalShader = (kind) => xegtaoTemporalWGSL(kind, "+t.tolerance.zw", "(motion-t.tolerance.zw)");
    let params: SsaoGpuParameters;
    let offsetX: number | undefined;
    let offsetY: number | undefined;
    ao._filter = {
        ...filter,
        prepare(gpu, parameters) {
            const sample = geometry._taaSample;
            if (geometry.executionEnabled === false || (taa.executionEnabled !== false && (sample?.frame !== engine._currentEncoder || sample?.taa !== taa))) {
                throw new Error("Linked SSAO requires a geometry pass rendered first with the same TAA camera and projection.");
            }
            if (ao.normalTexture && ao.normalTexture !== geometry.geometryViewNormalTexture && ao.normalTexture !== geometry.geometryWorldNormalTexture) {
                throw new Error("Linked SSAO must use normals from its geometry pass.");
            }
            if ((color._config.cam ?? scene.camera) !== camera) {
                throw new Error("Linked SSAO and TAA must use the same camera.");
            }
            x = taa.executionEnabled === false ? 0 : sample!.x;
            y = taa.executionEnabled === false ? 0 : sample!.y;
            filter.prepare(gpu, parameters);
            params = parameters;
            offsetX = params.offsetX;
            offsetY = params.offsetY;
            params.offsetX = (offsetX ?? 0) - x * params.tanX;
            params.offsetY = (offsetY ?? 0) - y * params.tanY;
            if (settings.enabled && owner) {
                const data = owner.data;
                _jitterProjection(data, 32, previousX, previousY);
                jitterInverse(data, 52, x, y);
                jitterInverse(data, 68, previousX, previousY);
                data[86] = (x - previousX) * 0.5;
                data[87] = (previousY - y) * 0.5;
                // These two rows are derived from the clean inverse VP and undergo the same change of basis.
                data[91] = data[91]! - x * data[88]! - y * data[89]!;
                data[95] = data[95]! - x * data[92]! - y * data[93]!;
            }
        },
        execute(gpu, encoder) {
            filter.execute(gpu, encoder);
            params.offsetX = offsetX;
            params.offsetY = offsetY;
            previousX = x;
            previousY = y;
        },
    };

    const dispose = taa.dispose;
    taa.dispose = () => {
        taa.dispose = dispose;
        linked!.delete(geometry);
        linked!.delete(taa);
        plugin._prepareDraw = prepareDraw;
        ao._filter = filter;
        settings._prepareGpu = prepareGpu;
        delete settings._temporalShader;
        owner?.data.fill(0, 86, 88);
        color._sceneUboCacheKey.length = 0;
        ao._filter?.reset();
        dispose();
    };
}
