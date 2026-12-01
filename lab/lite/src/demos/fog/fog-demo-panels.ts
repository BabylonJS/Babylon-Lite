/** Control-panel markup of the fog demo's scenes: one vertical panel of collapsible sections, an overlay GPU timing
 *  panel and a footer. Scene modules bind the controls by id. Static markup only: no user input reaches it. */

export type FogDemoSceneId = "cloister" | "volumes" | "forest" | "church";

export interface FogDemoSceneInfo {
    readonly id: FogDemoSceneId;
    readonly label: string;
}

/** Order of the header's scene selector; the first entry is the default. */
export const FOG_DEMO_SCENES: readonly FogDemoSceneInfo[] = [
    { id: "cloister", label: "Gothic cloister: volumetric fog" },
    { id: "volumes", label: "Gothic cloister: fog volumes" },
    { id: "forest", label: "Pine forest" },
    { id: "church", label: "Stained-glass church: light cookies" },
];

interface RangeOptions {
    min: number;
    max: number;
    step: number;
    value: number;
    shown?: string;
    title?: string;
}

const titleAttr = (title: string | undefined): string => (title ? ` title="${title}"` : "");

const section = (name: string, body: string, open = false): string => `<details data-section="${name}"${open ? " open" : ""}>
<summary>${name}</summary>
<div class="section">
${body.trim()}
</div>
</details>`;

const range = (id: string, label: string, { min, max, step, value, shown, title }: RangeOptions): string =>
    `<label${titleAttr(title)}>${label} <input id="${id}" type="range" min="${min}" max="${max}" step="${step}" value="${value}" disabled /><output id="${id}Value">${shown ?? value}</output></label>`;
const check = (id: string, label: string, { title, checked = false }: { title?: string; checked?: boolean } = {}): string =>
    `<label${titleAttr(title)}><input id="${id}" type="checkbox"${checked ? " checked" : ""} disabled />${label}</label>`;
const colour = (id: string, label: string, value: string, title: string): string =>
    `<label${titleAttr(title)}>${label} <input id="${id}" type="color" value="${value}" disabled /></label>`;
const select = (id: string, label: string, options: readonly (readonly [string | number, string])[], title?: string, selected?: string | number): string =>
    `<label${titleAttr(title)}>${label} <select id="${id}" disabled>${options
        .map(([value, text]) => `<option value="${value}"${value === selected ? " selected" : ""}>${text}</option>`)
        .join("")}</select></label>`;
const hint = (text: string, id?: string): string => `<p class="hint"${id ? ` id="${id}"` : ""}>${text}</p>`;

const RESOLUTION_TITLE =
    "Resolution of the fog's 3D froxel textures: screen tiles of N pixels by depth slices up to the volume range. Applied live: the engine reallocates the fog volumes on the next frame and the temporal history restarts.";
const resolution = (): string => `<label title="${RESOLUTION_TITLE}">3D texture <select id="fogResolution" disabled></select></label>
${hint("", "fogResolutionValue")}`;

const header = (current: FogDemoSceneId, status: string, credit: string): string => `<header>
<strong>Babylon Lite — volumetric fog</strong>
<label title="Each scene showcases different fog features; changing it reloads the page.">Demo <select id="demoScene">${FOG_DEMO_SCENES.map(
    (scene) => `<option value="${scene.id}"${scene.id === current ? " selected" : ""}${scene.id === "church" ? " disabled" : ""}>${scene.label}</option>`
).join("")}</select></label>
<span class="note">${credit}</span>
<span id="fpsCounter" title="Displayed frames per second (requestAnimationFrame) and the longest frame interval over the last second.">FPS: -</span>
<span id="status">${status}</span>
<output id="error" hidden></output>
</header>`;

const external = (href: string, text: string): string => `<a href="${href}" target="_blank" rel="noopener noreferrer">${text}</a>`;

const TIMESTAMP_NOTE =
    "Timestamps measure elapsed GPU time: if other pages or applications use the GPU (other WebGPU demos, screen recorder), their work interleaves and inflates the values from one frame to the next.";
