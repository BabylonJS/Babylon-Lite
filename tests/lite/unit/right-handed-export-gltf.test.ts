import { afterEach, describe, expect, it } from "vitest";
import { bothBuilds, resetBuild, SRC } from "./right-handed-builds";

afterEach(resetBuild);

describe("right-handed exporter", () => {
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
