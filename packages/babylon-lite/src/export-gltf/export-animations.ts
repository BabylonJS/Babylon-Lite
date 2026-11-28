/** Animation export: one glTF animation per glTF-clip animation group. */

import type { AnimationGroup } from "../animation/animation-group.js";
import { INTERP_CUBICSPLINE, INTERP_STEP, PATH_POINTER, PATH_ROTATION, PATH_SCALE, PATH_TRANSLATION, PATH_WEIGHTS } from "../animation/types.js";
import type { AnimationChannel, AnimationSampler } from "../animation/types.js";
import { computeMinMax, FLOAT } from "./export-buffers.js";
import type { ExportContext } from "./export-context.js";
import { cachedAccessor } from "./export-context.js";
import { mirrorX, repairUnitLength } from "./export-geometry.js";
import { isExportableNode, isMesh } from "./export-nodes.js";
import type { GltfAccessorType, GltfAnimation, GltfAnimationChannel, GltfAnimationSampler } from "./export-gltf-types.js";

type AnimPathName = "translation" | "rotation" | "scale" | "weights";

function pathNameOf(path: number): AnimPathName | undefined {
    switch (path) {
        case PATH_TRANSLATION:
            return "translation";
        case PATH_ROTATION:
            return "rotation";
        case PATH_SCALE:
            return "scale";
        case PATH_WEIGHTS:
            return "weights";
        default:
            return undefined;
    }
}

/** @internal The scene nodes bound by a glTF-clip node channel (translation, rotation, scale or
 *  weights) — exactly the channels {@link exportAnimations} considers. They must export TRS, never
 *  `matrix`, and they seed root collection. */
export function collectAnimatedNodes(groups: readonly AnimationGroup[]): Set<object> {
    const out = new Set<object>();
    for (const group of groups) {
        const clip = group._gltfMixer?.[0];
        if (!clip) {
            continue;
        }
        for (let i = 0; i < clip.channels.length; i++) {
            const target = group.targetedAnimations[i]?.target;
            if (pathNameOf(clip.channels[i]!.path) !== undefined && isExportableNode(target)) {
                out.add(target);
            }
        }
    }
    return out;
}

/** Capture retained runtime morph bindings before mesh folding. */
export function captureMorphAnimations(ctx: ExportContext, groups: readonly AnimationGroup[]): void {
    for (const group of groups) {
        const mixer = group._gltfMixer;
        if (!mixer) {
            continue;
        }
        const channels = new Map<number, AnimationChannel[]>();
        for (const channel of mixer[0].channels) {
            if (channel.path === PATH_WEIGHTS) {
                const list = channels.get(channel.nodeIdx) ?? [];
                list.push(channel);
                channels.set(channel.nodeIdx, list);
            }
        }
        for (const binding of mixer[3] ?? []) {
            const data = binding.runtimeMorphTargets;
            if (!data) {
                continue;
            }
            for (const channel of channels.get(binding.nodeIdx) ?? []) {
                const bound = ctx.morphAnimations.get(data) ?? new Set<AnimationChannel>();
                bound.add(channel);
                ctx.morphAnimations.set(data, bound);
            }
        }
    }
}

/** The output array as exported: a converting target's translations get X negated and rotations the
 *  map (x, −y, −z, w) (a copy; values and CUBICSPLINE tangents alike). Non-spline rotation keys that
 *  are not unit length are renormalized, as glTF requires; otherwise pass-through output is the
 *  source array itself. */
function exportedOutput(output: Float32Array, pathName: AnimPathName, convert: boolean, cubic: boolean): Float32Array {
    let out = output;
    if (convert && pathName === "translation") {
        out = mirrorX(output, 3);
    } else if (convert && pathName === "rotation") {
        out = output.slice();
        for (let i = 0; i + 3 < out.length; i += 4) {
            out[i + 1] = -out[i + 1]!;
            out[i + 2] = -out[i + 2]!;
        }
    }
    return pathName === "rotation" && !cubic ? repairUnitLength(out, 4, 4) : out;
}

function inputAccessor(ctx: ExportContext, input: Float32Array): number {
    return cachedAccessor(ctx, input, "animation-input", () => {
        const { min, max } = computeMinMax(input, 1);
        const bufferView = ctx.buffers.addBufferView(input);
        return ctx.buffers.addAccessor({ bufferView, componentType: FLOAT, count: input.length, type: "SCALAR", min, max });
    });
}

function componentsOf(pathName: AnimPathName): number {
    return pathName === "rotation" ? 4 : pathName === "weights" ? 1 : 3;
}

function outputAccessor(ctx: ExportContext, output: Float32Array, pathName: AnimPathName, convert: boolean, cubic: boolean): number {
    return cachedAccessor(ctx, output, `animation-${pathName}-${convert ? "c" : "p"}-${pathName === "rotation" && !cubic}`, () => {
        const components = componentsOf(pathName);
        const type: GltfAccessorType = components === 4 ? "VEC4" : components === 1 ? "SCALAR" : "VEC3";
        const bufferView = ctx.buffers.addBufferView(exportedOutput(output, pathName, convert, cubic));
        return ctx.buffers.addAccessor({ bufferView, componentType: FLOAT, count: output.length / components, type });
    });
}

