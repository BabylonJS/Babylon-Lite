import type { ArcRotateCamera } from "babylon-lite";

/** Translate the orbit rig without changing its orientation or distance. */
export function moveSponzaCamera(camera: ArcRotateCamera, right: number, up: number, forward: number, deltaMs: number): void {
    const sinAlpha = Math.sin(camera.alpha),
        cosAlpha = Math.cos(camera.alpha);
    const sinBeta = Math.sin(camera.beta),
        cosBeta = Math.cos(camera.beta);
    const x = -sinAlpha * right - cosAlpha * sinBeta * forward;
    const y = up - cosBeta * forward;
    const z = cosAlpha * right - sinAlpha * sinBeta * forward;
    const length = Math.hypot(x, y, z);
    if (length === 0) {
        return;
    }
    const distance = (3 * Math.min(deltaMs, 100)) / 1000 / length;
    camera.target.x += x * distance;
    camera.target.y += y * distance;
    camera.target.z += z * distance;
}

export function attachSponzaCameraMovement(
    camera: ArcRotateCamera,
    canvas: HTMLCanvasElement,
    enabled: () => boolean
): readonly [update: (deltaMs: number) => void, dispose: () => void] {
    const held = new Map<string, number>();
    const counts = new Uint8Array(6);
    const events = new AbortController();
    const reset = (): void => {
        held.clear();
        counts.fill(0);
    };
    const action = (code: string): number => {
        switch (code) {
            case "KeyZ":
            case "KeyW":
                return 0;
            case "KeyS":
                return 1;
            case "KeyQ":
            case "KeyA":
                return 2;
            case "KeyD":
                return 3;
            case "Space":
                return 4;
            case "KeyC":
                return 5;
            default:
                return -1;
        }
    };
    canvas.tabIndex = 0;
    canvas.addEventListener("pointerdown", () => canvas.focus({ preventScroll: true }), { signal: events.signal });
    canvas.addEventListener(
        "keydown",
        (event) => {
            if (event.ctrlKey || event.metaKey || event.altKey || !enabled()) {
                reset();
                return;
            }
            const index = action(event.code);
            if (index < 0) {
                return;
            }
            event.preventDefault();
            if (!held.has(event.code)) {
                held.set(event.code, index);
                counts[index] = counts[index]! + 1;
            }
        },
        { signal: events.signal }
    );
    canvas.addEventListener(
        "keyup",
        (event) => {
            const index = held.get(event.code);
            if (index !== undefined) {
                counts[index] = counts[index]! - 1;
                held.delete(event.code);
                event.preventDefault();
            }
        },
        { signal: events.signal }
    );
    canvas.addEventListener("blur", reset, { signal: events.signal });
    window.addEventListener("blur", reset, { signal: events.signal });
    document.addEventListener(
        "visibilitychange",
        () => {
            if (document.hidden) {
                reset();
            }
        },
        { signal: events.signal }
    );
    return [
        (deltaMs) => {
            if (!enabled()) {
                reset();
                return;
            }
            const forward = Number(counts[0]! > 0) - Number(counts[1]! > 0);
            const right = Number(counts[3]! > 0) - Number(counts[2]! > 0);
            const up = Number(counts[4]! > 0) - Number(counts[5]! > 0);
            if (forward || right || up) {
                moveSponzaCamera(camera, right, up, forward, deltaMs);
            }
        },
        () => {
            events.abort();
            reset();
        },
    ];
}
