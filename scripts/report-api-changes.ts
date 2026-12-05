/// <reference types="node" />

import { execFileSync } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, resolve } from "path";
import { Extractor, ExtractorConfig, ExtractorLogLevel } from "@microsoft/api-extractor";
import { format as prettierFormat, resolveConfig as resolvePrettierConfig, type Options as PrettierOptions } from "prettier";
import ts from "typescript";

type PullRequestInfo = {
    title: string;
    body: string;
};

type CallableSignature = {
    prefix: string;
    parameters: string[];
    suffix: string;
};

type ChangedApiHunk = {
    removedLines: string[];
    addedLines: string[];
    /** Same-position replacement for each removed line within its contiguous change block, when the block's counts match. */
    replacementLines: (string | undefined)[];
    /** Multiline signatures added inside one contiguous change block, joined into single lines. */
    joinedSignatures: string[];
};

const PACKAGE_NAME = "@babylonjs/lite";
const API_REPORT_FILE_NAME = "babylon-lite.api.md";
const BREAKING_MARKER = /^(?:BREAKING[ -]CHANGE:|[a-z][a-z0-9-]*(?:\([^)]+\))?!:)/m;
const COMMENT_MAX_DIFF_LENGTH = 30_000;

function run(command: string, args: string[], cwd: string, options: { allowFailure?: boolean; inheritStdio?: boolean } = {}): string {
    try {
        return (
            execFileSync(command, args, {
                cwd,
                encoding: "utf-8",
                stdio: options.inheritStdio ? "inherit" : ["ignore", "pipe", "pipe"],
            })?.trim() ?? ""
        );
    } catch (error) {
        if (options.allowFailure) {
            const output = error instanceof Error && "stdout" in error ? String((error as { stdout?: unknown }).stdout ?? "") : "";
            return output.trim();
        }
        throw error;
    }
}

