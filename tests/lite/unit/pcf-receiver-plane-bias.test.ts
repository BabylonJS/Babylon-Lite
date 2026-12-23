import { describe, expect, it, vi } from "vitest";
import type { EngineContext } from "../../../packages/babylon-lite/src/engine/engine";
import type { ShadowGenerator } from "../../../packages/babylon-lite/src/shadow/shadow-generator";
import { enablePcfReceiverPlaneBias } from "../../../packages/babylon-lite/src/shadow/pcf-receiver-plane-bias";
import { pcfReceiverPlaneAlgorithm } from "../../../packages/babylon-lite/src/shadow/pcf-receiver-plane-algorithm";
import { shadowAlgorithm } from "../../../packages/babylon-lite/src/shader/fragments/shadow-fragment-pcf";
import { loadShadowFragmentFactory } from "../../../packages/babylon-lite/src/shader/fragments/shadow-fragment-builder";
import { shadowProjectionCode } from "../../../packages/babylon-lite/src/shader/fragments/shadow-algorithms";
import { preparePbrShadowFragment } from "../../../packages/babylon-lite/src/material/pbr/fragments/pbr-shadow-fragment";
import { createStandardShadowContext, createStdShadowFragment } from "../../../packages/babylon-lite/src/material/standard/fragments/std-shadow-fragment";
import { prepareNodeShadowEmitter } from "../../../packages/babylon-lite/src/material/node/node-shadow-emitter";

function generator(): ShadowGenerator {
    return { _shadowType: "pcf" } as ShadowGenerator;
}

describe("opt-in PCF receiver-plane bias", () => {
    it("keeps ordinary PCF unchanged and owns the corrected nine-tap shader", () => {
        const shadow = generator();
        expect(shadow._receiverAlgorithm).toBeUndefined();
        enablePcfReceiverPlaneBias(shadow);
        expect(shadow._receiverAlgorithm).toBe(pcfReceiverPlaneAlgorithm);
        const shader = pcfReceiverPlaneAlgorithm.shadowHelper("_0", shadowProjectionCode());
        expect(shader.match(/textureSampleCompareLevel/g)).toHaveLength(9);
        expect(shader.indexOf("dpdx")).toBeLessThan(shader.indexOf("return 1.0;"));
        expect(shader).toContain("abs(determinant)>1e-12");
        expect(shader).toContain("dot(receiverDepthGradient");
        expect(shader).toContain("fractionU=fract(u*mapSz)");
        expect(shader).toContain("min(-receiverDepthGradient.x*fractionU");
        expect(shader).toContain("receiverBase+receiverU[");
        expect(shader).toContain("minimumReceiverDepth=clamp(depthRef-2.0*invMapSz,0.0,1.0)");
        expect(shader.match(/,minimumReceiverDepth,1.0\)/g)).toHaveLength(9);
        expect(shadowAlgorithm.shadowHelper("_0", shadowProjectionCode())).not.toContain("receiverDepthGradient");
        enablePcfReceiverPlaneBias(shadow);
        expect(shadow._receiverAlgorithm).toBe(pcfReceiverPlaneAlgorithm);
    });

    it("rejects incompatible, already prepared and conflicting receiver state", () => {
        expect(() => enablePcfReceiverPlaneBias({ _shadowType: "esm" } as ShadowGenerator)).toThrow("requires a PCF");
        const prepared = generator();
        prepared._shadowTaskState = { _casterMeshes: [], _task: { record: vi.fn(), dispose: vi.fn() } };
        expect(() => enablePcfReceiverPlaneBias(prepared)).toThrow("unregistered");
        const conflicting = generator();
        conflicting._receiverAlgorithm = shadowAlgorithm;
        expect(() => enablePcfReceiverPlaneBias(conflicting)).toThrow("another receiver override");
    });

    it("routes only opted-in generators through PBR, Standard and Node receivers, with a distinct Standard key", async () => {
        const shadow = generator();
        enablePcfReceiverPlaneBias(shadow);
        const slots = [{ lightIndex: 0, shadowType: "pcf" as const, gen: shadow }];
        const ordinary = [{ lightIndex: 0, shadowType: "pcf" as const, gen: generator() }];
        const fallback = await loadShadowFragmentFactory(slots);
        const standard = createStdShadowFragment(slots, fallback);
        const pbr = (await preparePbrShadowFragment(slots))(slots);
        const node = (await prepareNodeShadowEmitter(slots))(slots, 3, []);
        expect(standard._helperFunctions).toContain("receiverDepthGradient");
        expect(standard._fragmentSlots?.AD).toContain("computeShadowPCF_0");
        expect(pbr._helperFunctions).toContain("receiverDepthGradient");
        expect(pbr._fragmentSlots?.AS).toContain("computeShadowPCF_0");
        expect(node._wgslDecls).toContain("receiverDepthGradient");
        expect(node._fragmentHelper).toContain("computeShadowPCF_0");
        expect(node._bindingCount).toBe(3);
        expect(createStdShadowFragment(ordinary, fallback)._helperFunctions).not.toContain("receiverDepthGradient");

        const engine = {} as EngineContext;
        const corrected = await createStandardShadowContext(engine, [{ shadowGenerator: shadow }]);
        const plain = await createStandardShadowContext(engine, [{ shadowGenerator: ordinary[0]!.gen }]);
        expect(plain._key).toBe("0p");
        expect(corrected._key).not.toBe(plain._key);
    });
});