/** The number of morph targets of the glTF mesh on `node` (0 when it has none). */
function morphTargetCount(ctx: ExportContext, node: number): number {
    const meshIdx = ctx.doc.nodes[node]?.mesh;
    return meshIdx === undefined ? 0 : (ctx.doc.meshes[meshIdx]?.primitives[0]?.targets?.length ?? 0);
}

function morphOwners(ctx: ExportContext): Map<AnimationChannel, Set<number>> {
    const owners = new Map<AnimationChannel, Set<number>>();
    for (const [mesh, index] of ctx.nodeIndex) {
        if (!isMesh(mesh) || !mesh.morphTargets || morphTargetCount(ctx, index) === 0) {
            continue;
        }
        for (const channel of ctx.morphAnimations.get(mesh.morphTargets) ?? []) {
            const nodes = owners.get(channel) ?? new Set<number>();
            nodes.add(index);
            owners.set(channel, nodes);
        }
    }
    return owners;
}

function interpolationOf(sampler: AnimationSampler): GltfAnimationSampler["interpolation"] {
    return sampler.interpolation === INTERP_STEP ? "STEP" : sampler.interpolation === INTERP_CUBICSPLINE ? "CUBICSPLINE" : undefined;
}

/** @internal Emit one glTF animation per glTF-clip animation group (synchronous, capture phase). */
export function exportAnimations(ctx: ExportContext, groups: readonly AnimationGroup[]): void {
    const morphNodes = morphOwners(ctx);
    for (const group of groups) {
        if (!group._gltfMixer) {
            ctx.warn(`Animation group "${group.name}" has no glTF-clip data; skipping.`);
            continue;
        }
        const clip = group._gltfMixer[0];
        const channels: GltfAnimationChannel[] = [];
        const samplers: GltfAnimationSampler[] = [];
        const samplerIndex = new Map<string, number>();
        const used = new Set<string>();

        for (let i = 0; i < clip.channels.length; i++) {
            const channel = clip.channels[i]!;
            if (channel.path === PATH_POINTER) {
                ctx.warn(`KHR_animation_pointer channel in "${group.name}" is skipped on export.`);
                continue;
            }
            const target = group.targetedAnimations[i]?.target;
            const node = target === undefined ? undefined : ctx.nodeIndex.get(target);
            if (channel.path !== PATH_WEIGHTS && (target === undefined || node === undefined)) {
                ctx.warn(`Animation channel target (node ${channel.nodeIdx}) is not in the exported scene; skipping channel.`);
                continue;
            }
            const pathName = pathNameOf(channel.path);
            const clipSampler = clip.samplers[channel.samplerIdx];
            if (pathName === undefined || clipSampler === undefined) {
                continue;
            }
            const owners = pathName === "weights" ? [...(morphNodes.get(channel) ?? [])] : [node!];
            if (owners.length === 0) {
                ctx.warn(`Animation "${group.name}" animates morph weights on a node without morph targets; skipping channel.`);
                continue;
            }
            const cubic = clipSampler.interpolation === INTERP_CUBICSPLINE;
            const keys = clipSampler.input.length;
            const convert = target !== undefined && ctx.nodeConvert.get(target) === true;
            for (const owner of owners) {
                const targetCount = pathName === "weights" ? morphTargetCount(ctx, owner) : 1;
                // glTF needs at least one key and exactly (keys × values per key × 3 for splines) outputs.
                if (keys === 0 || clipSampler.output.length !== keys * componentsOf(pathName) * targetCount * (cubic ? 3 : 1)) {
                    ctx.warn(`Animation "${group.name}" has a sampler whose key and value counts do not match; skipping channel.`);
                    continue;
                }
                const useKey = `${owner}:${pathName}`;
                if (used.has(useKey)) {
                    ctx.warn(`Animation "${group.name}" targets node ${owner} ${pathName} more than once; keeping the first channel.`);
                    continue;
                }
                used.add(useKey);

                const samplerKey = `${channel.samplerIdx}:${pathName}:${convert ? "c" : "p"}`;
                let sampler = samplerIndex.get(samplerKey);
                if (sampler === undefined) {
                    const out: GltfAnimationSampler = {
                        input: inputAccessor(ctx, clipSampler.input),
                        output: outputAccessor(ctx, clipSampler.output, pathName, convert, cubic),
                    };
                    const interpolation = interpolationOf(clipSampler);
                    if (interpolation) {
                        out.interpolation = interpolation;
                    }
                    sampler = samplers.push(out) - 1;
                    samplerIndex.set(samplerKey, sampler);
                }
                channels.push({ sampler, target: { node: owner, path: pathName } });
            }
        }

        if (channels.length === 0) {
            continue;
        }
        const animation: GltfAnimation = { channels, samplers };
        if (group.name) {
            animation.name = group.name;
        }
        ctx.doc.animations.push(animation);
    }
}
