/**
 * `@babylonjs/lite-compat` — an opt-in Babylon.js-shaped API implemented on top
 * of the Babylon Lite public API.
 *
 * This package is a migration runway: port a Babylon.js scene with minimal
 * friction, then move to native Babylon Lite APIs incrementally. It covers the
 * common scene subset (engine, scene, cameras, lights, meshes, materials,
 * loaders, math, animation easing). Unsupported Babylon.js APIs throw
 * {@link LiteCompatError} so porting gaps are discoverable rather than silent.
 *
 * See `COMPAT-STATUS.md` for the per-feature support matrix.
 */

// ─── Errors ──────────────────────────────────────────────────────────
export { LiteCompatError, unsupported } from "./error.js";

// ─── Math ────────────────────────────────────────────────────────────
export { Vector2, Vector3, Vector4 } from "./math/vector.js";
export { Color3, Color4 } from "./math/color.js";
export { Quaternion } from "./math/quaternion.js";
export { Matrix, transformCoordinates, transformNormal } from "./math/matrix.js";
export { Scalar, Epsilon, ToRadians, ToDegrees } from "./math/scalar.js";
export { Axis, Space } from "./math/constants.js";
export { Plane } from "./math/plane.js";
export { Ray } from "./math/ray.js";
export { Frustum } from "./math/frustum.js";
export { Size, Viewport } from "./math/size.js";
export { Polar } from "./math/polar.js";
export { Spherical } from "./math/spherical.js";
export { Angle, Curve3, Path3D } from "./math/curve.js";
export { MinTemperatureKelvin, MaxTintMagnitude, TemperatureTintToXyz, GetWhiteBalanceMatrix } from "./math/color-temperature.js";

// ─── Culling ─────────────────────────────────────────────────────────
export { BoundingBox, BoundingSphere, BoundingInfo } from "./culling/bounding.js";
export { PickingInfo } from "./culling/picking-info.js";

// ─── Engine ──────────────────────────────────────────────────────────
export { AbstractEngine, ThinEngine, WebGPUEngine, Engine, NullEngine } from "./engine/engine.js";
export type { AbstractEngineOptions, EngineFeatures, EngineOptions, WebGPUEngineOptions } from "./engine/engine.js";

// ─── Compute and buffers ─────────────────────────────────────────────
export { ComputeShader, ComputeShaderParse, RegisterComputeShader } from "./compute/compute-shader.js";
export type { ComputeBindingLocation, ComputeBindingMapping, IComputeShaderOptions, IComputeShaderPath } from "./compute/compute-shader.js";
export { StorageBuffer } from "./buffers/storage-buffer.js";
export type { DataArray } from "./buffers/storage-buffer.js";
export { UniformBuffer } from "./materials/uniform-buffer.js";

// ─── Scene graph ─────────────────────────────────────────────────────
export { Node } from "./node/node.js";
export type { IAccessibilityTag } from "./node/node.js";
export { AbstractScene } from "./scene/abstract-scene.js";
export { Scene } from "./scene/scene.js";
export type { MeshPredicate, TrianglePickingPredicate } from "./scene/scene.js";
export { PointerEventTypes, PointerInfo } from "./events/pointer-events.js";
export { DeviceInputEventType, DeviceSource, DeviceSourceManager, DeviceType, EventConstants, PointerInput } from "./events/device-input.js";
export type { DeviceInput, DeviceSourceEvent, IKeyboardEvent, IMouseEvent, IPointerEvent, IUIEvent, IWheelEvent } from "./events/device-input.js";
export { DualShockInput, DualSenseInput, SwitchInput, XboxInput } from "./events/device-input.js";

// ─── Cameras ─────────────────────────────────────────────────────────
export {
    Camera,
    ArcRotateCamera,
    TargetCamera,
    FreeCamera,
    UniversalCamera,
    TouchCamera,
    GamepadCamera,
    FlyCamera,
    FollowCamera,
    GeospatialCamera,
    DeviceOrientationCamera,
    WebXRCamera,
    AnaglyphArcRotateCamera,
} from "./cameras/cameras.js";

// ─── Lights ──────────────────────────────────────────────────────────
export { Light, AreaLight, HemisphericLight, DirectionalLight, PointLight, RectAreaLight, SpotLight } from "./lights/lights.js";
export { ClusteredLightContainer } from "./lights/clustered-light-container.js";
export { AreaLightTextureTools } from "./lights/area-light-texture-tools.js";

