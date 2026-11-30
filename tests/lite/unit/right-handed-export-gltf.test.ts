import { afterEach, describe, expect, it } from "vitest";
import type * as ExportNodes from "../../../packages/babylon-lite/src/export-gltf/export-nodes";
import { bothBuilds, resetBuild, SRC } from "./right-handed-builds";

afterEach(resetBuild);

describe("right-handed exporter", () => {
    it("world-places a camera under a native mirrored parent in both builds", async () => {
        await bothBuilds(async (rightHanded) => {
            const [utils, { createTransformNode }, { createFreeCamera }, { enableGltfCameras }] = await Promise.all([
                import("./export-gltf/export-test-utils"),
                import(`${SRC}scene/transform-node`),
                import(`${SRC}camera/free-camera`),
                import(`${SRC}loader-gltf/gltf-feature-camera`),
            ]);
            const parent = createTransformNode("mirror", 2, 3, 4, 0, 0, 0, 1, -1, 1, 1);
            const mesh = utils.attach(utils.createMesh("mesh"), parent);
            const camera = createFreeCamera({ x: 1, y: 2, z: 3 }, { x: 1, y: 2, z: rightHanded ? 2 : 4 });
            utils.setParent(camera, parent);
            const glb = await utils.exportAndParse(utils.createScene({ meshes: [mesh], camera }));
            const cameraIndex = glb.json.nodes.findIndex((node: { camera?: number }) => node.camera === 0);
            expect(glb.json.scenes[0].nodes).toContain(cameraIndex);
            expect(glb.json.nodes.find((node: { name?: string }) => node.name === "mirror").mesh).toBeDefined();
            utils.expectClose(glb.json.nodes[cameraIndex].translation, [rightHanded ? 1 : -1, 5, 7]);
            utils.expectClose(utils.rotate(glb.json.nodes[cameraIndex].rotation ?? [0, 0, 0, 1], [0, 1, 0]), [0, 1, 0]);
            expect(glb.warnings).toContain('Camera parent "mirror" has a mirrored glTF frame; exporting the camera as a scene root.');
            enableGltfCameras();
            expect((await utils.reloadUntexturedGlb(glb)).cameras).toHaveLength(1);
        });
    });

    it("retains source-glTF mirrored parents in both builds", async () => {
        await bothBuilds(async (rightHanded) => {
            const [utils, { createTransformNode }, { createFreeCamera }] = await Promise.all([
                import("./export-gltf/export-test-utils"),
                import(`${SRC}scene/transform-node`),
                import(`${SRC}camera/free-camera`),
            ]);
            const sign = rightHanded ? 1 : -1;
            const root = createTransformNode("__root__", 0, 0, 0, 0, 0, 0, 1, sign, 1, 1);
            root._gltfScaffolding = "root";
            const parent = utils.attach(createTransformNode("source mirror", 0, 0, 0, 0, 0, 0, 1, -1, 1, 1), root);
            const mesh = utils.attach(utils.createMesh("mesh"), parent);
            const fixup = utils.attach(createTransformNode("fix", 0, 0, 0, 0, 0, 0, 1, sign, 1, 1), parent);
            fixup._gltfScaffolding = "camera";
            const camera = createFreeCamera({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: -1 });
            utils.setParent(camera, fixup);
            const glb = await utils.exportAndParse(utils.createScene({ meshes: [mesh], camera }));
            const owner = glb.json.nodes.find((node: { name?: string }) => node.name === "source mirror");
            expect(owner.camera).toBe(0);
            expect(owner.mesh).toBeDefined();
            expect(owner.scale).toEqual([-1, 1, 1]);
            expect(glb.warnings).not.toContain('Camera parent "source mirror" has a mirrored glTF frame; exporting the camera as a scene root.');
        });
    });

    it("keeps a loader camera under its animated rig when a parent-only mesh retains the fixup", async () => {
        await bothBuilds(async (rightHanded) => {
            const [utils, { createTransformNode }, { createFreeCamera }] = await Promise.all([
                import("./export-gltf/export-test-utils"),
                import(`${SRC}scene/transform-node`),
                import(`${SRC}camera/free-camera`),
            ]);
            const sign = rightHanded ? 1 : -1;
            const root = createTransformNode("__root__", 0, 0, 0, 0, 0, 0, 1, sign, 1, 1);
            root._gltfScaffolding = "root";
            const rig = utils.attach(createTransformNode("animated rig", 0, 0, 0, 0, 0, 0, 1, -1, 1, 1), root);
            const fixup = utils.attach(createTransformNode("retained fixup", 0, 0, 0, 0, 0, 0, 1, sign, 1, 1), rig);
            fixup._gltfScaffolding = "camera";
            const mesh = utils.createMesh("mesh");
            utils.setParent(mesh, fixup);
            const camera = createFreeCamera({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: -1 });
            utils.setParent(camera, fixup);
            const scene = utils.createScene({ meshes: [mesh], camera });
            scene.animationGroups.push({
                name: "move",
                duration: 1,
                isPlaying: false,
                currentTime: 0,
                speedRatio: 1,
                loopAnimation: true,
                weight: 1,
                targetedAnimations: [{ target: rig, path: "translation" }],
                _gltfMixer: [
                    {
                        name: "move",
                        duration: 1,
                        channels: [{ nodeIdx: 0, samplerIdx: 0, path: 0 }],
                        samplers: [{ input: new Float32Array([0, 1]), output: new Float32Array([0, 0, 0, 2, 3, 4]), interpolation: 0 }],
                    },
                    [],
                    [],
                ],
                _stopped: true,
            });
            const glb = await utils.exportAndParse(scene);
            const cameraIndex = glb.json.nodes.findIndex((node: { camera?: number }) => node.camera === 0);
            const fixupIndex = glb.json.nodes.findIndex((node: { name?: string }) => node.name === "retained fixup");
            const rigIndex = glb.json.nodes.findIndex((node: { name?: string }) => node.name === "animated rig");
            expect(glb.json.nodes[fixupIndex].mesh).toBeDefined();
            expect(glb.json.nodes[fixupIndex].children).toContain(cameraIndex);
            expect(glb.json.nodes[rigIndex].children).toContain(fixupIndex);
            expect(glb.json.animations[0].channels[0].target).toEqual({ node: rigIndex, path: "translation" });
            expect(glb.json.scenes[0].nodes).not.toContain(cameraIndex);
        });
    });

    it.each([
        { name: "retained fixup", path: "translation", step: false },
        { name: "constant LINEAR scale", path: "scale", step: false },
        { name: "constant STEP scale", path: "scale", step: true },
    ] as const)("preserves the full camera view through load-export-reload with $name", async ({ path, step }) => {
        await bothBuilds(async (rightHanded) => {
            const [utils, { createTransformNode }, { createFreeCamera }, { getViewMatrix }, { enableGltfCameras }, { createSceneContext, addToScene }, { frameGlb }, animation] =
                await Promise.all([
                    import("./export-gltf/export-test-utils"),
                    import(`${SRC}scene/transform-node`),
                    import(`${SRC}camera/free-camera`),
                    import(`${SRC}camera/camera`),
                    import(`${SRC}loader-gltf/gltf-feature-camera`),
                    import(`${SRC}scene/scene-core`),
                    import(`${SRC}export-gltf/export-glb`),
                    import(`${SRC}animation/types`),
                ]);
            const rig = createTransformNode("rig", 2, 3, 4, 0, Math.sin(0.2), 0, Math.cos(0.2), 2, 2, 2);
            const camera = createFreeCamera({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: rightHanded ? -1 : 1 });
            utils.setParent(camera, rig);
            const output = path === "scale" ? [2, 2, 2, 2, 2, 2] : [2, 3, 4, 5, 6, 7];
            const source = await utils.exportAndParse(
                utils.createScene({
                    meshes: [utils.attach(utils.createMesh("mesh"), rig)],
                    camera,
                    animationGroups: [
                        {
                            name: "rig animation",
                            duration: 1,
                            isPlaying: false,
                            currentTime: 0,
                            speedRatio: 1,
                            loopAnimation: true,
                            weight: 1,
                            targetedAnimations: [{ target: rig, path }],
                            _gltfMixer: [
                                {
                                    name: "rig animation",
                                    duration: 1,
                                    channels: [{ nodeIdx: 0, samplerIdx: 0, path: path === "scale" ? animation.PATH_SCALE : animation.PATH_TRANSLATION }],
                                    samplers: [
                                        {
                                            input: new Float32Array([0, 1]),
                                            output: new Float32Array(output),
                                            interpolation: step ? animation.INTERP_STEP : animation.INTERP_LINEAR,
                                        },
                                    ],
                                },
                                [],
                                [],
                            ],
                            _stopped: true,
                        },
                    ],
                })
            );
            if (path === "scale") {
                const accessor = source.json.accessors[source.json.animations[0].samplers[0].output];
                accessor.min = [2, 2, 2];
                accessor.max = [2, 2, 2];
                source.bytes = new Uint8Array(await new Blob(frameGlb(JSON.stringify(source.json), source.bin.slice())).arrayBuffer());
            }
            enableGltfCameras();
            const loaded = await utils.reloadUntexturedGlb(source);
            expect(loaded.cameras).toHaveLength(1);
            const scene = createSceneContext(utils.createScene().surface, { defaultRenderTask: false });
            addToScene(scene, loaded);
            scene.camera = loaded.cameras![0]!;
            const before = Array.from<number>(getViewMatrix(scene.camera));
            if (path === "translation") {
                const { cameraFixupOf } = await import(`${SRC}export-gltf/export-cameras`);
                const fixup = cameraFixupOf(scene.camera);
                expect(fixup).not.toBeNull();
                const mesh = utils.createMesh("fixup mesh");
                utils.setParent(mesh, fixup);
                scene.meshes.push(mesh);
            }
            const exported = await utils.exportAndParse(scene);
            const reloaded = await utils.reloadUntexturedGlb(exported);
            expect(reloaded.cameras).toHaveLength(1);
            utils.expectClose(getViewMatrix(reloaded.cameras![0]!), before);
            expect(reloaded.animationGroups).toHaveLength(1);
            expect(exported.json.animations[0].channels[0].target.path).toBe(path);
            const { isExportableNode }: typeof ExportNodes = await import(`${SRC}export-gltf/export-nodes`);
            const originalRig = scene.animationGroups[0]!.targetedAnimations[0]!.target;
            const reloadedRig = reloaded.animationGroups![0]!.targetedAnimations[0]!.target;
            if (!isExportableNode(originalRig) || !isExportableNode(reloadedRig)) {
                throw new Error("Expected animation targets to remain scene nodes.");
            }
            originalRig.position.y += 1;
            reloadedRig.position.y += 1;
            utils.expectClose(getViewMatrix(reloaded.cameras![0]!), Array.from(getViewMatrix(scene.camera)));
            if (path === "scale") {
                expect(exported.json.accessors[exported.json.animations[0].samplers[0].output]).toMatchObject({ min: [2, 2, 2], max: [2, 2, 2] });
            }
        });
    });

    it.each([
        [-1, false],
        [-1, true],
        [1, false],
        [1, true],
    ] as const)("keeps native camera forward and up under an imported rig (scaleX: %s, folded parent: %s)", async (scaleX, foldedParent) => {
        await bothBuilds(async (rightHanded) => {
            const [utils, { createTransformNode }, { createFreeCamera }] = await Promise.all([
                import("./export-gltf/export-test-utils"),
                import(`${SRC}scene/transform-node`),
                import(`${SRC}camera/free-camera`),
            ]);
            const sign = rightHanded ? 1 : -1;
            const root = createTransformNode("__root__", 0, 0, 0, 0, 0, 0, 1, sign, 1, 1);
            root._gltfScaffolding = "root";
            const rig = utils.attach(createTransformNode("imported rig", 0, 0, 0, 0, 0, 0, 1, scaleX, 1, 1), root);
            const mesh = utils.attach(utils.createMesh("mesh"), rig);
            const camera = createFreeCamera({ x: 0, y: 0, z: 0 }, { x: 1, y: 2, z: rightHanded ? -3 : 3 });
            utils.setParent(camera, foldedParent ? mesh : rig);
            const world = camera.worldMatrix;
            const glb = await utils.exportAndParse(utils.createScene({ meshes: [mesh], camera }));
            const index = glb.json.nodes.findIndex((node: { camera?: number }) => node.camera === 0);
            expect(glb.json.scenes[0].nodes.includes(index)).toBe(scaleX < 0);
            const owner = glb.json.nodes.find((node: { name?: string }) => node.name === "imported rig");
            expect(owner.mesh).toBeDefined();
            const rotation = glb.json.nodes[index].rotation ?? [0, 0, 0, 1];
            const forward = rightHanded ? -1 : 1;
            utils.expectClose(utils.rotate(rotation, [0, 0, -1]), [sign * forward * world[8]!, forward * world[9]!, forward * world[10]!]);
            utils.expectClose(utils.rotate(rotation, [0, 1, 0]), [sign * world[4]!, world[5]!, world[6]!]);
            expect(glb.warnings.includes(`Camera parent "${foldedParent ? "mesh" : "imported rig"}" has a mirrored glTF frame; exporting the camera as a scene root.`)).toBe(
                scaleX < 0
            );
        });
    });

    it("keeps asymmetric geometry, animation, camera and light placement through both builds and reload", async () => {
        await bothBuilds(async (rightHanded) => {
            const [
                utils,
                { createTransformNode },
                { createFreeCamera },
                { createPointLight },
                { createDirectionalLight },
                { collectRoots },
                { cameraFixupOf },
                { exportLights },
                { createExportContext },
                { enableGltfCameras },
                { createSceneContext, addToScene },
            ] = await Promise.all([
                import("./export-gltf/export-test-utils"),
                import(`${SRC}scene/transform-node`),
                import(`${SRC}camera/free-camera`),
                import(`${SRC}light/point-light`),
                import(`${SRC}light/directional-light`),
                import(`${SRC}export-gltf/export-nodes`),
                import(`${SRC}export-gltf/export-cameras`),
                import(`${SRC}export-gltf/ext/export-ext-lights-punctual`),
                import(`${SRC}export-gltf/export-context`),
                import(`${SRC}loader-gltf/gltf-feature-camera`),
                import(`${SRC}scene/scene-core`),
            ]);
            const mesh = utils.createMesh("asymmetric");
            const parent = createTransformNode("parent", 2, 3, 4);
            utils.attach(mesh, parent);
            const camera = createFreeCamera({ x: 3, y: 2, z: 6 }, { x: 1, y: 4, z: 2 });
            const point = createPointLight([7, -3, 1], 1);
            const directional = createDirectionalLight([1, 2, -3], 1);
            const scene = utils.createScene({ meshes: [mesh], camera, lights: [point, directional] });
            const clip = {
                name: "move",
                duration: 1,
                channels: [{ nodeIdx: 0, samplerIdx: 0, path: 0 as const }],
                samplers: [{ input: new Float32Array([0, 1]), output: new Float32Array([1, 2, 3, 4, 5, 6]), interpolation: 0 as const }],
            };
            scene.animationGroups.push({
                name: "move",
                duration: 1,
                isPlaying: false,
                currentTime: 0,
                speedRatio: 1,
                loopAnimation: true,
                weight: 1,
                targetedAnimations: [{ target: parent, path: "translation" }],
                _gltfMixer: [clip, [], []],
                _stopped: true,
            });
            const sign = rightHanded ? 1 : -1;
            const ctx = createExportContext(scene.surface.engine, "test");
            expect(collectRoots(ctx, scene, new Set(), cameraFixupOf(camera)).roots[0]!.convert).toBe(!rightHanded);
            exportLights(ctx, [point]);
            utils.expectClose(ctx.doc.nodes[0]!.translation, [sign * 7, -3, 1]);
            const glb = await utils.exportAndParse(scene);
            const primitive = glb.json.meshes[0].primitives[0];
            utils.expectClose(
                utils.readAccessor(glb, primitive.attributes.POSITION),
                Array.from(mesh._cpuPositions!, (value, i) => (i % 3 === 0 ? sign * value : value))
            );
            utils.expectClose(glb.json.nodes[0].translation, [sign * 2, 3, 4]);
            utils.expectClose(utils.readAccessor(glb, glb.json.animations[0].samplers[0].output), [sign, 2, 3, sign * 4, 5, 6]);
            const cameraNode = glb.json.nodes.find((node: { camera?: number }) => node.camera === 0);
            utils.expectClose(cameraNode.translation, [sign * 3, 2, 6]);
            utils.expectClose(utils.rotate(cameraNode.rotation ?? [0, 0, 0, 1], [0, 0, -1]), [(sign * -2) / Math.sqrt(24), 2 / Math.sqrt(24), -4 / Math.sqrt(24)]);
            const lightNode = glb.json.nodes.find((node: { extensions?: { KHR_lights_punctual?: { light: number } } }) => node.extensions?.KHR_lights_punctual?.light === 1);
            utils.expectClose(utils.rotate(lightNode.rotation ?? [0, 0, 0, 1], [0, 0, -1]), [sign / Math.sqrt(14), 2 / Math.sqrt(14), -3 / Math.sqrt(14)]);
            enableGltfCameras();
            const loaded = await utils.reloadUntexturedGlb(glb);
            expect(loaded.cameras).toHaveLength(1);
            const reloadedScene = createSceneContext(utils.createScene().surface, { defaultRenderTask: false });
            addToScene(reloadedScene, loaded);
            reloadedScene.camera = loaded.cameras![0]!;
            const second = await utils.exportAndParse(reloadedScene);
            utils.expectClose(utils.readAccessor(second, second.json.meshes[0].primitives[0].attributes.POSITION), utils.readAccessor(glb, primitive.attributes.POSITION));
            const secondCamera = second.json.nodes.find((node: { camera?: number }) => node.camera === 0);
            const { decomposeMat4 } = await import(`${SRC}math/decompose-mat4`);
            const q = secondCamera.matrix ? decomposeMat4(secondCamera.matrix).rotation : null;
            const secondRotation = q ? [q.x, q.y, q.z, q.w] : (secondCamera.rotation ?? [0, 0, 0, 1]);
            utils.expectClose(utils.rotate(secondRotation, [0, 0, -1]), utils.rotate(cameraNode.rotation ?? [0, 0, 0, 1], [0, 0, -1]));
        });
    });
});
