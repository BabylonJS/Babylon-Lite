export const accumulationFrames = 160;
export const environmentUrl = "/textures/environment.env";
export const ssaoRadius = 0.45;
export const wall = { size: [10, 5, 0.2], z: 0.1, angle: 0, gray: 0.8 } as const;
export const trim = { size: [2.6, 0.32, 0.15], z: -0.13, angle: 0.33, gray: 0.65 } as const;

export function setupScene367Page(otherPage: string, otherEngine: string) {
    const canvas = document.querySelector<HTMLCanvasElement>("#renderCanvas")!;
    const query = new URLSearchParams(location.search);
    const ssao = query.get("ssao") !== "0";
    const taa = query.get("taa") !== "0";
    const controls = document.getElementById("controls");
    if (controls && !query.has("capture")) {
        controls.hidden = false;
        const ssaoToggle = controls.querySelector<HTMLInputElement>("#ssao")!;
        const taaToggle = controls.querySelector<HTMLInputElement>("#taa")!;
        const compare = controls.querySelector<HTMLAnchorElement>("#compare")!;
        ssaoToggle.checked = ssao;
        taaToggle.checked = taa;
        compare.textContent = otherEngine;
        compare.href = otherPage + location.search;
        controls.addEventListener("change", () => {
            // Reload for a fresh camera projection and fresh history in each mode.
            location.search = new URLSearchParams({ ssao: ssaoToggle.checked ? "1" : "0", taa: taaToggle.checked ? "1" : "0" }).toString();
        });
    }
    return {
        canvas,
        ssao,
        taa,
        markReady(initStart: number) {
            canvas.dataset.initMs = String(performance.now() - initStart);
            canvas.dataset.ready = "true";
        },
    };
}
