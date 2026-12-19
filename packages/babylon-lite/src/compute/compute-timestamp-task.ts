import type { EngineContext } from "../engine/engine.js";
import { addFramePostSubmitHook } from "../engine/frame-post-submit.js";
import { BU } from "../engine/gpu-flags.js";
import { gpuTimestampDelta } from "../engine/gpu-timestamp-readback.js";
import { setComputePassExecuteEnabled } from "../frame-graph/compute-pass.js";
import type { ComputeTask } from "./compute-task.js";
import { createComputeTask } from "./compute-task.js";

/** WebGPU's maximum timestamp query-set size. */
const MAX_CAPACITY = 4096;
/** Copies being mapped at once, as `gpu-task-timer.ts` bounds its readbacks; later sets are not read back. */
const MAX_IN_FLIGHT_READBACKS = 3;

/** One GPU timestamp written by a timestamp task. */
export interface ComputeTimestamp {
    /** Name of the timestamp task that wrote it. */
    readonly name: string;
    /** GPU milliseconds since the first timestamp of the same resolved set. */
    readonly ms: number;
}

/** Timestamps written into one command encoder and resolved there, in execution order. */
export interface ComputeTimestamps {
    readonly marks: readonly ComputeTimestamp[];
    /** Timestamps beyond the query's capacity, which were not written. */
    readonly dropped: number;
    /**
     * The set was not read back because earlier readbacks were still being mapped (at most three at once), so
     * `marks` is empty. Distinct from `dropped`, which counts timestamps beyond the capacity of a set that was read.
     */
    readonly saturated: boolean;
}

/** Timestamps resolved into an encoder that has not been submitted yet. */
interface PendingTimestamps {
    readonly encoder: GPUCommandEncoder;
    readonly staging: GPUBuffer | null;
    readonly names: readonly string[];
    readonly dropped: number;
    readonly saturated: boolean;
    /** A newer set replaced this one before it was read: its bytes are not decoded. */
    superseded: boolean;
}

declare const computeTimestampQueryBrand: unique symbol;

/** GPU timestamp storage shared by timestamp tasks. */
export interface ComputeTimestampQuery {
    readonly [computeTimestampQueryBrand]: true;
    /** Maximum timestamps per resolved set. */
    readonly capacity: number;
    /** @internal */
    readonly _engine: EngineContext;
    /** @internal */
    readonly _device: GPUDevice;
    /** @internal */
    readonly _querySet: GPUQuerySet;
    /** @internal */
    readonly _resolve: GPUBuffer;
    /** @internal Lazily created empty-pass descriptors, one per slot. */
    readonly _descriptors: GPUComputePassDescriptor[];
    /** @internal Mappable copies free for reuse. */
    readonly _pool: GPUBuffer[];
    /** @internal Copies being mapped, destroyed with the query. */
    readonly _inFlight: Set<GPUBuffer>;
    /** @internal Encoder the unresolved timestamps were written into. */
    _encoder: GPUCommandEncoder | null;
    /** @internal */
    _names: string[];
    /** @internal */
    _dropped: number;
    /** @internal */
    _pending: PendingTimestamps | null;
    /** @internal */
    _latest: Promise<ComputeTimestamps> | null;
    /** @internal The set `_latest` reads. */
    _latestPending: PendingTimestamps | null;
    /** @internal */
    _removeHook: () => void;
    /** @internal */
    _destroyed: boolean;
}

function recycle(query: ComputeTimestampQuery): void {
    if (query._pending?.staging) {
        query._pool.push(query._pending.staging);
    }
    query._pending = null;
}

/** Write the next timestamp as an empty compute pass, and with `resolve` copy the set out in the same encoder. */
function writeTimestamp(query: ComputeTimestampQuery, name: string, resolve: boolean): void {
    if (query._destroyed || query._device !== query._engine._device) {
        return;
    }
    const encoder = query._engine._currentEncoder;
    if (query._encoder !== encoder) {
        // Unresolved timestamps of another encoder are abandoned.
        query._encoder = encoder;
        query._names = [];
        query._dropped = 0;
    }
    const index = query._names.length;
    if (index < query.capacity) {
        query._names.push(name);
        encoder.beginComputePass((query._descriptors[index] ??= { timestampWrites: { querySet: query._querySet, beginningOfPassWriteIndex: index } })).end();
    } else {
        query._dropped++;
    }
    if (!resolve) {
        return;
    }
    // A set still pending here was resolved into an encoder that was abandoned before submission.
    recycle(query);
    const count = query._names.length;
    let staging: GPUBuffer | null = null;
    // Without a free mapping slot the set is neither resolved nor copied: compute never waits for a readback.
    const saturated = count > 0 && query._inFlight.size >= MAX_IN_FLIGHT_READBACKS;
    if (count && !saturated) {
        staging = query._pool.pop() ?? query._device.createBuffer({ label: "compute-timestamps-read", size: query.capacity * 8, usage: BU.MAP_READ | BU.COPY_DST });
        encoder.resolveQuerySet(query._querySet, 0, count, query._resolve, 0);
        encoder.copyBufferToBuffer(query._resolve, 0, staging, 0, count * 8);
    }
    query._pending = { encoder, staging, names: query._names, dropped: query._dropped, saturated, superseded: false };
    query._encoder = null;
    query._names = [];
    query._dropped = 0;
}

