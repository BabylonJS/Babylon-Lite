# Synthetic neural texture goldens

The two `case.glb` files and the raw little-endian `ref_m2.f32` and `ref_m4.f32` comparisons are unchanged generated test data from [NeuralGLTFCLI](https://github.com/CedricGuillemet/NeuralGLTFCLI/tree/main/tests/golden/v4). The GPU integration test downloads them from [BabylonJS/Assets](https://github.com/BabylonJS/Assets/tree/881909ba06e6fb040ff7cd3df7f218e1bab7472e/meshes/lite/neural-v4) and checks each SHA-256 against the `meta.json` stored here. These are synthetic mathematical vectors, not scene assets or screenshot golden references. Unit tests do not download the binaries.

Source revision: `4fc5b55af4e67440a725634be7576323491351f2`.
No upstream decoder implementation or scene artwork is included.