// ─── Meshes ──────────────────────────────────────────────────────────
export { Mesh, LinesMesh, AbstractMesh, TransformNode, GroundMesh, InstancedMesh, VertexData, VertexBuffer, MeshBuilder } from "./meshes/meshes.js";
export {
    CreateBox,
    CreateSphere,
    CreateGround,
    CreatePlane,
    CreateCylinder,
    CreateTorus,
    CreateDisc,
    CreateLines,
    CreateLineSystem,
    CreateDashedLines,
    CreateTiledBox,
    CreateTiledPlane,
    CreatePolygon,
    ExtrudePolygon,
    CreatePolygonVertexData,
    PolygonBuilder,
    RegisterPolygonBuilder,
} from "./meshes/meshes.js";
export { CSG, CSG2, InitializeCSG2Async } from "./meshes/csg.js";
export { MeshoptCompression } from "./meshes/compression.js";
export { MorphTarget, MorphTargetManager } from "./morph/morph.js";
export { _GetPackedShBytesPerSplat, _HasGaussianPointSplattingProjectedDepth, GaussianSplattingMesh } from "./meshes/gaussian-splatting.js";
export type { IGaussianPointSplattingProgress, ISafeOrbitCameraLimits } from "./meshes/gaussian-splatting.js";
export {
    _ClampGpuSortKeyBits,
    _GetGpuSortPassCount,
    _GetGpuSortPaddedCount,
    _PackGpuSortIntervals,
    _ComputeGpuSortDepthCoefficients,
    _ComputeGpuSortDepthRange,
    _ComputeGpuSortKeyScale,
    _DecodeGpuSortSogMean,
    GetGaussianSplattingGpuSorterMaxSplatCount,
    GaussianSplattingGpuSortOutput,
    GaussianSplattingGpuSorter,
} from "./meshes/gaussian-splatting-gpu-sorter.js";
export type { GaussianSplattingGpuSortMatrix, IGaussianSplattingGpuSortSource, IGaussianSplattingGpuSortOptions } from "./meshes/gaussian-splatting-gpu-sorter.js";
export {
    MeshBlendingRadiusClass,
    PackMeshBlendingTag,
    UnpackMeshBlendingTag,
    MeshBlendQuality,
    MeshBlendDebugMode,
    MeshBlendDepthType,
    CreateDefaultMeshBlendRadiusDefinitions,
    ThinMeshBlendingPostProcess,
    MeshBlendingPostProcess,
    FrameGraphMeshBlendingTask,
    NodeRenderGraphMeshBlendingPostProcessBlock,
    RegisterMeshBlendingPostProcessBlock,
} from "./meshes/mesh-blending.js";
export type {
    IMeshBlendingTag,
    IMeshBlendRadiusDefinition,
    MeshBlendRadiusDefinitions,
    IMeshBlendConfiguration,
    IThinMeshBlendingPostProcessOptions,
    IMeshBlendingPostProcessOptions,
} from "./meshes/mesh-blending.js";

// ─── Materials ───────────────────────────────────────────────────────
export {
    Material,
    PushMaterial,
    StandardMaterial,
    PBRMaterial,
    PBRMetallicRoughnessMaterial,
    PBRSpecularGlossinessMaterial,
    PBRClearCoatConfiguration,
    PBRSheenConfiguration,
    PBRAnisotropicConfiguration,
    PBRIridescenceConfiguration,
} from "./materials/materials.js";

// ─── Textures ────────────────────────────────────────────────────────
export { BaseTexture, Texture, RawTexture, RawTexture3D, DynamicTexture, HtmlTexture, CubeTexture, HDRCubeTexture, RenderTargetTexture } from "./textures/textures.js";
export { ExternalTexture } from "./textures/external-texture.js";
export {
    DivideTexturesAsync,
    TransmissionFractionAsync,
    TransmissionScatterToSingleScatterAlbedoAsync,
    MultiScatterToSingleScatterAlbedoAsync,
    SingleScatterToMultiScatterAlbedoAsync,
    ThinWalledScatterWeightsAsync,
} from "./textures/texture-processing.js";
export { TextureColorSpace, ChannelMask, TextureChannel } from "./textures/texture-processing.js";
export type { ITextureProcessOperand, ITextureProcessorOutputOptions } from "./textures/texture-processing.js";
export type { IHtmlTextureOptions } from "./textures/textures.js";
export {
    RawTexture2DArray,
    UploadImageToTexture2DArrayLayer,
    LoadImageToTexture2DArrayLayerAsync,
    CreateTexture2DArrayFromImageUrlsAsync,
    CreateTexture2DArrayFromKTX2Async,
} from "./textures/raw-texture-2d-array.js";
export type { IUploadImageToTexture2DArrayLayerOptions, ICreateTexture2DArrayFromImageUrlsOptions, ICreateTexture2DArrayFromKTX2Options } from "./textures/raw-texture-2d-array.js";

