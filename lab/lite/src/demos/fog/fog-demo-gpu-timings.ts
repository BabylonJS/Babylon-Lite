import { getRenderTaskGpuTimings, setRenderTaskGpuTimingEnabled, type EngineContext, type RenderTaskGpuTimings } from "babylon-lite";

/** Name prefixes of the optional effect tasks reported on their own rows (each effect may own several tasks). */
export const FOG_DEMO_GI_TASK = "fog-demo-gi";
export const FOG_DEMO_BLOOM_TASK = "fog-demo-bloom";
export const FOG_DEMO_DUST_TASK = "fog-demo-dust";

export interface GpuTimingSummary {
    total: number;
    shadow: number;
    fog: number;
    /** Injection, temporal resolve and integration; zero on frames that reuse the integrated volume. */
    fogVolume: number;
    /** Full-screen application of the integrated volume to the image, every frame. */
    fogComposite: number;
    /** Screen-space global illumination tasks (opaque resolve, albedo, GI). */
    gi: number;
    /** Bloom tasks (final resolve, bloom). */
    bloom: number;
    /** Dust mote task. */
    dust: number;
    scene: number;
}

/** Splits the measured frame without double counting: fog intervals are nested scopes inside their render task;
 *  GI, bloom and dust motes are tasks of their own, and the fog runs in the after-opaque task of a split scene.
 *  The total is the measured elapsed frame time; the rows are derived from the task durations. */
export function summarizeGpuTimings(snapshot: RenderTaskGpuTimings): GpuTimingSummary {
    if (snapshot.status !== "available" || snapshot.droppedTaskCount || snapshot.droppedScopeCount || !snapshot.tasks.length) {
        throw new Error("Incomplete GPU measurement: totals cannot be computed.");
    }
    let tasks = 0;
    let shadow = 0;
    let fogVolume = 0;
    let fogComposite = 0;
    let gi = 0;
    let bloom = 0;
    let dust = 0;
    for (const task of snapshot.tasks) {
        if (!Number.isFinite(task.durationMs) || task.durationMs < 0) {
            throw new Error("Invalid GPU task duration.");
        }
        tasks += task.durationMs;
        if (task.name === "shadow") {
            shadow += task.durationMs;
        } else if (task.name.startsWith(FOG_DEMO_GI_TASK)) {
            gi += task.durationMs;
        } else if (task.name.startsWith(FOG_DEMO_BLOOM_TASK)) {
            bloom += task.durationMs;
        } else if (task.name.startsWith(FOG_DEMO_DUST_TASK)) {
            dust += task.durationMs;
        }
    }
    for (const scope of snapshot.scopes ?? []) {
        if (!Number.isFinite(scope.durationMs) || scope.durationMs < 0) {
            throw new Error("Invalid GPU interval duration.");
        }
        if (scope.name === "volumetric-fog-volume") {
            fogVolume += scope.durationMs;
        } else if (scope.name === "volumetric-fog-composite") {
            fogComposite += scope.durationMs;
        }
    }
    const fog = fogVolume + fogComposite;
    const scene = tasks - shadow - gi - bloom - dust - fog;
    if (scene < -1e-6) {
        throw new Error("Inconsistent GPU intervals: the fog exceeds its parent task.");
    }
    return { total: snapshot.totalDurationMs, shadow, fog, fogVolume, fogComposite, gi, bloom, dust, scene: Math.max(0, scene) };
}

/** Binds the GPU timing panel (`#gpuTimings`): measurement runs while the panel is open and capture is checked.
 *  Returns a disposer. */
