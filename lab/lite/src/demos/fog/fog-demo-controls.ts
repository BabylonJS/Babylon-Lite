import { onBeforeRender, type DirectionalLight, type SceneContext, type VolumetricFog, type VolumetricFogShadowControls } from "babylon-lite";

export type Rgb = [number, number, number];

/** Looks up a control the demo page declares. */
export function element<T extends HTMLElement = HTMLElement>(id: string): T {
    const found = document.getElementById(id);
    if (!found) {
        throw new Error(`Missing #${id}.`);
    }
    return found as T;
}

export const input = (id: string): HTMLInputElement => element<HTMLInputElement>(id);

/** Writes the `<output id="{id}Value">` that follows a slider. */
export function showValue(id: string, text: string): void {
    element<HTMLOutputElement>(`${id}Value`).value = text;
}

const toLinear = (c: number): number => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const toSrgb = (c: number): number => (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055);

/** Color pickers are sRGB; fog albedo is a linear reflectance in [0, 1]. */
export function hexToLinearRgb(hex: string): Rgb {
    const value = Number.parseInt(hex.slice(1), 16);
    return [Math.min(1, toLinear(((value >> 16) & 255) / 255)), Math.min(1, toLinear(((value >> 8) & 255) / 255)), Math.min(1, toLinear((value & 255) / 255))];
}

export function linearRgbToHex(rgb: readonly number[]): string {
    return `#${rgb
        .map((channel) =>
            Math.round(Math.min(1, Math.max(0, toSrgb(channel))) * 255)
                .toString(16)
                .padStart(2, "0")
        )
        .join("")}`;
}

/** Inline swatches after a color input's label: the native color dialog does not open in every embedded browser. */
export function addColorSwatches(picker: HTMLInputElement, palette: readonly string[]): HTMLElement {
    const row = document.createElement("span");
    row.className = "color-swatches";
    for (const color of palette) {
        const swatch = document.createElement("button");
        swatch.type = "button";
        swatch.title = color;
        swatch.style.background = color;
        swatch.addEventListener("click", () => {
            picker.value = color;
            picker.dispatchEvent(new Event("input", { bubbles: true }));
        });
        row.append(swatch);
    }
    (picker.closest("label") ?? picker).after(row);
    return row;
}

/** Fog color tints all in-scattered light (sun and ambient) through the medium albedo; extinction is unchanged.
 *  `lightTint()` optionally filters the albedo per channel (e.g. the forest's moonlit fog); `update()` re-applies it. */
export function bindFogColor(fog: VolumetricFog, picker: HTMLInputElement, canvas: HTMLCanvasElement, lightTint?: () => Rgb): { update(): void } {
    picker.value = linearRgbToHex(fog.albedo);
    const apply = (): void => {
        const [r, g, b] = hexToLinearRgb(picker.value);
        const [tr, tg, tb] = lightTint?.() ?? [1, 1, 1];
        fog.albedo = [r * tr, g * tg, b * tb];
        canvas.dataset.fogColor = picker.value;
    };
    picker.addEventListener("input", apply);
    apply();
    addColorSwatches(picker, [picker.value, "#ffd9a8", "#ff9a4a", "#ff4a3a", "#ff6ad5", "#9a7bff", "#5aa8ff", "#5affd0", "#9aff6a"]);
    picker.disabled = false;
    return { update: apply };
}

/** Henyey-Greenstein-style anisotropy g: >0 forward scattering (bright toward the sun), 0 isotropic. */
export function bindAnisotropy(fog: VolumetricFog, slider: HTMLInputElement, canvas: HTMLCanvasElement): void {
    slider.value = String(fog.anisotropy);
    const apply = (): void => {
        fog.anisotropy = slider.valueAsNumber;
        showValue(slider.id, fog.anisotropy.toFixed(2));
        canvas.dataset.fogAnisotropy = String(fog.anisotropy);
    };
    slider.addEventListener("input", apply);
    apply();
    slider.disabled = false;
}

/** F8 hides/shows every overlay (controls, footer, GPU panel) without touching the canvas or its focus. */
export function bindUiToggle(canvas: HTMLCanvasElement, selector = "aside, footer, #gpuTimings"): void {
    const overlays = [...document.querySelectorAll<HTMLElement>(selector)];
    let hidden = false;
    window.addEventListener("keydown", (event) => {
        if (event.key !== "F8" || event.repeat) {
            return;
        }
        event.preventDefault();
        hidden = !hidden;
        for (const overlay of overlays) {
            overlay.style.display = hidden ? "none" : "";
        }
        canvas.dataset.uiHidden = String(hidden);
    });
}

