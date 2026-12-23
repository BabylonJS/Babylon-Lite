/**
 * Lite error-string optimization Vite plugin.
 *
 * Developer-facing `throw new Error("…")` messages are pure overhead in a shipped bundle: the
 * verbose English text is dead weight unless an error actually fires, and it gzips poorly. This
 * plugin moves that text out of the hot path.
 *
 * At build time it rewrites qualifying `throw new Error(<string|template>)` sites to
 * `ThrowLiteError(code, …interpArgs)` (see `src/lite-error.ts`) and gathers every original
 * message into a single generated `code → message` table that replaces the placeholder body of
 * `src/error-messages.ts`. That table is its own module/chunk and is only pulled in when the app
 * references a decoding entry point — `enableErrorDecoding()` (global decoder) or `decodeError()`
 * (on-demand, single caught error) — so by default the bundle ships numeric codes, not prose.
 *
 * Determinism: codes are assigned in a stable compatibility order during `buildStart`: core
 * files, established compute files, accessibility files, then opt-in feature tiers in order of
 * introduction; each tier uses relative file path and source position. This is independent of
 * Vite's parallel per-module `transform` ordering, so the same source always yields the same
 * codes and table.
 *
 * Rewrite rules:
 *   - Only `new Error(stringLiteral | template)` is rewritten (static messages); dynamic/`Error`
 *     subclasses and non-string args are left untouched.
 *   - Every qualifying file is rewritten, even one with a single short throw. In a consumer
 *     bundle, Rollup can combine module imports and share the helper, so source-level import
 *     length does not reliably predict shipped bytes. Module-granular output can retain the
 *     imports, and a bundle that otherwise did not need the helper can grow.
 *   - `transform` re-parses the module Vite hands it and zips throws (in source order) with the
 *     codes assigned in `buildStart`, so it never relies on cross-pass byte offsets.
 */
import { type Plugin } from "vite";
import * as fs from "node:fs";
import * as path from "node:path";
import ts from "typescript";

interface Candidate {
    /** Replace [start, end) of the source (the `throw new Error(...)` expression). */
    start: number;
    end: number;
    /** Source for the table entry, e.g. `() => "msg"` or `(a0) => `msg ${a0}``. */
    tableFnSource: string;
    /** Argument expression source texts forwarded at the call site. */
    argTexts: string[];
}

interface FilePlan {
    /** Codes assigned to each rewritten throw, in source order. */
    codes: number[];
    /** Relative POSIX import specifier to `lite-error.js`. */
    importSpecifier: string;
}

const HELPER_BASENAMES = new Set(["lite-error.ts", "error-messages.ts", "enable-error-decoding.ts"]);

function walkTsFiles(root: string): string[] {
    const out: string[] = [];
    const stack = [root];
    while (stack.length) {
        const dir = stack.pop()!;
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                stack.push(full);
            } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts") && !entry.name.endsWith(".test.ts")) {
                out.push(full);
            }
        }
    }
    return out;
}

function liteErrorFileRank(root: string, file: string): number {
    const relative = path.relative(root, file).replace(/\\/g, "/");
    // Opt-in feature errors must not renumber core errors and grow consumers that never import them.
    // Each later feature takes a new tier, so it cannot renumber an established opt-in feature either.
    if (
        relative === "compute/compute-task-readback.ts" ||
        relative === "compute/compute-timestamp-task.ts" ||
        relative === "compute/storage-buffer-clear-task.ts" ||
        relative === "engine/engine-gpu-events.ts"
    ) {
        // Direct-submission readback, buffer clears, timestamps and GPU error capture.
        return 15;
    }
    if (relative === "physics/havok-thin-creation-error.ts") {
        return 14;
    }
    if (relative === "physics/havok-parented-teleport.ts") {
        return 13;
    }
    if (relative === "physics/havok-thin-teleport-disabled.ts") {
        return 12;
    }
    if (relative === "physics/havok-thin-teleport.ts") {
        // Append thin-only diagnostics after the established rollback error, in source order.
        return 11;
    }
    if (relative === "physics/havok-native-pose.ts") {
        return 10;
    }
    if (relative === "physics/havok-parented-bodies.ts" || relative === "physics/havok-events.ts") {
        return 9;
    }
    if (relative === "texture/read-texture-pixels.ts") {
        return 8;
    }
    if (/^loader-gltf\/(?:gltf-(?:ext-)?neural-texture|neural-)/.test(relative) || relative === "material/pbr/fragments/neural-texture-fragment.ts") {
        return 7;
    }
    if (relative.startsWith("post-process/screen-space-reflection") || relative === "frame-graph/depth-pyramid.ts") {
        return 6;
    }
    if (relative === "post-process/taa-geometry.ts" || relative === "post-process/ssao/ssao-taa.ts") {
        return 5;
    }
    if (relative === "post-process/glow.ts" || relative.startsWith("material/glow/")) {
        return 4;
    }
    if (
        relative === "frame-graph/enable-geometry-velocity.ts" ||
        relative.startsWith("post-process/ssao") ||
        relative.startsWith("material/geometry-deformation") ||
        relative.startsWith("material/pbr/pbr-geometry-velocity") ||
        relative === "material/plugin/dynamic-pbr-bindings.ts"
    ) {
        return 3;
    }
    if (relative.startsWith("accessibility/") || relative === "scene/scene-change.ts") {
        return 2;
    }
    return relative.startsWith("compute/") || relative.startsWith("resource/compute-storage-") ? 1 : 0;
}

export function isDeferredLiteErrorFile(root: string, file: string): boolean {
    return liteErrorFileRank(root, file) !== 0;
}

