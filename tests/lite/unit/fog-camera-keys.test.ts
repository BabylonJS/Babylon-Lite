import { afterEach, describe, expect, it, vi } from "vitest";
import { createFreeCamera } from "../../../packages/babylon-lite/src/camera/free-camera";
import { attachFreeControl } from "../../../packages/babylon-lite/src/camera/free-camera-controls";
import type { SceneContext } from "../../../packages/babylon-lite/src/scene/scene";
import { bindForestCameraKeys } from "../../../lab/lite/src/demos/fog/fog-camera-keys";

afterEach(() => vi.unstubAllGlobals());

function setup() {
    const windowEvents = new EventTarget();
    vi.stubGlobal("window", windowEvents);
    const canvas = Object.assign(new EventTarget(), {
        hasAttribute: () => true,
        focus: vi.fn(),
        setPointerCapture: vi.fn(),
        releasePointerCapture: vi.fn(),
    }) as unknown as HTMLCanvasElement;
    const callbacks: ((deltaMs: number) => void)[] = [];
    const scene = { _beforeRender: callbacks } as unknown as SceneContext;
    const camera = createFreeCamera({ x: 0, y: 4, z: 0 }, { x: 0, y: 4, z: 1 });
    camera.inertia = 0;
    const releaseKeys = bindForestCameraKeys(camera, canvas);
    const detachControl = attachFreeControl(camera, canvas, scene);
    const key = (type: string, code: string) => canvas.dispatchEvent(Object.assign(new Event(type), { code }));
    const detach = () => {
        detachControl();
        releaseKeys();
    };
    return { camera, canvas, windowEvents, detach, key, update: () => callbacks[0]!(16) };
}

describe("forest camera keys", () => {
    it("descends with C and stops on release", () => {
        const { camera, key, update, detach } = setup();
        key("keydown", "KeyC");
        update();
        expect(camera.position.y).toBeLessThan(4);
        const after = camera.position.y;
        key("keyup", "KeyC");
        update();
        expect(camera.position.y).toBe(after);
        detach();
    });

    it.each(["ShiftLeft", "ShiftRight"])("%s doubles movement without descending, then restores the speed", (shift) => {
        const { camera, key, update, detach } = setup();
        const speed = camera.speed;
        key("keydown", "KeyW");
        update();
        const normal = camera.position.z;
        key("keyup", "KeyW");
        key("keydown", shift);
        update();
        expect(camera.position.y).toBe(4);
        key("keydown", "KeyW");
        update();
        expect(camera.position.z - normal).toBeCloseTo(normal * 2);
        key("keyup", shift);
        expect(camera.speed).toBe(speed);
        detach();
    });

    it.each(["canvas", "window"] as const)("releases held keys when the %s loses focus and focuses the canvas on click", (target) => {
        const { camera, canvas, windowEvents, key, update, detach } = setup();
        canvas.dispatchEvent(Object.assign(new Event("pointerdown"), { button: 0, pointerId: 1, clientX: 0, clientY: 0 }));
        expect(canvas.focus).toHaveBeenCalled();
        canvas.dispatchEvent(Object.assign(new Event("pointerup"), { pointerId: 1 }));
        key("keydown", "KeyW");
        key("keydown", "ShiftLeft");
        update();
        (target === "canvas" ? canvas : windowEvents).dispatchEvent(new Event("blur"));
        const before = camera.position.z;
        update();
        expect(camera.position.z).toBe(before);
        detach();
    });
});