const POST_PROCESS_ROWS = `<tr><th scope="row" title="MSAA resolve of the opaque scene, albedo pass, half-resolution rays, temporal resolve and the addition to the scene, before the fog.">Screen-space GI</th><td data-gpu-gi>-</td></tr>
<tr><th scope="row" title="MSAA resolve of the final image, highlight extraction, two blur passes at half resolution and the merge.">Bloom</th><td data-gpu-bloom>-</td></tr>
<tr><th scope="row" title="A compute pass culls and lights every dust mote once, then one indirect draw renders the visible, lit ones.">Dust motes</th><td data-gpu-dust>-</td></tr>`;
const gpuPanel = (open: boolean, shadowLabel: string, notes: readonly string[], postProcess = false): string => `<details id="gpuTimings"${open ? " open" : ""}>
<summary>GPU time per frame (ms)</summary>
<label><input type="checkbox" id="gpuTimingCapture" checked />Measure continuously</label>
<output id="gpuTimingState" role="status" aria-live="off">Initializing...</output>
<table aria-label="GPU time breakdown without double counting"><tbody>
<tr class="gpu-total"><th scope="row">Measured GPU total</th><td data-gpu-total>-</td></tr>
<tr><th scope="row" title="Every frame of the last second. The minimum reflects the real cost; the spread mostly comes from other GPU clients.">Total over 1 s: min / median / max</th><td data-gpu-window>-</td></tr>
<tr><th scope="row">${shadowLabel}</th><td data-gpu-shadow>-</td></tr>
<tr><th scope="row">Scene + output (excluding fog${postProcess ? ", GI, bloom and dust" : ""})</th><td data-gpu-scene>-</td></tr>
<tr><th scope="row">Volumetric fog</th><td data-gpu-fog>-</td></tr>
<tr><th scope="row" title="Injection, temporal resolve and integration of the 3D froxel volume. Zero while the volume is reused: unchanged camera, light, medium and shadows, after the temporal history has converged.">&#8627; 3D volume (inject + integrate)</th><td data-gpu-fog-volume>-</td></tr>
<tr><th scope="row" title="Full-screen pass applying the integrated volume to every pixel. Runs every frame.">&#8627; Composite onto the image</th><td data-gpu-fog-composite>-</td></tr>
${postProcess ? POST_PROCESS_ROWS : ""}
</tbody></table>
${notes.map((note) => `<p>${note}</p>`).join("\n")}
</details>`;

// ---- Sections shared by the forest and the global-fog cloister ----
const medium = ({
    density,
    densityMax,
    anisotropy,
    anisotropyNote = "",
    color,
}: {
    density: number;
    densityMax: number;
    anisotropy: number;
    anisotropyNote?: string;
    color: string;
}): string =>
    section(
        "Medium",
        `
${range("fogDensity", "Density", { min: 0, max: densityMax, step: 0.001, value: density, shown: density.toFixed(3), title: "Fog extinction per metre at the reference height." })}
${range("fogAnisotropy", "Anisotropy g", {
    min: -0.9,
    max: 0.9,
    step: 0.01,
    value: anisotropy,
    shown: anisotropy.toFixed(2),
    title: `Scattering anisotropy g: 0 isotropic${anisotropyNote}, positive = forward scattering (stronger halo when looking toward the sun), negative = backward scattering.`,
})}
${colour("fogColor", "Fog color", color, "Fog color: tints all scattered light (sun and ambient) through the medium albedo, without changing its density.")}`,
        true
    );

const shafts = (strengthTitle: string, hardnessTitle: string): string =>
    section(
        "Light shafts",
        `
<button id="fogStyleToggle" data-preset="marked" disabled>Shafts: Marked</button>
${range("fogShadowedRayIntensity", "Shadowed shafts", {
    min: 0,
    max: 1,
    step: 0.01,
    value: 0.1,
    shown: "0.10",
    title: "Intensity of the fog accumulated in shadowed shafts: 0 darkens them as much as possible, 1 leaves them unchanged. Fully lit shafts are unaffected.",
})}
${range("fogRayStrength", "Shaft intensity", { min: 0, max: 8, step: 0.1, value: 3.5, shown: "3.50", title: strengthTitle })}
${range("fogShadowDarkening", "Ambient in shadow", { min: 0, max: 1, step: 0.01, value: 0.85, shown: "0.85", title: "Also darkens the fog ambient inside shadows. 0: natural behavior; 1: ambient fully masked." })}
${range("fogShadowHardness", "Shaft sharpness", { min: 0, max: 1, step: 0.01, value: 0.75, shown: "0.75", title: hardnessTitle })}`,
        true
    );

