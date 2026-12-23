import { describe, expect, it, vi } from "vitest";
import type { Camera } from "../../../packages/babylon-lite/src/camera/camera";
import type { _PbrTaskContributor } from "../../../packages/babylon-lite/src/material/pbr/pbr-flags";
import { createDirectionalLight } from "../../../packages/babylon-lite/src/light/directional-light";
import { disposeVolumetricFog, type VolumetricFog } from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog";
import { enableVolumetricFogSelfShadowing } from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog-self-shadow";
import { installVolumetricFogSurfaceExtension } from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog-surface";

vi.mock("../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog-surface", () => ({
    installVolumetricFogSurfaceExtension: vi.fn(),
}));

function fixture(initiallyEnabled: boolean) {
    type Buffer = { data: Float32Array; destroy: () => void };
    const commands: (() => void)[] = [];
    const copies: number[] = [];
    const texture = { anchor: NaN, createView: () => ({}), destroy: vi.fn() };
    const device = {
        createTexture: () => texture,
        createSampler: () => ({}),
        createBuffer: ({ size }: GPUBufferDescriptor): Buffer => ({ data: new Float32Array(size / 4), destroy: vi.fn() }),
        createBindGroupLayout: () => ({}),
        createPipelineLayout: () => ({}),
        createShaderModule: () => ({}),
        createComputePipeline: () => ({ getBindGroupLayout: () => ({}) }),
        createBindGroup: ({ entries }: { entries: GPUBindGroupEntry[] }) => entries,
        queue: {
            writeBuffer: vi.fn((buffer: Buffer, offset: number, data: Float32Array, start = 0, count = data.length) => {
                buffer.data.set(data.subarray(start, start + count), offset / 4);
            }),
        },
    };
    const encoder = {
        beginComputePass() {
            let space: Buffer;
            return {
                setPipeline() {},
                setBindGroup(_index: number, entries: GPUBindGroupEntry[]) {
                    space = (entries[2]!.resource as unknown as { buffer: Buffer }).buffer;
                },
                dispatchWorkgroups() {
                    // Track the map generation by its origin.x. Queue writes are visible even to commands recorded earlier.
                    commands.push(() => (texture.anchor = space.data[12]!));
                },
                end() {},
            };
        },
        copyBufferToBuffer(source: Buffer, sourceOffset: number, target: Buffer, targetOffset: number, size: number) {
            copies.push(size);
            commands.push(() => target.data.set(source.data.subarray(sourceOffset / 4, (sourceOffset + size) / 4), targetOffset / 4));
        },
    } as unknown as GPUCommandEncoder;
    const cameraWorld = new Float32Array(16);
    const camera = { worldMatrix: cameraWorld } as unknown as Camera;
    const sun = createDirectionalLight([0, 0, 1], 1);
    const params = {} as GPUBuffer;
    const signature = {};
    let opaque: number[] | undefined;
    let transparent: number[] | undefined;
    const task = {
        _targetSignature: signature,
        engine: { _device: device, _currentEncoder: encoder },
        scene: { lights: [sun] },
        execute() {
            const sample = () => [surface.data[15]!, surface.data[12]!, texture.anchor];
            commands.push(() => (opaque = sample()));
            if (fog._phase.enabled()) {
                fog._lightTransport!._beforeInjection!(encoder, params, null, camera);
            }
            commands.push(() => (transparent = sample()));
            return 1;
        },
        dispose() {},
    };
    const fog = {
        enabled: initiallyEnabled,
        _disposed: false,
        _gpu: null,
        sun,
        _task: task,
        _phase: { enabled: () => fog.enabled && !fog._disposed },
    } as unknown as VolumetricFog;
    const shadow = enableVolumetricFogSelfShadowing(fog, { surfaces: true, resolution: 8, extent: 4 });
    const extension = vi.mocked(installVolumetricFogSurfaceExtension).mock.lastCall![2];
    const prepare = () => extension._prepareBindGroup(fog._task._targetSignature);
    const bindGeneration = prepare();
    const entries: GPUBindGroupEntry[] = [];
    extension.bind!({} as Parameters<NonNullable<_PbrTaskContributor["bind"]>>[0], entries, 0);
    const surface = (entries[2]!.resource as unknown as { buffer: Buffer }).buffer;
    function frame() {
        task.execute();
        for (const command of commands.splice(0)) {
            command();
        }
        return { opaque: opaque!, transparent: transparent! };
    }
    return { fog, shadow, texture, cameraWorld, frame, bindGeneration, prepare, copies, writes: device.queue.writeBuffer };
}

describe("volumetric fog self-shadow surface bindings", () => {
    it("toggles, including starting disabled and direct fog disposal, without rebuilding an opaque bundle", () => {
        const f = fixture(false);
        expect(f.frame().opaque[0]).toBe(0);
        f.fog.enabled = true;
        const first = f.frame();
        expect(first.opaque[0]).toBe(0);
        expect(first.transparent[0]).toBe(1);
        expect(f.frame().opaque[0]).toBe(1);
        f.fog.enabled = false;
        expect(f.frame().opaque[0]).toBe(0);
        f.fog.enabled = true;
        expect(f.frame().opaque[0]).toBe(1);
        disposeVolumetricFog(f.fog);
        expect(f.frame().opaque[0]).toBe(0);
        expect(f.prepare()).toBe(f.bindGeneration);
        expect(f.texture.destroy).not.toHaveBeenCalled();
    });

    it("pairs the map with its transform while crossing a snap boundary, with no copies for unchanged mappings", () => {
        const f = fixture(true);
        f.frame();
        f.frame();
        expect(f.copies).toEqual([64]);
        f.cameraWorld[12] = 2;
        const moved = f.frame();
        expect(moved.opaque).toEqual([1, 0, 0]);
        expect(moved.transparent).toEqual([1, 2, 2]);
        expect(f.frame().opaque).toEqual([1, 2, 2]);
        expect(f.copies).toEqual([64, 60]);
        f.shadow.strength = 0.1;
        f.frame();
        const count = f.writes.mock.calls.length;
        f.frame();
        expect(f.writes).toHaveBeenCalledTimes(count);
        expect(f.prepare()).toBe(f.bindGeneration);
    });
});
