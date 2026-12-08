import { column } from "../../particle-buffer.js";
import type { NpeBlockEvaluator } from "../npe-build.js";

/**
 * `BasicSpriteUpdateBlock` — adds a per-frame update step that advances each particle's sprite-sheet
 * cell index. Like Babylon.js `Particle.updateCellIndex`, the step reads the system's sheet when it runs, so
 * the last `SetupSpriteSheetBlock` drives it wherever that block sits in the particle chain. Without any
 * sheet, Babylon.js cell math yields `NaN`, which truncates to cell 0.
 */
export const npeBlock: NpeBlockEvaluator = {
    build(_block, ctx) {
        const system = ctx.state.system!;
        // The sheet shares this column by name, whether it builds before or after this block.
        const cellIndex = column(ctx.state.buffer!, "sprite.cellIndex", Int32Array);
        system.updateSteps.push((i) => {
            const sheet = system._spriteSheet;
            if (sheet) {
                sheet.update(i);
            } else {
                cellIndex[i] = 0;
            }
        });
    },
};
