import type { SceneContext } from "./scene-core.js";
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
    // moved to now owns. Liveness is checked again right before the append, with no `await` between them, so a
    // removal can never race a draw-list append. Returns whether the attachment was appended.
    const commit = (attachment: SceneRenderableAttachment): boolean => {
        const release = (): void => attachment._detach?.()();
        if (!live()) {
            release();
            return false;
        }
        entry._attachment = attachment;
        scene._renderables.push(attachment._renderable);
        scene._disposables.push((entry._dispose = release));
        return true;
    };
    if (scene._built) {
        // Attaching to a built scene is loaded on demand, so scenes that only add members before `registerScene`
        // don't carry it. A failed load or attachment leaves the member listed but undrawn and, while it is still
        // live, is thrown once from the next frame: the callback removes itself as it throws, and the throw ends that
        // frame's callback loop, so the removal cannot make the loop skip another callback. The entry owns the
        // callback, so the member's removal drops it undelivered. Chained at once, after the previous attachment,
        // so `whenSceneBuildsComplete` waits for the module load too; the chain never rejects, and resolving to
        // `undefined` lets each settled link be collected instead of nesting every earlier result.
        const attaching = import("./scene-renderable-staging.js")
            .then((staging) => staging.V(scene, live, attach, commit))
            .catch((error: unknown) => {
                if (live()) {
                    const callbacks = scene._beforeRender;
                    const raise = (): void => {
                        callbacks.splice(callbacks.indexOf(raise), 1);
                        entry._raise = undefined;
                        throw error;
                    };
                    callbacks.push((entry._raise = raise));
                }
            });
        scene._renderableAttach = Promise.all([scene._renderableAttach, attaching]).then(() => undefined);
    } else {
        scene._deferredBuilders.push(async () => {
            if (live()) {
                commit(await attach(scene.surface.engine));
            }
        });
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
