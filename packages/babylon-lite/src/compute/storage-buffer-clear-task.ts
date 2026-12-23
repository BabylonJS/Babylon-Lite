import type { EngineContext } from "../engine/engine.js";
import { setComputePassExecuteEnabled } from "../frame-graph/compute-pass.js";
import type { StorageBuffer } from "../resource/storage-buffer.js";
import { _getStorageBufferHandle } from "../resource/storage-buffer.js";
import type { ComputeTask } from "./compute-task.js";
import { createComputeTask } from "./compute-task.js";

/** A writable storage-buffer range zeroed by a storage-buffer clear task. */
export interface StorageBufferClear {
    readonly buffer: StorageBuffer;
    /** Defaults to 0. Must be a multiple of 4. */
    readonly byteOffset?: number;
    /** Defaults to the rest of the buffer. Must be a multiple of 4. */
    readonly byteLength?: number;
}

interface ClearRanges {
    buffers: StorageBuffer[];
    /** Offset and length pairs, parallel to `buffers`. */
    ranges: number[];
}

let _clearTasks: WeakMap<ComputeTask, ClearRanges> | null = null;

/**
 * Create a task that zeroes storage-buffer ranges at its position in the task order. In a frame graph or a direct
 * compute submission (`submitComputeTasks`, `submitComputeTasksWithReadback`) its `clearBuffer` commands are recorded
 * into the current command encoder after earlier tasks and before later ones, without opening a compute pass. Typical
 * uses reset atomic counters, histogram bins or indirect-argument counts before the task that accumulates into them.
 * The task has no dispatches of its own; dispatches added to it never run.
 */
export function createStorageBufferClearTask(engine: EngineContext, clears: readonly StorageBufferClear[] = [], name = "clear-storage-buffers"): ComputeTask {
    const task = createComputeTask(engine, name);
    const state: ClearRanges = { buffers: [], ranges: [] };
    (_clearTasks ??= new WeakMap()).set(task, state);
    setStorageBufferClearTaskRanges(task, clears);
    const record = task.record;
    task.record = () => {
        record();
        // The pass preflight records the clears and reports nothing to dispatch, so no compute pass is opened.
        // It replaces the default preflight, so it reports the recording to one-shot scheduling itself.
        setComputePassExecuteEnabled(task._pass!, () => {
            const encoder = engine._currentEncoder;
            const { buffers, ranges } = state;
            for (let i = 0; i < buffers.length; i++) {
                encoder.clearBuffer(_getStorageBufferHandle(engine, buffers[i]!), ranges[i * 2]!, ranges[i * 2 + 1]!);
            }
            task._oneShotRecorded?.(encoder);
            return false;
        });
    };
    return task;
}

/**
 * Replace the ranges a storage-buffer clear task zeroes; an empty list makes it record nothing. Only writable storage
 * buffers are accepted: read-only storage keeps a CPU copy for device-loss recovery that a GPU-side clear would
 * contradict. Offsets and lengths must be multiples of 4 within the buffer; zero-length ranges are skipped.
 */
export function setStorageBufferClearTaskRanges(task: ComputeTask, clears: readonly StorageBufferClear[]): void {
    const state = _clearTasks?.get(task);
    if (!state) {
        throw new Error(`ComputeTask "${task.name}" is not a storage-buffer clear task.`);
    }
    if (task._disposed) {
        throw new Error(`ComputeTask "${task.name}" has been disposed.`);
    }
    const buffers: StorageBuffer[] = [];
    const ranges: number[] = [];
    for (const clear of clears) {
        const buffer = clear.buffer;
        _getStorageBufferHandle(task.engine, buffer);
        if (!buffer._writable) {
            throw new Error("Storage-buffer clear tasks require writable StorageBuffers.");
        }
        const byteOffset = clear.byteOffset ?? 0;
        const byteLength = clear.byteLength ?? buffer.byteLength - byteOffset;
        if (!Number.isSafeInteger(byteOffset) || byteOffset < 0 || (byteOffset & 3) !== 0 || !Number.isSafeInteger(byteLength) || byteLength < 0 || (byteLength & 3) !== 0) {
            throw new RangeError("Storage-buffer clear byteOffset and byteLength must be non-negative safe integers and multiples of 4.");
        }
        if (byteOffset + byteLength > buffer.byteLength) {
            throw new RangeError(`Storage-buffer clear range exceeds the buffer's ${buffer.byteLength}-byte capacity.`);
        }
        if (byteLength !== 0) {
            buffers.push(buffer);
            ranges.push(byteOffset, byteLength);
        }
    }
    state.buffers = buffers;
    state.ranges = ranges;
}
