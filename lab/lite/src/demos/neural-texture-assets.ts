/** Asset identifiers and authored close-ups from Babylon.js playground PV2IKD#7. */
export interface NeuralView {
    name: string;
    alpha: number;
    beta: number;
    radius: number;
    target: readonly [number, number, number];
}

export const NEURAL_ASSETS: Record<string, { label: string; views: NeuralView[] }> = {
    aerobatic_plane: {
        label: "Aerobatic plane",
        views: [
            { name: "Rivet band", alpha: -1.34, beta: 0.38478, radius: 0.03045, target: [0.0017749, 0.06854, -0.031247] },
            { name: "Cockpit and wing", alpha: -0.27968, beta: 0.58931, radius: 0.057094, target: [0.012396, 0.072669, 0.027311] },
        ],
    },
    boombox: {
        label: "BoomBox",
        views: [
            { name: "Speaker grille", alpha: 0.36868, beta: 2.096, radius: 0.0051566, target: [0.0078695, -0.0068707, 0.0039666] },
            { name: "Buttons and labels", alpha: 1.2136, beta: 0.78774, radius: 0.0051566, target: [0.0026994, 0.0024681, 0.006611] },
        ],
    },
    fish: {
        label: "Fish",
        views: [
            { name: "Clownfish fin and scales", alpha: -0.036102, beta: 1.5166, radius: 1.6334, target: [-2.1062, 2.1914, -2.3552] },
            { name: "Yellow fin, specular", alpha: -0.21738, beta: 1.3243, radius: 3.0626, target: [-13.52, 2.8092, -0.78464] },
        ],
    },
    flightHelmet: {
        label: "Flight Helmet",
        views: [
            { name: "Goggles", alpha: 0.74801, beta: 1.5888, radius: 7.2062, target: [4.5207, 30.646, 6.3154] },
            { name: "Leather strap and buckle", alpha: 2.9978, beta: 1.2025, radius: 7.2062, target: [-6.6963, 32.35, -1.0756] },
        ],
    },
    haunted_house: {
        label: "Haunted house",
        views: [
            { name: "Door and ring", alpha: 1.5554, beta: 1.1386, radius: 0.036167, target: [0.013016, 0.034246, 0.03507] },
            { name: "Stone wall", alpha: -0.0013585, beta: 1.5757, radius: 0.067812, target: [0.083517, 0.035398, -0.032467] },
        ],
    },
};

export const NEURAL_MODES = {
    original: "Original asset",
    ktx: "KTX2 asset",
    runtime: "Neural - runtime decompression",
    loadtime: "Neural - load-time decompression",
};

export type NeuralDemoMode = keyof typeof NEURAL_MODES;