const fogAmbientRange = (): string =>
    range("fogAmbient", "Fog ambient", {
        min: 0,
        max: 1,
        step: 0.001,
        value: 0.112,
        shown: "x0.20",
        title: "Fog ambient: sky light and multiple scattering, which the fog does not compute. Multiple of the base ambient, from 0 to x16 (about 0.4 absolute; absolute value in parentheses). Low: very contrasted shafts, but dense fog in shadow (gust) turns black. High: grey fog in shadow, softer shafts. Also set Ambient in shadow to 0 to brighten shadows.",
    });

const ambient = (selfShadowTitle: string): string =>
    section(
        "Ambient and self-shadowing",
        `
${check("fogEnvAmbient", "Environment ambient (SH)", {
    title: "Lights the fog with the scene environment (spherical harmonics of the HDR), convolved with the phase function: looking toward a bright part of the sky, the fog brightens and takes its color. Adds to Fog ambient. Applied after the temporal history, so changing it causes no ghosting.",
})}
${range("fogEnvIntensity", "Environment intensity", { min: 0, max: 3, step: 0.05, value: 1, shown: "1.00", title: "Multiplier of the environment radiance in the fog (1 = same intensity as the displayed sky)." })}
${check("fogSelfShadow", "Fog self-shadowing", { title: selfShadowTitle })}
${range("fogSelfShadowStrength", "Self-shadow strength", { min: 0, max: 1, step: 0.05, value: 1, shown: "1.00", title: "Self-shadowing strength (0: none, 1: physical)." })}
${fogAmbientRange()}`
    );

const farField = ({ enabled = false, opacity = 1 }: { enabled?: boolean; opacity?: number } = {}): string =>
    section(
        "Volume and far field",
        `
${resolution()}
${check("fogFarField", "Far field", {
    checked: enabled,
    title: "Continues the height fog analytically beyond the volume range, up to distant surfaces and the sky (like Unreal's Exponential Height Fog beyond its volumetric fog). Lit by the sun (with the phase function) and the ambient, without shadows. Ignores the wind gust.",
})}
${range("fogFarOpacity", "Far-field max opacity", { min: 0, max: 1, step: 0.01, value: opacity, shown: opacity.toFixed(2), title: "Maximum opacity added by the far field: below 1, the sky stays partly visible." })}
${range("fogRange", "Volume range (m)", {
    min: 10,
    max: 150,
    step: 1,
    value: 150,
    title: "Range of the fog volume (maxDistance). With the far field on, a shorter range spends the same depth slices closer to the camera (more detail) and the far field takes over beyond it.",
})}
${hint("To see the far field, shorten the volume range (e.g. 40 m): the volume stops there, so the sky and distant surfaces lose their fog. The far field then fogs them analytically.")}`
    );

const gust = (gustTitle: string, speed: number, speedMax: number): string =>
    section(
        "Wind gust",
        `
${check("windGust", "Wind gust", { title: gustTitle })}
${range("windGustDensity", "Gust density ×", { min: 0, max: 30, step: 0.5, value: 12, shown: "12.0", title: "Density multiplier at the core of the gust: 0 carves the fog, 1 has no effect, 30 at most." })}
${range("windGustSpeed", "Wind (m/s)", { min: 2, max: speedMax, step: 1, value: speed, title: "Travel speed of the gust." })}
${range("windGustPause", "Pause (s)", { min: 0, max: 10, step: 0.5, value: 2, shown: "2.0", title: "Pause between two gusts." })}`
    );

