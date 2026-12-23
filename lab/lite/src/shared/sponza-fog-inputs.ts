export const SPONZA_SOURCE_COMMIT = "660b3d777515bf9d7eb3e671ff94da45c97b064b";
export const SPONZA_ENVIRONMENT_FACE_SIZE = 256;
export const SPONZA_ARCADE_SHADOW_BIAS = 0.00005;
export const SPONZA_COMPRESSED_MODEL = {
    url: "https://assets.babylonjs.com/meshes/ClassicSponza/sponza-uastc-meshopt.glb",
    bytes: 73312556,
    sha256: "b13330e6618dc1baeb078b98e4a30c78e826d0c34ad868b5a54067e078e201bb",
};

export async function sponzaSha256(buffer: ArrayBuffer): Promise<string> {
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", buffer));
    return Array.from(hash, (value) => value.toString(16).padStart(2, "0")).join("");
}