// ─── Loading ─────────────────────────────────────────────────────────
export { SceneLoader, AssetContainer, ImportMeshAsync, AppendSceneAsync, LoadAssetContainerAsync, registerBuiltInLoaders } from "./loading/scene-loader.js";
export type { ISceneLoaderProgressEvent, ISceneLoaderOptions, ImportMeshOptions, AppendOptions, LoadAssetContainerOptions } from "./loading/scene-loader.js";
export { AssetsManager, AbstractAssetTask, CustomAssetTask } from "./loading/assets-manager.js";
export { KHR_materials_variants } from "./loading/material-variants.js";
export { USDFileLoader, RegisterUSDFileLoader } from "./loading/usd-file-loader.js";
export { _RegisterUSDLoaderDependencies } from "./loading/usd-file-loader.js";
export type {
    USDBinaryInput,
    USDVirtualFiles,
    USDLoadProgress,
    USDImportTimings,
    USDImportStatistics,
    USDImportDiagnostics,
    USDFileLoaderOptions,
} from "./loading/usd-file-loader.js";
export { SPLATFileLoader, RegisterSPLATFileLoader } from "./loading/splat-file-loader.js";
export type { SPLATLoadingOptions } from "./loading/splat-file-loader.js";

// ─── Picking ─────────────────────────────────────────────────────────
export { GPUPicker } from "./picking/gpu-picker.js";
export type { IGPUPickingInfo, IGPUMultiPickingInfo } from "./picking/gpu-picker.js";

// ─── Gizmos ──────────────────────────────────────────────────────────
export {
    UtilityLayerRenderer,
    PositionGizmo,
    RotationGizmo,
    ScaleGizmo,
    BoundingBoxGizmo,
    LightGizmo,
    CameraGizmo,
    GizmoManager,
    AxisDragGizmo,
    PlaneRotationGizmo,
    PlaneDragGizmo,
    AxisScaleGizmo,
} from "./gizmos/gizmos.js";
export type { DragEvent, DragStartEndEvent } from "./gizmos/gizmos.js";

// ─── Behaviors ───────────────────────────────────────────────────────
export { AutoRotationBehavior, BouncingBehavior, FramingBehavior } from "./behaviors/behaviors.js";
export type { Behavior } from "./behaviors/behaviors.js";

// ─── Sprites ─────────────────────────────────────────────────────────
export { SpriteManager, Sprite, SpriteRenderer, ThinSprite } from "./sprites/sprites.js";

// ─── Shadows ─────────────────────────────────────────────────────────
export { ShadowGenerator, CascadedShadowGenerator } from "./shadows/shadow-generator.js";
export { NodeMaterial } from "./materials/node-material.js";
export { GridMaterial } from "./materials/grid-material.js";
export { GetSupportedSimultaneousLights } from "./materials/material-helpers.js";

// ─── Animation ───────────────────────────────────────────────────────
export { Animation, AnimationGroup, TargetedAnimation, AnimationTypes, AnimationLoopModes, AnimationKeyInterpolation, Animatable } from "./animations/animation.js";
export type { AnimationGroupState, AnimationValue, IAnimationKey, IAnimationVectorValue } from "./animations/animation.js";
export {
    EasingFunction,
    CircleEase,
    QuadraticEase,
    CubicEase,
    QuarticEase,
    QuinticEase,
    SineEase,
    ExponentialEase,
    BackEase,
    ElasticEase,
    BounceEase,
    PowerEase,
    BezierCurveEase,
    EASINGMODE_EASEIN,
    EASINGMODE_EASEOUT,
    EASINGMODE_EASEINOUT,
} from "./animations/easing.js";
export type { IEasingFunction } from "./animations/easing.js";

