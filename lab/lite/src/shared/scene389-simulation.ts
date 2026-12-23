/** Move past the stop position so a clone following the live emitter cannot match the reference. */
export function simulateScene389(move: (x: number, y: number) => void, start: () => void, step: () => void): void {
    const seconds = Number(new URLSearchParams(location.search).get("seekTime") ?? 1);
    if (!Number.isFinite(seconds) || seconds < 0) {
        throw new Error("Scene 389 requires a nonnegative seekTime");
    }
    // By step 161 even the last burst has lived its full 3 / 0.025 steps.
    const frames = Math.min(Math.round(seconds * 60), 161);
    const random = Math.random;
    let seed = 389;
    Math.random = () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed / 0x100000000;
    };
    try {
        move(-2, -0.35);
        start();
        for (let frame = 1; frame <= frames; frame++) {
            const t = frame / 40;
            move(4 * t - 2, 1.45 * Math.sin(Math.PI * t) - 0.35);
            step();
        }
    } finally {
        Math.random = random;
    }
}