/** Displayed frame rate from requestAnimationFrame over 1 s windows, with the slowest frame interval. */
export function bindFpsCounter(counter: HTMLElement, canvas: HTMLCanvasElement): void {
    let windowStart = 0;
    let last = 0;
    let frames = 0;
    let worst = 0;
    const tick = (now: number): void => {
        if (last) {
            worst = Math.max(worst, now - last);
            frames++;
        } else {
            windowStart = now;
        }
        last = now;
        if (now - windowStart >= 1000) {
            const fps = (frames * 1000) / (now - windowStart);
            counter.textContent = `FPS: ${fps.toFixed(0)} (worst frame ${worst.toFixed(1)} ms)`;
            canvas.dataset.fps = fps.toFixed(1);
            canvas.dataset.worstFrameMs = worst.toFixed(1);
            windowStart = now;
            frames = 0;
            worst = 0;
        }
        requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
}

/** Animates `sun.direction` from a time-based path; `t` advances 0.45 rad/s (the Playground's 0.0075 rad/frame at 60 Hz). */
export function bindSunAnimation(scene: SceneContext, sun: DirectionalLight, checkbox: HTMLInputElement, path: (t: number) => Rgb, canvas: HTMLCanvasElement): void {
    let t = 0;
    const apply = (): void => {
        const [x, y, z] = path(t);
        sun.direction.set(x, y, z);
        canvas.dataset.sunDirection = [x, y, z].map((value) => value.toFixed(4)).join(",");
    };
    onBeforeRender(scene, (deltaMs) => {
        if (!checkbox.checked) {
            return;
        }
        t += 0.45 * Math.min(deltaMs, 100) * 0.001;
        apply();
    });
    canvas.dataset.sunAnimated = String(checkbox.checked);
    checkbox.addEventListener("change", () => {
        canvas.dataset.sunAnimated = String(checkbox.checked);
    });
    if (checkbox.checked) {
        apply();
    }
    checkbox.disabled = false;
}

/** Light-shaft slider values; `ambient` is the multiple of the scene's base fog ambient. */
export interface ShaftStyle {
    strength: number;
    ambient: number;
    darkening: number;
    hardness: number;
    shadowedIntensity: number;
}

const MARKED: ShaftStyle = { strength: 3.5, ambient: 0.2, darkening: 0.85, hardness: 0.75, shadowedIntensity: 0.1 };
const NATURAL: ShaftStyle = { strength: 1, ambient: 1, darkening: 0, hardness: 0, shadowedIntensity: 1 };
// "Fog ambient" reaches 16x the page's base ambient (~0.4 absolute in daylight). The slider position p maps to
// 16 p^2 so the low factors used for marked shafts (0.2) stay finely adjustable.
const AMBIENT_MAX_FACTOR = 16;
const ambientFactor = (position: number): number => AMBIENT_MAX_FACTOR * position * position;
const ambientPosition = (factor: number): number => Math.sqrt(factor / AMBIENT_MAX_FACTOR);

export interface FogStyleBinding {
    update(): void;
    enable(): void;
}

/** Shared light-shaft sliders and Marked/Natural preset. `ambientBase()` returns the scene's current fog ambient;
 *  `initial` starts from the Marked preset or from custom slider values; `sunGain()` scales the shaft intensity the
 *  fog actually receives (e.g. moonlight dimmer than the surfaces' key light) without changing the displayed value. */
export function bindFogStyle(
    fog: VolumetricFog,
    shadowControls: VolumetricFogShadowControls,
    canvas: HTMLCanvasElement,
    ambientBase: () => Rgb,
    initial: "marked" | ShaftStyle = "marked",
    sunGain: () => number = () => 1
): FogStyleBinding {
    const sliders: Record<keyof ShaftStyle, HTMLInputElement> = {
        strength: input("fogRayStrength"),
        ambient: input("fogAmbient"),
        darkening: input("fogShadowDarkening"),
        hardness: input("fogShadowHardness"),
        shadowedIntensity: input("fogShadowedRayIntensity"),
    };
    const button = element<HTMLButtonElement>("fogStyleToggle");
    const update = (): void => {
        const ambientScale = ambientFactor(sliders.ambient.valueAsNumber);
        const [r, g, b] = ambientBase();
        fog.sunRadianceScale = sliders.strength.valueAsNumber * sunGain();
        fog.ambientRadiance = [r * ambientScale, g * ambientScale, b * ambientScale];
        shadowControls.shadowDarkening = sliders.darkening.valueAsNumber;
        shadowControls.shadowHardness = sliders.hardness.valueAsNumber;
        shadowControls.shadowedRayIntensity = sliders.shadowedIntensity.valueAsNumber;
        const absolute = (fog.ambientRadiance[0] + fog.ambientRadiance[1] + fog.ambientRadiance[2]) / 3;
        for (const [key, slider] of Object.entries(sliders)) {
            showValue(slider.id, key === "ambient" ? `x${ambientScale.toFixed(2)} (${absolute.toFixed(3)})` : slider.valueAsNumber.toFixed(2));
        }
        canvas.dataset.fogStyle = JSON.stringify({
            sunRadianceScale: fog.sunRadianceScale,
            ambientScale,
            ambientRadiance: fog.ambientRadiance,
            shadowDarkening: shadowControls.shadowDarkening,
            shadowHardness: shadowControls.shadowHardness,
            shadowedRayIntensity: shadowControls.shadowedRayIntensity,
        });
    };
    const applyPreset = (name: "marked" | "natural" | "custom", style: ShaftStyle = name === "natural" ? NATURAL : MARKED): void => {
        for (const [key, slider] of Object.entries(sliders) as [keyof ShaftStyle, HTMLInputElement][]) {
            slider.value = String(key === "ambient" ? ambientPosition(style[key]) : style[key]);
        }
        button.dataset.preset = name;
        button.textContent = `Shafts: ${name === "marked" ? "Marked" : name === "natural" ? "Natural" : "Custom"}`;
        update();
    };
    for (const slider of Object.values(sliders)) {
        slider.addEventListener("input", () => {
            button.dataset.preset = "custom";
            button.textContent = "Shafts: Custom";
            update();
        });
    }
    button.addEventListener("click", () => applyPreset(button.dataset.preset === "marked" ? "natural" : "marked"));
    if (initial === "marked") {
        applyPreset("marked");
    } else {
        applyPreset("custom", initial);
    }
    return {
        update,
        enable() {
            for (const control of [button, ...Object.values(sliders)]) {
                control.disabled = false;
            }
        },
    };
}

/** Froxel-grid presets [tile size in pixels, depth slices, label suffix], as in Scene 371's 3D texture selector. */
const FOG_RESOLUTIONS: readonly (readonly [number, number, string])[] = [
    [16, 64, " (low)"],
    [8, 80, ""],
    [8, 128, " (default)"],
    [8, 160, ""],
    [8, 256, ""],
    [4, 80, " (fine XY)"],
];

/** Live 3D texture (froxel grid) selector: the engine reallocates the fog volumes on the next frame.
 *  The hint shows the froxel dimensions for the current canvas and the memory of the four fog volumes
 *  (injection, integration and two temporal-history volumes, 8 bytes per texel each). */
export function bindFogResolution(fog: VolumetricFog, select: HTMLSelectElement, canvas: HTMLCanvasElement): void {
    const hint = element(`${select.id}Value`);
    select.replaceChildren(...FOG_RESOLUTIONS.map(([tile, slices, suffix]) => new Option(`${tile} px × ${slices}${suffix}`, `${tile}x${slices}`)));
    select.value = `${fog.tileSize}x${fog.depthSlices}`;
    const show = (): void => {
        const width = Math.ceil(canvas.width / fog.tileSize);
        const height = Math.ceil(canvas.height / fog.tileSize);
        const megabytes = (width * height * fog.depthSlices * 32) / 1e6;
        hint.textContent = `${width} × ${height} × ${fog.depthSlices} froxels, ${megabytes.toFixed(0)} MB of fog volumes`;
        canvas.dataset.fogResolution = select.value;
    };
    select.addEventListener("change", () => {
        const [tile, slices] = select.value.split("x").map(Number);
        fog.tileSize = tile!;
        fog.depthSlices = slices!;
        show();
    });
    window.addEventListener("resize", show);
    show();
    select.disabled = false;
}

/** Remembers which control-panel sections are open, per demo scene. */
export function rememberMenuSections(scene: string): void {
    const key = `fog-demo-menu:${scene}`;
    let saved: Record<string, boolean> = {};
    try {
        saved = JSON.parse(localStorage.getItem(key) ?? "{}") as Record<string, boolean>;
    } catch {
        saved = {};
    }
    for (const section of document.querySelectorAll<HTMLDetailsElement>("aside details[data-section]")) {
        const name = section.dataset.section!;
        if (typeof saved[name] === "boolean") {
            section.open = saved[name];
        }
        section.addEventListener("toggle", () => {
            saved[name] = section.open;
            localStorage.setItem(key, JSON.stringify(saved));
        });
    }
}

/** Shows a startup failure in the panel and records it for automation. */
export function reportDemoError(canvas: HTMLCanvasElement, error: unknown): void {
    const output = element<HTMLOutputElement>("error");
    output.hidden = false;
    output.textContent = error instanceof Error ? error.message : String(error);
    canvas.dataset.error = output.textContent;
    element("status").hidden = true;
    console.error(error);
}