// ─── Misc ────────────────────────────────────────────────────────────
export { Observable } from "./misc/observable.js";
export { Tools } from "./misc/tools.js";
export { RandomGUID, GUID } from "./misc/guid.js";
export { SmartArray, StringDictionary, Tags, PerformanceMonitor, FactorGradient, ColorGradient, Logger, PrecisionDate } from "./misc/misc-utils.js";
export {
    ScenePerformancePriority,
    ShaderLanguage,
    ImageProcessingConfiguration,
    Constants,
    RegisterImageProcessingConfiguration,
    RegisterAbstractEngineTextureLoaders,
    RegisterEnginesExtensionsEngineTexture2DArrayImageSource,
    RegisterEnginesWebGPUExtensionsEngineTexture2DArrayImageSource,
} from "./misc/engine-constants.js";

// ─── Actions ─────────────────────────────────────────────────────────
export {
    ActionManager,
    Action,
    ExecuteCodeAction,
    SetValueAction,
    IncrementValueAction,
    Condition,
    ValueCondition,
    PredicateCondition,
    ValueConditionOperators,
    ActionManagerTriggers,
} from "./actions/actions.js";

// ─── Audio (AudioV2) ─────────────────────────────────────────────────
export { SoundState, AudioParameterRampShape, SpatialAudioAttachmentType } from "./audio/audio-enums.js";
export type { AudioAnalyzerFFTSizeType, AudioEngineV2State, IAudioParameterRampOptions } from "./audio/audio-enums.js";
export {
    AbstractAudioNode,
    AbstractNamedAudioNode,
    AbstractAudioOutNode,
    AbstractAudioBus,
    AudioBus,
    MainAudioBus,
    AbstractSoundSource,
    SoundSource,
    AbstractSound,
    StaticSound,
    StreamingSound,
    StaticSoundBuffer,
    AudioEngineV2,
    AbstractSpatialAudio,
    AbstractSpatialAudioListener,
    AbstractStereoAudio,
    AbstractAudioAnalyzer,
    CreateAudioEngineAsync,
    CreateSoundAsync,
    CreateSoundBufferAsync,
    CreateStreamingSoundAsync,
    CreateAudioBusAsync,
    CreateMainAudioBusAsync,
    CreateSoundSourceAsync,
    CreateMicrophoneSoundSourceAsync,
    LastCreatedAudioEngine,
    OnAudioEngineV2CreatedObservable,
} from "./audio/audio.js";
export type {
    PrimaryAudioBus,
    StaticSoundSource,
    SpatialNodeLike,
    IAudioNodeNameChange,
    IAudioEngineV2Options,
    IWebAudioEngineOptions,
    IVolumeAudioOptions,
    IAudioAnalyzerOptions,
    IStereoAudioOptions,
    ISpatialAudioOptions,
    IStaticSoundBufferOptions,
    IAbstractSoundOptions,
    IStaticSoundOptions,
    IStaticSoundPlayOptions,
    IStaticSoundStopOptions,
    IStaticSoundCloneOptions,
    IStreamingSoundOptions,
    IStreamingSoundPlayOptions,
    IAudioBusOptions,
    IMainAudioBusOptions,
    ISoundSourceOptions,
} from "./audio/audio.js";

