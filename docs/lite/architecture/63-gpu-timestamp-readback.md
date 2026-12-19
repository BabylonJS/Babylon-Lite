# Module: GPU Timestamp Readback

> Package path: `packages/babylon-lite/src/engine/gpu-timestamp-readback.ts`

## Purpose

Decode timestamp-query results without depending on JavaScript `BigInt` support. Frame timing, render-task timing, compute marks, and the overdraw probe use the same signed timestamp-delta calculation.

## Public API Surface

```typescript
export function gpuTimestampDelta(view: DataView, startIndex: number, endIndex: number): number;
```

This is an internal source module and is not re-exported from the package root.

## Internal Architecture

Each query result occupies eight bytes in the mapped range: a low and high unsigned 32-bit word in little-endian order. `startIndex` and `endIndex` address results, not bytes; the module multiplies each index by eight.

The function subtracts the high and low words independently and combines them as:

```text
(endHigh - startHigh) * 2^32 + (endLow - startLow)
```

Subtracting before combining preserves small elapsed intervals even when the absolute timestamps exceed `Number.MAX_SAFE_INTEGER`. The returned number is signed, in nanoseconds. As with other JavaScript numbers, deltas larger than the exact integer range can lose precision; callers retain responsibility for validating and converting intervals.

## Pipeline Configuration

None. The module reads mapped CPU-side query data and creates no GPU resources.

## Shader Logic

None. This module does not contain or generate shaders.

## State Machine / Lifecycle

The function is stateless and has no import-time effects. The caller maps the readback buffer, creates a `DataView` over the mapped range, calls the function while that view is valid, then unmaps and recycles or destroys the buffer according to its own lifecycle.

## Babylon.js Equivalence Map

For non-wrapping timestamp values, the signed delta matches subtracting two unsigned 64-bit query results before converting the difference to milliseconds. The word-wise calculation avoids requiring a `BigUint64Array`, `BigInt64Array`, or the `BigInt` constructor.

## Dependencies

Only the platform `DataView` API. No caches, allocations, GPU handles, or module-level state.

## Test Specification

Focused unit tests cover ordinary intervals, large absolute timestamps with small differences, and readback operation when the BigInt globals are unavailable. The affected consumers are covered by:

- `tests/lite/unit/gpu-frame-timer.test.ts`
- `tests/lite/unit/gpu-task-timing.test.ts`
- `tests/lite/unit/compute-timestamp-task.test.ts`
- `tests/lite/unit/overdraw-probe.test.ts`

## File Manifest

| File                                   | Purpose                                         |
| -------------------------------------- | ----------------------------------------------- |
| `src/engine/gpu-timestamp-readback.ts` | Shared, BigInt-free timestamp difference helper |
