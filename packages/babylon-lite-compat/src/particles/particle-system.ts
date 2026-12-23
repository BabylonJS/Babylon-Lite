/**
 * Babylon.js-compatible `ParticleSystem` over Babylon Lite's data-oriented
 * node-particle runtime.
 *
 * Babylon.js exposes `ParticleSystem` both as an **imperative constructor**
 * (`new ParticleSystem(name, capacity, scene)` — emitters, over-lifetime
 * gradients, `minEmitBox`) and as the **per-system handle** returned from a built
 * Node Particle Editor graph (`NodeParticleSystemSet.buildAsync(scene).systems[i]`).
 *
 * Babylon Lite backs only the second shape: `buildNodeParticleSet` compiles a
 * serialized graph into `NodeParticleSet.systems` (Lite `ParticleSystem` state
 * objects), which the standalone functions `startParticleSystem` /
 * `animateParticleSystem` / `stopParticleSystem` drive, and
 * `createParticleBillboard` / `syncParticleBillboard` /
 * `addBillboardSystemToScene` render as camera-facing billboards. So the compat
 * wrapper's **runtime subset** (`start` / `animate` / `stop` / `updateSpeed` /
 * `particleTexture` / `preWarmStepOffset`) forwards to those Lite functions,
 * while the imperative constructor throws — there is no Lite graph to author.
 *
 * The instances handed back from {@link ParticleSystemSet.systems} are built via
 * the `@internal` {@link ParticleSystem._fromLite} factory, which bypasses the
 * throwing constructor (mirroring `AnimationGroup._fromLite`).
 */

import {
    startParticleSystem,
    animateParticleSystem,
    stopParticleSystem,
    createParticleBillboard,
    syncParticleBillboard,
    addBillboardSystemToScene,
    removeBillboardSystemFromScene,
} from "babylon-lite";
import type { FacingBillboardSpriteSystem, ParticleSystem as LiteParticleSystem, Texture2D } from "babylon-lite";

import type { Scene } from "../scene/scene.js";
import type { Texture } from "../textures/textures.js";
import { unsupported } from "../error.js";

/**
 * Babylon.js `ParticleSystem` — the built output of one NPE graph system. Backed
 * by a Lite `ParticleSystem`; the deterministic prewarm-and-freeze pattern used by
 * ported parity scenes (seed RNG → `start()` → N × `animate()` → `updateSpeed = 0`)
 * maps directly onto Lite's `startParticleSystem` / `animateParticleSystem`, with a
 * camera-facing billboard built and synced when engine startup registers the scene.
 */
export class ParticleSystem {
    public name = "";

    /** @internal The backing Lite particle system (null on a bare, unbuilt instance). */
    public _lite: LiteParticleSystem | null = null;
    /** @internal The compat scene this system was built against. */
    public _scene: Scene | null = null;

    private _texture: Texture | null = null;
    private _graphTexture: Texture2D | null = null;
    private _startupBillboardRequested = false;
    private _billboardOwnedBySet = false;
    private _billboard: FacingBillboardSpriteSystem | null = null;

    /**
     * Babylon.js `new ParticleSystem(name, capacity, scene)`. The imperative
     * construction API (emitters, over-lifetime gradients, `minEmitBox`, a
     * GPU-compute path) is not backed: Babylon Lite builds particle systems only
     * from a serialized Node Particle Editor graph. Load a graph via
     * `NodeParticleSystemSet.Parse` / `ParseFromSnippetAsync` → `buildAsync` and read
     * its {@link ParticleSystemSet.systems} instead.
     */
    public constructor() {
        unsupported(
            "ParticleSystem",
            "Babylon Lite builds particle systems only from a serialized Node Particle Editor graph, not the imperative classic `ParticleSystem` construction API (emitters, over-lifetime gradients, `minEmitBox`). Use `NodeParticleSystemSet.Parse`/`ParseFromSnippetAsync` → `buildAsync` and drive `set.systems[i]`."
        );
    }

    /**
     * @internal Build a `ParticleSystem` backed by a Lite `ParticleSystem` produced
     * by an NPE graph build. Bypasses the throwing public constructor.
     */
    public static _fromLite(lite: LiteParticleSystem, scene: Scene): ParticleSystem {
        const system = Object.create(ParticleSystem.prototype) as ParticleSystem;
        system.name = lite.name ?? "";
        system._lite = lite;
        system._scene = scene;
        system._texture = null;
        system._graphTexture = lite.texture;
        system._startupBillboardRequested = false;
        system._billboardOwnedBySet = false;
        system._billboard = null;
        return system;
    }

    public getClassName(): string {
        return "ParticleSystem";
    }

    /**
     * Babylon.js `ParticleSystem.preWarmStepOffset` — the step ratio applied during
     * prewarm cycles: `start()`'s pre-warm and every `animate(true)` call advance by
     * `updateSpeed * preWarmStepOffset`. Proxies the Lite system, which a graph's
     * SystemBlock seeds.
     */
    public get preWarmStepOffset(): number {
        return this._lite?._preWarmStepOffset ?? 1;
    }
    public set preWarmStepOffset(value: number) {
        if (this._lite) {
            this._lite._preWarmStepOffset = value;
        }
    }

    /** Babylon.js `ParticleSystem.updateSpeed` — simulation advance per frame. Proxies the Lite system. */
    public get updateSpeed(): number {
        return this._lite?.updateSpeed ?? 0;
    }
    public set updateSpeed(value: number) {
        if (this._lite) {
            this._lite.updateSpeed = value;
        }
    }

