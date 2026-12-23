import { describe, expect, it, vi } from "vitest";

import type { EngineContext } from "../../../packages/babylon-lite/src/engine/engine";
import type { Material } from "../../../packages/babylon-lite/src/material/material";
import type { Mesh } from "../../../packages/babylon-lite/src/mesh/mesh";
import { setThinInstances } from "../../../packages/babylon-lite/src/mesh/thin-instance";
import type { MeshGroupBuilder, Renderable } from "../../../packages/babylon-lite/src/render/renderable";
import { addToScene, buildScene, type SceneContext } from "../../../packages/babylon-lite/src/scene/scene-core";
import { whenSceneBuildsComplete } from "../../../packages/babylon-lite/src/scene/scene-builds-complete";
import { processMaterialSwaps } from "../../../packages/babylon-lite/src/scene/scene-material-swap";
import { removeFromScene } from "../../../packages/babylon-lite/src/scene/scene-remove";

// The runtime build chunk fails to load, e.g. a network error: its dynamic import rejects, so the
// runtime-build hooks (`_runtimeBuilds`) are never installed.
vi.mock("../../../packages/babylon-lite/src/scene/scene-runtime-mesh-build", () => {
    throw new Error("runtime build chunk failed to load");
});

// Vitest wraps the factory's error in its own mocking error, which is what the rejected import carries.
const IMPORT_FAILURE = /error when mocking a module/;

function makeBuilder(): MeshGroupBuilder {
    const builder = (async (_scene: SceneContext, meshes: Mesh[]) => {
        const rebuildSingle = (_s: SceneContext, mesh: Mesh): Renderable => ({ mesh, order: 100, isTransparent: false }) as Renderable;
        builder._rebuildSingle = rebuildSingle;
        return { renderables: meshes.map((mesh) => rebuildSingle(_scene, mesh)), rebuildSingle };
    }) as MeshGroupBuilder;
    return builder;
}

function makeMesh(builder: MeshGroupBuilder): Mesh {
    return { _gpu: {}, material: { _buildGroup: builder } as Material, children: [] } as unknown as Mesh;
}

async function makeBuiltScene(): Promise<SceneContext> {
    const scene = {
        surface: { engine: { _retirements: [] } as unknown as EngineContext },
        meshes: [],
        lights: [],
        _groups: new Map(),
        _deferredBuilders: [],
        _renderables: [],
        _uniformUpdaters: [],
        _beforeRender: [],
        _disposables: [],
        _meshDisposables: new Map(),
        _materialSwapQueue: [],
        _renderableVersion: 0,
        _materialEpoch: 0,
        _frameGraph: { _tasks: [] },
        _built: false,
    } as unknown as SceneContext;
    addToScene(scene, makeMesh(makeBuilder()));
    await buildScene(scene);
    return scene;
}

/** Runs the scene's before-render callbacks, as the next rendered frame does. */
function renderFrameCallbacks(scene: SceneContext): void {
    for (const callback of scene._beforeRender) {
        callback(0);
    }
}

function makeThinMesh(): Mesh {
    const mesh = makeMesh(makeBuilder());
    setThinInstances(mesh, new Float32Array(16), 1);
    return mesh;
}

