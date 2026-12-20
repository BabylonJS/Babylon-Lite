/**
 * Data-oriented particle system and simulation loop.
 *
 * Matches Babylon.js emission counting, update, lifetime-clamp, recycle, and creation semantics, including
 * `Math.random` consumption and creation-step order, while operating on a {@link ParticleBuffer} of columns
 * via ordered {@link ParticleStep} lists. The creation and update steps
 * are supplied by the graph build (or, in tests, hand-wired). Feature state lives in feature columns, so a
 * system pays nothing for features it does not use.
 */
import { createParticleBuffer, killParticle, spawnParticle, type ParticleBuffer } from "./particle-buffer.js";
import type { ParticleStep } from "./node/npe-value.js";
import type { Texture2D } from "../texture/texture-2d.js";
import type { Color4, Mat4, Vec2 } from "../math/types.js";
import type { SceneContext } from "../scene/scene-core.js";
import type { FacingBillboardSpriteSystem } from "../sprite/billboard-sprite.js";

/** @internal Matrix retained by an emitter shape whose runtime data includes an inverse transform. */
export interface ParticleEmitterInverse {
    readonly inverse: Mat4;
}

/**
 * Minimal sprite-sheet handle carried on a system whose graph uses the sprite feature (null otherwise).
 * Holds the render cell dimensions, the configured start/end cells (read by the sprite-cell contextual
 * sources), the per-particle cell-index column read by the billboard, and the per-particle update step.
 * The feature's columns and logic live in `sprite-columns.ts` + the sprite blocks; a non-sprite system
 * leaves this null and imports none of that.
 */
export interface ParticleSpriteHandle {
    readonly cellWidth: number;
    readonly cellHeight: number;
    readonly startCellID: number;
    readonly endCellID: number;
    readonly cellIndex: Int32Array;
    readonly update: (i: number) => void;
}

/** Pure-state data-oriented particle system. Behaviour is provided by the standalone functions below. */
export interface ParticleSystem {
    /** Name of the NPE SystemBlock this system was built from, if any. */
    name?: string;
    readonly buffer: ParticleBuffer;
    /** Particles emitted per simulated time unit. */
    emitRate: number;
    /** Simulation advance per frame, before the per-step ratio. */
    updateSpeed: number;
    /** When non-zero, the system stops once `_actualFrame` reaches this value. */
    targetStopDuration: number;
    /** Rendering blend mode (Babylon.js BaseParticleSystem blend constants). */
    blendMode: number;
    /** Particle texture, bound after the build's async loads settle (null until then / for headless builds). */
    texture: Texture2D | null;
    /** Creation slots, run in Babylon.js fixed order on every spawned particle (null slots skipped). */
    createLifeTime: ParticleStep | null;
    createPosition: ParticleStep | null;
    createDirection: ParticleStep | null;
    createEmitPower: ParticleStep | null;
    createSize: ParticleStep | null;
    createAngle: ParticleStep | null;
    createColor: ParticleStep | null;
    createColorDead: ParticleStep | null;
    /** Update steps, run in graph order on every live particle each frame. */
    updateSteps: ParticleStep[];