export function compareLiteErrorFiles(root: string, a: string, b: string): number {
    return liteErrorFileRank(root, a) - liteErrorFileRank(root, b) || a.localeCompare(b);
}

/** Re-escape already-cooked template text so it can be embedded inside a new template literal. */
function escapeForTemplate(cooked: string): string {
    return cooked.replace(/\\/g, "\\\\").replace(/`/g, "\\`").replace(/\$\{/g, "\\${");
}

/** Inspect one `throw new Error(<arg>)`; return a rewrite candidate, or null to leave it as-is. */
function candidateFor(node: ts.ThrowStatement, sf: ts.SourceFile): Candidate | null {
    const expr = node.expression;
    if (!ts.isNewExpression(expr) || !ts.isIdentifier(expr.expression) || expr.expression.text !== "Error") {
        return null;
    }
    const args = expr.arguments;
    if (!args || args.length !== 1) {
        return null;
    }
    const arg = args[0];
    if (!arg) {
        return null;
    }

    let tableFnSource: string;
    const argTexts: string[] = [];

    if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) {
        tableFnSource = `() => ${JSON.stringify(arg.text)}`;
    } else if (ts.isTemplateExpression(arg)) {
        let body = escapeForTemplate(arg.head.text);
        arg.templateSpans.forEach((span, i) => {
            argTexts.push(span.expression.getText(sf));
            body += `\${a${i}}` + escapeForTemplate(span.literal.text);
        });
        const params = argTexts.map((_, i) => `a${i}`).join(", ");
        tableFnSource = `(${params}) => \`${body}\``;
    } else {
        return null;
    }

    const start = node.getStart(sf);
    const end = expr.getEnd();

    return { start, end, tableFnSource, argTexts };
}

/** Collect rewrite candidates from a module's source, in source order. */
function collectCandidates(text: string, fileName: string): Candidate[] {
    const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const candidates: Candidate[] = [];
    const visit = (node: ts.Node): void => {
        if (ts.isThrowStatement(node)) {
            const c = candidateFor(node, sf);
            if (c) {
                candidates.push(c);
            }
        }
        ts.forEachChild(node, visit);
    };
    visit(sf);
    return candidates;
}

export function liteErrorPlugin(srcRoot = path.resolve(__dirname, "../packages/babylon-lite/src")): Plugin {
    const liteErrorFile = path.join(srcRoot, "lite-error.ts");
    const errorMessagesFile = path.join(srcRoot, "error-messages.ts");

    const plans = new Map<string, FilePlan>(); // normalized abs path -> plan
    let tableModuleSource = "";

    const normalize = (id: string): string => {
        const queryStart = id.indexOf("?");
        return path.resolve(queryStart === -1 ? id : id.slice(0, queryStart)).replace(/\\/g, "/");
    };

    return {
        name: "lite-error",
        enforce: "pre",

        buildStart() {
            plans.clear();
            const files = walkTsFiles(srcRoot).sort((a, b) => compareLiteErrorFiles(srcRoot, a, b));
            const tableEntries: string[] = [];
            let nextCode = 0;

            for (const file of files) {
                if (HELPER_BASENAMES.has(path.basename(file))) {
                    continue;
                }
                const candidates = collectCandidates(fs.readFileSync(file, "utf8"), file);
                if (candidates.length === 0) {
                    continue;
                }

                let rel = path.relative(path.dirname(file), liteErrorFile).replace(/\\/g, "/").replace(/\.ts$/, ".js");
                if (!rel.startsWith(".")) {
                    rel = "./" + rel;
                }
                const codes = candidates.map((c) => {
                    const code = nextCode++;
                    tableEntries.push(`/*${code}*/ ${c.tableFnSource},`);
                    return code;
                });
                plans.set(normalize(file), { codes, importSpecifier: rel });
            }

            tableModuleSource =
                `/* GENERATED by scripts/lite-error-plugin.ts — do not edit. */\n` +
                `const T: Array<(...a: any[]) => string> = [\n${tableEntries.join("\n")}\n];\n` +
                `export function decodeLiteError(code: number, args: readonly unknown[]): string {\n` +
                `    const fn = T[code];\n` +
                `    return fn ? fn(...args) : \`Error #\${code}\`;\n` +
                `}\n`;
        },

        transform(code, id) {
            const norm = normalize(id);

            if (norm === normalize(errorMessagesFile)) {
                return { code: tableModuleSource, map: null };
            }

            const plan = plans.get(norm);
            if (!plan) {
                return null;
            }

            // Re-parse what Vite handed us and zip with the codes assigned in buildStart (same
            // deterministic source order), so offsets always come from THIS module text.
            const candidates = collectCandidates(code, id);
            if (candidates.length !== plan.codes.length) {
                this.error(`lite-error: throw count drift in ${id} (saw ${candidates.length}, planned ${plan.codes.length})`);
            }

            let out = code;
            for (let i = candidates.length - 1; i >= 0; i--) {
                const c = candidates[i];
                const errorCode = plan.codes[i];
                if (!c || errorCode === undefined) {
                    this.error(`lite-error: missing rewrite candidate ${i} in ${id}`);
                }
                const callArgs = c.argTexts.length ? ", " + c.argTexts.join(", ") : "";
                const replacement = `ThrowLiteError(${errorCode}${callArgs})`;
                out = out.slice(0, c.start) + replacement + out.slice(c.end);
            }
            out = `import { ThrowLiteError } from "${plan.importSpecifier}";\n` + out;

            return { code: out, map: null };
        },
    };
}