const colorField = (patch: number, { mode = 0, animate = true }: { mode?: number; animate?: boolean } = {}): string =>
    section(
        "Per-point color",
        `
${select(
    "fogColorMode",
    "Pattern",
    [
        [0, "Uniform (white)"],
        [1, "Rainbow"],
        [2, "Vertical gradient"],
    ],
    "Fog color defined at every point (opt-in color field): it multiplies the albedo where light scatters, without changing density or transmittance. Combines with Colored gust.",
    mode
)}
${range("fogColorSaturation", "Saturation", { min: 0, max: 1, step: 0.01, value: 0.8, shown: "0.80", title: "Saturation of the per-point colors: 0 white (ordinary fog), 1 pure colors. Rainbow and gradient patterns only." })}
${range("fogColorPatch", "Rainbow patch size", { min: 3, max: 50, step: 1, value: patch, shown: `${patch} m`, title: "Size of the rainbow color patches (spatial period of the color noise, in metres). Rainbow pattern only." })}
${check("fogColorGust", "Colored gust", { title: "Colors the wind gust over the chosen per-point color (also enable Wind gust)." })}
${colour("fogColorTint", "Gust tint", "#ff3fb4", "Color of the colored gust.")}
${check("fogColorAnimate", "Animate colors", { checked: animate, title: "Slowly drifts the rainbow. Unchecked, the colors freeze: the fog volume converges and is no longer recomputed. Rainbow pattern only." })}`
    );

const emission = ({ mode = 0, color = "#7fffd4", intensity = 2 }: { mode?: number; color?: string; intensity?: number } = {}): string =>
    section(
        "Emission",
        `
${select(
    "fogEmissionMode",
    "Mode",
    [
        [0, "None"],
        [1, "Will-o'-the-wisps"],
        [2, "Glowing gust"],
        [3, "Lava haze"],
    ],
    "Light emitted by the fog itself (opt-in emission field): added during integration, then attenuated by the fog in front of it. It lights nothing and casts no shadow, and is not tinted by the per-point color. Will-o'-the-wisps: moving glowing spheres. Glowing gust: the gust glows (enable Wind gust). Lava haze: incandescent sheet just above the ground.",
    mode
)}
${range("fogEmissionIntensity", "Emission intensity", {
    min: 0,
    max: 10,
    step: 0.1,
    value: intensity,
    shown: intensity.toFixed(2),
    title: "Emission intensity (radiance emitted per metre).",
})}
${colour("fogEmissionColor", "Emission color", color, "Color of the emission.")}
${check("fogEmissionAnimate", "Animate emission", {
    checked: false,
    title: "Moves the wisps and drifts the lava haze and the glowing gust's noise. Unchecked, the emission freezes: without other changes the fog volume converges and is no longer recomputed.",
})}`
    );

const UNLIT_NOTE = "The model's material is unlit (baked lighting): as in the Playground, the sun only lights the fog and its shadow map.";
const ORBIT_FOOTER = "Drag: orbit | Wheel: zoom | Right-click: pan | F8: hide/show UI";
const PLAYGROUND_CREDIT = `Asset and framing: ${external("https://playground.babylonjs.com/?webgpu#WLGEJB#45", "Playground WLGEJB#45")}`;

interface FogDemoPanel {
    readonly title: string;
    readonly sections: readonly string[];
    readonly gpu: string;
    readonly footer: string;
}

