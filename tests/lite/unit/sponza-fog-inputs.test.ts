import { describe, expect, it } from "vitest";
import { SPONZA_COMPRESSED_MODEL, sponzaSha256 } from "../../../lab/lite/src/shared/sponza-fog-inputs";

describe("Sponza fog inputs", () => {
    it("pins the published compressed model identity", () => {
        expect(SPONZA_COMPRESSED_MODEL).toEqual({
            url: "https://assets.babylonjs.com/meshes/ClassicSponza/sponza-uastc-meshopt.glb",
            bytes: 73312556,
            sha256: "b13330e6618dc1baeb078b98e4a30c78e826d0c34ad868b5a54067e078e201bb",
        });
    });

    it("hashes the complete source bytes using SHA-256", async () => {
        const bytes = new TextEncoder().encode("abc");
        await expect(sponzaSha256(bytes.buffer)).resolves.toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    });
});
