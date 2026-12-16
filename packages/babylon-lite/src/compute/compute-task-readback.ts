import { BU } from "../engine/gpu-flags.js";
import { _getStorageBufferHandle, type StorageBuffer } from "../resource/storage-buffer.js";
import { _submitComputeTasks, type ComputeTask } from "./compute-task.js";

function submit(tasks: readonly ComputeTask[], buffer: StorageBuffer, byteOffset: number, byteLength: number): GPUBuffer | undefined {
    const engine = buffer._engine;
    const source = _getStorageBufferHandle(engine, buffer);
    if (!buffer._writable) {
        throw new Error("submitComputeTasksWithReadback requires a writable StorageBuffer created with COPY_SRC usage.");
    }
    if (!Number.isSafeInteger(byteOffset) || byteOffset < 0 || (byteOffset & 3) !== 0 || !Number.isSafeInteger(byteLength) || byteLength < 0 || (byteLength & 3) !== 0) {
        throw new RangeError("submitComputeTasksWithReadback byteOffset and byteLength must be non-negative safe integers and multiples of 4.");
    }
    if (byteOffset + byteLength > buffer.byteLength) {
        throw new RangeError(`submitComputeTasksWithReadback range exceeds the buffer's ${buffer.byteLength}-byte capacity.`);
    }
    if (buffer._readPending) {
        throw new Error("submitComputeTasksWithReadback cannot reuse a StorageBuffer whose previous readback is still pending.");
    }
    if (byteLength === 0) {
        _submitComputeTasks(engine, tasks);
        return undefined;
    }
    const device = engine._device;
    let staging: GPUBuffer | undefined;
    _submitComputeTasks(engine, tasks, (encoder) => {
        if (buffer._readback && (buffer._readbackDevice !== device || buffer._readback.size < byteLength)) {
            buffer._readback.destroy();
            buffer._readback = undefined;
        }
        staging = buffer._readback ??= device.createBuffer({
            label: buffer._label ? `${buffer._label}-readback` : "storage-readback",
            size: byteLength,
            usage: BU.COPY_DST | BU.MAP_READ,
        });
        buffer._readbackDevice = device;
        encoder.copyBufferToBuffer(source, byteOffset, staging, 0, byteLength);
    });
    return staging;
}

/**
 * Evict a staging copy whose mapping failed from the storage buffer's cache and destroy it: it may be invalid
 * (e.g. an out-of-memory allocation), and reusing it would invalidate the next submission's command buffer.
 * The next read allocates a fresh one; a staging copy stays cached only after a successful mapping.
 */
function discardStaging(buffer: StorageBuffer, staging: GPUBuffer): void {
    if (buffer._readback === staging) {
        buffer._readback = undefined;
        buffer._readbackDevice = undefined;
    }
    staging.destroy();
}

function readback(tasks: readonly ComputeTask[], buffer: StorageBuffer, byteOffset: number, byteLength: number): Promise<ArrayBuffer> {
    const staging = submit(tasks, buffer, byteOffset, byteLength);
    if (!staging) {
        return Promise.resolve(new ArrayBuffer(0));
    }
    buffer._readPendingOffset = byteOffset;
    buffer._readPendingLength = byteLength;
    buffer._readPending = staging
        .mapAsync(GPUMapMode.READ, 0, byteLength)
        .then(
            () => {
                try {
                    return staging.getMappedRange(0, byteLength).slice(0);
                } finally {
                    staging.unmap();
                }
            },
            (error: unknown) => {
                discardStaging(buffer, staging);
                throw error;
            }
        )
        .finally(() => {
            buffer._readPending = undefined;
            buffer._readPendingOffset = undefined;
            buffer._readPendingLength = undefined;
        });
    return buffer._readPending;
}