    /** @internal Scaled step for the current particle (= Babylon.js `_directionScale`; clamped on the dying step). */
    _scaledStep: number;
    /** @internal Emit power of the most recently created particle (set by the creation slots). */
    _emitPower: number;
    /** @internal Update speed scaled by the step ratio for the whole frame (unclamped; used by scaled colour step). */
    _scaledUpdateSpeed: number;
    /** @internal Fractional emission carry-over between steps. */
    _newPartsExcess: number;
    /** @internal Whether the system is started. */
    _started: boolean;
    /** @internal Whether the system has been stopped (drains remaining particles). */
    _stopped: boolean;
    /** @internal Accumulated simulated time, in update-speed units. */
    _actualFrame: number;
    /** @internal Optional system-level emit-rate getter, installed only for a connected emit-rate graph. */
    _emitRateGetter?: () => number;
    /** @internal Optional feature preparation, run before every started simulation call. */
    _prepareFrame?: () => void;
    /** @internal Sprite-sheet feature handle, present only for sprite systems. */
    _spriteSheet?: ParticleSpriteHandle;
    /**
     * @internal Birth reset run on every spawned slot before the creation slots, like Babylon.js `Particle._reset`, so
     * replacing a public creation slot cannot skip it. A spawned slot keeps the previous particle's columns, so the one
     * feature owning state that Babylon.js resets there installs it; systems without such state leave it absent.
     */
    _resetParticle?: ParticleStep;
    /** @internal Optional feature writer installed only when a graph reads ColorDead. */
    _writeColorDead?: (i: number, color: Color4) => void;
    /** @internal Mesh-normal emitters leave Babylon.js's initial direction at its zero default. */
    _suppressInitialDirectionCapture?: boolean;
    /** @internal Local-position source hook installed only for emitter-local graphs that read source 0x18. */
    _seedLocalPosition?: ParticleStep;
    /** @internal Optional scene registrar installed for particle blend modes requiring specialized rendering. */
    _registerBillboard?: (scene: SceneContext, billboard: FacingBillboardSpriteSystem) => void;
    /**
     * @internal Babylon.js `manualEmitCount`. When `>= 0`, the next simulated frame emits this many particles instead
     * of the emit rate, and the count drops to 0; `-1` uses the emit rate.
     */
    _manualEmitCount: number;
    /** @internal Simulated frames run by every start, before the first rendered frame. */
    _preWarmCycles: number;
    /** @internal Update-speed multiplier of each pre-warm frame. */
    _preWarmStepOffset: number;
    /** @internal Milliseconds every start waits before it takes effect. */
    _startDelay: number;
    /** @internal Whether the system leaves the scene once it ends, and stops once its manual emission is spent. */
    _disposeOnStop: boolean;
    /** @internal Babylon.js SystemBlock `doNoStart`: starts are ignored, as for a sub-emitter template. */
    _doNoStart: boolean;
    /** @internal Live registrations propagate to sub-emitters. Manually stepped systems leave this unset. */
    _registerChild?: (scene: SceneContext, child: ParticleSystem) => void;
    /** @internal SystemBlock triggers observe effective starts after pre-warm and stops before draining. */
    _onLifecycle?: (starting: boolean, emitterPrepared: boolean) => void;
    /** @internal Release trigger ownership on disposal, including when a stopped system finishes draining. */
    _onDispose?: () => void;
    /** @internal A delayed start must not outlive the spawning system. */
    _parentSystem?: ParticleSystem;
    /** @internal Babylon.js `billboardMode`, read when a billboard is created: `2` (Y), `8` (stretched), `9` (stretched
     *  local), or `7` (all axes). */
    _billboardMode: number;
    /** @internal Babylon.js `isBillboardBased`, read when a billboard is created; `false` draws each particle across its
     *  direction and ignores the billboard mode. */
    _isBillboardBased: boolean;
    /** @internal Babylon.js `renderingGroupId`, read when a billboard is created: groups draw in ascending order, after
     *  every other transparent renderable, and groups above 0 over everything drawn before them. */
    _renderingGroupId: number;
    /** @internal Creation sequence, increasing with every system created. Babylon.js draws a group's particle systems
     *  in `scene.particleSystems` order, which is the order they were created in; billboards order by it. */
    _creationOrder: number;
    /** @internal The emitter matrix a local non-billboard system's directions are drawn through. */
    _localRenderMatrix?: Mat4;
    /** @internal Babylon.js `translationPivot`, read when a billboard is created: the quads' rotation and scaling origin. */
    _translationPivot: Vec2;
    /** @internal Babylon.js `textureMask`, read when a billboard is created: texture channels kept (1) or whitened (0). */
    _textureMask: Color4;
    /**
     * @internal Set when a dispose-on-stop system ends, or by an owner disposing the system. A scene registration then
     * stops animating the system and removes it.
     */
    _disposed?: boolean;
}

let _systemsCreated = 0;

/** Create a data-oriented particle system with an empty buffer of the given capacity. */
export function createParticleSystem(capacity: number): ParticleSystem {
    return {
        buffer: createParticleBuffer(capacity),
        emitRate: 10,
        updateSpeed: 0.0167,
        targetStopDuration: 0,
        blendMode: 2,
        texture: null,
        createLifeTime: null,
        createPosition: null,
        createDirection: null,
        createEmitPower: null,
        createSize: null,
        createAngle: null,
        createColor: null,
        createColorDead: null,
        updateSteps: [],
        _scaledStep: 0,
        _emitPower: 1,
        _scaledUpdateSpeed: 0,
        _newPartsExcess: 0,
        _started: false,
        _stopped: false,
        _actualFrame: 0,
        _manualEmitCount: -1,
        _preWarmCycles: 0,
        _preWarmStepOffset: 1,
        _startDelay: 0,
        _disposeOnStop: false,
        _doNoStart: false,
        _billboardMode: 7,
        _isBillboardBased: true,
        _renderingGroupId: 0,
        _creationOrder: _systemsCreated++,
        _translationPivot: { x: 0, y: 0 },
        _textureMask: { r: 1, g: 1, b: 1, a: 1 },
    };
}

/**
 * Start emission. Resets the simulated-time accumulator and runs the pre-warm frames. A graph's SystemBlock can
 * suppress every start (`doNoStart`) or defer it (`startDelay`, in milliseconds). A disposed system never starts.
 */
export function startParticleSystem(system: ParticleSystem): void {
    if (system._doNoStart) {
        return;
    }
    if (system._startDelay) {
        setTimeout(() => beginParticleSystem(system), system._startDelay);
    } else {
        beginParticleSystem(system);
    }
}

// Manual systems have no scene tick to release children. Either side can observe disposal first.
function isDisposed(system: ParticleSystem): boolean {
    const parent = system._parentSystem;
    if (parent?._disposed) {
        parent._onDispose?.();
        return true;
    }
    if (system._disposed) {
        system._onDispose?.();
        return true;
    }
    return false;
}

