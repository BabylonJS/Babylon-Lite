import type { SceneContext } from "./scene-core.js";
import { _byRenderOrder } from "./scene-core.js";
import type { EngineContext } from "../engine/engine.js";
import type { Renderable } from "../render/renderable.js";
import { retireGpuResources } from "../engine/gpu-resource-retirement.js";

/** A committed membership change in one of a scene's custom-renderable collections. */
export interface SceneRenderableChangeEvent<T> {
    readonly type: "added" | "removed";
    readonly entity: T;
}

/** Receives committed membership changes of one custom-renderable collection. */
export type SceneRenderableChangeListener<T> = (event: SceneRenderableChangeEvent<T>) => void;

/** @internal The render work one member contributes once its scene builds. */
export interface SceneRenderableAttachment {
    /** @internal */
    _renderable: Renderable;
    /** @internal Detaches the attachment's GPU state synchronously (so nothing built later can reuse it) and returns its
     *  release. Removal runs the release after in-flight frames; scene disposal runs it immediately. */
    _detach?: () => () => void;
}

/** @internal One member's scene-side state. */
export interface SceneRenderableEntry {
    /** @internal Built render work; absent until the scene builds this member. */
    _attachment?: SceneRenderableAttachment;
    /** @internal Feature registration torn down synchronously when the member leaves (e.g. its pick source). */
    _unregister?: () => void;
    /** @internal Scene-disposal release of the built attachment; removal drops it after retiring the attachment. */
    _dispose?: () => void;
    /** @internal Next-frame delivery of this member's failed attachment, cleared once delivered; removal drops it undelivered. */
    _raise?: () => void;
}

/** @internal One family's members in add order, plus its subscribers. Allocated by the family's first add or
 *  subscription. Scene disposal releases built members through the scene's deferred-build disposal and publishes
 *  nothing; a disposed scene reports no members and rejects removal. */
export interface SceneRenderableCollection {
    /** @internal */
    readonly _members: Map<object, SceneRenderableEntry>;
    /** @internal */
    _listeners?: Set<SceneRenderableChangeListener<object>>;
    /** @internal Installed by the first subscription, so scenes that never observe a family carry no dispatch code. */
    _publish?: (event: SceneRenderableChangeEvent<object>) => void;
}

function getCollection(scene: SceneContext, family: string): SceneRenderableCollection {
    const collections = (scene._renderableCollections ??= new Map());
    let collection = collections.get(family);
    if (!collection) {
        collections.set(family, (collection = { _members: new Map() }));
    }
    return collection;
}

/** Remove `item` from `list` if present; returns whether it was. */
function spliceOut<T>(list: T[], item: T | undefined): boolean {
    const index = item ? list.indexOf(item) : -1;
    return index >= 0 && !!list.splice(index, 1);
}

/** @internal Add `entity` to its family's collection and build its render attachment: with the scene's other
 *  deferred render work before the scene first builds, or at once after that, so a member added to a running scene
 *  draws as soon as its attachment resolves. `register` installs feature registrations (e.g. a pick source) before
 *  the addition is published; its result runs when the member leaves. Does nothing when `entity` is already a
 *  member. An attachment whose member was removed (or removed and re-added), or whose scene was disposed, before it
 *  finished building is released, not drawn. After the first build an attachment is bound once to each render task
 *  then drawing the scene's draw list before it is drawn. If it fails to build or to bind, its member stays listed
 *  but undrawn and the error is thrown once from the next frame, unless the member leaves first. */