describe("runtime build chunk that fails to load", () => {
    it("throws the failure from the next frame after a new material family was queued", async () => {
        const scene = await makeBuiltScene();
        const callbacks = scene._beforeRender.length;
        addToScene(scene, makeMesh(makeBuilder()));

        await expect(whenSceneBuildsComplete(scene)).resolves.toBeUndefined();
        expect(scene._runtimeBuilds).toBeUndefined();

        expect(() => renderFrameCallbacks(scene)).toThrow(IMPORT_FAILURE);
        // Thrown once, and the temporary callback has left the per-frame list.
        expect(scene._beforeRender).toHaveLength(callbacks);
        expect(() => renderFrameCallbacks(scene)).not.toThrow();
    });

    it("throws the failure from the next frame for a thin-instance runtime build", async () => {
        const scene = await makeBuiltScene();
        const callbacks = scene._beforeRender.length;
        addToScene(scene, makeThinMesh());
        // The render loop's drain, which drops the promise.
        void processMaterialSwaps(scene);

        await expect(whenSceneBuildsComplete(scene)).resolves.toBeUndefined();
        expect(() => renderFrameCallbacks(scene)).toThrow(IMPORT_FAILURE);
        expect(scene._beforeRender).toHaveLength(callbacks);
    });

    it.each([
        ["a mesh of a new material family", () => makeMesh(makeBuilder())],
        ["a thin-instanced mesh", makeThinMesh],
    ])("does not report the failure for %s removed while the chunk was loading", async (_kind, createMesh) => {
        const scene = await makeBuiltScene();
        const callbacks = scene._beforeRender.length;
        const mesh = createMesh();
        addToScene(scene, mesh);
        // The drain starts the import; the mesh is removed before its rejection lands.
        void processMaterialSwaps(scene);
        removeFromScene(scene, mesh);

        await expect(whenSceneBuildsComplete(scene)).resolves.toBeUndefined();
        expect(scene._beforeRender).toHaveLength(callbacks);
        expect(() => renderFrameCallbacks(scene)).not.toThrow();
    });

    it("does not report the failure for a request superseded by a rebuild with an already-built material", async () => {
        const scene = await makeBuiltScene();
        const callbacks = scene._beforeRender.length;
        const builtMaterial = (scene.meshes[0] as Mesh).material!;
        const mesh = makeMesh(makeBuilder());
        addToScene(scene, mesh);
        // First drain: a new material family, so the runtime build chunk starts loading.
        void processMaterialSwaps(scene);

        // Before that import rejects, the mesh switches to a material of an already-built group, and a second
        // drain rebuilds it synchronously and clears the queue.
        mesh.material = builtMaterial;
        scene._materialSwapQueue.push(mesh);
        void processMaterialSwaps(scene);
        expect(scene._materialSwapQueue).toHaveLength(0);
        expect(scene._renderables.some((renderable) => renderable.mesh === mesh)).toBe(true);

        await expect(whenSceneBuildsComplete(scene)).resolves.toBeUndefined();
        expect(scene._beforeRender).toHaveLength(callbacks);
        expect(() => renderFrameCallbacks(scene)).not.toThrow();
    });

    it.each([
        ["a mesh of a new material family", () => makeMesh(makeBuilder())],
        ["a thin-instanced mesh", makeThinMesh],
    ])("still reports the failure for %s whose request was not superseded", async (_kind, createMesh) => {
        const scene = await makeBuiltScene();
        addToScene(scene, createMesh());
        void processMaterialSwaps(scene);

        await expect(whenSceneBuildsComplete(scene)).resolves.toBeUndefined();
        expect(() => renderFrameCallbacks(scene)).toThrow(IMPORT_FAILURE);
    });

    it("surfaces both the import failure and the synchronous rebuild error of one mixed drain", async () => {
        const scene = await makeBuiltScene();
        const callbacks = scene._beforeRender.length;
        const [builtMesh] = scene.meshes as Mesh[];
        // The built mesh's group rebuilds synchronously in the drain, and throws.
        scene._groups.get(builtMesh!.material!._buildGroup)!.r = () => {
            throw new Error("rebuild failed");
        };
        const thinMesh = makeThinMesh();
        addToScene(scene, thinMesh);
        // Queue order: the thin-instance build is dispatched first, then the rebuild throws and aborts the drain,
        // so the thin mesh is still queued when its import rejects. Its request is still wanted.
        scene._materialSwapQueue.splice(0, scene._materialSwapQueue.length, thinMesh, builtMesh!);

        await expect(whenSceneBuildsComplete(scene)).resolves.toBeUndefined();
        expect(scene._materialSwapQueue).toEqual([thinMesh, builtMesh]);

        // Each independent error is thrown once, one per frame (a throw ends that frame's callbacks).
        const errors: unknown[] = [];
        for (let frame = 0; frame < 3; frame++) {
            try {
                renderFrameCallbacks(scene);
            } catch (error) {
                errors.push(error);
            }
        }
        expect(errors).toHaveLength(2);
        expect(errors).toContainEqual(expect.objectContaining({ message: "rebuild failed" }));
        expect(errors).toContainEqual(expect.objectContaining({ message: expect.stringMatching(IMPORT_FAILURE) }));
        expect(scene._beforeRender).toHaveLength(callbacks);
    });

    it("does not report the failure for a request whose mesh got another material meanwhile", async () => {
        const scene = await makeBuiltScene();
        const callbacks = scene._beforeRender.length;
        const mesh = makeMesh(makeBuilder());
        addToScene(scene, mesh);
        void processMaterialSwaps(scene);
        // Before the import rejects, the mesh gets another new-family material: a newer request (queued, not yet
        // drained) owns the build now and reports its own failure.
        mesh.material = { _buildGroup: makeBuilder() } as Material;

        await Promise.resolve();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(scene._beforeRender).toHaveLength(callbacks);
    });

    it("still reports the failure while another request of the same drain is live", async () => {
        const scene = await makeBuiltScene();
        const removed = makeMesh(makeBuilder());
        const kept = makeMesh(makeBuilder());
        addToScene(scene, removed);
        addToScene(scene, kept);
        void processMaterialSwaps(scene);
        removeFromScene(scene, removed);

        await expect(whenSceneBuildsComplete(scene)).resolves.toBeUndefined();
        expect(() => renderFrameCallbacks(scene)).toThrow(IMPORT_FAILURE);
    });
});
