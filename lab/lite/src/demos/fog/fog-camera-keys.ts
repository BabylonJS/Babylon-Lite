import type { FreeCamera } from "babylon-lite";

const SHIFT = new Set(["ShiftLeft", "ShiftRight"]);

/**
 * Forest key layout over the engine's free camera controls: Shift doubles the movement speed instead of
 * descending, C descends (forwarded to the engine as PageDown), a click focuses the canvas, and losing focus
 * releases every held key. Bind it BEFORE `attachFreeControl` so its canvas listeners run first and can keep
 * Shift and C from reaching the engine's handlers.
 */
export function bindForestCameraKeys(camera: FreeCamera, canvas: HTMLCanvasElement): () => void {
    const speed = camera.speed;
    const held = new Set<string>();
    const forward = (type: string, code: string): boolean => canvas.dispatchEvent(Object.assign(new Event(type), { code }));
    const onKey = (event: Event): void => {
        const { code, type } = event as KeyboardEvent;
        if (code === "KeyC") {
            // The forwarded PageDown event passes through this listener too, which tracks it as held.
            event.stopImmediatePropagation();
            forward(type, "PageDown");
            return;
        }
        if (type === "keydown") {
            held.add(code);
        } else {
            held.delete(code);
        }
        if (SHIFT.has(code)) {
            event.stopImmediatePropagation();
            camera.speed = held.has("ShiftLeft") || held.has("ShiftRight") ? speed * 2 : speed;
        }
    };
    const release = (): void => {
        for (const code of [...held]) {
            held.delete(code);
            if (!SHIFT.has(code)) {
                forward("keyup", code);
            }
        }
        camera.speed = speed;
    };
    const focus = (): void => canvas.focus({ preventScroll: true });
    canvas.addEventListener("keydown", onKey);
    canvas.addEventListener("keyup", onKey);
    canvas.addEventListener("pointerdown", focus);
    canvas.addEventListener("blur", release);
    window.addEventListener("blur", release);
    return () => {
        release();
        canvas.removeEventListener("keydown", onKey);
        canvas.removeEventListener("keyup", onKey);
        canvas.removeEventListener("pointerdown", focus);
        canvas.removeEventListener("blur", release);
        window.removeEventListener("blur", release);
    };
}
