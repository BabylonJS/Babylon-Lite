import { PBR_HAS_ALPHA_BLEND, PBR2_NO_COLOR_OUTPUT, PBR2_ESM_SHADOW_OUTPUT, type _PbrTaskContributor, type _PbrTaskExtension } from "./pbr-flags.js";
import { _installPbrTaskExtensionResolver } from "./pbr-renderable.js";
import { _installPbrTaskComposition } from "./pbr-compose.js";
import { _installPbrTaskBindingWriter } from "./pbr-pipeline.js";
import type { ComposedShader, FragmentSlot, ShaderFragment } from "../../shader/fragment-types.js";
import type { SceneContext } from "../../scene/scene-core.js";
import type { PbrTaskDraw } from "./pbr-binding-decorator.js";
import { wgsl, type WgslSource } from "../../shader/wgsl.js";

interface Contributor {
    readonly _part: _PbrTaskContributor;
    /** Transmittance-style contributors only concern alpha-blended surfaces. */
    readonly _alphaOnly: boolean;
}

interface SceneTaskExtensions {
    readonly _contributors: Contributor[];
    /** Composed extension per variant class: [opaque, alpha-blended]; undefined until resolved, null when empty. */
    readonly _resolved: (_PbrTaskExtension | null | undefined)[];
}

let scenes: WeakMap<SceneContext, SceneTaskExtensions> | null = null;

/** @internal Merge independent task-owned fragments in registration order. */
export function _combinePbrTaskFragments(fragments: readonly ShaderFragment[]): ShaderFragment {
    const slots: Partial<Record<FragmentSlot, WgslSource>> = {};
    const patches: ((composed: ComposedShader) => ComposedShader)[] = [];
    for (const fragment of fragments) {
        for (const slot of Object.keys(fragment._fragmentSlots ?? {}) as FragmentSlot[]) {
            const code = fragment._fragmentSlots![slot]!;
            slots[slot] = slots[slot] === undefined ? code : wgsl`${slots[slot]}\n${code}`;
        }
        if (fragment._pc) {
            patches.push(fragment._pc);
        }
    }
    return {
        _id: fragments.map((fragment) => fragment._id).join("+"),
        _bindings: fragments.flatMap((fragment) => fragment._bindings ?? []),
        _helperFunctions: wgsl`${fragments.map((fragment) => fragment._helperFunctions ?? "").join("\n")}`,
        _fragmentSlots: slots,
        ...(patches.length ? { _pc: (composed: ComposedShader) => patches.reduce((shader, patch) => patch(shader), composed) } : {}),
    };
}

/** @internal Compose contributors into the single extension a PBR variant draws with. */
export function _combinePbrTaskContributors(parts: readonly _PbrTaskContributor[]): _PbrTaskExtension {
    return {
        id: parts.map((part) => part.id).join("+"),
        phase: "fragment",
        frag: (context) => _combinePbrTaskFragments(parts.map((part) => part.frag!(context)!)),
        _bindDraw(target, createBindGroup, draw, prepare) {
            return {
                _makeResource: () =>
                    this._createDraw(
                        target,
                        () => {
                            prepare();
                            return createBindGroup();
                        },
                        draw
                    ),
                _drawResource: (pass, resource) => (resource as PbrTaskDraw)(pass),
            };
        },
        _createDraw(target, createBindGroup, draw) {
            // One draw closure per render task: its group is rebuilt when any part's resources for that task change.
            const generations: object[] = [];
            let group: GPUBindGroup | undefined;
            return (pass) => {
                for (let index = 0; index < parts.length; index++) {
                    const next = parts[index]!._prepareBindGroup(target);
                    if (next !== generations[index]) {
                        generations[index] = next;
                        group = undefined;
                    }
                }
                return draw(pass, (group ??= createBindGroup()));
            };
        },
        bind(context, entries, binding) {
            for (const part of parts) {
                binding = part.bind!(context, entries, binding);
            }
            return binding;
        },
    };
}

function resolve(scene: SceneContext, features: number, features2: number): _PbrTaskExtension | undefined {
    const state = scenes?.get(scene);
    if (!state || (features2 & (PBR2_NO_COLOR_OUTPUT | PBR2_ESM_SHADOW_OUTPUT)) !== 0) {
        return undefined;
    }
    const alpha = (features & PBR_HAS_ALPHA_BLEND) !== 0 ? 1 : 0;
    let resolved = state._resolved[alpha];
    if (resolved === undefined) {
        const parts = state._contributors.filter((contributor) => alpha || !contributor._alphaOnly).map((contributor) => contributor._part);
        resolved = state._resolved[alpha] = parts.length ? _combinePbrTaskContributors(parts) : null;
    }
    return resolved ?? undefined;
}

/** @internal Attach one task-dependent PBR contributor to a scene; several opt-in features may coexist. Install
 *  before the scene's PBR renderables are built. `alphaOnly` restricts it to alpha-blended variants. Each opt-in
 *  owner installs its contributor once (fog surfaces per fog kind, cookies per scene state). */
export function _addPbrTaskExtension(scene: SceneContext, part: _PbrTaskContributor, alphaOnly: boolean): void {
    let state = scenes?.get(scene);
    if (!state) {
        state = { _contributors: [], _resolved: [] };
        (scenes ??= new WeakMap()).set(scene, state);
    }
    state._contributors.push({ _part: part, _alphaOnly: alphaOnly });
    state._resolved.length = 0;
    _installPbrTaskComposition({
        key(extra) {
            return extra ? ":" + extra.id : "";
        },
        append(extra, context, fragments) {
            const addition = extra?.frag?.(context);
            if (addition) {
                fragments.push({ ...addition, _dependencies: fragments.map((entry) => entry._id) });
            }
        },
    });
    _installPbrTaskBindingWriter((extra, context, entries, binding) => {
        extra?.bind?.(context, entries, binding);
    });
    _installPbrTaskExtensionResolver(resolve);
}

/** @internal Detach a contributor added by {@link _addPbrTaskExtension}; absent contributors are ignored. */
export function _removePbrTaskExtension(scene: SceneContext, part: _PbrTaskContributor | undefined): void {
    const state = scenes?.get(scene);
    const index = state ? state._contributors.findIndex((contributor) => contributor._part === part) : -1;
    if (index >= 0) {
        state!._contributors.splice(index, 1);
        state!._resolved.length = 0;
    }
}