function beginParticleSystem(system: ParticleSystem): void {
    if (isDisposed(system)) {
        return;
    }
    system._started = true;
    system._stopped = false;
    system._actualFrame = 0;
    for (let cycle = 0; cycle < system._preWarmCycles; cycle++) {
        animateParticleSystem(system, system._preWarmStepOffset);
    }
    system._onLifecycle?.(true, system._preWarmCycles > 0);
}

/** Stop emission. Existing particles continue until they expire. */
export function stopParticleSystem(system: ParticleSystem): void {
    stopEmission(system, false);
}

function stopEmission(system: ParticleSystem, emitterPrepared: boolean): void {
    if (!system._stopped) {
        system._onLifecycle?.(false, emitterPrepared);
        system._stopped = true;
    }
}

/** Whether emission is started. Stopped systems may still contain draining particles. */
export function isParticleSystemStarted(system: ParticleSystem): boolean {
    return system._started && !system._stopped;
}

/**
 * Advance the simulation by one step. `scaledRatio` multiplies the system's `updateSpeed`
 * (scene animation ratio for a live frame, or the pre-warm step offset).
 */
export function animateParticleSystem(system: ParticleSystem, scaledRatio: number): void {
    if (isDisposed(system) || !system._started) {
        return;
    }

    system._prepareFrame?.();

    const scaledUpdateSpeed = system.updateSpeed * scaledRatio;
    system._scaledUpdateSpeed = scaledUpdateSpeed;
    let newParticles: number;
    // A manual emission count replaces the emit-rate path, so it never evaluates the emit-rate graph.
    if (system._manualEmitCount > -1) {
        newParticles = system._manualEmitCount;
        system._manualEmitCount = 0;
        system._newPartsExcess = 0;
    } else {
        const emitRate = system._emitRateGetter ? system._emitRateGetter() : system.emitRate;
        const emission = emitRate * scaledUpdateSpeed;
        newParticles = emission >> 0;
        system._newPartsExcess += emission - newParticles;
    }
    if (system._newPartsExcess > 1.0) {
        const extra = system._newPartsExcess >> 0;
        newParticles += extra;
        system._newPartsExcess -= extra;
    }

    if (system._stopped) {
        newParticles = 0;
    } else {
        system._actualFrame += scaledUpdateSpeed;
        if (system.targetStopDuration && system._actualFrame >= system.targetStopDuration) {
            stopEmission(system, true);
        }
    }

    // Like Babylon.js, a stopped system ends once no particle was alive before this frame's update.
    const wasAlive = system.buffer.alive > 0;
    updateExisting(system, scaledUpdateSpeed);
    createNew(system, newParticles);

    if (system._stopped && !wasAlive) {
        system._started = false;
        if (system._disposeOnStop) {
            system._disposed = true;
            system._onDispose?.();
        }
    }
    if (system._manualEmitCount === 0 && system._disposeOnStop) {
        stopEmission(system, true);
    }
}

function updateExisting(system: ParticleSystem, scaledUpdateSpeed: number): void {
    const buffer = system.buffer;
    const age = buffer.age;
    const lifeTime = buffer.lifeTime;
    const steps = system.updateSteps;

    for (let i = 0; i < buffer.alive; i++) {
        let stepSpeed = scaledUpdateSpeed;
        const previousAge = age[i]!;
        age[i] = previousAge + stepSpeed;

        // Clamp the final partial step so a particle dies exactly at its lifetime (matches Babylon.js).
        if (age[i]! > lifeTime[i]!) {
            const diff = age[i]! - previousAge;
            const oldDiff = lifeTime[i]! - previousAge;
            stepSpeed = (oldDiff * stepSpeed) / diff;
            age[i] = lifeTime[i]!;
        }

        system._scaledStep = stepSpeed;
        for (let s = 0; s < steps.length; s++) {
            steps[s]!(i);
        }

        if (age[i]! >= lifeTime[i]!) {
            killParticle(buffer, i);
            i--;
        }
    }
}

function createNew(system: ParticleSystem, count: number): void {
    const buffer = system.buffer;

    for (let n = 0; n < count; n++) {
        const i = spawnParticle(buffer);
        if (i < 0) {
            break;
        }
        system._resetParticle?.(i);
        // Fixed Babylon.js creation-slot order (not graph order) — this is what keeps the per-particle
        // `Math.random()` sequence aligned with Babylon.js.
        if (system.createLifeTime) {
            system.createLifeTime(i);
        }
        if (system.createPosition) {
            system.createPosition(i);
        }
        if (system.createDirection) {
            system.createDirection(i);
        }
        if (system.createEmitPower) {
            system.createEmitPower(i);
        }
        if (system.createSize) {
            system.createSize(i);
        }
        if (system.createAngle) {
            system.createAngle(i);
        }
        if (system.createColor) {
            system.createColor(i);
        }
        if (system.createColorDead) {
            system.createColorDead(i);
        }
    }
}