function panelFor(id: FogDemoSceneId): FogDemoPanel {
    switch (id) {
        case "church":
            return {
                title: "Babylon Lite - Light Cookies: Stained-Glass Church",
                sections: [
                    header(
                        id,
                        "Loading the church...",
                        `Church: ${external("https://opengameart.org/content/church-0", "stereoscopic, CC0")}, rebuilt | Glass: ${external(
                            "https://www.metmuseum.org/art/collection/search/473007",
                            "The Met, CC0"
                        )}`
                    ),
                    section(
                        "Scene",
                        `
<button id="fogToggle" disabled>Fog: On</button>
<button id="shadowToggle" disabled>Fog shadows: On</button>
${check("sunAnimate", "Animate sun", { title: "Swings the sun along the nave: the coloured patches on the floor and the shafts in the fog follow the windows." })}
${resolution()}`,
                        true
                    ),
                    section(
                        "Stained glass (light cookies)",
                        `
${check("lightCookies", "Light cookies", {
    checked: true,
    title: "enableLightCookie / disableLightCookie: sunlight crossing a window rectangle is tinted by that window's stained-glass image, on the surfaces and in the fog. Unchecked: the windows let white light through.",
})}
${range("cookieTransmittance", "Glass transmittance", { min: 0, max: 3, step: 0.05, value: 2, shown: "2.00", title: "LightCookie.color: multiplier of the light the glass lets through." })}
${hint("One cookie per pane (10), sampling the panes' own stained-glass atlas: identical regions share a texture-array layer (4 here). The walls cast ordinary shadows; the glass panes cast none.")}`,
                        true
                    ),
                    section(
                        "Dust in the shafts",
                        `
${check("dustEnabled", "Drifting dust", {
    checked: true,
    title: "Demo densitySource: two octaves of value noise, warped by a coarser field, slowly drift and modulate the fog density. Only the lit shafts show it; the fog volume is recomputed every frame while the dust drifts.",
})}
${range("dustAmount", "Amount", { min: 0, max: 1, step: 0.05, value: 0.3, shown: "0.30", title: "Clumping of the dust, keeping about the same mean density: 0 is uniform fog. At 0.3, two thirds of the air holds 0.55 to 1.45 times the mean density; at 1, 0.05 to 1.4 times, with dense wisps up to the fog's maximum density." })}
${range("dustSize", "Feature size", { min: 0.2, max: 2, step: 0.05, value: 0.75, shown: "0.75 m", title: "Size of the dust wisps. The fog volume resolves about 5 cm across and 30 cm in depth at 10 m: smaller wisps blur." })}
${range("dustSpeed", "Drift", { min: 0, max: 100, step: 1, value: 30, shown: "30 cm/s", title: "Drift speed of the air carrying the dust (a gentle draught), wisps and motes alike. 0 freezes the wisps, and the fog volume is reused again." })}
${check("moteEnabled", "Dust motes", {
    checked: true,
    title: "createVolumetricFogDustTask after the fog: procedural specks wrapped in a box around the camera, each scattering the light that the fog scatters where it floats. They glint in the lit shafts, take the stained-glass colours and vanish in shadow.",
})}
${range("moteCount", "Motes", { min: 10, max: 24, step: 0.25, value: 21, shown: "2,097,152", title: "Number of motes in the box around the camera, from 1,024 to 16,777,216 (logarithmic), culled and lit once by a compute pass; only the visible, lit ones are drawn." })}
${range("moteRadius", "Range", { min: 2, max: 16, step: 1, value: 9, shown: "9 m", title: "Half-size of the box around the camera that the motes fill and wrap around in; they fade out near its faces." })}
${range("moteSize", "Mote size", { min: 0.1, max: 10, step: 0.1, value: 0.5, shown: "0.5 mm", title: "Mean diameter. Motes smaller than 3 pixels keep a 3-pixel footprint and dim with their area." })}
${range("moteIntensity", "Brightness", { min: 0, max: 32, step: 0.5, value: 7, shown: "7.0", title: "Mote radiance relative to the fog's scattered light at its position: 1 scatters like the haze itself; dust grains scatter far more strongly forward." })}
${range("moteTwinkle", "Twinkle", { min: 0, max: 1, step: 0.05, value: 0.6, shown: "0.60", title: "Share of each mote's light concentrated into short flashes, as tumbling flakes catch the light: 0 is a steady glow; at 1, motes flash up to about 7 times their mean brightness, 0.5 to 2 times a second. The mean brightness (Brightness) is unchanged." })}
${hint("The wisps are density noise in the fog volume (a few centimetres per froxel at best); the motes are individual specks drawn on top, lit by the same fog.")}`,
                        true
                    ),
                    section(
                        "Screen-space GI",
                        `
${check("giEnabled", "Global illumination", {
    title: "createScreenSpaceGlobalIlluminationPostProcessTask between the opaque surfaces and the fog: one bounce of the light visible on screen (sunlit floor patches, walls) onto nearby surfaces, tinted by their albedo, then fogged like any light.",
})}
${range("giIntensity", "Intensity", { min: 0, max: 4, step: 0.05, value: 1, shown: "1.00", title: "Multiplier of the bounced light: 1 is the physical value (bounce × receiver albedo); above 1 exaggerates it." })}
${range("giRayLength", "Ray length (m)", { min: 0.5, max: 12, step: 0.5, value: 12, shown: "12.0", title: "How far a bounce ray travels on screen before giving up." })}
${range("giRayCount", "Rays per pixel", { min: 1, max: 8, step: 1, value: 4, title: "Hemisphere rays traced per half-resolution pixel and frame (the temporal accumulation averages them further)." })}
${range("giStepCount", "Steps per ray", { min: 4, max: 32, step: 1, value: 24, title: "Depth-buffer samples along each ray." })}
${hint("The bounced light comes from the lit opaque surfaces visible on screen: mainly the (opaque) stained-glass panes, the sunlit coloured floor patches being dark slate. It is computed before the fog, multiplied by each receiver's albedo (geometry-renderer pass), then fogged like any light. The fog itself does not light the surfaces.")}`,
                        true
                    ),
                    section(
                        "Bloom",
                        `
${check("bloomEnabled", "Bloom", { checked: true, title: "createBloomPostProcessTask on the linear HDR scene color, before tone mapping: highlight extraction, Gaussian blur at half resolution, merge." })}
${range("windowRadiance", "Window radiance", {
    min: 0,
    max: 40,
    step: 0.5,
    value: 8,
    shown: "8.0",
    title: "Emissive strength of the stained glass (multiplies its image): the sunlit panes are far brighter than the nave, which is what makes them bloom.",
})}
${range("bloomThreshold", "Threshold", { min: 0, max: 10, step: 0.05, value: 2, shown: "2.00", title: "Linear luminance (before tone mapping) from which a pixel blooms." })}
${range("bloomWeight", "Weight", { min: 0, max: 2, step: 0.01, value: 0.7, shown: "0.70", title: "How much of the blurred highlights is added to the image." })}
${range("bloomKernel", "Kernel", { min: 8, max: 128, step: 4, value: 64, title: "Blur window in pixels (sampled at half resolution)." })}
${hint("Full-screen bloom: every pixel above the threshold glows, the sunlit floor patches and the brightest fog shafts included, not only the windows.")}`,
                        true
                    ),
                    medium({ density: 0.025, densityMax: 0.12, anisotropy: 0.6, color: "#ffffff" }),
                    shafts("Gain of the sun in the fog only, without brightening surfaces.", "Sharpens the separation of partial shadows, without changing the fog density."),
                    section("Fog ambient", fogAmbientRange()),
                ],
                gpu: gpuPanel(
                    false,
                    "4096 PCF shadow map",
                    [
                        "The sun is the only light crossing the windows; a dim hemispheric light fills the nave. The shadow map is rendered only when the sun or the casters change: it stays at 0 while the camera moves, and costs about 0.1 ms per frame with the sun animated, which also regenerates the fog every frame.",
                        "A pass may still be running on the GPU when the next timestamp is written: its remaining work is then counted in the next task that reads its output. The total stays exact.",
                        `${TIMESTAMP_NOTE} Rely on the 1 s minimum.`,
                    ],
                    true
                ),
                footer: "Free camera | Drag: look | WASD: move | Space: up | C: down | Shift: speed x2 | F8: hide/show UI",
            };
        case "forest":
            return {
                title: "Babylon Lite - Volumetric Fog: Pine Forest",
                sections: [
                    header(id, "Loading the full forest...", `Model: ${external("https://polyhaven.com/collections/pine_forest", "Poly Haven Pine Forest, CC0")}`),
                    section(
                        "Scene",
                        `
<button id="lightToggle" disabled>Light: Moon</button>
<button id="fogToggle" disabled>Fog: On</button>
<button id="shadowToggle" disabled>Fog shadows: On</button>
${check("sunAnimate", "Animate sun", { title: "Swings the sun around its authored direction (shadows and shafts follow)." })}
${check("shadowView", "Show casters", { title: "Replaces the shadow-casting meshes with their caster models. Ground and water stay displayed as context, without being casters." })}
${check("nightSky", "Starry night sky", { checked: true, title: "Moon mode only: replaces the HDR sky by the six-face night sky (stars and blue nebulae), shown with its own colors. The HDR environment still lights the surfaces." })}
${range("nightSkyGain", "Sky brightness", { min: 0.25, max: 4, step: 0.05, value: 2, shown: "2.00", title: "Multiplies the night sky's colors before display." })}
<span id="geometryStats" title="Unique triangles before instancing. Visible models and caster LODs are distinct, rebuilt from the original wood.">Casters: leafy LODs</span>`,
                        true
                    ),
                    medium({ density: 0.024, densityMax: 0.06, anisotropy: 0.75, color: "#f3f9ff" }),
                    shafts(
                        "Gain of the directional light in the fog only, without brightening surfaces.",
                        "Sharpens the separation of partial shadows, without changing surface shadows or fog density."
                    ),
                    ambient(
                        "Dense fog (gust, cloud) casts its shadow onto the fog behind it and onto the ground. 64^3 sun-aligned transmittance volume around the camera (80 m), recomputed only when the fog is. Surfaces see the shadow one frame late."
                    ),
                    farField({ enabled: true, opacity: 0.1 }),
                    gust(
                        "A denser sheet of fog regularly crosses the view from left to right, about 8 m ahead of the camera: tests local, dynamic density changes (temporal reprojection included).",
                        10,
                        30
                    ),
                    colorField(13, { mode: 1, animate: false }),
                    emission({ mode: 3, color: "#ff3a2a", intensity: 2.5 }),
                ],
                gpu: gpuPanel(true, "CSM shadow maps (3 cascades)", [
                    '"Show casters" replaces every shadow-casting mesh, buildings included, with its actual caster model. Terrain and water only receive shadows; they are never drawn into the shadow maps.',
                    "Casters: trees, buildings, and rocks at least 2 m along their longest axis and 1 m along the second. Ground wood and small stones are excluded but still visible.",
                    "Static shadow maps are reused: move the camera to measure their regeneration.",
                    "Fog is measured in two intervals, the 3D volume and its composite, subtracted from their parent task. Excludes CPU, loading, VSync and the compositor.",
                    `${TIMESTAMP_NOTE} With a still camera and an idle GPU the total is stable; rely on the 1 s minimum.`,
                ]),
                footer: "Free camera | Drag: look | WASD: move | Space: up | C: down | Shift: speed x2 | F8: hide/show UI",
            };
        case "volumes":
            return {
                title: "Babylon Lite - Fog Volumes: Gothic Cloister",
                sections: [
                    header(id, "Loading the cloister...", PLAYGROUND_CREDIT),
                    section(
                        "Scene",
                        `
<button id="fogToggle" disabled>Fog: On</button>
<button id="shadowToggle" disabled>Fog shadows: On</button>
${check("sunAnimate", "Animate sun")}
${check("fogSelfShadow", "Fog self-shadowing", { title: "The cloud casts its shadow onto the haze and onto itself (64^3 sun-aligned transmittance volume)." })}
${resolution()}`,
                        true
                    ),
                    section(
                        "Ground haze (global volume)",
                        range("hazeDensity", "Density", {
                            min: 0,
                            max: 0.05,
                            step: 0.001,
                            value: 0.012,
                            shown: "0.012",
                            title: "Global fog volume: density at ground level, exponential falloff with height.",
                        }),
                        true
                    ),
                    section(
                        "Textured cloud (3D mask)",
                        `
${range("cloudDensity", "Density", {
    min: 0,
    max: 0.3,
    step: 0.005,
    value: 0.12,
    shown: "0.120",
    title: "Box volume in the courtyard whose density is modulated by a 3D noise texture (density mask).",
})}
${check("cloudMask", "3D mask", { checked: true, title: "Applies the tiling 64^3 noise texture (createFogVolumeNoiseData). Unchecked: same box, uniform density." })}
${range("cloudTiling", "Tiling", { min: 0.5, max: 4, step: 0.1, value: 1.5, title: "Texture repetitions across the box." })}
${range("cloudWind", "Wind (m/s)", {
    min: 0,
    max: 6,
    step: 0.1,
    value: 1.5,
    title: "Scrolls the mask (animated offset): the cloud drifts with the wind and wraps seamlessly because the noise tiles. 0: static volume, reused from frame to frame.",
})}
${check("cloudFade", "Distance fade", { title: "The cloud fades out between two camera distances." })}
${range("cloudFadeStart", "Fade range (m)", { min: 0, max: 100, step: 1, value: 35, shown: "35-65", title: "Start and end camera distances of the fade (m)." })}`,
                        true
                    ),
                    section(
                        "Blend zone",
                        `
${hint("An ellipsoid tunnel through the cloud (outlined) that combines with the volumes selected before it, according to its blend mode.")}
${select("zoneMode", "Mode", [
    ["multiply", "Multiply (clear)"],
    ["overwrite", "Overwrite"],
    ["max", "Max"],
    ["min", "Min"],
    ["additive", "Additive"],
    ["off", "Off"],
])}
${hint("", "zoneHint")}
<label><span id="zoneAmountLabel">Factor</span> <input id="zoneAmount" type="range" min="0" max="1" step="0.01" value="0" disabled /><output id="zoneAmountValue">0.00</output></label>
${range("zonePosition", "Position", {
    min: -1,
    max: 1,
    step: 0.01,
    value: 0,
    shown: "0.0 m",
    title: "Slides the zone across the cloud. Moving a fog volume restarts the temporal accumulation, so the fog is noisier while dragging.",
})}
${colour("zoneColor", "Color", "#ffb06a", "Zone color (albedo), used by Overwrite, Additive, Max and Min, and as a tint by Multiply.")}
${check("zoneOutline", "Show outline", { checked: true, title: "Unlit rings marking the zone: its end-on cross-section and its horizontal section." })}`,
                        true
                    ),
                    section(
                        "Standard materials",
                        `
${check("standardPillars", "Standard-material pillars", { checked: true })}
${hint(
    "Three createStandardMaterial pillars at about 23, 30 and 40 m: the fog veils them more with distance and they cast fog shadows, exactly like the PBR cloister. Volumetric fog only accepts Standard materials after enableLinearStandardMaterials(scene), which renders them in linear space before fog composition. Toggle Fog to compare."
)}`,
                        true
                    ),
                ],
                gpu: gpuPanel(true, "2048 PCF shadow map", [
                    UNLIT_NOTE,
                    "Animating the sun regenerates the shadow map every frame. Without wind or sun animation, the fog volume converges and is no longer recomputed.",
                    `${TIMESTAMP_NOTE} Rely on the 1 s minimum.`,
                ]),
                footer: ORBIT_FOOTER,
            };
        case "cloister":
            return {
                title: "Babylon Lite - Volumetric Fog: Gothic Cloister",
                sections: [
                    header(id, "Loading the cloister (77 MB)...", PLAYGROUND_CREDIT),
                    section(
                        "Scene",
                        `
<button id="fogToggle" disabled>Fog: On</button>
<button id="shadowToggle" disabled>Fog shadows: On</button>
${check("sunAnimate", "Animate sun", { checked: true, title: "Animates the sun direction like the original Playground." })}`,
                        true
                    ),
                    medium({ density: 0.01, densityMax: 0.08, anisotropy: 0.71, anisotropyNote: " (Playground: 0.05)", color: "#ffd9a8" }),
                    shafts("Gain of the directional light in the fog only.", "Sharpens the separation of partial shadows, without changing the fog density."),
                    ambient(
                        "Dense fog (gust) casts its shadow onto the fog behind it. 64^3 sun-aligned transmittance volume around the camera (80 m), recomputed only when the fog is."
                    ),
                    farField(),
                    gust(
                        "A denser sheet of fog regularly crosses the view from left to right, halfway to the camera target: tests local, dynamic density changes (temporal reprojection included).",
                        16,
                        40
                    ),
                    colorField(17),
                    emission(),
                ],
                gpu: gpuPanel(false, "2048 PCF shadow map", [
                    UNLIT_NOTE,
                    "Animating the sun regenerates the shadow map every frame.",
                    `${TIMESTAMP_NOTE} Rely on the 1 s minimum.`,
                ]),
                footer: ORBIT_FOOTER,
            };
    }
}

/** Builds the panel, GPU timing overlay and footer of `id` after the page's canvas. */
export function renderFogDemoPanel(id: FogDemoSceneId): void {
    const panel = panelFor(id);
    document.title = panel.title;
    const aside = document.createElement("aside");
    aside.innerHTML = panel.sections.join("\n");
    const footer = document.createElement("footer");
    const help = document.createElement("span");
    help.textContent = panel.footer;
    footer.append(help);
    const canvas = document.getElementById("renderCanvas")!;
    canvas.after(aside);
    aside.insertAdjacentHTML("afterend", panel.gpu);
    document.getElementById("gpuTimings")!.after(footer);
}
