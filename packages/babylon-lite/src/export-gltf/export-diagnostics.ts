/** Boundary diagnostics, loaded only when an export has warnings. */

/** @internal Captured primitive arguments; no live scene state reaches diagnostic emission. */
export type ExportWarning =
    | [code: "meshNoCpuGeometry", name: string]
    | [code: "skinnedMesh", name: string]
    | [code: "morphLength", name: string]
    | [code: "attributeLength", name: string, attribute: string]
    | [code: "gpuAttribute", name: string, attribute: string]
    | [code: "unlitEmissive", name: string]
    | [code: "standardOpacity", name: string]
    | [code: "alphaTestAndBlend", name: string, mode: "MASK" | "BLEND"]
    | [code: "extrasSerialization", name: string]
    | [code: "missingUv1", name: string]
    | [code: "clampedFactors", name: string]
    | [code: "nonGltfAnimation", name: string]
    | [code: "pointerAnimation", name: string]
    | [code: "missingAnimationTarget", node: number]
    | [code: "missingMorphOwner", name: string]
    | [code: "invalidAnimationSampler", name: string]
    | [code: "duplicateAnimationChannel", name: string, node: number, path: string]
    | [code: "cameraParentMirror", name: string]
    | [code: "cameraParentScale", name: string]
    | [code: "cameraFixupResidual", name: string]
    | [code: "cameraParentSingular", name: string]
    | [code: "cameraMirroredView", name: string]
    | [code: "cameraMissingOrthoAspect"]
    | [code: "cameraOffCenter", name: string]
    | [code: "unsupportedMaterialFamily", name: string, family: string]
    | [code: "incompatibleMaterialExtension", name: string, model: string, extension: string]
    | [code: "missingVolumeTransmission", name: string]
    | [code: "missingDispersionTransmission", name: string]
    | [code: "unlitSpecGloss", name: string]
    | [code: "factorTextureUnreadable", name: string]
    | [code: "textureUnreadable", name: string]
    | [code: "textureDimension", name: string]
    | [code: "textureSize", name: string]
    | [code: "textureFloat", name: string]
    | [code: "parentCycle", name: string]
    | [code: "animatedForeignParent", name: string]
    | [code: "foreignParent", name: string]
    | [code: "nodeShear", name: string]
    | [code: "clearcoatIor", name: string, ior: number]
    | [code: "clearcoatF0", name: string]
    | [code: "iridescenceTextures", name: string]
    | [code: "instanceShear", name: string]
    | [code: "instanceColorAlpha", name: string]
    | [code: "wideSpot", name: string]
    | [code: "emptySpot", name: string]
    | [code: "spotFalloff"]
    | [code: "hemisphericLight"]
    | [code: "unsupportedLight", type: string];

