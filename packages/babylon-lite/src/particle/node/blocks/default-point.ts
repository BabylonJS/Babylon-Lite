import type { NpeInitializer } from "../npe-build.js";
import type { ParsedParticleBlock } from "../npe-types.js";

/** Reuse the point block's unconnected defaults, including local position seeding, for every replay. */
export async function withDefaultPoint(local: boolean, apply: NpeInitializer): Promise<NpeInitializer> {
    const point: ParsedParticleBlock = { className: "PointShapeBlock", id: 0, name: "", inputs: [], serialized: {} };
    const { initialize } = local ? await import("./point-shape-local.js") : await import("./point-shape-block.js");
    return (block, ctx) => {
        initialize(point, ctx);
        apply(block, ctx);
    };
}
