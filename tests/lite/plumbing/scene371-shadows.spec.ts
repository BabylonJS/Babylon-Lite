import pngjs from "pngjs";
import { test, expect } from "../parity/parity-fixtures";

const { PNG } = pngjs;
const TEST_PAGE = "/lite/scene371.html";

interface Component {
    pixels: number;
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
}

interface Region {
    left: number;
    top: number;
    right: number;
    bottom: number;
}

const CUBE_FACE_REGIONS: readonly Region[] = [
    { left: 330, top: 410, right: 450, bottom: 510 },
    { left: 590, top: 270, right: 680, bottom: 410 },
    { left: 770, top: 165, right: 850, bottom: 285 },
];

const SHADOW_CORE_REGIONS: readonly Region[] = [
    { left: 650, top: 180, right: 735, bottom: 225 },
    { left: 480, top: 280, right: 550, bottom: 330 },
];

async function captureFogDisabled(page: import("@playwright/test").Page, query: string): Promise<Buffer> {
    await page.goto(`${TEST_PAGE}?seekTime=0&shadowProbe=1&volumeSize=standard&telemetry=1&${query}`);
    await page.waitForFunction(() => {
        const data = document.querySelector("canvas")?.dataset;
        return data?.ready === "true" || !!data?.error;
    });
    expect(await page.locator("canvas").getAttribute("data-error")).toBeNull();
    const firstFrame = Number(await page.locator("canvas").getAttribute("data-frames"));
    await page.locator("#fogToggle").click();
    await page.waitForFunction((frame) => {
        const data = document.querySelector("canvas")?.dataset;
        return data?.fogEnabled === "false" && Number(data.frames) >= frame + 4;
    }, firstFrame);
    return page.locator("canvas").screenshot();
}

function shadowComponents(reference: Buffer, actual: Buffer): Component[] {
    const baseline = PNG.sync.read(reference);
    const image = PNG.sync.read(actual);
    expect([image.width, image.height]).toEqual([baseline.width, baseline.height]);
    const { width, height } = image;
    const mask = new Uint8Array(width * height);
    for (let y = 70; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const offset = (y * width + x) * 4;
            const before = baseline.data[offset]! * 0.2126 + baseline.data[offset + 1]! * 0.7152 + baseline.data[offset + 2]! * 0.0722;
            const after = image.data[offset]! * 0.2126 + image.data[offset + 1]! * 0.7152 + image.data[offset + 2]! * 0.0722;
            if (before - after > 20) {
                mask[y * width + x] = 1;
            }
        }
    }

    const visited = new Uint8Array(mask.length);
    const queue: number[] = [];
    const components: Component[] = [];
    for (let start = 0; start < mask.length; start++) {
        if (!mask[start] || visited[start]) {
            continue;
        }
        visited[start] = 1;
        queue.length = 0;
        queue.push(start);
        let pixels = 0;
        let minX = width;
        let maxX = 0;
        let minY = height;
        let maxY = 0;
        for (let head = 0; head < queue.length; head++) {
            const pixel = queue[head]!;
            const x = pixel % width;
            const y = Math.floor(pixel / width);
            pixels++;
            minX = Math.min(minX, x);
            maxX = Math.max(maxX, x);
            minY = Math.min(minY, y);
            maxY = Math.max(maxY, y);
            for (const next of [pixel - 1, pixel + 1, pixel - width, pixel + width]) {
                if (next >= 0 && next < mask.length && Math.abs((next % width) - x) <= 1 && mask[next] && !visited[next]) {
                    visited[next] = 1;
                    queue.push(next);
                }
            }
        }
        if (pixels >= 5_000) {
            components.push({ pixels, minX, maxX, minY, maxY });
        }
    }
    return components.sort((a, b) => a.minY - b.minY);
}

function maxRegionDifference(reference: Buffer, actual: Buffer, region: Region): number {
    const baseline = PNG.sync.read(reference);
    const image = PNG.sync.read(actual);
    let maximum = 0;
    for (let y = region.top; y < region.bottom; y++) {
        for (let x = region.left; x < region.right; x++) {
            const offset = (y * image.width + x) * 4;
            for (let channel = 0; channel < 3; channel++) {
                maximum = Math.max(maximum, Math.abs(image.data[offset + channel]! - baseline.data[offset + channel]!));
            }
        }
    }
    return maximum;
}

function minimumLuminanceDrop(reference: Buffer, actual: Buffer, region: Region): number {
    const baseline = PNG.sync.read(reference);
    const image = PNG.sync.read(actual);
    let minimum = Infinity;
    for (let y = region.top; y < region.bottom; y++) {
        for (let x = region.left; x < region.right; x++) {
            const offset = (y * image.width + x) * 4;
            const before = baseline.data[offset]! * 0.2126 + baseline.data[offset + 1]! * 0.7152 + baseline.data[offset + 2]! * 0.0722;
            const after = image.data[offset]! * 0.2126 + image.data[offset + 1]! * 0.7152 + image.data[offset + 2]! * 0.0722;
            minimum = Math.min(minimum, before - after);
        }
    }
    return minimum;
}

test("Scene 371 ESM, PCF and CSM cast three complete ground shadows without cube acne", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    const baseline = await captureFogDisabled(page, "noShadows=1");

    for (const mode of ["esm", "pcf", "csm"] as const) {
        const shadowed = await captureFogDisabled(page, `shadow=${mode}`);
        const components = shadowComponents(baseline, shadowed);
        expect(components, `${mode} must produce one disconnected ground shadow per cube`).toHaveLength(3);

        for (const component of components) {
            const width = component.maxX - component.minX + 1;
            const height = component.maxY - component.minY + 1;
            expect(component.pixels, `${mode} shadow is clipped or partial`).toBeGreaterThan(8_000);
            expect(width, `${mode} shadow is not wide enough for the cube`).toBeGreaterThan(100);
            expect(height, `${mode} shadow is not long enough for the lowered sun`).toBeGreaterThan(120);
            expect(component.pixels / (width * height), `${mode} shadow footprint is too sparse`).toBeGreaterThan(0.25);
        }

        expect(components[0]!.minX).toBeGreaterThanOrEqual(620);
        expect(components[1]!.minX).toBeGreaterThanOrEqual(440);
        expect(components[1]!.maxX).toBeLessThanOrEqual(580);
        expect(components[2]!.maxX).toBeLessThanOrEqual(430);

        for (const region of CUBE_FACE_REGIONS) {
            expect(maxRegionDifference(baseline, shadowed, region), `${mode} changed a cube face (self-shadow acne)`).toBeLessThanOrEqual(1);
        }
        for (const region of SHADOW_CORE_REGIONS) {
            expect(minimumLuminanceDrop(baseline, shadowed, region), `${mode} ground shadow contains an internal light leak`).toBeGreaterThan(20);
        }
    }
});
