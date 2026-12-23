import { afterEach, describe, expect, it, vi } from "vitest";
import { FOG_DEMO_SCENES, renderFogDemoPanel, type FogDemoSceneId } from "../../../lab/lite/src/demos/fog/fog-demo-panels";

/** Render a scene's panel into a minimal fake document and return the header selector's options. */
function demoSceneOptions(id: FogDemoSceneId): string[] {
    const created: { innerHTML: string }[] = [];
    vi.stubGlobal("document", {
        title: "",
        createElement: () => {
            const element = { innerHTML: "", textContent: "", append: () => undefined, after: () => undefined, insertAdjacentHTML: () => undefined };
            created.push(element);
            return element;
        },
        getElementById: () => ({ after: () => undefined }),
    });
    renderFogDemoPanel(id);
    const selector = created.map((element) => element.innerHTML.match(/<select id="demoScene">([\s\S]*?)<\/select>/)).find((match) => match);
    return [...selector![1]!.matchAll(/<option [^>]*>/g)].map((match) => match[0]);
}

afterEach(() => {
    vi.unstubAllGlobals();
});

describe("volumetric fog demo panel", () => {
    it("lets every scene be selected from every scene's panel", () => {
        for (const { id } of FOG_DEMO_SCENES) {
            const options = demoSceneOptions(id);
            expect(options.map((option) => option.match(/value="(\w+)"/)![1])).toEqual(FOG_DEMO_SCENES.map((scene) => scene.id));
            expect(options.filter((option) => option.includes("disabled"))).toEqual([]);
            expect(options.filter((option) => option.includes("selected"))).toEqual([`<option value="${id}" selected>`]);
        }
    });
});
