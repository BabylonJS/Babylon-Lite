export const cloudUrl = "https://playground.babylonjs.com/textures/cloud.png";
export const cloudCutoff = 0.4;
export const cameraPosition = { x: 0, y: 8, z: -12 };
export const cameraTarget = { x: 0, y: 0.6, z: 0 };
export const groundSize = { width: 11, height: 12 };
export const pcfRowZ = 2.4;
export const esmRowZ = -2.4;
export const lightIntensity = 0.8;
export const clear = { r: 0.09, g: 0.11, b: 0.16, a: 1 };
export const lightPosition = [0, 7, 5] as const;
export const lightDirection = [0, -7, -5] as const;
export const cone = 1.7;
export const near = 0.1;
export const far = 40;
export const bias = 0.00005;
export const mapSize = 512;
export const esmMapSize = 1024;
export const esmLightPosition = [5, 5, 5] as const;
export const esmLightDirection = [-1, -1, -1] as const;
export const blurKernel = 16;
export const blurScale = 2;
// In ESM, exp(depthScale * receiver–caster depth) amplifies the filtered coverage before it is clamped.
export const esmDepthScale = 1;
export const sphereSize = { diameter: 2, segments: 32 };
export const cubeSize = 1.5;
export const objects = [
    { name: "sphere", x: -1, y: 1.3, color: [0.9, 0.7, 0.6], doubleSided: false },
    { name: "cube", x: 2, y: 1.5, color: [0.9, 0.7, 0.9], doubleSided: true },
] as const;

const params = new URLSearchParams(location.search);
const requestedTime = Number(params.get("seekTime"));
const seekTime = params.get("animate") === "1" ? null : params.has("seekTime") && Number.isFinite(requestedTime) ? requestedTime : 1;
export const noDither = params.has("opaque");

interface Rotatable {
    rotationQuaternion: { set(x: number, y: number, z: number, w: number): void } | null;
}

function setYawPitchRoll(a: Rotatable, b: Rotatable, pitch: number, yaw: number, roll: number): void {
    // Compose Y * X * Z explicitly; Lite's Euler setter instead uses XYZ.
    const sp = Math.sin(pitch * 0.5);
    const cp = Math.cos(pitch * 0.5);
    const sy = Math.sin(yaw * 0.5);
    const cy = Math.cos(yaw * 0.5);
    const sr = Math.sin(roll * 0.5);
    const cr = Math.cos(roll * 0.5);
    const px = cy * sp;
    const py = sy * cp;
    const pz = -sy * sp;
    const pw = cy * cp;
    const x = px * cr + py * sr;
    const y = py * cr - px * sr;
    const z = pz * cr + pw * sr;
    const w = pw * cr - pz * sr;
    a.rotationQuaternion!.set(x, y, z, w);
    b.rotationQuaternion!.set(x, y, z, w);
}

export function prepareCasterMotion(pcf: readonly Rotatable[], esm: readonly Rotatable[]): (() => void) | null {
    const pose = (seconds: number): void => {
        const angle = seconds * 0.6;
        const x = Math.cos(angle);
        const y = 2 * Math.sin(angle);
        const z = Math.sin(2 * angle);
        setYawPitchRoll(pcf[0]!, esm[0]!, x, y, z);
        setYawPitchRoll(pcf[1]!, esm[1]!, y, z, x);
    };
    pose(seekTime ?? performance.now() / 1000);
    return seekTime === null ? () => pose(performance.now() / 1000) : null;
}

export function runNumberedScene(start: (canvas: HTMLCanvasElement) => Promise<void>): void {
    const canvas = document.querySelector<HTMLCanvasElement>("#renderCanvas");
    if (canvas) {
        void start(canvas)
            .then(() => {
                if (seekTime !== null) {
                    canvas.dataset.animationFrozen = "true";
                }
                canvas.dataset.ready = "true";
            })
            .catch(console.error);
    }
}