export async function installGpuTimings(engine: EngineContext, panel: HTMLDetailsElement): Promise<() => void> {
    const capture = panel.querySelector<HTMLInputElement>("#gpuTimingCapture")!;
    const state = panel.querySelector<HTMLOutputElement>("#gpuTimingState")!;
    const values: Partial<Record<keyof GpuTimingSummary, HTMLElement>> = {
        total: panel.querySelector<HTMLElement>("[data-gpu-total]")!,
        shadow: panel.querySelector<HTMLElement>("[data-gpu-shadow]")!,
        fog: panel.querySelector<HTMLElement>("[data-gpu-fog]")!,
        fogVolume: panel.querySelector<HTMLElement>("[data-gpu-fog-volume]")!,
        fogComposite: panel.querySelector<HTMLElement>("[data-gpu-fog-composite]")!,
        scene: panel.querySelector<HTMLElement>("[data-gpu-scene]")!,
    };
    // Only panels of scenes with post-process tasks have these rows.
    for (const key of ["gi", "bloom", "dust"] as const) {
        const value = panel.querySelector<HTMLElement>(`[data-gpu-${key}]`);
        if (value) {
            values[key] = value;
        }
    }
    const windowValue = panel.querySelector<HTMLElement>("[data-gpu-window]");
    const format = new Intl.NumberFormat("en-US", { minimumFractionDigits: 3, maximumFractionDigits: 3 });
    const shortFormat = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const events = new AbortController();
    // Every measured frame of the last second: other GPU clients time-slice into the timestamp
    // intervals, so a single snapshot can be inflated while the minimum tracks the real cost.
    const recent: { time: number; total: number }[] = [];
    let disposed = false;
    let requested = false;
    let lastFrame = -1;
    let lastSampledFrame = -1;
    let sampler = 0;
    const clear = (): void => {
        for (const value of Object.values(values)) {
            value!.textContent = "-";
        }
        if (windowValue) {
            windowValue.textContent = "-";
        }
        recent.length = 0;
        lastFrame = -1;
        lastSampledFrame = -1;
    };
    const sample = (): void => {
        sampler = requestAnimationFrame(sample);
        if (!requested) {
            return;
        }
        const snapshot = getRenderTaskGpuTimings(engine);
        if (snapshot.status !== "available" || snapshot.frameIndex === lastSampledFrame || snapshot.droppedTaskCount || snapshot.droppedScopeCount) {
            return;
        }
        lastSampledFrame = snapshot.frameIndex;
        const now = performance.now();
        recent.push({ time: now, total: snapshot.totalDurationMs });
        while (recent.length && now - recent[0]!.time > 1000) {
            recent.shift();
        }
    };
    const updateWindow = (): void => {
        if (!windowValue || !recent.length) {
            return;
        }
        const sorted = recent.map((entry) => entry.total).sort((a, b) => a - b);
        windowValue.textContent = `${shortFormat.format(sorted[0]!)} / ${shortFormat.format(sorted[sorted.length >> 1]!)} / ${shortFormat.format(sorted.at(-1)!)}`;
        windowValue.title = `${sorted.length} frames measured over the last second`;
    };
    const failure = (error: unknown): void => {
        clear();
        panel.dataset.timingState = "error";
        state.textContent = error instanceof Error ? error.message : String(error);
    };
    const update = (): void => {
        if (disposed || !requested) {
            return;
        }
        const snapshot = getRenderTaskGpuTimings(engine);
        panel.dataset.timingState = snapshot.status;
        if (snapshot.status === "unsupported") {
            clear();
            requested = false;
            panel.dataset.timingEnabled = "false";
            capture.checked = false;
            capture.disabled = true;
            state.textContent = "GPU timestamps are unavailable on this adapter. No CPU/FPS estimate is shown.";
            return;
        }
        if (snapshot.status === "error") {
            failure(new Error(snapshot.error ?? "Failed to read GPU timestamps."));
            return;
        }
        if (snapshot.status !== "available") {
            clear();
            state.textContent = "Waiting for GPU timestamps...";
            return;
        }
        updateWindow();
        if (snapshot.frameIndex === lastFrame) {
            return;
        }
        try {
            const summary = summarizeGpuTimings(snapshot);
            for (const [key, value] of Object.entries(values) as [keyof GpuTimingSummary, HTMLElement][]) {
                value.textContent = format.format(summary[key]);
            }
            lastFrame = snapshot.frameIndex;
            panel.dataset.timingFrame = String(lastFrame);
            state.textContent = `Last measured GPU frame: ${lastFrame}. Display refreshed 4 times/s.`;
        } catch (error) {
            failure(error);
        }
    };
    const change = async (): Promise<void> => {
        if (capture.disabled) {
            return;
        }
        requested = panel.open && capture.checked;
        panel.dataset.timingEnabled = String(requested);
        if (!requested) {
            state.textContent = "Measurement paused; last values kept.";
            panel.dataset.timingState = "disabled";
        } else {
            clear();
            state.textContent = "Enabling GPU timestamps...";
        }
        try {
            await setRenderTaskGpuTimingEnabled(engine, requested);
            update();
        } catch (error) {
            if (!disposed) {
                failure(error);
                console.error(error);
            }
        }
    };
    panel.addEventListener("toggle", () => void change(), { signal: events.signal });
    capture.addEventListener("change", () => void change(), { signal: events.signal });
    await change();
    sampler = requestAnimationFrame(sample);
    const interval = setInterval(update, 250);
    return () => {
        disposed = true;
        requested = false;
        cancelAnimationFrame(sampler);
        clearInterval(interval);
        events.abort();
        setRenderTaskGpuTimingEnabled(engine, false).catch((error: unknown) => console.error(error));
    };
}
