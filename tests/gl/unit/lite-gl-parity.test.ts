/// <reference types="node" />
import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";

type ParityKind = "same" | "renamed" | "drift" | "option" | "n/a" | "missing";

interface ParityEntry {
    gl: string;
    lite: string | null;
    kind: ParityKind;
    note?: string;
}

function getValueExports(packageDir: string): Set<string> {
    const url = new URL(`../../../packages/${packageDir}/src/index.ts`, import.meta.url);
    const source = ts.createSourceFile("index.ts", readFileSync(url, "utf8"), ts.ScriptTarget.Latest);
    const names = new Set<string>();

    // Both barrels use explicit named re-exports and isolatedModules requires type-only markers.
    // Parse the source rather than loading either engine or building the packages.
    for (const statement of source.statements) {
        if (ts.isExportDeclaration(statement)) {
            if (statement.isTypeOnly) {
                continue;
            }
            if (!statement.exportClause || !ts.isNamedExports(statement.exportClause)) {
                throw new Error(`${packageDir} has a non-named value export; use an explicit named re-export.`);
            }
            for (const specifier of statement.exportClause.elements) {
                if (!specifier.isTypeOnly) {
                    names.add(specifier.name.text);
                }
            }
        } else if (ts.isExportAssignment(statement) || (ts.canHaveModifiers(statement) && ts.getModifiers(statement)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword))) {
            throw new Error(`${packageDir} has a direct export; use an explicit named re-export.`);
        }
    }

    return names;
}

const manifest = JSON.parse(readFileSync(new URL("./lite-gl-parity-manifest.json", import.meta.url), "utf8")) as ParityEntry[];
const glExports = getValueExports("babylon-lite-gl");
const liteExports = getValueExports("babylon-lite");

describe("Lite-GL to Lite root API parity", () => {
    it("classifies every Lite-GL value export exactly once, with no stale entries", () => {
        expect(manifest.map(({ gl }) => gl).sort(), "Update lite-gl-parity-manifest.json for added, removed, or duplicate exports.").toEqual([...glExports].sort());
    });

    it("references existing Lite value exports and documents compatibility decisions", () => {
        for (const { gl, lite, kind, note } of manifest) {
            if (lite !== null) {
                expect(liteExports.has(lite), `${gl}: ${lite} is not a Lite value export`).toBe(true);
            }

            switch (kind) {
                case "same":
                case "drift":
                    expect(lite, `${gl}: ${kind} requires identical names`).toBe(gl);
                    break;
                case "renamed":
                    expect(lite, `${gl}: renamed requires a differently named Lite export`).not.toBeNull();
                    expect(lite).not.toBe(gl);
                    break;
                case "missing":
                case "n/a":
                    expect(lite, `${gl}: ${kind} cannot name a Lite export`).toBeNull();
                    break;
                case "option":
                    break;
                default:
                    throw new Error(`${gl}: invalid parity kind ${String(kind)}`);
            }

            if (kind === "drift" || kind === "option" || kind === "n/a" || kind === "missing") {
                expect(note?.trim(), `${gl}: ${kind} requires a short explanation`).toBeTruthy();
            }
        }
    });
});
