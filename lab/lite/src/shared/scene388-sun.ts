export const SUN_RADIUS = 5.5;

/** Both pages use the same random stream and 60 Hz simulation, regardless of their render rates. */
export function createSunPlayback(canvas: HTMLCanvasElement, start: () => void, step: () => void): () => void {
    const seek = new URLSearchParams(location.search).get("seekTime");
    const seconds = Number(seek);
    if (!Number.isFinite(seconds) || seconds < 0 || seconds > 60) {
        throw new Error("Sun seekTime must be between 0 and 60 seconds");
    }
    const fixedFrame = seek === null ? null : Math.round(seconds * 60);
    const host = window.frameElement;
    let seed = 1;
    let frame = -1;
    let previousTime: number | undefined;
    let elapsed = 0;
    const random = (): number => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed / 0x100000000;
    };

    return () => {
        const now = performance.now();
        // Avoid simulating the entire time spent in a background tab on resume.
        elapsed += Math.min(now - (previousTime ?? now), 100);
        previousTime = now;
        const sharedFrame = host?.getAttribute("data-sun-frame");
        const target = fixedFrame ?? (sharedFrame != null ? Number(sharedFrame) : Math.floor((elapsed * 60) / 1000));
        if (!Number.isSafeInteger(target) || target < 0) {
            throw new Error("Invalid shared Sun frame");
        }
        if (frame >= target) {
            return;
        }
        const previous = Math.random;
        Math.random = random;
        try {
            if (frame < 0) {
                start();
                frame = 0;
            }
            while (frame < target) {
                step();
                frame++;
            }
        } finally {
            Math.random = previous;
        }
        canvas.dataset.sunFrame = String(frame);
        if (fixedFrame !== null) {
            canvas.dataset.animationFrozen = "true";
        }
    };
}

export function reportSunError(error: unknown): void {
    console.error(error);
    const canvas = document.querySelector("canvas")!;
    canvas.dataset.error = String(error);
    const message = document.createElement("p");
    message.textContent = String(error);
    canvas.before(message);
}