// ─── Known but unsupported (throw LiteCompatError on use) ─────────────
export {
    MultiMaterial,
    ShaderMaterial,
    BackgroundMaterial,
    TextureDome,
    PhotoDome,
    VideoDome,
    VideoTexture,
    RegisterVideoTexture,
    OpenPBRMaterial,
    OpenPBRMaterialDefines,
    RegisterOpenpbrMaterial,
    OpenPBRMaterialLoadingAdapter,
    GPUParticleSystem,
    SolidParticleSystem,
    HighlightLayer,
    GreasedLineMesh,
    GreasedLineBaseMesh,
    GreasedLineRibbonMesh,
    GreasedLinePluginMaterial,
    MaterialGreasedLineDefines,
    GreasedLineMaterialDefaults,
    RegisterGreasedLinePluginMaterial,
    GreasedLineSimpleMaterial,
    GreasedLineTools,
    CreateGreasedLine,
    CreateGreasedLineMaterial,
    GetPointsCount,
    CompleteGreasedLineWidthTable,
    CompleteGreasedLineColorTable,
    GreasedLineMeshColorDistribution,
    GreasedLineMeshWidthDistribution,
    GreasedLineRibbonPointsMode,
    GreasedLineRibbonFacesMode,
    GreasedLineRibbonAutoDirectionMode,
    EdgesRenderer,
    OutlineRenderer,
    MirrorTexture,
    HtmlInteractionManager,
    HtmlRaycastInteractionManager,
    IsHtmlInCanvasUploadSupported,
    UploadHtmlElementToTexture,
    ComputeOverlayCssTransform,
    GetElementPixelFromUv,
    IsHtmlInCanvasSupportedNatively,
    _IsHtmlInCanvasPolyfillInstalled,
    InstallHtmlInCanvasPolyfill,
    UninstallHtmlInCanvasPolyfill,
    Sound,
    PointerDragBehavior,
    BaseSixDofDragBehavior,
    SixDofDragBehavior,
    MultiPointerScaleBehavior,
    AttachToBoxBehavior,
    FadeInOutBehavior,
    SurfaceMagnetismBehavior,
    FollowBehavior,
    HandConstraintBehavior,
    InterpolatingBehavior,
    GeospatialClippingBehavior,
    SceneSerializer,
    FluidRenderingObject,
    FluidRenderingObjectParticleSystem,
    FluidRenderingObjectCustomParticles,
    FluidRenderingTargetRenderer,
    FluidRenderer,
    FluidRendererSceneComponent,
    RegisterFluidRenderer,
    DitheredTileFadeMaterialPlugin,
    GaussianSplattingMaterial,
    GaussianSplattingDebugMaterialPlugin,
    GaussianSplattingGpuPickingMaterialPlugin,
    GaussianSplattingSolidColorMaterialPlugin,
    GaussianSplattingSizeMaterialPlugin,
    GaussianSplattingOverdrawMaterialPlugin,
    RegisterGaussianSplattingDebugMaterialPlugin,
    RegisterGaussianSplattingGpuPickingMaterialPlugin,
    RegisterGaussianSplattingSolidColorMaterialPlugin,
    RegisterGaussianSplattingSizeMaterialPlugin,
    RegisterGaussianSplattingOverdrawMaterialPlugin,
    RegisterGaussianSplattingMaterial,
    GaussianPointSplattingRenderer,
    GaussianPointSplattingBlitMaterial,
    GaussianPointSplattingDepthBlitMaterial,
    GaussianSplattingMaxPartCount,
    GetGaussianSplattingMaxPartCount,
    GetPartIndexVaryingDeclaration,
    RootMotionSource,
    RootMotionClip,
    RootMotionController,
    FlowGraphValidationSeverity,
    ValidateFlowGraph,
    ValidateFlowGraphWithBlockList,
    RemoveFlowGraphAnimationGroupObservers,
    defaultValueParseFunction,
    DefaultKTX2EncoderOptions,
    KhronosTextureContainer2Encoder,
    MapSRGBToLinear,
    WebGPURenderPassCommandStream,
    WebGPURenderPassCommandStreamProtocolVersion,
    WebGPURenderPassCommandStreamMaxDrawsPerBatch,
    SubMesh,
    BakedVertexAnimationManager,
    VertexAnimationBaker,
} from "./unsupported/unsupported-apis.js";
export type {
    IBakedVertexAnimationManager,
    IKTX2EncoderOptions,
    KTX2EncoderUsage,
    VideoTextureSettings,
    WebGPURenderPassCommandStreamDisableReason,
} from "./unsupported/unsupported-apis.js";
export { MaterialPluginBase, MaterialPluginManager } from "./materials/material-plugin.js";
export type { MaterialPluginDefines, MaterialPluginCustomCode } from "./materials/material-plugin.js";
export * as GLTF2 from "./loading/gltf2.js";
export * as GLTF1 from "./loading/gltf1.js";
export type {
    IHtmlInteractionManagerOptions,
    IHtmlRaycastInteractionManagerOptions,
    IHtmlInCanvasPolyfillModule,
    IInstallHtmlInCanvasPolyfillOptions,
    DitheredTileFadeSupportedMaterial,
    DitheredTileFadeMesh,
    IDitheredTileFadeBounds,
    IGaussianSplattingDebugOptions,
    IFlowGraphValidationIssue,
    IFlowGraphValidationResult,
    IFlowGraphAnimationObserverSet,
    FlowGraphContext,
    FlowGraphPlayAnimationBlock,
    Observer,
    IRootMotionClipOptions,
} from "./unsupported/unsupported-apis.js";
export {
    GaussianSplattingStream,
    GaussianSplattingPartProxyMesh,
    AddGaussianSplattingStreamPart,
    AddGaussianSplattingStreamPartAsync,
} from "./meshes/gaussian-splatting-stream.js";
export type {
    GaussianSplattingStreamDebugLodSource,
    GaussianSplattingStreamLod0SplatCount,
    IGaussianSplattingStreamOptions,
    IGaussianSplattingStreamRangePack,
    IGaussianSplattingStreamRangeResidencyStats,
    IGaussianSplattingStreamSourceRange,
    ISOGLODMetadata,
    IGaussianSplattingStreamingPart,
} from "./meshes/gaussian-splatting-stream.js";
export {
    ReflectionProbe,
    Layer,
    EffectLayer,
    DepthRenderer,
    GeometryBufferRenderer,
    BoundingBoxRenderer,
    PostProcess,
    Effect,
    EffectWrapper,
    FrameGraphMinMaxReducerTask,
    NodeRenderGraphMinMaxReducerBlock,
    RegisterMinMaxReducerBlock,
    BlackAndWhitePostProcess,
    BlurPostProcess,
    BloomEffect,
    ChromaticAberrationPostProcess,
    DepthOfFieldEffect,
    DefaultRenderingPipeline,
    FxaaPostProcess,
    FSR1RenderingPipeline,
    ThinFSR1UpscalePostProcess,
    ThinFSR1SharpenPostProcess,
    ParticleHelper,
    PointsCloudSystem,
    CannonJSPlugin,
    AmmoJSPlugin,
    RecastJSPlugin,
    AudioEngine,
    WeightedSound,
    OBJFileLoader,
    STLFileLoader,
    FBXFileLoader,
    FBXFileLoaderMetadata,
    FBXConstraintBehavior,
    FBXConstraintSolver,
    BVHFileLoader,
    SpriteMap,
    SpritePackedManager,
    VirtualJoystick,
    SceneOptimizer,
} from "./unsupported/unsupported-extended.js";
export { SSAO2RenderingPipeline } from "./post-processes/ssao2-rendering-pipeline.js";
export { SSRRenderingPipeline, SSRRenderingPipelineParse, RegisterSsrRenderingPipeline } from "./post-processes/ssr-rendering-pipeline.js";
export { GlowLayer } from "./layers/glow-layer.js";
export type { IGlowLayerOptions, GlowLayerMaterial, GlowLayerColorSelector, GlowLayerTextureSelector } from "./layers/glow-layer.js";
export { PostProcessRenderPipelineManager } from "./post-processes/post-process-render-pipeline-manager.js";
export type { PostProcessRenderPipeline } from "./post-processes/post-process-render-pipeline-manager.js";
export { KHR_materials_scatter, RegisterKHR_materials_scatter } from "./loading/khr-materials-scatter.js";
export type {
    EffectWrapperCustomShaderCodeProcessing,
    EffectWrapperCreationOptions,
    GeometryRenderingObjectIdProvider,
    FBXNormalMapCoordinateSystem,
    FBXLoaderWarning,
    FBXFileLoaderOptions,
    FBXConstraintType,
    FBXConstraintTarget,
    FBXConstraintData,
    FBXConstraintBehaviorTarget,
    FBXConstraintBehaviorOptions,
} from "./unsupported/unsupported-extended.js";
export { Skeleton, Bone } from "./bones/skeleton.js";

