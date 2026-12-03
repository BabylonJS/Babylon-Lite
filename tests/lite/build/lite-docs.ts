import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { parseFeatureComparison } from "../../../scripts/gen-feature-comparison.js";

const SKIP_MARKER = /^\s*<!-- docs-check:skip(?:\s+.*?)?\s+-->\s*$/;

export function checkLiteDocs(root: string, declarationPath: string, docsDir = resolve(root, "docs/lite")): { snippets: number; diagnostics: string; featureMismatches: string[] } {
    const declarationFile = declarationPath.replaceAll("\\", "/");
    const sources = new Map<string, { docPath: string; code: string }>();
    const importErrors: string[] = [];
    for (const name of readdirSync(docsDir).filter((entry) => entry.endsWith(".md"))) {
        const docPath = resolve(docsDir, name);
        const lines = readFileSync(docPath, "utf8").split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
            const opening = /^( {0,3})(`{3,}|~{3,})[ \t]*(\S*)/.exec(lines[i]!);
            if (!opening) {
                continue;
            }
            const indent = opening[1];
            const fence = opening[2]!;
            const language = opening[3]!;
            const start = i + 1;
            const closing = new RegExp(`^ {0,3}${fence[0]}{${fence.length},}[ \\t]*$`);
            while (++i < lines.length && !closing.test(lines[i]!)) {
                // Skip everything inside the fence, including any nested fence of another language.
            }
            if (i === lines.length) {
                throw new Error(`${docPath}:${start}: unclosed code fence`);
            }
            const preceding = lines[start - 2]?.trim() || lines[start - 3] || "";
            if (indent || !["ts", "typescript", "tsx"].includes(language) || SKIP_MARKER.test(preceding)) {
                continue;
            }
            const code = "\n".repeat(start) + lines.slice(start, i).join("\n");
            const workspaceImports = ts.preProcessFile(code, true, true).importedFiles.filter(({ fileName }) => /^babylon-lite(?:\/|$)/.test(fileName));
            if (workspaceImports.length) {
                for (const { fileName, pos } of workspaceImports) {
                    const line = code.slice(0, pos).split("\n").length;
                    importErrors.push(`${docPath}:${line}: use @babylonjs/lite instead of the workspace-only import "${fileName}".`);
                }
                continue;
            }
            // Resolve third-party dependencies as the lab does; keep each block its own module.
            // TypeScript passes forward-slash paths to getSourceFile, including on Windows.
            const virtualPath = resolve(root, "lab", `${name}-${start}.${language === "tsx" ? "tsx" : "ts"}`).replaceAll("\\", "/");
            sources.set(virtualPath, { docPath, code });
        }
    }

    const options: ts.CompilerOptions = {
        noEmit: true,
        strict: true,
        skipLibCheck: true,
        noUncheckedSideEffectImports: true,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        moduleDetection: ts.ModuleDetectionKind.Force,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
        types: ["node", "@webgpu/types", "webxr"],
        paths: { "@babylonjs/lite": [declarationFile] },
    };
    const host = ts.createCompilerHost(options);
    host.getCurrentDirectory = () => root.replaceAll("\\", "/");
    const getSourceFile = host.getSourceFile;
    host.getSourceFile = (fileName, ...args) => {
        const source = sources.get(fileName);
        return source ? ts.createSourceFile(fileName, source.code, args[0]) : getSourceFile(fileName, ...args);
    };
    const program = ts.createProgram([declarationFile, ...sources.keys()], options, host);
    const compilerErrors = ts.getPreEmitDiagnostics(program).map((diagnostic) => {
        const message = `TS${diagnostic.code}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")}`;
        if (!diagnostic.file || diagnostic.start === undefined) {
            return message;
        }
        const { file, start } = diagnostic;
        const { line, character } = file.getLineAndCharacterOfPosition(start);
        return `${sources.get(file.fileName)?.docPath ?? file.fileName}:${line + 1}:${character + 1}: ${message}`;
    });
    const diagnostics = [...importErrors, ...compilerErrors].join("\n");

    const checker = program.getTypeChecker();
    const declaration = program.getSourceFile(declarationFile);
    const module = declaration && checker.getSymbolAtLocation(declaration);
    if (!module) {
        throw new Error(`Could not read the public exports from ${declarationPath}`);
    }
    const publicExports = new Set(checker.getExportsOfModule(module).map(({ name }) => name));
    const comparison = readFileSync(resolve(root, "lab/lite/docs/feature-comparison.html"), "utf8");
    const featureMismatches = parseFeatureComparison(comparison).flatMap(({ rows }) =>
        rows.flatMap(({ feature, lite, liteExports }) => {
            const exported = liteExports.filter((name) => publicExports.has(name));
            const missing = liteExports.filter((name) => !publicExports.has(name));
            if (lite === "—" && exported.length) {
                return `${feature} is marked unavailable but exports ${exported.join(", ")}.`;
            }
            if ((lite === "✅" || lite === "⚡") && missing.length) {
                return `${feature} lists missing exports: ${missing.join(", ")}.`;
            }
            return [];
        })
    );
    return { snippets: sources.size, diagnostics, featureMismatches };
}