function mappedReadback(tasks: readonly ComputeTask[], buffer: StorageBuffer, byteOffset: number, byteLength: number): Promise<MappedComputeReadback> {
    const staging = submit(tasks, buffer, byteOffset, byteLength);
    if (!staging) {
        return Promise.resolve({ data: new ArrayBuffer(0), release: () => {} });
    }
    let settle!: () => void;
    let released = false;
    const release = (): void => {
        if (released) {
            return;
        }
        released = true;
        try {
            staging.unmap();
        } finally {
            buffer._readPending = undefined;
            buffer._readPendingOffset = undefined;
            buffer._readPendingLength = undefined;
            settle();
        }
    };
    // Settles at release; the impossible offset makes readStorageBuffer wait for it instead of sharing it.
    buffer._readPending = new Promise<ArrayBuffer>((resolve) => (settle = () => resolve(new ArrayBuffer(0))));
    buffer._readPendingOffset = -1;
    buffer._readPendingLength = byteLength;
    return staging.mapAsync(GPUMapMode.READ, 0, byteLength).then(
        () => {
            try {
                return { data: staging.getMappedRange(0, byteLength), release };
            } catch (error) {
                release();
                throw error;
            }
        },
        (error: unknown) => {
            release();
            discardStaging(buffer, staging);
            throw error;
        }
    );
}

/** A readback range that stays mapped, without a copy, until it is released. */
export interface MappedComputeReadback {
    /** The mapped bytes. `release` detaches this buffer, so views over it must not outlive the release. */
    readonly data: ArrayBuffer;
    /** Unmap the range and let the storage buffer be read again. Repeated calls are no-ops. */
    release(): void;
}

/**
 * Submit recorded compute tasks and read back an aligned range of a writable storage buffer in the same
 * command buffer: the result of `submitComputeTasks` followed by `readStorageBuffer`, without a second
 * submission. The buffer's lazily reused readback staging allocation is shared with `readStorageBuffer`.
 * An invalid request, a task that cannot be submitted, or a pending readback of the same buffer rejects
 * before anything is submitted. The range is copied even when no task is enabled. As with
 * `readStorageBuffer`, GPU validation of the submission is asynchronous: if WebGPU rejects it, mapping still
 * succeeds and returns the staging allocation's previous contents. Callers that must not consume such bytes
 * start it inside a synchronous `captureEngineGpuErrors` callback that observes the promise and returns a
 * non-thenable, then discard the result when an error is captured (see `docs/lite/architecture/54-compute.md`).
 * A staging copy whose mapping fails is evicted and destroyed, so the next read allocates a fresh one.
 */
export function submitComputeTasksWithReadback(
    tasks: readonly ComputeTask[],
    buffer: StorageBuffer,
    byteOffset = 0,
    byteLength = buffer.byteLength - byteOffset
): Promise<ArrayBuffer> {
    try {
        return readback(tasks, buffer, byteOffset, byteLength);
    } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
}

/**
 * Like `submitComputeTasksWithReadback`, but resolves to the mapped staging range itself instead of a copy, so
 * large results are decoded in place. The range stays mapped until `release` is called: until then, the storage
 * buffer's next `submitComputeTasksWithReadback` or `submitComputeTasksWithMappedReadback` rejects, and its
 * `readStorageBuffer` waits for the release. Release it once the bytes are consumed, including when they are
 * discarded (for example after a captured GPU error), and also after disposing the storage buffer: disposal
 * unmaps the range but does not release it, so a `readStorageBuffer` waiting for the release settles (rejecting
 * for the disposed buffer) only once `release` is called. Validation, submission and error semantics match
 * `submitComputeTasksWithReadback`.
 * @param tasks - Recorded compute tasks to submit, in order, before the copy.
 * @param buffer - Writable storage buffer to read back.
 * @param byteOffset - Start of the range; a multiple of 4.
 * @param byteLength - Length of the range; a multiple of 4.
 * @returns The mapped range and its release function.
 */
export function submitComputeTasksWithMappedReadback(
    tasks: readonly ComputeTask[],
    buffer: StorageBuffer,
    byteOffset = 0,
    byteLength = buffer.byteLength - byteOffset
): Promise<MappedComputeReadback> {
    try {
        return mappedReadback(tasks, buffer, byteOffset, byteLength);
    } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
}