export {
    HavokPlugin,
    PhysicsEngine,
    PhysicsAggregate,
    PhysicsBody,
    PhysicsShape,
    PhysicsShapeType,
    PhysicsMotionType,
    PhysicsPrestepType,
    PhysicsConstraintType,
    PhysicsConstraintAxis,
    PhysicsConstraint,
    HingeConstraint,
    BallAndSocketConstraint,
    DistanceConstraint,
    SliderConstraint,
    LockConstraint,
    PrismaticConstraint,
    Physics6DoFConstraint,
    Physics6DoFLimit,
    SpringConstraint,
    PhysicsCharacterController,
    CharacterSupportedState,
    CastingResult,
    PhysicsRaycastResult,
} from "./physics/physics.js";
export type {
    PhysicsAggregateParameters,
    PhysicsMaterial,
    PhysicShapeOptions,
    CharacterShapeOptions,
    CharacterSurfaceInfo,
    ICharacterControllerCollisionEvent,
    IRaycastQuery,
    PhysicsConstraintParameters,
} from "./physics/physics.js";

// ─── Node Particle Editor (NPE) ──────────────────────────────────────
export { NodeParticleSystemSet, ParticleSystemSet } from "./particles/node-particle-system-set.js";
export { ParticleSystem } from "./particles/particle-system.js";