function formatWarning(warning: ExportWarning): string {
    switch (warning[0]) {
        case "meshNoCpuGeometry":
            return `Mesh "${warning[1]}" has no retained CPU geometry; exporting its node without a mesh.`;
        case "skinnedMesh":
            return `Mesh "${warning[1]}" is skinned; skins are not exported, so it exports without skinning.`;
        case "morphLength":
            return `Mesh "${warning[1]}" has morph targets whose length does not match its positions; exporting the mesh without them.`;
        case "attributeLength":
            return `Mesh "${warning[1]}" has ${warning[2]} whose length does not match its positions; exporting the mesh without them.`;
        case "gpuAttribute":
            return `Mesh "${warning[1]}" has ${warning[2]} on the GPU only; exporting the mesh without them.`;
        case "unlitEmissive":
            return `Material "${warning[1]}" is unlit with an emissive texture, which KHR_materials_unlit cannot represent; exporting it without the texture.`;
        case "standardOpacity":
            return `Standard material "${warning[1]}" uses a separate opacity map, which glTF does not support; omitting the opacity map.`;
        case "alphaTestAndBlend":
            return `Material "${warning[1]}" both alpha-tests and blends, which glTF cannot represent; exporting it as ${warning[2]}.`;
        case "extrasSerialization":
            return `Extras of "${warning[1]}" are not JSON-serializable; exporting without them.`;
        case "missingUv1":
            return `Material "${warning[1]}" samples TEXCOORD_1 on a mesh whose second UV set is on the GPU only; exporting that mesh's material without its UV1 textures.`;
        case "clampedFactors":
            return `Material "${warning[1]}" has factors outside [0, 1], which glTF cannot represent; exporting them clamped.`;
        case "nonGltfAnimation":
            return `Animation group "${warning[1]}" has no glTF-clip data; skipping.`;
        case "pointerAnimation":
            return `KHR_animation_pointer channel in "${warning[1]}" is skipped on export.`;
        case "missingAnimationTarget":
            return `Animation channel target (node ${warning[1]}) is not in the exported scene; skipping channel.`;
        case "missingMorphOwner":
            return `Animation "${warning[1]}" animates morph weights on a node without morph targets; skipping channel.`;
        case "invalidAnimationSampler":
            return `Animation "${warning[1]}" has a sampler whose key and value counts do not match; skipping channel.`;
        case "duplicateAnimationChannel":
            return `Animation "${warning[1]}" targets node ${warning[2]} ${warning[3]} more than once; keeping the first channel.`;
        case "cameraParentMirror":
            return `Camera parent "${warning[1]}" has a mirrored glTF frame; exporting the camera as a scene root.`;
        case "cameraParentScale":
            return `Camera parent "${warning[1]}" has non-uniform or zero scale; exporting the camera as a scene root.`;
        case "cameraFixupResidual":
            return `Camera fixup node "${warning[1]}" carries extra transform; exporting the camera as its own node.`;
        case "cameraParentSingular":
            return `Camera parent "${warning[1]}" has a singular world matrix; exporting the camera as a scene root.`;
        case "cameraMirroredView":
            return `Camera "${warning[1]}" has a mirrored view under its parent; exporting it unmirrored.`;
        case "cameraMissingOrthoAspect":
            return "Orthographic camera aspect is unavailable; using aspect 1 to resolve missing horizontal bounds.";
        case "cameraOffCenter":
            return `Orthographic camera "${warning[1]}" has off-center bounds; exporting a symmetric projection.`;
        case "unsupportedMaterialFamily":
            return `Material "${warning[1]}" of family "${warning[2]}" is not mapped to glTF; exporting the primitive without a material.`;
        case "incompatibleMaterialExtension":
            return `Material "${warning[1]}" uses ${warning[2]}, which cannot be combined with KHR_materials_${warning[3]}; omitting KHR_materials_${warning[3]}.`;
        case "missingVolumeTransmission":
            return `Material "${warning[1]}": KHR_materials_volume requires a transmission extension; omitting KHR_materials_volume.`;
        case "missingDispersionTransmission":
            return `Material "${warning[1]}": KHR_materials_dispersion requires KHR_materials_volume and KHR_materials_transmission; omitting KHR_materials_dispersion.`;
        case "unlitSpecGloss":
            return `Material "${warning[1]}" uses both unlit and specular-glossiness; omitting KHR_materials_pbrSpecularGlossiness in favor of KHR_materials_unlit.`;
        case "factorTextureUnreadable":
            return `1×1 factor texture for material "${warning[1]}" is not readable on this engine; exporting its factors without the texture.`;
        case "textureUnreadable":
            return `Texture pixels for material "${warning[1]}" are not readable on this engine; exporting the material without that texture.`;
        case "textureDimension":
            return `Texture for material "${warning[1]}" is not a single-sampled 2D image; exporting the material without that texture.`;
        case "textureSize":
            return `Texture for material "${warning[1]}" is too large to read back on this device; exporting the material without that texture.`;
        case "textureFloat":
            return `Texture for material "${warning[1]}" has a floating-point format; exporting it clamped to 8 bits.`;
        case "parentCycle":
            return `Node "${warning[1]}" is part of a parent cycle; exporting the cycle from this node.`;
        case "animatedForeignParent":
            return `Node "${warning[1]}" is an animation target parented to a camera, light or other non-node object; exporting it under a scene-root node at the parent's current world transform.`;
        case "foreignParent":
            return `Node "${warning[1]}" is parented to a camera, light or other non-node object; exporting it as a scene root at its current world transform.`;
        case "nodeShear":
            return `Node "${warning[1]}" has a sheared local transform, which glTF cannot represent; exporting the nearest TRS.`;
        case "clearcoatIor":
            return `Material "${warning[1]}" has a clearcoat index of refraction of ${warning[2]}, which KHR_materials_clearcoat cannot represent; exporting it as 1.5.`;
        case "clearcoatF0":
            return `Material "${warning[1]}" remaps F0 under its clearcoat, which KHR_materials_clearcoat cannot represent; exporting without the remap.`;
        case "iridescenceTextures":
            return `Material "${warning[1]}" uses iridescence textures, which Lite cannot round-trip with glTF linear channels; exporting iridescence factors without the textures.`;
        case "instanceShear":
            return `Mesh "${warning[1]}" has a sheared thin-instance transform, which glTF cannot represent; exporting the nearest TRS.`;
        case "instanceColorAlpha":
            return `Instance color alpha of mesh "${warning[1]}" is not represented in _COLOR_0; exporting RGB.`;
        case "wideSpot":
            return `Spot light "${warning[1]}" has a cone wider than KHR_lights_punctual allows; exporting a 180° cone.`;
        case "emptySpot":
            return `Spot light "${warning[1]}" has an empty cone; exporting the narrowest cone KHR_lights_punctual allows.`;
        case "spotFalloff":
            return "Spot light exponent falloff is approximated by KHR_lights_punctual cone angles.";
        case "hemisphericLight":
            return "Hemispheric light is not representable in KHR_lights_punctual; skipping.";
        case "unsupportedLight":
            return `Light type "${warning[1]}" is not exported.`;
    }
}

/** @internal Preserve message order, text and per-export deduplication. */
export function emitExportWarnings(warnings: readonly ExportWarning[]): void {
    const logged = new Set<string>();
    for (const warning of warnings) {
        const message = formatWarning(warning);
        if (!logged.has(message)) {
            logged.add(message);
            console.warn(`[babylon-lite] glTF export: ${message}`);
        }
    }
}
