import { SPONZA_SOURCE_COMMIT } from "./sponza-fog-inputs.js";

export const SPONZA_ARCADE_SKY_URL = `https://media.githubusercontent.com/media/Unity-Technologies/Classic-Sponza/${SPONZA_SOURCE_COMMIT}/Assets/ClassicSponza/Art/Generic/Skies/05-18_Day_D.hdr`;

// Authored Arcade preset for the hosted Classic Sponza model.
export const SPONZA_ARCADE_INPUTS = {
    tileSize: 4,
    depthSlices: 128,
    historyWeight: 6 / 7,
    sun: {
        direction: [-0.4016097, -0.7228974, -0.5622537] as const,
        color: [1, 0.736367345, 0.5872897] as const,
        intensity: 105000,
        volumetricMultiplier: 1,
    },
    fog: {
        density: 0.125,
        baseHeight: 4,
        heightFalloff: 0.328940332,
        albedo: [0.9, 0.9, 0.9] as const,
        anisotropy: 0.6,
        maxDistance: 35.1000054978559,
        depthMapping: { kind: "log" as const, offset: 1.9 },
    },
    exposure: 0.000203450516,
    environment: {
        bytes: 27464804,
        sha256: "5032ce832b9ae614cc67f48da88432d0c889b1d0b1f787bb174f9385739307f5",
        rotationDegrees: 220,
        intensityMultiplier: 6826.6665,
    },
};

/** Scene 350's gallery view: the eye (-2.3, 5.7, -5) stands on the column line of the left first-floor arcade and looks
 *  along it, slightly down and toward the courtyard: a column in the centre, the gallery floor striped by sun shafts
 *  through the arches on the left and the hazy courtyard on the right, toward the sun for strong forward scattering. */
export const SPONZA_GALLERY_CAMERA = {
    alpha: -1.693,
    beta: 1.3614,
    radius: 10,
    target: [-1.108, 3.621, 4.709] as const,
    fovRadians: Math.PI / 3,
    nearPlane: 0.10000000149011612,
    farPlane: 100,
};
