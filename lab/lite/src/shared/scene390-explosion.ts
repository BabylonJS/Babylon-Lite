import { EXPLOSION_NPE } from "./scene390-explosion-npe.js";

export const EXPLOSION_CAMERA = { beta: 1.29, radius: 26, targetY: 0 };
// The fireball has the longest bound: 60 ms delay, one second of emission and up to three seconds of life.
const REPLAY_SECONDS = 4.5;

/**
 * Both engines play the serialized NPE conversion, not the classic helper's extra debris sub-emitters.
 * Live playback keeps the graph's timers. For a snapshot, start each system at the first 60 Hz boundary
 * at or after its delay, before advancing the following interval. No wall-clock timers run while seeking.
 */
export function createExplosionPlayback() {
    const seek = new URLSearchParams(location.search).get("seekTime");
    const seconds = Number(seek);
    if (!Number.isFinite(seconds) || seconds < 0) {
        throw new Error("Explosion requires a nonnegative seekTime");
    }
    const graph: { blocks: { customType: string; startDelay?: number }[] } = JSON.parse(EXPLOSION_NPE);
    const starts: number[] = [];
    if (seek !== null) {
        for (const block of graph.blocks) {
            if (block.customType === "BABYLON.SystemBlock") {
                starts.push(Math.ceil(((block.startDelay ?? 0) * 60) / 1000));
                block.startDelay = 0;
            }
        }
    }

    function play(count: number, start: (index: number) => void, step: (index: number) => void): (() => void) | undefined {
        if (seek === null) {
            const burst = () => {
                for (let index = 0; index < count; index++) {
                    start(index);
                }
            };
            burst();
            const timer = window.setInterval(burst, REPLAY_SECONDS * 1000);
            return () => window.clearInterval(timer);
        }
        const frames = Math.min(Math.round(seconds * 60), REPLAY_SECONDS * 60);
        const random = Math.random;
        let seed = 390;
        Math.random = () => {
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            return seed / 0x100000000;
        };
        try {
            for (let frame = 0; frame < frames; frame++) {
                for (const [index, first] of starts.entries()) {
                    if (frame === first) {
                        start(index);
                    }
                    if (frame >= first) {
                        step(index);
                    }
                }
            }
        } finally {
            Math.random = random;
        }
    }

    return { graph, play, frozen: seek !== null };
}
