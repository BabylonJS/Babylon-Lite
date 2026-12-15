import { createGridSpriteAtlas } from "../sprite/shared/sprite-atlas.js";
import { createFacingBillboardSystem, addBillboardSpriteIndex, clearBillboardSprites } from "../sprite/billboard-sprite.js";
import { billboardBlendAdditive, billboardBlendAlpha, billboardBlendOneOne } from "../sprite/billboard-blend.js";
import type { BillboardBlendMode, FacingBillboardSpriteSystem } from "../sprite/billboard-sprite.js";
import { attachParticleShader, type ParticleShader } from "./particle-shader.js";
import type { ParticleSystem } from "./particle-system.js";

const BLENDMODE_ONEONE = 0;
const BLENDMODE_STANDARD = 1;

function blendForMode(mode: number): BillboardBlendMode {
    if (mode === BLENDMODE_STANDARD) {
        return billboardBlendAlpha;
    }
    if (mode === BLENDMODE_ONEONE) {
        return billboardBlendOneOne;
    }
    return billboardBlendAdditive;
}

/**
 * Convert a particle system into its camera-facing billboard rendering representation, drawn with the system's
 * Babylon.js render settings (billboard mode, translation pivot, texture mask). A graph without an animation sheet uses
 * the texture as a single-frame atlas.
 */
export function createParticleBillboard(system: ParticleSystem): FacingBillboardSpriteSystem {
    const texture = system.texture;
    if (!texture) {
        throw new Error("createParticleBillboard: the particle system has no texture");
    }
    const sheet = system._spriteSheet;
    const atlas = createGridSpriteAtlas(texture, {
        // With a sprite sheet the texture is a grid of cells; otherwise it is a single-frame sprite.
        cellWidthPx: sheet && sheet.cellWidth > 0 ? sheet.cellWidth : texture.width,
        cellHeightPx: sheet && sheet.cellHeight > 0 ? sheet.cellHeight : texture.height,
    });
    // Babylon.js draws rendering groups 0 to 3 in order, never a system in another group, and clears depth before every
    // non-empty group above 0. Particle billboards draw after every other transparent renderable (see `_unsorted`) and
    // `order` sorts them by group, then by creation, as Babylon.js draws a group's systems in list order. Renderables
    // join the scene as their pipelines resolve, so registration cannot order them. The creation term stays below 1
    // and exact for 2^32 systems. A group above 0 tests no depth, which is what the cleared buffer gives particles,
    // since they write none.
    const group = system._renderingGroupId;
    const billboard = createFacingBillboardSystem(atlas, {
        capacity: system.buffer.capacity,
        blendMode: blendForMode(system.blendMode),
        order: 200 + group + system._creationOrder * 2 ** -32,
        visible: group >= 0 && group < 4,
    });
    if (group > 0) {
        billboard._depthCompare = "always";
    }
    // Babylon.js never depth-sorts particles; alpha blending shows the difference wherever particles overlap.
    billboard._unsorted = true;
    attachParticleShader(billboard, system);
    return billboard;
}

/** Upload the current set of alive particles into the billboard instance buffer (call once per frame). */
export function syncParticleBillboard(system: ParticleSystem, billboard: FacingBillboardSpriteSystem): void {
    clearBillboardSprites(billboard);
    const buffer = system.buffer;
    const posX = buffer.posX;
    const posY = buffer.posY;
    const posZ = buffer.posZ;
    const size = buffer.size;
    const scaleX = buffer.scaleX;
    const scaleY = buffer.scaleY;
    const angle = buffer.angle;
    const colR = buffer.colorR;
    const colG = buffer.colorG;
    const colB = buffer.colorB;
    const colA = buffer.colorA;
    const cellIndex = system._spriteSheet ? system._spriteSheet.cellIndex : null;

    for (let i = 0; i < buffer.alive; i++) {
        addBillboardSpriteIndex(billboard, {
            position: [posX[i]!, posY[i]!, posZ[i]!],
            sizeWorld: [size[i]! * scaleX[i]!, size[i]! * scaleY[i]!],
            color: [colR[i]!, colG[i]!, colB[i]!, colA[i]!],
            // Particle angles turn counter-clockwise on screen (Babylon.js rotates in Y-up view space), while
            // billboard rotation turns clockwise (billboard-local Y points down the screen).
            rotation: -angle[i]!,
            frame: cellIndex ? cellIndex[i]! : 0,
        });
    }
    // The modes that turn quads by direction take their directions from these same particles.
    (billboard._customShader as ParticleShader | undefined)?._captureDirections?.();
}
