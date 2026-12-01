/**
 * Build Bundle Demo (singular) — build ONE demo by slug for fast iteration,
 * instead of rebuilding every demo via `build-bundle-demos.ts`.
 *
 * Usage:
 *   npx tsx scripts/build-bundle-demo.ts <slug> [--measure] [--debug]
 *   pnpm build:bundle-demo <slug> [--measure] [--debug]
 *
 * Examples:
 *   pnpm build:bundle-demo platformer            # build just the platformer bundle
 *   pnpm build:bundle-demo platformer --debug    # unminified bundle + source map
 *   pnpm build:bundle-demo platformer --measure  # also refresh its manifest size
 *
 * The `--measure` flag runs the headless size measurement (slow; needs a
 * browser) and updates this demo's entry in demos-manifest.json. Omit it for
 * the fastest edit → rebuild → refresh loop in the dev server.
 */
import { buildSingleDemo } from "./bundle-demos-core";

const args = process.argv.slice(2);
const measure = args.includes("--measure");
const debug = args.includes("--debug");
if (measure && debug) {
    // Debug bundles are unminified; measuring them would overwrite the published size badge with the wrong artifact.
    console.error("--measure and --debug cannot be combined.");
    process.exit(1);
}
const slug = args.find((a) => !a.startsWith("--"));

if (!slug) {
    console.error("Usage: tsx scripts/build-bundle-demo.ts <slug> [--measure] [--debug]");
    process.exit(1);
}

buildSingleDemo(slug, { measure, debug }).catch((err) => {
    console.error(err);
    process.exit(1);
});