function normalizeBranchRef(value: string | undefined): string {
    const branch = value?.replace(/^refs\/heads\//, "").trim();
    return branch || "master";
}

function escapeAzureVariableValue(value: string): string {
    return value.replace(/%/g, "%AZP25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

function packageDir(projectRoot: string): string {
    return resolve(projectRoot, "packages/babylon-lite");
}

function findBuiltEntryPoint(packageDir: string): string {
    // Try well-known output locations in preference order so this works for
    // both the current branch (build/index.d.ts after relocateDts) and older
    // checkouts where the output was in dist/ (e.g. the master baseline).
    for (const candidate of ["build/index.d.ts", "dist/index.d.ts"]) {
        const full = resolve(packageDir, candidate);
        if (existsSync(full)) {
            return full;
        }
    }
    throw new Error(`Cannot generate API report: no built index.d.ts found under ${packageDir} ` + `(checked build/index.d.ts and dist/index.d.ts).`);
}

function generateApiReport(projectRoot: string, outputDir: string): string {
    const currentPackageDir = packageDir(projectRoot);
    const entryPoint = findBuiltEntryPoint(currentPackageDir);
    const reportFolder = resolve(outputDir, "approved");
    const reportTempFolder = resolve(outputDir, "temp");

    mkdirSync(reportFolder, { recursive: true });
    mkdirSync(reportTempFolder, { recursive: true });

    const config = ExtractorConfig.prepare({
        configObject: {
            projectFolder: currentPackageDir,
            mainEntryPointFilePath: entryPoint,
            compiler: {
                overrideTsconfig: {
                    compilerOptions: {
                        target: "es2022",
                        module: "esnext",
                        moduleResolution: "bundler",
                        lib: ["es2022", "dom", "dom.iterable"],
                        types: ["@webgpu/types", "webxr"],
                        strict: true,
                        declaration: true,
                        skipLibCheck: true,
                    },
                    include: [entryPoint],
                },
            },
            apiReport: {
                enabled: true,
                reportFileName: "babylon-lite",
                reportFolder,
                reportTempFolder,
            },
            docModel: { enabled: false },
            tsdocMetadata: { enabled: false },
            dtsRollup: { enabled: false },
            messages: {
                compilerMessageReporting: {
                    default: { logLevel: ExtractorLogLevel.Warning },
                },
                extractorMessageReporting: {
                    default: { logLevel: ExtractorLogLevel.Warning },
                    "ae-missing-release-tag": { logLevel: ExtractorLogLevel.None },
                    "ae-undocumented": { logLevel: ExtractorLogLevel.None },
                    "ae-forgotten-export": { logLevel: ExtractorLogLevel.None },
                    "ae-unresolved-link": { logLevel: ExtractorLogLevel.None },
                    "ae-internal-missing-underscore": { logLevel: ExtractorLogLevel.Error },
                },
                tsdocMessageReporting: {
                    default: { logLevel: ExtractorLogLevel.None },
                },
            },
        },
        configObjectFullPath: undefined,
        packageJsonFullPath: resolve(currentPackageDir, "package.json"),
    });

    const result = Extractor.invoke(config, {
        localBuild: true,
        showVerboseMessages: false,
        messageCallback: (message) => {
            if (String(message.messageId).startsWith("console-api-report-")) {
                message.handled = true;
            }
        },
    });
    if (!result.succeeded) {
        throw new Error(`API Extractor failed: ${result.errorCount} errors, ${result.warningCount} warnings`);
    }

    const reportPath = resolve(reportTempFolder, API_REPORT_FILE_NAME);
    if (!existsSync(reportPath)) {
        throw new Error(`API Extractor did not write the expected report at ${reportPath}.`);
    }

    return reportPath;
}

/**
 * Run the TypeScript block inside the `.api.md` report through Prettier so the diff
 * we feed to `breakingApiLines` and post on the PR reflects semantic changes only.
 *
 * API Extractor's `apiReport` writer occasionally emits formatting quirks — e.g. when
 * trailing `@internal` members are trimmed from an interface, the closing `}` ends up
 * glued to the previous member's `;` instead of on its own line. Without normalization,
 * that whitespace-only change shows up as a removed public API line and trips the
 * breaking-change gate. Routing both the current and target reports through the same
 * Prettier config makes the comparison robust to any present or future formatting
 * wobble in the report writer.
 *
 * Failure-safe: if the fenced block can't be located, or Prettier rejects the input,
 * we leave the report untouched (and log a warning) so the script still produces a
 * diff, just with the pre-fix behavior.
 */
const TS_FENCE_PATTERN = /```ts\r?\n([\s\S]*?)\r?\n```/;

async function normalizeApiReport(reportPath: string, prettierConfig: PrettierOptions): Promise<void> {
    const raw = readFileSync(reportPath, "utf-8");
    const match = TS_FENCE_PATTERN.exec(raw);
    if (!match) {
        console.warn(`normalizeApiReport: no \`\`\`ts fence found in ${reportPath}; skipping normalization.`);
        return;
    }

    let formatted: string;
    try {
        formatted = await prettierFormat(match[1]!, { ...prettierConfig, parser: "typescript" });
    } catch (error) {
        console.warn(`normalizeApiReport: Prettier failed on ${reportPath}; skipping normalization. ${error instanceof Error ? error.message : String(error)}`);
        return;
    }

    const normalized = raw.slice(0, match.index) + "```ts\n" + formatted.trimEnd() + "\n```" + raw.slice(match.index + match[0].length);
    if (normalized !== raw) {
        writeFileSync(reportPath, normalized);
    }
}

function createBaselineWorktree(rootDir: string, targetRef: string): string {
    const worktreeDir = mkdtempSync(resolve(tmpdir(), "babylon-lite-api-baseline-"));
    run("git", ["fetch", "origin", `${targetRef}:refs/remotes/origin/${targetRef}`], rootDir, { inheritStdio: true });

    // Build the baseline at the point where this branch diverged from the target
    // branch, not at the target branch tip. Otherwise public API that landed on
    // the target branch *after* this PR branched off is reported as "removed" by
    // the PR — a false breaking-change positive for branches that are merely
    // behind (e.g. a demo-only PR that never touched the framework). The merge
    // base is the exact framework state the PR started from, so the diff reflects
    // only what this PR itself changed. Fall back to the target tip if the merge
    // base cannot be resolved (e.g. a shallow clone with unrelated histories).
    const mergeBase = run("git", ["merge-base", "HEAD", `origin/${targetRef}`], rootDir, { allowFailure: true });
    const baselineRef = mergeBase || `origin/${targetRef}`;
    run("git", ["worktree", "add", "--detach", worktreeDir, baselineRef], rootDir, { inheritStdio: true });
    return worktreeDir;
}

function removeTargetWorktree(rootDir: string, worktreeDir: string): void {
    run("git", ["worktree", "remove", "--force", worktreeDir], rootDir, { allowFailure: true, inheritStdio: true });
    rmSync(worktreeDir, { recursive: true, force: true });
}

function buildPackage(projectRoot: string, options: { installDependencies: boolean }): void {
    if (options.installDependencies) {
        run("pnpm", ["install", "--frozen-lockfile"], projectRoot, { inheritStdio: true });
    }
    run("pnpm", ["--filter", "babylon-lite", "run", "build"], projectRoot, { inheritStdio: true });
}

function diffReports(rootDir: string, targetReport: string, currentReport: string): string {
    return run("git", ["diff", "--no-index", "--unified=3", "--", targetReport, currentReport], rootDir, { allowFailure: true });
}

function normalizeApiLine(line: string): string {
    return line.trim().replace(/\s+/g, " ");
}

function isIgnorableApiLine(content: string): boolean {
    return !content || content === "}" || content.startsWith("//") || content.startsWith("/*") || content.startsWith("*");
}

function collectChangedApiHunks(diff: string): ChangedApiHunk[] {
    const hunks: ChangedApiHunk[] = [];
    let currentHunk: ChangedApiHunk | undefined;
    let blockRemoved: string[] = [];
    let blockAdded: string[] = [];
    const closeBlock = (): void => {
        const matched = blockRemoved.length === blockAdded.length;
        currentHunk?.replacementLines.push(...blockRemoved.map((_, index) => (matched ? blockAdded[index] : undefined)));
        currentHunk?.joinedSignatures.push(...joinAddedMultilineSignatures(blockAdded));
        blockRemoved = [];
        blockAdded = [];
    };

    for (const line of diff.split(/\r?\n/)) {
        if (line.startsWith("@@")) {
            closeBlock();
            currentHunk = { removedLines: [], addedLines: [], replacementLines: [], joinedSignatures: [] };
            hunks.push(currentHunk);
            continue;
        }
        if (!currentHunk || line.startsWith("+++") || line.startsWith("---")) {
            continue;
        }
        if (!line.startsWith("+") && !line.startsWith("-")) {
            closeBlock();
            continue;
        }

        const content = normalizeApiLine(line.slice(1));
        if (isIgnorableApiLine(content)) {
            continue;
        }

        if (line.startsWith("+")) {
            currentHunk.addedLines.push(content);
            blockAdded.push(content);
        } else {
            currentHunk.removedLines.push(content);
            blockRemoved.push(content);
        }
    }
    closeBlock();

    return hunks;
}

function updateDepth(character: string, depth: { angle: number; square: number; curly: number }): void {
    if (character === "<") {
        depth.angle += 1;
    } else if (character === ">" && depth.angle > 0) {
        depth.angle -= 1;
    } else if (character === "[") {
        depth.square += 1;
    } else if (character === "]" && depth.square > 0) {
        depth.square -= 1;
    } else if (character === "{") {
        depth.curly += 1;
    } else if (character === "}" && depth.curly > 0) {
        depth.curly -= 1;
    }
}

function findParameterStart(line: string): number {
    const depth = { angle: 0, square: 0, curly: 0 };

    for (let index = 0; index < line.length; index += 1) {
        const character = line[index]!;
        if (character === "(" && depth.angle === 0 && depth.square === 0 && depth.curly === 0) {
            return index;
        }
        updateDepth(character, depth);
    }

    return -1;
}

function findParameterEnd(line: string, parameterStart: number): number {
    const depth = { angle: 0, square: 0, curly: 0 };
    let parenDepth = 0;

    for (let index = parameterStart; index < line.length; index += 1) {
        const character = line[index]!;
        if (character === "(" && depth.angle === 0 && depth.square === 0 && depth.curly === 0) {
            parenDepth += 1;
        } else if (character === ")" && depth.angle === 0 && depth.square === 0 && depth.curly === 0) {
            parenDepth -= 1;
            if (parenDepth === 0) {
                return index;
            }
        } else {
            updateDepth(character, depth);
        }
    }

    return -1;
}

function splitParameters(parametersText: string): string[] {
    const parameters: string[] = [];
    const depth = { angle: 0, square: 0, curly: 0 };
    let parenDepth = 0;
    let segmentStart = 0;

    for (let index = 0; index < parametersText.length; index += 1) {
        const character = parametersText[index]!;

        if (character === "(" && depth.angle === 0 && depth.square === 0 && depth.curly === 0) {
            parenDepth += 1;
        } else if (character === ")" && depth.angle === 0 && depth.square === 0 && depth.curly === 0 && parenDepth > 0) {
            parenDepth -= 1;
        } else if (character === "," && depth.angle === 0 && depth.square === 0 && depth.curly === 0 && parenDepth === 0) {
            parameters.push(normalizeApiLine(parametersText.slice(segmentStart, index)));
            segmentStart = index + 1;
        } else {
            updateDepth(character, depth);
        }
    }

    const finalParameter = normalizeApiLine(parametersText.slice(segmentStart));
    if (finalParameter) {
        parameters.push(finalParameter);
    }

    return parameters;
}

function parseCallableSignature(line: string): CallableSignature | undefined {
    const parameterStart = findParameterStart(line);
    if (parameterStart === -1) {
        return undefined;
    }

    const parameterEnd = findParameterEnd(line, parameterStart);
    if (parameterEnd === -1) {
        return undefined;
    }

    return {
        prefix: normalizeApiLine(line.slice(0, parameterStart)),
        parameters: splitParameters(line.slice(parameterStart + 1, parameterEnd)),
        suffix: normalizeApiLine(line.slice(parameterEnd + 1)),
    };
}

const REST_PARAMETER = /^\.\.\.[A-Za-z_$][\w$]*: (.+)$/;

/** Parse one type with TypeScript; `undefined` when the text is not exactly one complete type. */
function parseTypeNode(text: string): { node: ts.TypeNode; source: ts.SourceFile } | undefined {
    const trimmed = text.trim();
    const source = ts.createSourceFile("type.ts", `type T = ${trimmed};`, ts.ScriptTarget.Latest, true);
    const statement = source.statements[0];
    if (source.statements.length !== 1 || !statement || !ts.isTypeAliasDeclaration(statement) || statement.type.getText(source) !== trimmed) {
        return undefined;
    }
    return { node: statement.type, source };
}

/** True when `node` or one of its descendants passes `test`. */
function containsTypeNode(node: ts.Node, test: (node: ts.Node) => boolean): boolean {
    return test(node) || ts.forEachChild(node, (child) => containsTypeNode(child, test) || undefined) === true;
}

const ARRAY_NAME_DECLARATION = /^(?:export )?(?:declare )?(?:type|interface|class|enum|namespace|function|const|let|var) ((?:Readonly)?Array)\b|\bas ((?:Readonly)?Array)\b/g;

/** True when TypeScript parsed `source` without syntax errors; unknown parser state counts as an error. */
function parsedCleanly(source: ts.SourceFile): boolean {
    return (source as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics?.length === 0;
}

/**
 * Local `Array`/`ReadonlyArray` bindings of one import statement, read from its parsed import clause. When the statement does
 * not parse as a single import, any `Array` word in it counts, so uncertain bindings fail closed.
 */
function importedArrayNames(statementText: string): string[] {
    const source = ts.createSourceFile("import.ts", statementText, ts.ScriptTarget.Latest, true);
    const statement = source.statements[0];
    if (source.statements.length !== 1 || !statement || !parsedCleanly(source) || !(ts.isImportDeclaration(statement) || ts.isImportEqualsDeclaration(statement))) {
        return [...statementText.matchAll(/\b(?:Readonly)?Array\b/g)].map((match) => match[0]);
    }
    const locals: string[] = [];
    if (ts.isImportEqualsDeclaration(statement)) {
        locals.push(statement.name.text);
    } else if (statement.importClause) {
        const { name, namedBindings } = statement.importClause;
        if (name) {
            locals.push(name.text);
        }
        if (namedBindings && ts.isNamespaceImport(namedBindings)) {
            locals.push(namedBindings.name.text);
        } else if (namedBindings) {
            locals.push(...namedBindings.elements.map((element) => element.name.text));
        }
    }
    return locals.filter((local) => /^(?:Readonly)?Array$/.test(local));
}

/**
 * `Array` and `ReadonlyArray` names a report declares or imports itself, anywhere in any scope; those names may not be the
 * built-in types. Imports count by their local binding names.
 */
function declaredArrayNames(report: string): Set<string> {
    const names = new Set<string>();
    let importStatement: string | undefined;
    for (const line of report.split(/\r?\n/)) {
        const content = normalizeApiLine(line);
        if (importStatement !== undefined || /^import\b/.test(content)) {
            importStatement = `${importStatement ?? ""}\n${content}`;
            if (!/;$|\bfrom\s+(?:"[^"]*"|'[^']*')$/.test(content)) {
                continue;
            }
            for (const name of importedArrayNames(importStatement)) {
                names.add(name);
            }
            importStatement = undefined;
            continue;
        }
        for (const match of content.matchAll(ARRAY_NAME_DECLARATION)) {
            names.add(match[1] ?? match[2]!);
        }
    }
    return names;
}

/**
 * A rest parameter only accepts zero arguments when its outermost type node is an array (`T[]`, `T[][]`, `Array<A | B>`);
 * tuple, generic, union and conditional rest types may require some, so they fail closed. `Array<T>` and
 * `ReadonlyArray<T>` only count when that exact name is not in `shadowedArrayNames`.
 */
function isZeroArityRestType(type: string, shadowedArrayNames: ReadonlySet<string>): boolean {
    let node = parseTypeNode(type)?.node;
    if (node && ts.isTypeOperatorNode(node) && node.operator === ts.SyntaxKind.ReadonlyKeyword) {
        node = node.type;
    }
    if (!node) {
        return false;
    }
    return (
        ts.isArrayTypeNode(node) ||
        (ts.isTypeReferenceNode(node) &&
            ts.isIdentifier(node.typeName) &&
            /^(?:Readonly)?Array$/.test(node.typeName.text) &&
            !shadowedArrayNames.has(node.typeName.text) &&
            node.typeArguments?.length === 1)
    );
}

function isOptionalParameter(parameter: string, shadowedArrayNames: ReadonlySet<string>): boolean {
    const rest = REST_PARAMETER.exec(parameter);
    return rest ? isZeroArityRestType(rest[1]!, shadowedArrayNames) : /^[A-Za-z_$][\w$]*\s*\?:/.test(parameter);
}

function isNonBreakingOptionalParameterExpansion(removedLine: string, addedLine: string, shadowedArrayNames: ReadonlySet<string>): boolean {
    const removedSignature = parseCallableSignature(removedLine);
    const addedSignature = parseCallableSignature(addedLine);

    if (!removedSignature || !addedSignature) {
        return false;
    }

    if (removedSignature.prefix !== addedSignature.prefix || removedSignature.suffix !== addedSignature.suffix) {
        return false;
    }

    if (addedSignature.parameters.length <= removedSignature.parameters.length) {
        return false;
    }

    for (let index = 0; index < removedSignature.parameters.length; index += 1) {
        if (removedSignature.parameters[index] !== addedSignature.parameters[index]) {
            return false;
        }
    }

    return addedSignature.parameters.slice(removedSignature.parameters.length).every((parameter) => isOptionalParameter(parameter, shadowedArrayNames));
}

const API_EXTRACTOR_UNDOCUMENTED_SUFFIX = /\s+\/\/ \(undocumented\)$/;

function isNonBreakingUndocumentedCommentLayoutChange(removedLine: string, addedLine: string): boolean {
    const removedHasSuffix = API_EXTRACTOR_UNDOCUMENTED_SUFFIX.test(removedLine);
    const addedHasSuffix = API_EXTRACTOR_UNDOCUMENTED_SUFFIX.test(addedLine);
    if (removedHasSuffix === addedHasSuffix) {
        return false;
    }

    return removedLine.replace(API_EXTRACTOR_UNDOCUMENTED_SUFFIX, "") === addedLine.replace(API_EXTRACTOR_UNDOCUMENTED_SUFFIX, "");
}

function isNonBreakingMultilineOptionalParameterExpansion(removedLine: string, addedLines: string[], shadowedArrayNames: ReadonlySet<string>): boolean {
    const continuedParameterIndex = addedLines.indexOf(`${removedLine},`);
    if (continuedParameterIndex === -1) {
        return false;
    }

    const appendedParameter = addedLines[continuedParameterIndex + 1];
    return appendedParameter !== undefined && isOptionalParameter(appendedParameter, shadowedArrayNames);
}

const READONLY_MEMBER_PREFIX = /^((?:(?:public|protected|static) )*)readonly /;

/**
 * Treat a property that only drops its leading `readonly` modifier as non-breaking — e.g.
 * `readonly outputTexture: RenderTarget;` → `outputTexture: RenderTarget;`. Reads still
 * type-check and TypeScript ignores `readonly` in assignability, so existing values and
 * implementations stay compatible. Only the member modifier qualifies: a `readonly T[]`
 * parameter type becoming mutable narrows what callers may pass and stays breaking.
 */
function isNonBreakingReadonlyMemberRelaxation(removedLine: string, addedLine: string): boolean {
    const removed = removedLine.replace(API_EXTRACTOR_UNDOCUMENTED_SUFFIX, "");
    return READONLY_MEMBER_PREFIX.test(removed) && removed.replace(READONLY_MEMBER_PREFIX, "$1") === addedLine.replace(API_EXTRACTOR_UNDOCUMENTED_SUFFIX, "");
}

const CONST_LITERAL_PATTERN = /^export (?:declare )?const ([A-Za-z_$][\w$]*) = (.+);$/;
const CONST_TYPED_PATTERN = /^export (?:declare )?const ([A-Za-z_$][\w$]*): (.+);$/;

/**
 * Widen a literal initializer (as it appears in an `.api.md` const line) to the
 * primitive base type the TypeScript compiler would infer for it without an
 * explicit annotation. Returns `undefined` for initializers we cannot classify
 * (object/array/enum/call expressions, etc.), which keeps the change classified
 * as breaking by default.
 */
function widenLiteralType(literal: string): string | undefined {
    const trimmed = literal.trim();
    if (/^(['"]).*\1$/.test(trimmed) || trimmed.startsWith("`")) {
        return "string";
    }
    if (trimmed === "true" || trimmed === "false") {
        return "boolean";
    }
    if (/^-?\d[\d_]*n$/.test(trimmed)) {
        return "bigint";
    }
    if (/^-?(?:0[xob][0-9a-f_]+|(?:\d[\d_]*)?\.?\d[\d_]*(?:e[+-]?\d+)?)$/i.test(trimmed)) {
        return "number";
    }
    return undefined;
}

/**
 * Treat a `const` whose only change is its literal type widening to that
 * literal's primitive base type as non-breaking — e.g.
 * `export const VERSION = "0.1.0";` → `export const VERSION: string;`. This is
 * what happens when a const that used to hold a compile-time literal is computed
 * at build time instead (its declared type widens from `"0.1.0"` to `string`).
 * Value consumers are unaffected and only the exact-literal *type* is lost, so
 * we classify it as additive rather than breaking.
 */
function isNonBreakingConstLiteralWidening(removedLine: string, addedLine: string): boolean {
    const removed = CONST_LITERAL_PATTERN.exec(removedLine);
    const added = CONST_TYPED_PATTERN.exec(addedLine);
    if (!removed || !added || removed[1] !== added[1]) {
        return false;
    }
    return widenLiteralType(removed[2]!) === added[2]!.trim();
}

const TYPE_ALIAS_PATTERN = /^export (?:declare )?type ([A-Za-z_$][\w$]*) = (.+);$/;

/** True when a type contains a template literal type, or cannot be parsed. */
function mayContainTemplateLiteral(type: string): boolean {
    const parsed = parseTypeNode(type);
    return !parsed || containsTypeNode(parsed.node, ts.isTemplateLiteralTypeNode);
}

/** Top-level union members of a type, parsed by TypeScript. An unparsable type stays one whole member. */
function splitUnionMembers(rhs: string): string[] {
    const parsed = parseTypeNode(rhs);
    if (!parsed) {
        return [rhs.trim()];
    }
    return ts.isUnionTypeNode(parsed.node) ? parsed.node.types.map((member) => member.getText(parsed.source)) : [parsed.node.getText(parsed.source)];
}

function collectSimpleUnionAliases(report: string): Map<string, Set<string>> {
    const aliases = new Map<string, Set<string>>();
    for (const line of report.split(/\r?\n/)) {
        const match = TYPE_ALIAS_PATTERN.exec(normalizeApiLine(line));
        if (!match) {
            continue;
        }
        const members = splitUnionMembers(match[2]!);
        if (members.length < 2 || members.some((member) => !/^[A-Za-z_$][\w$]*$/.test(member) || member === match[1])) {
            continue;
        }
        aliases.set(match[1]!, new Set(members));
    }
    return aliases;
}

function isEquivalentSimpleUnionAlias(removedType: string, addedType: string, aliases: Map<string, Set<string>>): boolean {
    if (!/^[A-Za-z_$][\w$]*$/.test(addedType)) {
        return false;
    }
    const aliasMembers = aliases.get(addedType);
    const removedMembers = splitUnionMembers(removedType);
    if (!aliasMembers || removedMembers.length < 2 || removedMembers.length !== aliasMembers.size) {
        return false;
    }
    return removedMembers.every((member) => /^[A-Za-z_$][\w$]*$/.test(member) && aliasMembers.has(member));
}

/**
 * Treat an exported type alias whose only change is a UNION GAINING members (none removed,
 * none re-spelled) as non-breaking — e.g.
 * `export type Attr = "a" | "b";` → `export type Attr = "a" | "b" | "c";`. Adding members to
 * a union that callers pass IN (e.g. the attribute names a ShaderMaterial accepts) is additive:
 * existing code that passes the old members still compiles. Mirrors the const-literal and
 * typed-array widening cases already classified as additive. A removed/renamed member makes the
 * removed-set no longer a subset of the added-set, so it stays breaking.
 */
function isNonBreakingUnionWidening(removedLine: string, addedLine: string): boolean {
    const removed = TYPE_ALIAS_PATTERN.exec(removedLine);
    const added = TYPE_ALIAS_PATTERN.exec(addedLine);
    if (!removed || !added || removed[1] !== added[1]) {
        return false;
    }
    // An exported alias can be returned to callers, and template members can overlap, so template-union widening stays breaking.
    if (mayContainTemplateLiteral(removed[2]!) || mayContainTemplateLiteral(added[2]!)) {
        return false;
    }
    const removedMembers = splitUnionMembers(removed[2]!);
    const addedMembers = new Set(splitUnionMembers(added[2]!));
    if (removedMembers.length < 2 || addedMembers.size <= removedMembers.length) {
        return false; // not a union, or nothing was added
    }
    return removedMembers.every((member) => addedMembers.has(member));
}

const OPTIONAL_MEMBER_PATTERN = /^([A-Za-z_$][\w$]*)\?: (.+);$/;
const INPUT_INTERFACE_NAME = /(?:Config|Options)$/;

/** Names of the interfaces whose body contains `memberLine` (normalized), in a full `.api.md` report. */
function enclosingInterfaceNames(report: string, memberLine: string): string[] {
    const names: string[] = [];
    let current: string | undefined;
    for (const line of report.split(/\r?\n/)) {
        const header = INTERFACE_HEADER_PATTERN.exec(line.trim());
        if (header) {
            current = header[1];
            continue;
        }
        if (line.startsWith("}")) {
            current = undefined;
            continue;
        }
        if (normalizeApiLine(line) === memberLine) {
            names.push(current ?? "");
        }
    }
    return names;
}

/**
 * Treat an OPTIONAL member of an input configuration interface (named `…Config` or `…Options`) whose type only GAINS
 * union members as non-breaking — e.g. `composition?: "none" | "additive";` → `composition?: "none" | "additive" | "accumulate";`
 * in `ScreenSpaceGlobalIlluminationPostProcessTaskConfig`. Callers build these objects and pass them in, so every value they
 * passed before is still accepted, as for {@link isNonBreakingParameterWidening}. Every occurrence of the member line in the
 * current report must lie in such an interface; members of other interfaces (e.g. returned task objects, whose widened
 * properties can surprise exhaustive reads) and changes without the full report stay breaking.
 */
function isNonBreakingOptionalConfigMemberWidening(removedLine: string, addedLine: string, currentReport: string): boolean {
    const removed = OPTIONAL_MEMBER_PATTERN.exec(removedLine.replace(API_EXTRACTOR_UNDOCUMENTED_SUFFIX, ""));
    const added = OPTIONAL_MEMBER_PATTERN.exec(addedLine.replace(API_EXTRACTOR_UNDOCUMENTED_SUFFIX, ""));
    if (!removed || !added || removed[1] !== added[1]) {
        return false;
    }
    // A config interface can also be returned (`getDefaults(): LoaderOptions`), and template members can overlap.
    if (mayContainTemplateLiteral(removed[2]!) || mayContainTemplateLiteral(added[2]!)) {
        return false;
    }
    const removedMembers = splitUnionMembers(removed[2]!);
    const addedMembers = new Set(splitUnionMembers(added[2]!));
    if (addedMembers.size <= removedMembers.length || !removedMembers.every((member) => addedMembers.has(member))) {
        return false;
    }
    const interfaces = enclosingInterfaceNames(currentReport, addedLine);
    return interfaces.length > 0 && interfaces.every((name) => INPUT_INTERFACE_NAME.test(name));
}

const REQUIRED_MEMBER_PATTERN = /^((?:readonly )?)([A-Za-z_$][\w$]*): (.+)$/;
const FUNCTION_PARAMETERS_HEADER = /^export (?:declare )?function ([A-Za-z_$][\w$]*)(?:<.*>)?\($/;
/** Any exported function declaration line, including one whose type parameter list wraps after `<`. */
const FUNCTION_DECLARATION_PATTERN = /^export (?:declare )?function ([A-Za-z_$][\w$]*)(?=[<(]|$)/;
const GENERIC_FUNCTION_DECLARATION = /^export (?:declare )?function [A-Za-z_$][\w$]*</;

/** Count exported function declarations (overloads) by name in a full `.api.md` report. */
function countFunctionDeclarations(report: string): Map<string, number> {
    const counts = new Map<string, number>();
    for (const line of report.split(/\r?\n/)) {
        const name = FUNCTION_DECLARATION_PATTERN.exec(normalizeApiLine(line))?.[1];
        if (name) {
            counts.set(name, (counts.get(name) ?? 0) + 1);
        }
    }
    return counts;
}
const CLOSING_SIGNATURE_LINE = /^\)(?:: (.+))?;$/;

/** True unless a closing signature line has a complete return type without a `typeof` query (type queries can read the input). */
function returnTypeMayReadInput(content: string): boolean {
    const match = CLOSING_SIGNATURE_LINE.exec(content);
    if (!match) {
        return true;
    }
    if (match[1] === undefined) {
        return false;
    }
    const parsed = parseReturnTypeNode(match[1]);
    return !parsed || containsTypeNode(parsed, ts.isTypeQueryNode);
}

/** Parse a return annotation in a function return position, so type predicates (`options is T`) parse too. */
function parseReturnTypeNode(text: string): ts.TypeNode | undefined {
    const trimmed = text.trim();
    const source = ts.createSourceFile("return.ts", `declare function f(): ${trimmed};`, ts.ScriptTarget.Latest, true);
    const statement = source.statements[0];
    if (source.statements.length !== 1 || !statement || !ts.isFunctionDeclaration(statement) || statement.type?.getText(source) !== trimmed) {
        return undefined;
    }
    return statement.type;
}
/**
 * True unless a parameter list parses cleanly and none of its parameter types contains a type query (`typeof options`).
 * A `typeof` property key such as `{ typeof: string }` is not a query, so it does not read a sibling parameter.
 */
function parametersMayReadInput(parameterLines: readonly string[]): boolean {
    const source = ts.createSourceFile("parameters.ts", `declare function f(\n${parameterLines.join("\n")}\n): void;`, ts.ScriptTarget.Latest, true);
    const statement = source.statements[0];
    if (source.statements.length !== 1 || !statement || !parsedCleanly(source) || !ts.isFunctionDeclaration(statement)) {
        return true;
    }
    return statement.parameters.some((parameter) => !parameter.type || containsTypeNode(parameter.type, ts.isTypeQueryNode));
}
const OBJECT_PARAMETER_OPENER = /^[A-Za-z_$][\w$]*\??: \{$/;

/**
 * True when `memberLine` occurs in a full `.api.md` report and every occurrence is a proven input position: a parameter
 * of a multiline exported function, or a direct member of such a parameter's inline object type. Callback parameters,
 * named types and other nested or returned types can be read by callers, so those positions fail closed.
 */
function isInputOnlyApiLine(report: string, memberLine: string): boolean {
    const scanner = ts.createScanner(ts.ScriptTarget.Latest, false);
    let occurrences = 0;
    let parameters = false;
    let depth = 0;
    let parentheses = 0;
    let angleDepth = 0;
    let squareDepth = 0;
    let inputObject = false;
    let unproven = false;
    let parameterTypeQuery = false;
    let parameterLines: string[] = [];
    let functionName: string | undefined;
    let matchedInFunction = false;
    const inputFunctionNames = new Set<string>();
    for (const line of report.split(/\r?\n/)) {
        const content = normalizeApiLine(line);
        if (content === memberLine) {
            occurrences += 1;
            if (!parameters || unproven || parentheses !== 0 || angleDepth !== 0 || squareDepth !== 0 || !(depth === 0 || (depth === 1 && inputObject))) {
                return false;
            }
            if (functionName) {
                inputFunctionNames.add(functionName);
            }
            matchedInFunction = true;
        }
        if (parameters) {
            if (line.startsWith(")")) {
                // A return type or sibling parameter that reads a parameter (`typeof options`), or a return that wraps onto
                // more lines, can expose the input.
                if (matchedInFunction && ((parameterTypeQuery && parametersMayReadInput(parameterLines)) || returnTypeMayReadInput(content))) {
                    return false;
                }
                parameters = false;
                continue;
            }
            if (depth === 0 && parentheses === 0 && angleDepth === 0 && squareDepth === 0) {
                inputObject = OBJECT_PARAMETER_OPENER.test(content);
            }
            parameterLines.push(content);
            scanner.setText(content);
            for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan()) {
                if (token === ts.SyntaxKind.OpenBraceToken) {
                    depth += 1;
                } else if (token === ts.SyntaxKind.CloseBraceToken) {
                    depth -= 1;
                } else if (token === ts.SyntaxKind.OpenParenToken) {
                    parentheses += 1;
                } else if (token === ts.SyntaxKind.CloseParenToken) {
                    parentheses -= 1;
                } else if (token === ts.SyntaxKind.LessThanToken) {
                    angleDepth += 1;
                } else if (token === ts.SyntaxKind.GreaterThanToken) {
                    angleDepth -= 1;
                } else if (token === ts.SyntaxKind.OpenBracketToken) {
                    squareDepth += 1;
                } else if (token === ts.SyntaxKind.CloseBracketToken) {
                    squareDepth -= 1;
                } else if (token === ts.SyntaxKind.TypeOfKeyword) {
                    parameterTypeQuery = true;
                } else if (token === ts.SyntaxKind.TemplateHead || token === ts.SyntaxKind.Unknown) {
                    unproven = true;
                }
                if (scanner.isUnterminated() || depth < 0 || parentheses < 0 || angleDepth < 0 || squareDepth < 0) {
                    unproven = true;
                }
            }
        } else {
            const functionHeader = FUNCTION_PARAMETERS_HEADER.exec(content);
            if (!functionHeader) {
                continue;
            }
            parameters = true;
            depth = 0;
            parentheses = 0;
            angleDepth = 0;
            squareDepth = 0;
            unproven = false;
            parameterTypeQuery = false;
            parameterLines = [];
            matchedInFunction = false;
            functionName = functionHeader[1]!;
        }
    }
    const functionOverloads = countFunctionDeclarations(report);
    return occurrences > 0 && [...inputFunctionNames].every((name) => functionOverloads.get(name) === 1);
}

/**
 * Treat a required function input that only becomes optional as non-breaking — e.g. `options: {` → `options?: {`, or
 * `brdfUrl: string;` → `brdfUrl?: string;` inside that inline options object. Every value callers passed before is still
 * accepted. The added line must be the removed line's same-position replacement in its change block, so an unrelated
 * removal elsewhere in the hunk cannot borrow it, and {@link isInputOnlyApiLine} must prove it is an input everywhere.
 */
function isNonBreakingRequiredInputRelaxation(removedLine: string, addedLine: string | undefined, currentReport: string): boolean {
    const removed = REQUIRED_MEMBER_PATTERN.exec(removedLine);
    return !!removed && `${removed[1]}${removed[2]}?: ${removed[3]}` === addedLine && isInputOnlyApiLine(currentReport, addedLine);
}

/** Split a single parameter declaration into its optional flag, runtime position, and type.
 *  Ordinary parameter names are not part of the call contract, but TypeScript's special `this`
 *  parameter is not a runtime argument and must remain distinct. Returns `undefined` for rest
 *  params (`...x: T[]`) and anything that doesn't look like `name: Type`. */
function splitParameterType(parameter: string): { optional: boolean; thisParameter: boolean; type: string } | undefined {
    if (parameter.startsWith("...")) {
        return undefined;
    }
    const match = /^([A-Za-z_$][\w$]*)(\?)?\s*:\s*([\s\S]+)$/.exec(parameter);
    if (!match) {
        return undefined;
    }
    return { optional: match[2] === "?", thisParameter: match[1] === "this", type: match[3]!.trim() };
}

interface InterfaceMember {
    optional: boolean;
    text: string;
}

interface InterfaceDeclaration {
    bases: string[];
    members: Map<string, InterfaceMember>;
}

const INTERFACE_HEADER_PATTERN = /^export (?:declare )?interface ([A-Za-z_$][\w$]*)\s*(<[^>]*>)?\s*(?:extends\s+([^{]+))?\{/;
const INTERFACE_MEMBER_PATTERN = /^(?:readonly\s+)?([A-Za-z_$][\w$]*)\s*(\?)?\s*[:(<]/;

/**
 * Index every `export interface` in a full `.api.md` report, capturing its `extends`
 * clause and its own members. Anything we cannot parse with confidence — generic
 * interfaces, generic or computed base types, index/call signatures, members that
 * Prettier wrapped across lines — is simply left out of the index, which keeps the
 * associated change classified as breaking (fail closed).
 */
function collectInterfaceDeclarations(report: string): Map<string, InterfaceDeclaration> {
    const declarations = new Map<string, InterfaceDeclaration>();
    const lines = report.split(/\r?\n/);

    for (let index = 0; index < lines.length; index += 1) {
        const header = INTERFACE_HEADER_PATTERN.exec(lines[index]!.trim());
        if (!header) {
            continue;
        }
        const [, name, typeParameters, extendsClause] = header;
        if (typeParameters) {
            continue; // generic interface — substitutability needs real type resolution
        }

        const bases = (extendsClause ?? "")
            .split(",")
            .map((base) => base.trim())
            .filter((base) => base.length > 0);
        if (bases.some((base) => !/^[A-Za-z_$][\w$]*$/.test(base))) {
            continue; // a generic/qualified base type we cannot resolve textually
        }

        const body = readInterfaceBody(lines, index);
        if (!body) {
            continue;
        }

        const members = new Map<string, InterfaceMember>();
        let parsable = true;
        for (const line of body) {
            const content = normalizeApiLine(line);
            if (isIgnorableApiLine(content)) {
                continue;
            }
            const member = INTERFACE_MEMBER_PATTERN.exec(content);
            if (!member) {
                parsable = false; // wrapped member, index/call signature, etc.
                break;
            }
            members.set(member[1]!, { optional: member[2] === "?", text: content });
        }
        if (parsable) {
            declarations.set(name!, { bases, members });
        }
    }

    return declarations;
}

/**
 * Return the lines that make up an interface body — those nested exactly one level
 * inside the declaration's braces. Returns `undefined` if the braces never balance.
 */
function readInterfaceBody(lines: string[], headerIndex: number): string[] | undefined {
    const body: string[] = [];
    let depth = 0;
    let started = false;

    for (let index = headerIndex; index < lines.length; index += 1) {
        const line = lines[index]!;
        let lineDepth = depth;
        for (const character of line) {
            if (character === "{") {
                depth += 1;
            } else if (character === "}") {
                depth -= 1;
                lineDepth = Math.min(lineDepth, depth);
            }
        }
        if (started && lineDepth >= 1) {
            body.push(line);
        }
        started = true;
        if (depth === 0) {
            return body;
        }
        if (depth < 0) {
            return undefined;
        }
    }

    return undefined;
}

/**
 * Flatten an interface's own members with everything it inherits. Returns `undefined`
 * when any type in the `extends` chain is missing from the index (e.g. an external or
 * generic type), so callers fail closed instead of assuming an empty base.
 */
function flattenInterfaceMembers(name: string, declarations: Map<string, InterfaceDeclaration>, seen = new Set<string>()): Map<string, InterfaceMember> | undefined {
    if (seen.has(name)) {
        return undefined; // cyclic extends chain
    }
    seen.add(name);

    const declaration = declarations.get(name);
    if (!declaration) {
        return undefined;
    }

    const flattened = new Map<string, InterfaceMember>();
    for (const base of declaration.bases) {
        // A copy per branch: only a genuine cycle along one path is a problem, whereas a
        // diamond (two bases sharing an ancestor) resolves perfectly well.
        const baseMembers = flattenInterfaceMembers(base, declarations, new Set(seen));
        if (!baseMembers) {
            return undefined;
        }
        for (const [memberName, member] of baseMembers) {
            flattened.set(memberName, member);
        }
    }
    for (const [memberName, member] of declaration.members) {
        flattened.set(memberName, member);
    }

    return flattened;
}

/**
 * Treat a parameter whose interface type is replaced by one that merely ADDS optional
 * members — typically via `extends` — as non-breaking. TypeScript is structural, so a
 * value of the old type is still assignable to the new one when every member the new
 * type adds is optional, meaning existing callers keep compiling.
 *
 * Example: `createTexture2DArrayFromUrls(..., options?: TextureArrayOptions)` →
 * `(..., options?: TextureArrayFromUrlsOptions)` where
 * `interface TextureArrayFromUrlsOptions extends TextureArrayOptions, ArrayLayerUploadOptions {}`
 * and `ArrayLayerUploadOptions` contributes only `invertY?` / `premultiplyAlpha?`.
 *
 * Both types are resolved from the *current* report and flattened through their whole
 * `extends` chain, so inherited members are compared for real rather than inferred from
 * the diff — the base types usually pre-date the PR and never appear in it. A required
 * added member, a re-typed shared member, or any type we cannot fully resolve stays
 * breaking.
 */
function isNonBreakingInterfaceSubstitution(removedType: string, addedType: string, declarations: Map<string, InterfaceDeclaration>): boolean {
    if (removedType === addedType || declarations.size === 0) {
        return false;
    }

    const removedMembers = flattenInterfaceMembers(removedType, declarations);
    const addedMembers = flattenInterfaceMembers(addedType, declarations);
    if (!removedMembers || !addedMembers) {
        return false;
    }

    for (const [memberName, member] of removedMembers) {
        const replacement = addedMembers.get(memberName);
        if (!replacement || replacement.text !== member.text) {
            return false; // a member was dropped or re-typed
        }
    }

    for (const [memberName, member] of addedMembers) {
        if (!removedMembers.has(memberName) && !member.optional) {
            return false; // a required member was added
        }
    }

    return true;
}

function isPlainExportedFunctionPrefix(prefix: string): boolean {
    return /^export (?:declare )?function [A-Za-z_$][\w$]*$/.test(prefix);
}

/**
 * Treat a function/method whose only change is one or more parameters WIDENING their
 * type to a union superset — every previous top-level union member is still accepted —
 * as non-breaking. Widening an input parameter is backward-compatible: existing callers
 * that passed the old type still type-check (TypeScript parameter bivariance/contravariance).
 *
 * Example: `removeFromScene(scene: SceneContext, mesh: Mesh)` →
 * `removeFromScene(scene: SceneContext, entity: Mesh | LightBase | Camera)` — `Mesh` is
 * still in the accepted set, so old calls keep compiling. The parameter NAME may change
 * (names are not part of a positional call contract). A genuine type REPLACEMENT
 * (`string` → `Color3`, where `string` is not a member of the new type) keeps the old
 * member out of the new set and so stays breaking. Mirrors {@link isNonBreakingUnionWidening}
 * for type aliases.
 *
 * A parameter whose interface type gains only optional members is also accepted, via
 * {@link isNonBreakingInterfaceSubstitution}, when the interface index is available.
 *
 * Template literal members (`on${string}`) can overlap old members, and widening a callback type's parameter breaks
 * existing callbacks, so template widening needs `soleFunction`: a plain, non-generic exported function with one
 * declaration in both reports, whose return type cannot read its inputs.
 */
function isNonBreakingParameterWidening(
    removedLine: string,
    addedLine: string,
    declarations: Map<string, InterfaceDeclaration>,
    aliases: Map<string, Set<string>>,
    soleFunction = false
): boolean {
    const removedSignature = parseCallableSignature(removedLine);
    const addedSignature = parseCallableSignature(addedLine);
    if (!removedSignature || !addedSignature) {
        return false;
    }
    if (removedSignature.prefix !== addedSignature.prefix || removedSignature.suffix !== addedSignature.suffix) {
        return false;
    }
    if (removedSignature.parameters.length === 0 || removedSignature.parameters.length !== addedSignature.parameters.length) {
        return false;
    }
    const canResolveAlias = isPlainExportedFunctionPrefix(removedSignature.prefix);
    const canResolveInterface = !removedSignature.prefix.includes("<");
    const canWidenTemplate = soleFunction && canResolveAlias && !returnTypeMayReadInput(`)${removedSignature.suffix}`);
    let widenedAtLeastOne = false;
    for (let index = 0; index < removedSignature.parameters.length; index += 1) {
        const removedParam = splitParameterType(removedSignature.parameters[index]!);
        const addedParam = splitParameterType(addedSignature.parameters[index]!);
        if (!removedParam || !addedParam || removedParam.optional !== addedParam.optional || removedParam.thisParameter !== addedParam.thisParameter) {
            return false;
        }
        if (removedParam.type === addedParam.type) {
            continue;
        }
        if (!canWidenTemplate && (mayContainTemplateLiteral(removedParam.type) || mayContainTemplateLiteral(addedParam.type))) {
            return false;
        }
        const addedMembers = new Set(splitUnionMembers(addedParam.type));
        if (
            !splitUnionMembers(removedParam.type).every((member) => addedMembers.has(member)) &&
            !(canResolveAlias && isEquivalentSimpleUnionAlias(removedParam.type, addedParam.type, aliases)) &&
            !(canResolveInterface && isNonBreakingInterfaceSubstitution(removedParam.type, addedParam.type, declarations))
        ) {
            return false; // a member was dropped/replaced → genuine breaking type change
        }
        widenedAtLeastOne = true;
    }
    // Require an actual widening so a pure parameter rename isn't silently reclassified.
    return widenedAtLeastOne;
}

function isNonBreakingVoidToUnsubscribe(removedLine: string, addedLine: string): boolean {
    const removedSignature = parseCallableSignature(removedLine);
    const addedSignature = parseCallableSignature(addedLine);
    if (
        !removedSignature ||
        !addedSignature ||
        removedSignature.prefix !== addedSignature.prefix ||
        !isPlainExportedFunctionPrefix(removedSignature.prefix) ||
        removedSignature.suffix !== ": void;" ||
        addedSignature.suffix !== ": () => void;" ||
        removedSignature.parameters.length !== addedSignature.parameters.length
    ) {
        return false;
    }

    return removedSignature.parameters.every((parameter, index) => {
        const removedParam = splitParameterType(parameter);
        const addedParam = splitParameterType(addedSignature.parameters[index]!);
        return (
            !!removedParam &&
            !!addedParam &&
            removedParam.optional === addedParam.optional &&
            removedParam.thisParameter === addedParam.thisParameter &&
            removedParam.type === addedParam.type
        );
    });
}

/**
 * The TypedArray / buffer-view types that TypeScript 5.7 made generic over their
 * backing buffer (`Float32Array` → `Float32Array<TArrayBuffer extends ArrayBufferLike>`).
 * Older TypeScript libs render these without a type argument, so when the API-report
 * baseline is built from a merge base that predates the TS bump, every typed-array
 * member shows up as a removed/changed line (`Float32Array` ↔ `Float32Array<ArrayBuffer>`).
 * That is a pure rendering change, not a public API break.
 */
const GENERIC_TYPED_ARRAY_NAMES = [
    "Int8Array",
    "Uint8Array",
    "Uint8ClampedArray",
    "Int16Array",
    "Uint16Array",
    "Int32Array",
    "Uint32Array",
    "Float16Array",
    "Float32Array",
    "Float64Array",
    "BigInt64Array",
    "BigUint64Array",
];

const GENERIC_TYPED_ARRAY_PATTERN = new RegExp(`\\b(${GENERIC_TYPED_ARRAY_NAMES.join("|")})<\\s*(?:ArrayBuffer|ArrayBufferLike)\\s*>`, "g");

/**
 * Drop the *implicit/default* buffer type argument from TypedArray types so two reports
 * compare equal regardless of which TypeScript lib emitted them (e.g.
 * `Float32Array<ArrayBuffer>` → `Float32Array`). Only `ArrayBuffer` / `ArrayBufferLike`
 * — the argument inferred for an ordinary, non-shared typed array — is stripped. An
 * explicit non-default backing buffer such as `SharedArrayBuffer` is left intact so a
 * deliberate `Float32Array<ArrayBuffer>` → `Float32Array<SharedArrayBuffer>` change still
 * reads as a real (breaking) API change.
 */
function normalizeTypedArrayGenerics(line: string): string {
    return line.replace(GENERIC_TYPED_ARRAY_PATTERN, "$1");
}

/**
 * Treat a member whose only change is a TypedArray gaining or losing its TS 5.7 *default*
 * buffer type argument (e.g. `Float32Array` ↔ `Float32Array<ArrayBuffer>`) as non-breaking.
 * The runtime type is unchanged; only the lib's textual rendering differs. A change to a
 * non-default backing buffer (e.g. `SharedArrayBuffer`) is not normalized and stays breaking.
 */
function isNonBreakingTypedArrayGenericWidening(removedLine: string, addedLine: string): boolean {
    if (removedLine === addedLine) {
        return false;
    }
    return normalizeTypedArrayGenerics(removedLine) === normalizeTypedArrayGenerics(addedLine);
}

/**
 * Join each multiline signature added within one change block into one line, so the single-line
 * signature rules still apply when API Extractor wraps a longer declaration. Only flat
 * parameter lists qualify: inline object parameters (`{`) are left alone.
 */
function joinAddedMultilineSignatures(addedLines: string[]): string[] {
    const joined: string[] = [];
    for (let start = 0; start < addedLines.length; start += 1) {
        const header = addedLines[start]!;
        if (!FUNCTION_PARAMETERS_HEADER.test(header)) {
            continue;
        }
        const parameters: string[] = [];
        for (let index = start + 1; index < addedLines.length; index += 1) {
            const line = addedLines[index]!;
            if (line.startsWith(")")) {
                joined.push(`${header}${parameters.join(", ")}${line}`);
                break;
            }
            if (line.includes("{")) {
                break;
            }
            parameters.push(line.replace(/,$/, ""));
        }
    }
    return joined;
}

/**
 * Classify the removed public API lines in `diff` that are genuinely breaking.
 *
 * `currentReport` is the full text of the PR's `.api.md`. It lets the interface
 * classifier resolve `extends` chains — the base types usually pre-date the PR and so
 * never appear in the diff. `targetReport` is the base branch's `.api.md`; together they prove a
 * wrapped function has a single declaration. Omitting either only makes the gate stricter.
 */
export function breakingApiLines(diff: string, currentReport = "", targetReport = ""): string[] {
    const hunks = collectChangedApiHunks(diff);
    const addedLines = hunks.flatMap((hunk) => hunk.addedLines);
    // A wrapped signature is only compared as a whole when both reports prove it is the function's sole declaration:
    // with overloads, widening one signature can change which overload a call resolves to. Generic signatures are
    // excluded too, because widening an inference site (e.g. `value: T` → `value: T | unknown`) can change inference.
    const currentCounts = countFunctionDeclarations(currentReport);
    const targetCounts = countFunctionDeclarations(targetReport);
    const singleDeclaration = (line: string): string | undefined => {
        const name = FUNCTION_DECLARATION_PATTERN.exec(line)?.[1];
        return name && !GENERIC_FUNCTION_DECLARATION.test(line) && currentCounts.get(name) === 1 && targetCounts.get(name) === 1 ? name : undefined;
    };
    const joinedSignatures = hunks.flatMap((hunk) => hunk.joinedSignatures).filter((signature) => singleDeclaration(signature));
    const declarations = collectInterfaceDeclarations(currentReport);
    const aliases = collectSimpleUnionAliases(currentReport);
    const shadowedArrayNames = new Set([...declaredArrayNames(currentReport), ...declaredArrayNames(targetReport)]);

    return hunks.flatMap((hunk) =>
        hunk.removedLines.filter(
            (removedLine, index) =>
                !isNonBreakingRequiredInputRelaxation(removedLine, hunk.replacementLines[index], currentReport) &&
                !hunk.addedLines.some(
                    (addedLine) =>
                        isNonBreakingUndocumentedCommentLayoutChange(removedLine, addedLine) ||
                        isNonBreakingReadonlyMemberRelaxation(removedLine, addedLine) ||
                        isNonBreakingOptionalConfigMemberWidening(removedLine, addedLine, currentReport)
                ) &&
                !isNonBreakingMultilineOptionalParameterExpansion(removedLine, hunk.addedLines, shadowedArrayNames) &&
                ![...addedLines, ...joinedSignatures.filter((signature) => singleDeclaration(signature) === singleDeclaration(removedLine))].some(
                    (addedLine) =>
                        isNonBreakingOptionalParameterExpansion(removedLine, addedLine, shadowedArrayNames) ||
                        isNonBreakingParameterWidening(removedLine, addedLine, declarations, aliases, singleDeclaration(removedLine) !== undefined) ||
                        isNonBreakingVoidToUnsubscribe(removedLine, addedLine) ||
                        isNonBreakingConstLiteralWidening(removedLine, addedLine) ||
                        isNonBreakingUnionWidening(removedLine, addedLine) ||
                        isNonBreakingTypedArrayGenericWidening(removedLine, addedLine)
                )
        )
    );
}

function truncateDiff(diff: string): string {
    if (diff.length <= COMMENT_MAX_DIFF_LENGTH) {
        return diff;
    }

    return `${diff.slice(0, COMMENT_MAX_DIFF_LENGTH)}\n\n... diff truncated for GitHub comment length ...`;
}

function formatComment(diff: string, breakingLines: string[]): string {
    if (!diff) {
        return "**API Report**: No public API changes detected.";
    }

    const lines = ["## API Changes", "", `API Extractor detected public API changes for \`${PACKAGE_NAME}\`.`];

    if (breakingLines.length > 0) {
        lines.push("", "**Potentially breaking changes detected.** Removed or changed public API lines:", "");
        for (const line of breakingLines.slice(0, 20)) {
            lines.push(`- \`${line.replace(/`/g, "\\`")}\``);
        }
        if (breakingLines.length > 20) {
            lines.push(`- ...and ${breakingLines.length - 20} more removed/changed lines.`);
        }
    } else {
        lines.push("", "No removed public API lines were detected; this appears to be additive.");
    }

    lines.push("", "<details>", "<summary>API Extractor diff</summary>", "", "```diff", truncateDiff(diff), "```", "", "</details>");

    return lines.join("\n");
}

function getPullRequestFromEnv(): PullRequestInfo | undefined {
    if (!process.env.PR_TITLE && !process.env.PR_BODY) {
        return undefined;
    }

    return {
        title: process.env.PR_TITLE ?? "",
        body: process.env.PR_BODY ?? "",
    };
}

async function getPullRequestFromGitHub(): Promise<PullRequestInfo | undefined> {
    const repository = process.env.GITHUB_REPOSITORY;
    const pullRequestNumber = process.env.PR_NUMBER;
    const token = process.env.GITHUB_TOKEN;

    if (!repository || !pullRequestNumber || !token) {
        return undefined;
    }

    const response = await fetch(`https://api.github.com/repos/${repository}/pulls/${pullRequestNumber}`, {
        headers: {
            accept: "application/vnd.github+json",
            authorization: `Bearer ${token}`,
            "user-agent": "babylon-lite-api-report-check",
        },
    });

    if (!response.ok) {
        throw new Error(`Failed to read PR metadata from GitHub: ${response.status} ${response.statusText}`);
    }

    const pullRequest = (await response.json()) as { title?: unknown; body?: unknown };
    return {
        title: typeof pullRequest.title === "string" ? pullRequest.title : "",
        body: typeof pullRequest.body === "string" ? pullRequest.body : "",
    };
}

async function hasBreakingMarkerInPullRequest(): Promise<boolean> {
    const pullRequest = getPullRequestFromEnv() ?? (await getPullRequestFromGitHub());
    if (!pullRequest) {
        return false;
    }

    return BREAKING_MARKER.test(`${pullRequest.title}\n\n${pullRequest.body}`);
}

async function main(): Promise<void> {
    const rootDir = resolve(__dirname, "..");
    const targetBranch = normalizeBranchRef(process.env.SYSTEM_PULLREQUEST_TARGETBRANCH ?? process.env.API_REPORT_TARGET_BRANCH);
    const outputDir = resolve(rootDir, "test-results/api-report");
    const currentOutputDir = resolve(outputDir, "current");
    const targetOutputDir = resolve(outputDir, "target");
    const commentPath = process.env.API_REPORT_COMMENT_PATH ?? resolve(outputDir, "api-report-comment.md");
    let targetWorktree = "";

    console.log(`Generating API report comparison against ${targetBranch}.`);
    rmSync(outputDir, { recursive: true, force: true });
    mkdirSync(outputDir, { recursive: true });

    try {
        // Resolve the Prettier config once, from a real file path inside the current repo, so
        // both reports get normalized with identical options. Prettier's `resolveConfig` requires
        // a file path (not a directory) — it starts the upward search at `dirname(path)`. We use
        // this script itself as the anchor so the resolved config tracks the *current* branch,
        // never the target worktree (otherwise a `.prettierrc` change between branches could
        // reintroduce formatting-only diffs).
        const prettierConfig = (await resolvePrettierConfig(resolve(__dirname, "report-api-changes.ts"))) ?? {};

        console.log("Building current branch package...");
        buildPackage(rootDir, { installDependencies: false });
        const currentReport = generateApiReport(rootDir, currentOutputDir);
        await normalizeApiReport(currentReport, prettierConfig);

        console.log(`Building baseline package from the merge base with origin/${targetBranch}...`);
        targetWorktree = createBaselineWorktree(rootDir, targetBranch);
        buildPackage(targetWorktree, { installDependencies: true });
        const targetReport = generateApiReport(targetWorktree, targetOutputDir);
        await normalizeApiReport(targetReport, prettierConfig);

        const diff = diffReports(rootDir, targetReport, currentReport);
        const breakingLines = breakingApiLines(diff, readFileSync(currentReport, "utf-8"), readFileSync(targetReport, "utf-8"));
        const comment = formatComment(diff, breakingLines);

        mkdirSync(dirname(commentPath), { recursive: true });
        writeFileSync(commentPath, comment, "utf-8");
        console.log(comment);

        const hasApiChanges = diff.length > 0;
        console.log(`##vso[task.setvariable variable=POST_API_COMMENT]${hasApiChanges ? "true" : "false"}`);
        console.log(`##vso[task.setvariable variable=API_COMMENT_BODY]${escapeAzureVariableValue(comment)}`);

        if (breakingLines.length > 0 && !(await hasBreakingMarkerInPullRequest())) {
            console.error(
                "API Extractor detected removed or changed public API lines, but the PR title or description does not contain a breaking-change marker. " +
                    "Add a Conventional Commit breaking marker such as 'feat!: ...' or a 'BREAKING CHANGE:' footer."
            );
            process.exitCode = 1;
        }
    } finally {
        if (targetWorktree) {
            removeTargetWorktree(rootDir, targetWorktree);
        }
    }
}

if (require.main === module) {
    void main();
}
