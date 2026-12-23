/**
 * Text renderer per-draw-group bind-group cache.
 *
 * `LayerGpu.bindGroups` is keyed by draw-group *index*, but `TextData._groups` is not
 * index-stable: `applyReset` rebuilds it in curve-set-first-seen order (reusing the group
 * objects), and `dropEmptyGroup` splices. A cache entry must therefore be invalidated when
 * the group at that index switches to a different curve set — otherwise a run draws while
 * sampling another curve set's atlas textures, which renders correctly-positioned but
 * wrong-shaped glyphs.
 *
 * The atlas-version guard alone cannot catch this: every curve set owns its own
 * `SharedAtlas` (see `makeCurveSet`), and those independent version counters routinely
 * hold the same integer, so a reorder produces no version change. These tests assert on
 * the actual textures bound per group rather than on version numbers.
 *
 * Pure CPU — the GPU device is mocked. Real text draws are covered by the parity scenes.
 */
import { describe, expect, it, vi } from "vitest";

import type { GlyphCurves } from "../../../packages/babylon-lite/src/text/glyph-storage";
import { createGlyphStorage } from "../../../packages/babylon-lite/src/text/glyph-storage";
import type { GlyphRun } from "../../../packages/babylon-lite/src/text/text-data";
import { createTextData, TEXT_INSTANCE_BYTES, updateTextData } from "../../../packages/babylon-lite/src/text/text-data";
import type { TextLayer, TextRenderer } from "../../../packages/babylon-lite/src/text/text-renderer";
import { createTextLayer, createTextRenderer } from "../../../packages/babylon-lite/src/text/text-renderer";
import type { SurfaceContext } from "../../../packages/babylon-lite/src/engine/surface";
import { getRenderingContextKind } from "../../../packages/babylon-lite/src/engine/engine";

// ── Mock GPU device ───────────────────────────────────────────────
// Only the calls the text renderer makes during `_update()` are implemented. Textures and
// their views carry a back-reference so a bind group can be traced to the atlas it samples.

type MockTexture = { label: string; __id: number; createView: () => MockTextureView; destroy: () => void };
type MockTextureView = { __texture: MockTexture };
type MockBindGroup = { label: string; __entries: { binding: number; resource: unknown }[] };

function createMockDevice() {
    let nextTextureId = 0;
    const counters = { bindGroupsCreated: 0, texturesCreated: 0 };

    const device = {
        createBuffer: vi.fn((desc: { label?: string; size: number }) => ({
            label: desc.label ?? "",
            getMappedRange: () => new ArrayBuffer(desc.size),
            unmap: vi.fn(),
            destroy: vi.fn(),
        })),
        createTexture: vi.fn((desc: { label?: string }): MockTexture => {
            counters.texturesCreated++;
            const tex: MockTexture = {
                label: desc.label ?? "",
                __id: nextTextureId++,
                createView: () => ({ __texture: tex }),
                destroy: vi.fn(),
            };
            return tex;
        }),
        createBindGroup: vi.fn((desc: { label?: string; entries: { binding: number; resource: unknown }[] }): MockBindGroup => {
            counters.bindGroupsCreated++;
            return { label: desc.label ?? "", __entries: desc.entries };
        }),
        createBindGroupLayout: vi.fn(() => ({})),
        createPipelineLayout: vi.fn(() => ({})),
        createShaderModule: vi.fn(() => ({})),
        createRenderPipeline: vi.fn(() => ({})),
        queue: { writeBuffer: vi.fn(), writeTexture: vi.fn() },
    };

    return { device, counters };
}

/** A surface backed by the mock device. Each call builds a fresh device so the text
 *  pipeline cache (keyed by device) does not leak between tests. */
function createMockSurface() {
    const { device, counters } = createMockDevice();
    const engine = { _device: device };
    const surface = {
        engine,
        canvas: { width: 800, height: 600 },
        format: "bgra8unorm",
    } as unknown as SurfaceContext;
    return { surface, counters, device };
}

// ── Text fixtures ─────────────────────────────────────────────────

function makeGlyph(glyphId: number): GlyphCurves {
    return {
        glyphId,
        curves: [
            { p0x: 0, p0y: 0, p1x: 50, p1y: 100, p2x: 100, p2y: 0 },
            { p0x: 100, p0y: 0, p1x: 50, p1y: -20, p2x: 0, p2y: 0 },
        ],
        bounds: { xMin: 0, yMin: -20, xMax: 100, yMax: 100 },
    };
}

/** Two curve sets, each with its own `SharedAtlas`. */
function makeStorage() {
    const curves = (ids: number[]) => new Map<number, GlyphCurves>(ids.map((id) => [id, makeGlyph(id)]));
    return createGlyphStorage(
        new Map([
            ["f", curves([1, 2, 3])],
            ["g", curves([1, 2, 3])],
        ])
    );
}

function run(curveSet: string, x: number, glyphIds: number[] = [1, 2]): GlyphRun {
    return {
        curveSet,
        glyphs: glyphIds.map((glyphId, i) => ({ glyphId, x: x + i, y: 0 })),
        pixelsPerFontUnit: 1,
    };
}

// ── Assertions ────────────────────────────────────────────────────

function layerGpu(rr: TextRenderer, layer: TextLayer) {
    const lg = rr._layerGpu.get(layer);
    expect(lg).toBeDefined();
    return lg!;
}

