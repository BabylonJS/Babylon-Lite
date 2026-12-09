import { describe, expect, it, vi } from "vitest";

import { cloneTransformNode } from "../../../packages/babylon-lite/src/scene/transform-node";
import { disposeMeshGpu } from "../../../packages/babylon-lite/src/mesh/mesh-dispose";
import { resizeMeshGeometry, resizeSharedMeshGeometry } from "../../../packages/babylon-lite/src/mesh/mesh-factories";
import { disposeGpuResourceRetirements } from "../../../packages/babylon-lite/src/engine/gpu-resource-retirement";
import { release } from "../../../packages/babylon-lite/src/resource/ref-count";
import type { Mesh, MeshGPU } from "../../../packages/babylon-lite/src/mesh/mesh";
import type { SkeletonData } from "../../../packages/babylon-lite/src/animation/types";
import type { EngineContext } from "../../../packages/babylon-lite/src/engine/engine";
import { ObservableVec3 } from "../../../packages/babylon-lite/src/math/observable-vec3";
import { ObservableQuat } from "../../../packages/babylon-lite/src/math/observable-quat";
import { setThinInstanceLodPartner, type ThinInstanceData } from "../../../packages/babylon-lite/src/mesh/thin-instance";

function fakeBuffer(): GPUBuffer {
    return { destroy: vi.fn() } as unknown as GPUBuffer;
}

function fakeTexture(): GPUTexture {
    return { destroy: vi.fn() } as unknown as GPUTexture;
}

function mappedBuffer(descriptor: GPUBufferDescriptor): GPUBuffer {
    const data = new ArrayBuffer(Number(descriptor.size));
    return {
        destroy: vi.fn(),
        getMappedRange: () => data,
        unmap: vi.fn(),
    } as unknown as GPUBuffer;
}

function makeMesh(gpu: MeshGPU): Mesh {
    return {
        name: "src",
        children: [],
        position: new ObservableVec3(0, 0, 0, () => {}),
        rotationQuaternion: new ObservableQuat(0, 0, 0, 1, () => {}),
        scaling: new ObservableVec3(1, 1, 1, () => {}),
        material: undefined,
        receiveShadows: false,
        _gpu: gpu,
    } as unknown as Mesh;
}

