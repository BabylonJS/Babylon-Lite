import type { Material } from "../material/material.js";

/** @internal The material a caster casts through: the end of its `setShadowCasterMaterial` chain. */
export function resolveShadowCasterMaterial(material: Material): Material {
    let terminal = material;
    while (terminal._shadowCasterMaterial) {
        terminal = terminal._shadowCasterMaterial;
    }
    return terminal;
}