export function _addSceneRenderable(
    scene: SceneContext,
    family: string,
    entity: object,
    attach: (engine: EngineContext) => SceneRenderableAttachment | Promise<SceneRenderableAttachment>,
    register?: () => () => void
): void {
    const collection = getCollection(scene, family);
    const members = collection._members;
    if (members.has(entity)) {
        return;
    }
    const entry: SceneRenderableEntry = { _unregister: register?.() };
    members.set(entity, entry);
    const live = (): boolean => !scene._z && members.get(entity) === entry;
    // A member removed before it attaches never attaches, so its detach cannot release GPU state that a scene it
    // moved to now owns. After the attach resolves, the renderable is bound only while its member is live, then
    // appended with no `await` between them. A bind runs the renderable's code synchronously and may itself remove
    // the member or dispose the scene, so liveness is checked again after binding, right before the append.
    const build = async (): Promise<void> => {
        // A render task rebinds the whole draw list when it changes, so a renderable it cannot bind (e.g. a billboard
        // on a colour-only pass) would throw from every frame; an attachment made after the first build is bound to
        // those tasks first instead. Loaded on demand, and before the attach, so no await follows it.
        const staging = scene._built && (await import("./scene-renderable-staging.js"));
        if (!live()) {
            return;
        }
        const attachment = await attach(scene.surface.engine);
        const release = (): void => attachment._detach?.()();
        if (live() && staging) {
            try {
                staging.V(scene, attachment._renderable);
            } catch (error) {
                release();
                throw error;
            }
        }
        if (!live()) {
            release();
            return;
        }
        entry._attachment = attachment;
        scene._renderables.push(attachment._renderable);
        if (scene._built) {
            // Registration sorted the draw list once; keep it sorted, and make the render tasks rebind it.
            scene._renderables.sort(_byRenderOrder);
            scene._renderableVersion++;
        }
        scene._disposables.push((entry._dispose = release));
    };
    if (scene._built) {
        const attaching = build().catch((error: unknown) => {
            if (live()) {
                // Thrown once, from the next frame: the callback removes itself as it throws, and the throw ends that
                // frame's callback loop, so the removal cannot make the loop skip another callback. The member stays
                // listed, so its entry drops the delivered callback (and with it the error).
                const callbacks = scene._beforeRender;
                const raise = (): void => {
                    callbacks.splice(callbacks.indexOf(raise), 1);
                    entry._raise = undefined;
                    throw error;
                };
                callbacks.push((entry._raise = raise));
            }
        });
        // Chained so `whenSceneBuildsComplete` waits for every attachment started so far. Resolving to `undefined`
        // lets each settled link be collected instead of nesting every earlier result.
        scene._renderableAttach = Promise.all([scene._renderableAttach, attaching]).then(() => undefined);
    } else {
        scene._deferredBuilders.push(build);
    }
    collection._publish?.({ type: "added", entity });
}

/** @internal Remove `entity` from its family's collection. Its built renderable stops drawing immediately and its
 *  GPU state is released after in-flight frames. Returns whether `entity` was a member. */
export function _removeSceneRenderable(scene: SceneContext, family: string, entity: object): boolean {
    // A disposed scene already released its members.
    const collection = scene._z ? undefined : scene._renderableCollections?.get(family);
    const entry = collection?._members.get(entity);
    if (!entry) {
        return false;
    }
    collection!._members.delete(entity);
    if (spliceOut(scene._renderables, entry._attachment?._renderable)) {
        scene._renderableVersion++;
    }
    spliceOut(scene._disposables, entry._dispose);
    spliceOut(scene._beforeRender, entry._raise);
    entry._unregister?.();
    const release = entry._attachment?._detach?.();
    if (release) {
        retireGpuResources(scene.surface.engine, release);
    }
    collection!._publish?.({ type: "removed", entity });
    return true;
}

/** @internal Snapshot of a family's members, in add order. */
export function _getSceneRenderables<T extends object>(scene: SceneContext, family: string): readonly T[] {
    const members = scene._z ? undefined : scene._renderableCollections?.get(family)?._members;
    return (members ? [...members.keys()] : []) as T[];
}

/** @internal Subscribe to a family's committed membership changes.
 *
 *  A change made by a listener is published after the current change reaches every listener. Listener failures do
 *  not prevent later listeners from running; they are rethrown to the mutating caller once dispatch completes.
 *  Scene disposal publishes no removals. The returned callback removes only this
 *  registration and is idempotent. */
export function _observeSceneRenderables<T extends object>(scene: SceneContext, family: string, listener: SceneRenderableChangeListener<T>): () => void {
    if (scene._z) {
        throw new Error("Cannot observe a disposed scene.");
    }
    const collection = getCollection(scene, family);
    const listeners = (collection._listeners ??= new Set());
    if (!collection._publish) {
        const pending: SceneRenderableChangeEvent<object>[] = [];
        collection._publish = (event) => {
            if (pending.push(event) > 1) {
                return;
            }
            const failures: unknown[] = [];
            for (let i = 0; i < pending.length; i++) {
                for (const subscribed of [...listeners]) {
                    if (listeners.has(subscribed)) {
                        try {
                            subscribed(pending[i]!);
                        } catch (error) {
                            failures.push(error);
                        }
                    }
                }
            }
            pending.length = 0;
            if (failures.length) {
                throw failures.length > 1 ? new AggregateError(failures) : failures[0];
            }
        };
    }
    const subscribed: SceneRenderableChangeListener<object> = (event) => listener(event as SceneRenderableChangeEvent<T>);
    listeners.add(subscribed);
    return () => {
        listeners.delete(subscribed);
    };
}
