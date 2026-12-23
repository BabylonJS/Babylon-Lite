import { describe, expect, it } from "vitest";
import type { RenderTaskGpuTimings } from "../../../packages/babylon-lite/src/engine/gpu-task-timing";
import { FOG_DEMO_BLOOM_TASK, FOG_DEMO_DUST_TASK, FOG_DEMO_GI_TASK, summarizeGpuTimings } from "../../../lab/lite/src/demos/fog/fog-demo-gpu-timings";

function snapshot(scopes: { name: string; durationMs: number }[]): RenderTaskGpuTimings {
    return {
        status: "available",
        supported: true,
        enabled: true,
        frameIndex: 7,
        totalDurationMs: 0.6,
        droppedTaskCount: 0,
        tasks: [
            { index: 0, name: "shadow", durationMs: 0.1 },
            { index: 1, name: "scene", durationMs: 0.5 },
        ],
        scopes: scopes.map((scope, index) => ({ index, ...scope })),
    };
}

describe("fog demo GPU timing summary", () => {
    it("splits the fog into the rebuilt volume and the every-frame composite without double counting", () => {
        const summary = summarizeGpuTimings(
            snapshot([
                { name: "volumetric-fog-volume", durationMs: 0.2 },
                { name: "volumetric-fog-composite", durationMs: 0.05 },
            ])
        );
        expect(summary.total).toBeCloseTo(0.6, 9);
        expect(summary.fogVolume).toBeCloseTo(0.2, 9);
        expect(summary.fogComposite).toBeCloseTo(0.05, 9);
        expect(summary.fog).toBeCloseTo(0.25, 9);
        expect(summary.scene).toBeCloseTo(0.25, 9);
    });

    it("reports a zero volume cost on frames that reuse the integrated volume", () => {
        const summary = summarizeGpuTimings(snapshot([{ name: "volumetric-fog-composite", durationMs: 0.05 }]));
        expect(summary.fogVolume).toBe(0);
        expect(summary.fog).toBeCloseTo(0.05, 9);
        expect(summary.scene).toBeCloseTo(0.45, 9);
    });

    it("shows the measured elapsed total when task intervals overlap", () => {
        const summary = summarizeGpuTimings({ ...snapshot([]), totalDurationMs: 0.55 });
        expect(summary.total).toBeCloseTo(0.55, 9);
        expect(summary.shadow).toBeCloseTo(0.1, 9);
        expect(summary.scene).toBeCloseTo(0.5, 9);
    });

    it("reports the GI, bloom and dust tasks apart from the scene and output", () => {
        const timings = snapshot([]);
        const summary = summarizeGpuTimings({
            ...timings,
            totalDurationMs: 1,
            tasks: [
                ...timings.tasks,
                { index: 2, name: `${FOG_DEMO_GI_TASK}-resolve`, durationMs: 0.05 },
                { index: 3, name: FOG_DEMO_GI_TASK, durationMs: 0.15 },
                { index: 4, name: FOG_DEMO_BLOOM_TASK, durationMs: 0.15 },
                { index: 5, name: FOG_DEMO_DUST_TASK, durationMs: 0.05 },
            ],
        });
        expect(summary.total).toBeCloseTo(1, 9);
        expect(summary.gi).toBeCloseTo(0.2, 9);
        expect(summary.bloom).toBeCloseTo(0.15, 9);
        expect(summary.dust).toBeCloseTo(0.05, 9);
        expect(summary.scene).toBeCloseTo(0.5, 9);
    });
});