describe("mesh clone GPU buffer ownership", () => {
    it("rejects cloning a mesh while its thin-instance data participates in an LOD pair", () => {
        const gpu: MeshGPU = {
            positionBuffer: fakeBuffer(),
            normalBuffer: fakeBuffer(),
            uvBuffer: fakeBuffer(),
            indexBuffer: fakeBuffer(),
            indexCount: 3,
            indexFormat: "uint16",
        };
        const makeTi = (): ThinInstanceData =>
            ({
                matrices: new Float32Array(16),
                count: 1,
                _capacity: 1,
                _version: 1,
                _gpuBuffer: null,
                _gpuVersion: 0,
                _dirtyMin: 0,
                _dirtyMax: 1,
                _colorVersion: 0,
                _colorDirtyMin: 0,
                _colorDirtyMax: 0,
                _colorGpuBuffer: null,
                _colorGpuBufferStorage: false,
                _colorGpuVersion: 0,
                _gpuCullingEnabled: false,
            }) satisfies ThinInstanceData;
        const src = makeMesh(gpu);
        const lod = makeMesh(gpu);
        src.thinInstances = makeTi();
        lod.thinInstances = makeTi();
        setThinInstanceLodPartner(src, lod, { distance: 10 });

        expect(() => cloneTransformNode(src)).toThrow("LOD-paired");
        expect(() => cloneTransformNode(lod)).toThrow("LOD-paired");
    });

    it("resizing one clone releases its claim without retiring geometry still owned by its sibling", () => {
        const gpu: MeshGPU = {
            positionBuffer: fakeBuffer(),
            normalBuffer: fakeBuffer(),
            uvBuffer: fakeBuffer(),
            indexBuffer: fakeBuffer(),
            indexCount: 3,
            indexFormat: "uint16",
        };
        const src = makeMesh(gpu);
        const clone = cloneTransformNode(src) as Mesh;
        const engine = {
            _device: {
                createBuffer: vi.fn(mappedBuffer),
                queue: { writeBuffer: vi.fn() },
            },
            _renderingContexts: [],
            _retirements: [],
        } as unknown as EngineContext;

        const uvs2 = new Float32Array([0, 0, 1, 0, 0, 1]);
        const tangents = new Float32Array([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1]);
        const colors = new Float32Array([1, 0, 0, 1, 0, 1, 0, 1, 0, 0, 1, 1]);
        src._engine = engine;
        clone._engine = engine;
        resizeMeshGeometry(
            src,
            new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
            new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
            new Uint32Array([0, 1, 2]),
            undefined,
            uvs2,
            tangents,
            colors
        );

        expect(src._gpu).not.toBe(gpu);
        expect(src._cpuUv2s).toBe(uvs2);
        expect(src._cpuTangents).toBe(tangents);
        expect(src._cpuColors).toBe(colors);
        expect(clone._gpu).toBe(gpu);
        expect(gpu._refCount).toBe(1);
        expect(engine._retirements).toHaveLength(0);
        expect(gpu.positionBuffer.destroy).not.toHaveBeenCalled();
        expect(gpu.normalBuffer.destroy).not.toHaveBeenCalled();
        expect(gpu.uvBuffer.destroy).not.toHaveBeenCalled();
        expect(gpu.indexBuffer.destroy).not.toHaveBeenCalled();

        disposeMeshGpu(clone);
        expect(gpu.positionBuffer.destroy).toHaveBeenCalledTimes(1);
        expect(gpu.normalBuffer.destroy).toHaveBeenCalledTimes(1);
        expect(gpu.uvBuffer.destroy).toHaveBeenCalledTimes(1);
        expect(gpu.indexBuffer.destroy).toHaveBeenCalledTimes(1);
    });

    it("rebuilds a clone family once and keeps the replacement geometry shared", () => {
        const gpu: MeshGPU = {
            positionBuffer: fakeBuffer(),
            normalBuffer: fakeBuffer(),
            uvBuffer: fakeBuffer(),
            indexBuffer: fakeBuffer(),
            indexCount: 3,
            indexFormat: "uint16",
        };
        const createBuffer = vi.fn(mappedBuffer);
        const engine = {
            _device: {
                createBuffer,
                queue: { writeBuffer: vi.fn() },
            },
            _renderingContexts: [],
            _retirements: [],
        } as unknown as EngineContext;
        const src = makeMesh(gpu);
        src._engine = engine;
        const cloneA = cloneTransformNode(src) as Mesh;
        const cloneB = cloneTransformNode(src) as Mesh;
        const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
        const normals = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]);
        const indices = new Uint32Array([0, 1, 2]);

        resizeSharedMeshGeometry([src, cloneA, cloneB], positions, normals, indices);

        expect(src._gpu).toBe(cloneA._gpu);
        expect(src._gpu).toBe(cloneB._gpu);
        expect(src._gpu._refCount).toBe(3);
        expect(createBuffer).toHaveBeenCalledTimes(4);
        disposeGpuResourceRetirements(engine);
        expect(gpu.positionBuffer.destroy).toHaveBeenCalledOnce();
        expect(gpu.normalBuffer.destroy).toHaveBeenCalledOnce();
        expect(gpu.uvBuffer.destroy).toHaveBeenCalledOnce();
        expect(gpu.indexBuffer.destroy).toHaveBeenCalledOnce();
    });

    it.each(["duplicate source", "duplicate clone", "disposed source", "disposed clone", "sparse"] as const)(
        "rejects %s in a shared resize before allocating or changing ownership",
        (invalid) => {
            const gpu: MeshGPU = {
                positionBuffer: fakeBuffer(),
                normalBuffer: fakeBuffer(),
                uvBuffer: fakeBuffer(),
                indexBuffer: fakeBuffer(),
                indexCount: 3,
                indexFormat: "uint16",
            };
            const source = makeMesh(gpu);
            const clone = cloneTransformNode(source) as Mesh;
            const outside = cloneTransformNode(source) as Mesh;
            const createBuffer = vi.fn(mappedBuffer);
            const engine = { _device: { createBuffer, queue: { writeBuffer: vi.fn() } }, _renderingContexts: [], _retirements: [] } as unknown as EngineContext;
            let selected = [source, clone];
            if (invalid === "duplicate source") {
                selected = [source, source];
            } else if (invalid === "duplicate clone") {
                selected.push(clone);
            } else if (invalid === "disposed source") {
                disposeMeshGpu(source);
            } else if (invalid === "disposed clone") {
                disposeMeshGpu(clone);
            } else {
                selected = new Array<Mesh>(2);
                selected[0] = source;
            }
            const owners = gpu._refCount;

            expect(() =>
                resizeSharedMeshGeometry(selected, new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]), new Uint32Array([0, 1, 2]))
            ).toThrow(/distinct.*live/i);
            expect(createBuffer).not.toHaveBeenCalled();
            expect(source._gpu).toBe(gpu);
            expect(clone._gpu).toBe(gpu);
            expect(outside._gpu).toBe(gpu);
            expect(gpu._refCount).toBe(owners);
            expect(engine._retirements).toHaveLength(0);
            expect(gpu.positionBuffer.destroy).not.toHaveBeenCalled();
            expect(gpu.indexBuffer.destroy).not.toHaveBeenCalled();
        }
    );

    it("updates a selected clone subset without releasing an outside owner's geometry", () => {
        const gpu: MeshGPU = {
            positionBuffer: fakeBuffer(),
            normalBuffer: fakeBuffer(),
            uvBuffer: fakeBuffer(),
            indexBuffer: fakeBuffer(),
            indexCount: 3,
            indexFormat: "uint16",
        };
        const source = makeMesh(gpu);
        const clone = cloneTransformNode(source) as Mesh;
        const outside = cloneTransformNode(source) as Mesh;
        const createBuffer = vi.fn(mappedBuffer);
        const engine = { _device: { createBuffer, queue: { writeBuffer: vi.fn() } }, _renderingContexts: [], _retirements: [] } as unknown as EngineContext;

        source._engine = clone._engine = outside._engine = engine;
        resizeSharedMeshGeometry([source, clone], new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]), new Uint32Array([0, 1, 2]));

        expect(createBuffer).toHaveBeenCalledTimes(4);
        expect(source._gpu).toBe(clone._gpu);
        expect(source._gpu._refCount).toBe(2);
        expect(outside._gpu).toBe(gpu);
        expect(gpu._refCount).toBe(1);
        expect(engine._retirements).toHaveLength(0);
        disposeMeshGpu(outside);
        expect(gpu.indexBuffer.destroy).toHaveBeenCalledOnce();
        expect(source._gpu.indexBuffer.destroy).not.toHaveBeenCalled();
    });

    it("does not destroy shared buffers when the source mesh is disposed while a clone is still alive", () => {
        const gpu: MeshGPU = {
            positionBuffer: fakeBuffer(),
            normalBuffer: fakeBuffer(),
            uvBuffer: fakeBuffer(),
            indexBuffer: fakeBuffer(),
            indexCount: 3,
            indexFormat: "uint16",
        };
        const src = makeMesh(gpu);
        const clone = cloneTransformNode(src) as Mesh;

        // Clones share the exact same `_gpu` object (buffer-sharing, not a full duplicate).
        expect(clone._gpu).toBe(src._gpu);

        // Disposing the source first must NOT destroy the buffers — the clone still owns them.
        disposeMeshGpu(src);
        expect(gpu.positionBuffer.destroy).not.toHaveBeenCalled();
        expect(gpu.normalBuffer.destroy).not.toHaveBeenCalled();
        expect(gpu.uvBuffer.destroy).not.toHaveBeenCalled();
        expect(gpu.indexBuffer.destroy).not.toHaveBeenCalled();

        // Disposing the clone (the last owner) must destroy them exactly once — no double-free.
        disposeMeshGpu(clone);
        expect(gpu.positionBuffer.destroy).toHaveBeenCalledTimes(1);
        expect(gpu.normalBuffer.destroy).toHaveBeenCalledTimes(1);
        expect(gpu.uvBuffer.destroy).toHaveBeenCalledTimes(1);
        expect(gpu.indexBuffer.destroy).toHaveBeenCalledTimes(1);
    });

    it("destroys buffers immediately for a mesh that was never cloned", () => {
        const gpu: MeshGPU = {
            positionBuffer: fakeBuffer(),
            normalBuffer: fakeBuffer(),
            uvBuffer: fakeBuffer(),
            indexBuffer: fakeBuffer(),
            indexCount: 3,
            indexFormat: "uint16",
        };
        const src = makeMesh(gpu);
        disposeMeshGpu(src);
        expect(gpu.positionBuffer.destroy).toHaveBeenCalledTimes(1);
    });

    it("device-lost recovery reassigning `mesh._gpu` to a fresh object (never mutating the shared object in place) cleanly un-aliases source and clone without corrupting either's disposal", () => {
        // Mirrors device-lost-recovery.ts::rebuildMeshes, which does `mesh._gpu = uploadRetainedMesh(...)` —
        // a whole-object property reassignment, never `Object.assign(mesh._gpu, ...)` on the shared
        // instance. Since `_cpuPositions`/`_cpuNormals`/`_cpuIndices` are shared by reference between a
        // mesh and its clone, both or neither independently qualify for reassignment — this test asserts
        // the "both reassigned" case, which is the one where an in-place-mutation implementation would
        // have corrupted the sibling's buffers.
        const gpu: MeshGPU = {
            positionBuffer: fakeBuffer(),
            normalBuffer: fakeBuffer(),
            uvBuffer: fakeBuffer(),
            indexBuffer: fakeBuffer(),
            indexCount: 3,
            indexFormat: "uint16",
        };
        const src = makeMesh(gpu);
        const clone = cloneTransformNode(src) as Mesh;
        expect(clone._gpu).toBe(src._gpu);

        // Simulate device-lost recovery rebuilding EACH mesh independently (as it does for any mesh
        // with retained CPU geometry — a condition that is always symmetric between clone and source).
        // Mirrors uploadRetainedMesh(): a brand-new object literal built from scratch, never a spread
        // of the old shared object — so no stale `_refCount` from the old `_gpu` is ever copied over.
        const newSrcGpu: MeshGPU = {
            positionBuffer: fakeBuffer(),
            normalBuffer: fakeBuffer(),
            uvBuffer: fakeBuffer(),
            indexBuffer: fakeBuffer(),
            indexCount: 3,
            indexFormat: "uint16",
        };
        const newCloneGpu: MeshGPU = {
            positionBuffer: fakeBuffer(),
            normalBuffer: fakeBuffer(),
            uvBuffer: fakeBuffer(),
            indexBuffer: fakeBuffer(),
            indexCount: 3,
            indexFormat: "uint16",
        };
        src._gpu = newSrcGpu;
        clone._gpu = newCloneGpu;

        // The original shared object is now unreferenced by either mesh — its buffers belong to the
        // dead/lost device and are never explicitly destroyed by this path (matches pre-existing
        // behavior; harmless since the whole GPUDevice was already invalidated).
        expect(src._gpu).not.toBe(clone._gpu);

        // Post-recovery, each mesh independently owns its own fresh buffers and disposal must not
        // cross-affect the other.
        disposeMeshGpu(src);
        expect(newSrcGpu.positionBuffer.destroy).toHaveBeenCalledTimes(1);
        expect(newCloneGpu.positionBuffer.destroy).not.toHaveBeenCalled();

        disposeMeshGpu(clone);
        expect(newCloneGpu.positionBuffer.destroy).toHaveBeenCalledTimes(1);
    });

    it("attachVat releasing a clone's claim on a shared skeleton (mirrors vat-baker.ts::attachVat dropping `mesh.skeleton`) does not leak or double-free the skeleton buffers", () => {
        // Regression test for a Copilot review finding on PR #353: `attachVat` silently sets
        // `mesh.skeleton = null` after reusing its buffers into `mesh.vat`. If it did so WITHOUT
        // releasing its ref-count claim first, a clone/source pair sharing a skeleton would
        // permanently leak the skeleton's GPU buffers (the refcount could never reach zero).
        const gpu: MeshGPU = {
            positionBuffer: fakeBuffer(),
            normalBuffer: fakeBuffer(),
            uvBuffer: fakeBuffer(),
            indexBuffer: fakeBuffer(),
            indexCount: 3,
            indexFormat: "uint16",
        };
        const jointsBuffer = fakeBuffer();
        const weightsBuffer = fakeBuffer();
        const skel = {
            boneTexture: fakeTexture(),
            boneCount: 1,
            jointsBuffer,
            weightsBuffer,
            _skinBuffers: { jointsBuffer, weightsBuffer, joints1Buffer: null, weights1Buffer: null },
        } as unknown as SkeletonData;

        const src = makeMesh(gpu);
        src.skeleton = skel;
        const clone = cloneTransformNode(src) as Mesh;
        expect(clone.skeleton).toBe(skel);

        // Simulate `attachVat(engine, clone, baked)`: release this mesh's claim on the shared
        // skeleton, destroy `boneTexture` only if that made it the last owner (it isn't here —
        // `src` still holds a claim), then drop the reference.
        const wasLastOwner = release(skel);
        expect(wasLastOwner).toBe(false); // src is still a live owner, so nothing should be destroyed yet
        if (wasLastOwner) {
            skel.boneTexture.destroy();
        }
        clone.skeleton = null;
        expect(skel.boneTexture.destroy).not.toHaveBeenCalled();
        expect(skel.jointsBuffer.destroy).not.toHaveBeenCalled();

        // `src` disposing normally afterwards must now see itself as the LAST owner (the clone's
        // claim was already released above) and correctly destroy the skeleton's buffers exactly
        // once — no permanent leak, no double-free.
        disposeMeshGpu(src);
        expect(skel.boneTexture.destroy).toHaveBeenCalledTimes(1);
        expect(skel.jointsBuffer.destroy).toHaveBeenCalledTimes(1);
        expect(skel.weightsBuffer.destroy).toHaveBeenCalledTimes(1);

        // Disposing the clone afterwards is a no-op for the skeleton (it already nulled it out
        // when attachVat ran) — must not throw or double-free anything.
        expect(() => disposeMeshGpu(clone)).not.toThrow();
        expect(skel.boneTexture.destroy).toHaveBeenCalledTimes(1);
    });

    it("refuses to clone a disposed mesh instead of pinning its buffers with an unreleasable claim", () => {
        const gpu: MeshGPU = {
            positionBuffer: fakeBuffer(),
            normalBuffer: fakeBuffer(),
            uvBuffer: fakeBuffer(),
            indexBuffer: fakeBuffer(),
            indexCount: 3,
            indexFormat: "uint16",
        };
        const src = makeMesh(gpu);
        const clone = cloneTransformNode(src) as Mesh;

        // `src` leaves its last scene: its claim is released, the clone keeps the geometry alive.
        disposeMeshGpu(src);
        expect(gpu.positionBuffer.destroy).not.toHaveBeenCalled();

        // A clone of `src` could never be added to a scene, so its retained claim would never be
        // released — the geometry would outlive its last real owner.
        expect(() => cloneTransformNode(src)).toThrow("was disposed");
        expect(gpu._refCount).toBe(1);

        disposeMeshGpu(clone);
        expect(gpu.positionBuffer.destroy).toHaveBeenCalledTimes(1);
    });
});