/** Every cached bind group must sample the atlas of the group that now sits at its index. */
function expectBindGroupsMatchGroups(rr: TextRenderer, layer: TextLayer): void {
    const lg = layerGpu(rr, layer);
    const groups = layer.data._groups;

    // One entry per draw group — the cache is truncated with the group list.
    expect(lg._bindGroupCache.length).toBe(groups.length);

    for (let i = 0; i < groups.length; i++) {
        const g = groups[i]!;
        const gpu = g._curveSet._atlas._gpu;
        expect(gpu).not.toBeNull();

        const entry = lg._bindGroupCache[i]!;
        const bg = entry._bindGroup as unknown as MockBindGroup;
        const curveView = bg.__entries.find((e) => e.binding === 1)!.resource as MockTextureView;
        const bandView = bg.__entries.find((e) => e.binding === 2)!.resource as MockTextureView;

        expect(curveView.__texture).toBe(gpu!._curveTex);
        expect(bandView.__texture).toBe(gpu!._bandTex);
        expect(entry._curveSetId).toBe(g._curveSetId);
    }
}

describe("text renderer bind-group cache", () => {
    it("rebinds the correct atlas after a reset reorders draw groups", () => {
        const { surface } = createMockSurface();
        const storage = makeStorage();
        const data = createTextData(storage, [run("f", 0), run("g", 10)]);
        const layer = createTextLayer(data);
        const rr = createTextRenderer(surface, { layers: [layer] });

        expect(getRenderingContextKind(rr)).toBe("text-renderer");
        rr._update();

        expect(data._groups.map((g) => g._curveSetId)).toEqual(["f", "g"]);
        expectBindGroupsMatchGroups(rr, layer);

        const atlasF = storage._curveSets.get("f")!._atlas;
        const atlasG = storage._curveSets.get("g")!._atlas;
        // Independent atlases whose version counters collide — the reason an atlas-version
        // check alone cannot detect the reorder below.
        expect(atlasF._gpu!._uploadedVersion).toBe(atlasG._gpu!._uploadedVersion);
        expect(atlasF._gpu!._curveTex).not.toBe(atlasG._gpu!._curveTex);

        // Same curve sets, same group count, reversed order → `applyReset` swaps the two
        // group objects in `_groups` without changing its length.
        updateTextData(data, { update: "reset", runs: [run("g", 10), run("f", 0)] });
        expect(data._groups.map((g) => g._curveSetId)).toEqual(["g", "f"]);

        rr._update();

        expectBindGroupsMatchGroups(rr, layer);
    });

    it("does not recreate bind groups when nothing changed", () => {
        const { surface, counters } = createMockSurface();
        const storage = makeStorage();
        const data = createTextData(storage, [run("f", 0), run("g", 10)]);
        const layer = createTextLayer(data);
        const rr = createTextRenderer(surface, { layers: [layer] });

        rr._update();
        const afterFirst = counters.bindGroupsCreated;
        expect(afterFirst).toBe(2);

        rr._update();
        rr._update();

        expect(counters.bindGroupsCreated).toBe(afterFirst);
        expectBindGroupsMatchGroups(rr, layer);
    });

    it("truncates the per-group cache when a curve set disappears", () => {
        const { surface } = createMockSurface();
        const storage = makeStorage();
        const data = createTextData(storage, [run("f", 0), run("g", 10)]);
        const layer = createTextLayer(data);
        const rr = createTextRenderer(surface, { layers: [layer] });

        rr._update();
        expect(layerGpu(rr, layer)._bindGroupCache.length).toBe(2);

        updateTextData(data, { update: "reset", runs: [run("g", 10)] });
        rr._update();

        expect(data._groups.map((g) => g._curveSetId)).toEqual(["g"]);
        expectBindGroupsMatchGroups(rr, layer);
    });
});

describe("text renderer instance uploads", () => {
    function instanceWrites(device: { queue: { writeBuffer: ReturnType<typeof vi.fn> } }) {
        return device.queue.writeBuffer.mock.calls.filter((c) => (c[0] as { label: string }).label === "text-layer-instances");
    }

    it("does not rewrite the instance buffer when the tail draw group is removed", () => {
        const { surface, device } = createMockSurface();
        const data = createTextData(makeStorage(), [run("f", 0, [1, 2, 3]), run("g", 10, [1])]);
        const rr = createTextRenderer(surface, { layers: [createTextLayer(data)] });
        rr._update();
        device.queue.writeBuffer.mockClear();

        updateTextData(data, { update: "removeRun", run: 1 });
        rr._update();

        expect(data._instanceCount).toBe(3);
        expect(instanceWrites(device)).toEqual([]);
    });

    it("uploads only the moved instances when an earlier draw group is removed", () => {
        const { surface, device } = createMockSurface();
        const data = createTextData(makeStorage(), [run("f", 0, [1, 2, 3]), run("g", 10, [1])]);
        const rr = createTextRenderer(surface, { layers: [createTextLayer(data)] });
        rr._update();
        device.queue.writeBuffer.mockClear();

        updateTextData(data, { update: "removeRun", run: 0 });
        rr._update();

        const writes = instanceWrites(device);
        expect(data._instanceCount).toBe(1);
        expect(writes.length).toBe(1);
        expect(writes[0]![1]).toBe(0);
        expect(writes[0]![4]).toBe(TEXT_INSTANCE_BYTES);
    });
});