    /**
     * Babylon.js `ParticleSystem.particleTexture` — the sprite texture. A billboard builds
     * from the latest assigned texture that has loaded (a compat `Texture` loads
     * asynchronously), and keeps it: while a replacement is still loading, the system keeps
     * the texture it had. `null` restores the graph's texture. Nothing subscribes to the
     * load, so a texture that never loads holds no reference to the system.
     */
    public get particleTexture(): Texture | null {
        return this._texture;
    }
    public set particleTexture(value: Texture | null) {
        // Keep the outgoing texture if it loaded since its assignment, so a still-loading replacement draws with it.
        this._bindTexture();
        this._texture = value;
        this._bindTexture();
    }

    /**
     * @internal Bind {@link particleTexture} onto the backing Lite system if it has loaded; `null` binds the graph's
     * texture, and a texture still loading keeps the current binding. Runs on assignment and before every billboard
     * build, so a build uses the loaded handle even before the texture's load callbacks have run.
     */
    public _bindTexture(): void {
        const lite = this._lite;
        const texture = this._texture;
        if (lite && (!texture || texture._lite)) {
            lite.texture = (texture?._lite as Texture2D | undefined) ?? this._graphTexture;
        }
    }

    /**
     * Babylon.js `ParticleSystem.start()` — begin emission. Forwards to Lite
     * `startParticleSystem` (which clears the stopped flag and resets the frame
     * counter, so `start()` → `stop()` → `start()` resumes emission). Until engine
     * startup registers the scene, it also requests the one-time camera-facing billboard
     * snapshot taken at that registration. A `start()` after the scene registers restarts
     * the simulation but draws no billboard.
     */
    public start(): void {
        if (!this._lite) {
            return;
        }
        startParticleSystem(this._lite);
        this._requestStartupBillboard();
    }

    /**
     * Babylon.js `ParticleSystem.animate(preWarmOnly?)` — advance the simulation by
     * one deterministic step. Forwards to Lite `animateParticleSystem` with Babylon.js's
     * step ratio: {@link preWarmStepOffset} while prewarming, otherwise the ratio `1`
     * used by the parity ports' seeded step loop.
     */
    public animate(preWarmOnly = false): void {
        if (this._lite) {
            animateParticleSystem(this._lite, preWarmOnly ? this.preWarmStepOffset : 1);
        }
    }

    /** Babylon.js `ParticleSystem.stop()` — stop emission; live particles drain. Forwards to Lite `stopParticleSystem`. */
    public stop(): void {
        if (this._lite) {
            stopParticleSystem(this._lite);
        }
    }

    /**
     * Babylon.js `ParticleSystem.isStarted()` — whether the system has started and not yet ended. Like Babylon.js, it
     * stays `true` after `stop()` while live particles drain, and is `false` during a start delay or under the graph's
     * `doNoStart`.
     */
    public isStarted(): boolean {
        return this._lite?._started === true;
    }

    /**
     * Babylon.js `ParticleSystem.dispose()` — stop the system and remove it from the scene. Disposal is terminal:
     * `isStarted()` becomes `false`, a delayed start still pending never runs, a registered system is never animated or
     * drawn again, and a billboard this handle drew (or has yet to draw) leaves the scene.
     */
    public dispose(): void {
        if (this._lite) {
            // Babylon.js disposal does not notify stop observers.
            this._lite._disposed = true;
            this.stop();
            this._lite._started = false;
            this._scene?._unregisterParticleSystem(this._lite);
        }
        this._removeBillboard();
    }

    /** @internal Remove the startup billboard this handle drew, if any. */
    public _removeBillboard(): void {
        // Drop the handle before removal notifies scene listeners, so a throwing listener cannot leave it behind.
        const billboard = this._billboard;
        this._billboard = null;
        if (billboard && this._scene) {
            removeBillboardSystemFromScene(this._scene._lite, billboard);
        }
    }

    /**
     * @internal Hand billboard rendering to the owning {@link ParticleSystemSet}: Lite's
     * `registerNodeParticleSet` builds and per-frame syncs a billboard for every system
     * in the set, so this wrapper's one-shot build must be skipped to avoid rendering
     * the same particles twice.
     */
    public _releaseBillboardToSet(): void {
        this._billboardOwnedBySet = true;
    }

    /**
     * Request the one-time billboard snapshot, built when engine startup registers the
     * scene. Every condition is decided then, from the scene's final startup state, so
     * whether `start()`, `set.start()`, `dispose()`, or a texture change came first before
     * registration does not change whether it draws; the request is queued with set
     * starts, so the scene attaches them in start order, after every `SpriteManager`
     * billboard attached before registration (Babylon.js draws sprites before particles).
     * By then the system is prewarmed/frozen. Mirrors the native Lite port's build →
     * sync → add sequence. Like Babylon.js, nothing is drawn for a system that is not
     * started at that point (for example one that ended or was disposed), that has no
     * loaded texture, or whose set has started (the set draws it). Lite attaches a scene billboard
     * only while the scene registers, which compat does once at startup, so a `start()`
     * after that requests nothing: its billboard would be listed and pickable but never drawn.
     */
    private _requestStartupBillboard(): void {
        const scene = this._scene;
        const lite = this._lite;
        if (this._startupBillboardRequested || !scene || !lite) {
            return;
        }
        this._startupBillboardRequested = true;
        scene._beforeLiteRegistration(() => {
            if (this._billboardOwnedBySet || !lite._started) {
                return;
            }
            this._bindTexture();
            if (!lite.texture) {
                return;
            }
            const billboard = createParticleBillboard(lite);
            syncParticleBillboard(lite, billboard);
            // Adding notifies scene listeners synchronously; one that disposes this system must find the handle.
            this._billboard = billboard;
            addBillboardSystemToScene(scene._lite, billboard);
        });
    }
}