async function mapTimestamps(query: ComputeTimestampQuery, pending: PendingTimestamps): Promise<ComputeTimestamps> {
    const { staging, names, dropped, saturated } = pending;
    if (!staging) {
        return { marks: [], dropped, saturated };
    }
    query._inFlight.add(staging);
    let read = false;
    try {
        await staging.mapAsync(GPUMapMode.READ, 0, names.length * 8);
        let marks: ComputeTimestamp[] = [];
        if (!pending.superseded) {
            const ticks = new DataView(staging.getMappedRange(0, names.length * 8));
            marks = names.map((name, index) => ({ name, ms: Math.max(0, gpuTimestampDelta(ticks, 0, index)) / 1e6 }));
        }
        read = true;
        return { marks, dropped, saturated };
    } finally {
        query._inFlight.delete(staging);
        staging.unmap();
        // A copy that failed to map may be invalid (e.g. an out-of-memory allocation): never reuse it.
        if (query._destroyed || !read) {
            staging.destroy();
        } else {
            query._pool.push(staging);
        }
    }
}

/**
 * Create storage for GPU timestamps written by timestamp tasks, or null when the engine's device lacks the WebGPU
 * `timestamp-query` feature.
 * @param capacity - Maximum timestamps per resolved set (1–4096); later ones are counted as dropped.
 */
export function createComputeTimestampQuery(engine: EngineContext, capacity = 64): ComputeTimestampQuery | null {
    if (!Number.isInteger(capacity) || capacity < 1 || capacity > MAX_CAPACITY) {
        throw new RangeError(`createComputeTimestampQuery capacity must be an integer from 1 to ${MAX_CAPACITY}.`);
    }
    const device = engine._device;
    if (!device.features.has("timestamp-query")) {
        return null;
    }
    const query = {
        capacity,
        _engine: engine,
        _device: device,
        _querySet: device.createQuerySet({ label: "compute-timestamps", type: "timestamp", count: capacity }),
        _resolve: device.createBuffer({ label: "compute-timestamps-resolve", size: capacity * 8, usage: BU.QUERY_RESOLVE | BU.COPY_SRC }),
        _descriptors: [],
        _pool: [],
        _inFlight: new Set(),
        _encoder: null,
        _names: [],
        _dropped: 0,
        _pending: null,
        _latest: null,
        _latestPending: null,
        _removeHook: () => {},
        _destroyed: false,
    } as unknown as ComputeTimestampQuery;
    query._removeHook = addFramePostSubmitHook(engine, "persistent", (encoder) => {
        const pending = query._pending;
        if (pending?.encoder !== encoder) {
            return;
        }
        query._pending = null;
        // An unread older set is replaced: skip decoding its bytes.
        if (query._latestPending) {
            query._latestPending.superseded = true;
        }
        const latest = mapTimestamps(query, pending);
        latest.catch(() => undefined);
        query._latest = latest;
        query._latestPending = pending;
    });
    return query;
}

/**
 * Create a task that writes one GPU timestamp into `query` at its position in the task order, as an empty compute pass,
 * in a frame graph or a direct compute submission. Place timestamp tasks around the tasks to measure. With `resolve`,
 * the task also resolves every timestamp written into the same command encoder since the previous resolve and copies
 * them out in that encoder; `readComputeTimestamps` returns them once the encoder has been submitted. The task has no
 * dispatches of its own; dispatches added to it never run.
 */
export function createComputeTimestampTask(query: ComputeTimestampQuery, name = "timestamp", resolve = false): ComputeTask {
    if (query._destroyed) {
        throw new Error("createComputeTimestampTask requires a live ComputeTimestampQuery.");
    }
    const task = createComputeTask(query._engine, name);
    const record = task.record;
    task.record = () => {
        record();
        // Replaces the default preflight, so it reports the recording to one-shot scheduling itself.
        setComputePassExecuteEnabled(task._pass!, () => {
            writeTimestamp(query, task.name, resolve);
            task._oneShotRecorded?.(task.engine._currentEncoder);
            return false;
        });
    };
    return task;
}

/**
 * The most recent resolved set whose encoder has been submitted, then forget it. Resolves null when no set was submitted
 * since the previous read; rejects if the GPU readback fails (for example on device loss). A set resolved while three
 * earlier sets were still being mapped is not read back and resolves with `saturated` and no marks.
 */
export function readComputeTimestamps(query: ComputeTimestampQuery): Promise<ComputeTimestamps | null> {
    const latest = query._latest;
    query._latest = null;
    query._latestPending = null;
    return latest ?? Promise.resolve(null);
}

/** Release the query's GPU resources; its timestamp tasks then write nothing. Repeated disposal is a no-op. */
export function disposeComputeTimestampQuery(query: ComputeTimestampQuery): void {
    if (query._destroyed) {
        return;
    }
    query._destroyed = true;
    query._removeHook();
    query._pending?.staging?.destroy();
    query._pending = null;
    for (const buffer of query._pool) {
        buffer.destroy();
    }
    query._pool.length = 0;
    for (const buffer of query._inFlight) {
        buffer.destroy();
    }
    query._inFlight.clear();
    query._querySet.destroy();
    query._resolve.destroy();
}
