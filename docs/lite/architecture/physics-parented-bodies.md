# Module: Physics parented bodies

> Package path: `packages/babylon-lite/src/physics/havok-parented-bodies.ts`

## Purpose

Havok stores every rigid body as a world pose (position + unit quaternion). A
Lite scene node stores a local TRS relative to its parent. Without help, the
core physics module writes the node's local `position` / `rotationQuaternion`
straight into Havok, which is only correct for root nodes.

This opt-in module converts between local and world poses so bodies can live on
parented nodes (glTF hierarchies, rigs, animated carriers) and on raw-matrix
nodes created by `createSceneNodeFromMatrix`. It is loaded only by
`enableHavokParentedPhysics`, so ordinary physics scenes keep the unparented
fast path and do not bundle the conversion code.

## Public API Surface

```ts
/** Enable Havok bodies on parented and raw-matrix scene nodes. Call before creating those bodies. */
export async function enableHavokParentedPhysics(world: PhysicsWorld): Promise<void>;

/** Now exported from the package root so raw-matrix (glTF `matrix`) nodes can be built directly. */
export function createSceneNodeFromMatrix(name: string, matrix: Mat4, translation?: Vec3, rotation?: Quat, scale?: Vec3): SceneNode;
```

Behavior once enabled:

- Body creation, TELEPORT and ACTION pre-steps send the node's **world** pose to Havok.
- The post-step writes the Havok world pose back as the equivalent **local** pose.
- `setPhysicsBodyTransform(world, body, position, rotation)` takes a **world** pose
  and writes the equivalent local pose to the node. It snapshots all pose
  components before unlocking a matrix-backed node, so callers may pass its TRS objects.
  It rejects an unwritable local pose, a position outside native Float32 storage
  (region-relative under floating origin), or a non-unit quaternion before changing
  either the collider or the node. A native transform error also prevents the node write.
  If a cross-region write fails, physics restores the original region and pose
  and releases a newly created destination. A second native rejection while
  restoring the pose throws a distinct rollback error: the body is back in
  its original region but its native pose could not be restored.
- With thin-instance physics also enabled, TELEPORT uses each instance's
  effective world transform. ACTION sends the carrier's world pose as a shared
  target for every instance. For a parented or raw-matrix carrier, that target
  uses the same signed-Y scale convention as an identity instance at seeding time,
  not the ordinary parented body reader. Both pre-steps validate a changed carrier
  before sending a native transform, and TELEPORT validates the full batch of
  effective matrices before sending any of it. Dynamic instance write-back uses the carrier's
  inverse world matrix after its dynamic ancestors have been synchronized.
  `setPhysicsBodyTransform` validates the native pose and the carrier and stages all
  local matrices before moving any native instance. If Havok refuses a transform,
  the setter restores previously moved instances without committing the instance
  buffer. An invalid native pose (including a non-unit quaternion) or a native
  rejection warns and returns in a thin-only world, preserving the legacy
  non-throwing behavior. With parented physics enabled, it throws, like an
  explicit ordinary-body teleport. Invalid carriers or unrepresentable staged
  local matrices throw in either configuration. Write-back stages the same way: if any
  matrix would become non-finite at the destination precision, the instance
  buffer is left unchanged. Automatic synchronization skips the rejected update
  and warns once per continuous rejection episode, re-arming on recovery; it does
  not throw out of the frame loop. Invalid carrier creation throws instead.
  An invalid prestep preflight holds all ANIMATED instances at their current native poses
  and skips DYNAMIC write-back for the step. After preflight succeeds, each native submission
  is checked and a rejected ANIMATED instance is held at its actual pose. The
  first TELEPORT after an accepted ACTION drive also holds that ANIMATED
  instance at its newly committed pose, clearing stale linear and angular
  velocity. A reusable byte per native instance tracks pending drives. Native
  body release drops that storage, even if the caller retains the thin body
  handle after removal or world disposal. A rejection hold or the next TELEPORT
  consumes the pending drive for that instance. Later successful TELEPORTs
  preserve velocity and do not read native poses to clear a drive.
  After a native rejection, DYNAMIC write-back still uses every actual
  simulated pose. Neither automatic prestep nor rejected write-back rolls back Havok's step.
  Thin-instance bodies still cannot use floating-origin worlds.
- The physics viewer draws parented bodies at the simulated world pose. Constraint
  lines store float32 vertices relative to the first endpoint, held in the line
  mesh's absolute transform. This lets the material subtract the camera before
  rounding to float32. Camera-relative uniform slots are reserved for the
  current command encoder and reused at the next renderer recording boundary,
  even when a standalone graph borrows the mesh from an unregistered scene.
  The scene's mesh disposers (or render-task disposers for
  task-owned renderables) release the material uniform and all camera-slot uniforms.
- Primitive colliders that `createPhysicsAggregate` auto-sizes from the node's
  bounds use the column lengths of its world matrix for **inherited world
  scale**. For ordinary bodies, each length is signed by its alignment with
  the body's rigid rotation. For thin instances with basic physics, the shared
  shape uses the carrier's canonical scale, with a reflection on Y only,
  matching thin-instance pose decomposition. Advanced thin-instance physics
  instead applies the scale of each effective matrix to the shared shape.
  Parented capsules and cylinders place inferred endpoints at the signed,
  scaled X/Z midpoint and along the ordered, scaled Y bounds; capsule endpoints
  are inset by the inferred radius. Each endpoint option is read once;
  explicit endpoints are unchanged even when the other endpoint is inferred.
  Root meshes retain Babylon.js's endpoint inference with X and Z fixed at
  zero, even when a retained local matrix supplies their scale after detachment.
  Shear has no Havok shape equivalent and is dropped. Shapes built separately
  (`createPhysicsShape` mesh/convex-hull shapes, or a prebuilt `options.shape`)
  are used as given and do not inherit the node's world scale.
- Node `scaling` is never written by physics.
- Two separate guards protect locked raw-matrix nodes whose matrix contains shear,
  since a sheared pose cannot be written back as TRS without loss. Both throw
  before Havok is touched:
    - **Motion type:** `createPhysicsBody` and `setPhysicsBodyMotionType` reject
      a DYNAMIC body (creation or transition) on such a node; an aggregate
      releases its implicit shape on that failure. ANIMATED and STATIC bodies
      only read the node, so they may follow a sheared matrix.
    - **Explicit transform:** `setPhysicsBodyTransform` writes the node, so it
      rejects such a node for any ordinary body, whatever its motion type. To
      move an ANIMATED body on a locked sheared node, move the authored node (or
      its parent) and use the TELEPORT pre-step instead of the explicit setter.
- Ordinary-body ACTION pre-steps validate the native position and quaternion
  before submission and check Havok's result. Floating origin also rejects targets
  outside the body's current region (use TELEPORT or `setPhysicsBodyTransform` to
  cross regions). These failures share one warning per continuous rejection
  episode per body, rearmed only on a successful submission. ANIMATED bodies
  target their current native pose to clear the previous target's velocity;
  DYNAMIC bodies keep simulating. The first TELEPORT after a successful ACTION
  clears the pending drive, whether it commits or holds on rejection, including
  in floating-origin worlds. Switching away from ANIMATED retires any pending
  drive (ordinary or thin instance) without explicitly changing native velocity.
  Body removal and world disposal clear the ordinary body's pending drive flag.
  Later successful TELEPORTs leave velocity alone; rejected TELEPORTs still hold
  the collider. The prestep setter installs the
  ordinary-body submission handler; the floating-origin context owns recovery
  for subsequent region teleports.
  If a cross-region TELEPORT cannot restore the native pose, it holds the collider
  at its actual pose and warns once per failure episode, re-arming on a successful
  TELEPORT. The frame still steps, and a newly created destination is released.

## Internal Architecture

`PhysicsWorld._parent?: HavokParentContext` is the seam, installed with `??=` so
concurrent enable calls share one context:

```ts
interface HavokParentContext {
    read(node): [[x, y, z], [x, y, z, w]] | null; // world pose (ctx scratch) or null for a root TRS node
    validateWritable(node): void; // throws for a locked, sheared raw-matrix node
    shapeParams(world, node, type, options, applyNodeScale, min, max): PhysicsShapeParameters | undefined; // completed sizing, or fallback for root TRS
    write(node, px, py, pz, qx, qy, qz, qw, beforeWrite?): "written" | "unparented" | "singular";
    teleport(world, body, position, rotation): true; // handles the ordinary-body explicit setter
    syncDynamicBodies(bodies, sync, hk): true; // handles post-step sync in ancestors-first order
    order(bodies): PhysicsBody[]; // ancestors-first order (ctx scratch)
    releaseOrder(): void;
}
```

The core keeps its existing code for root nodes: `read` returning `null` and
`write` returning `"unparented"` select the original `node.position` / `rotationQuaternion`
path. The explicit setter dispatches through the optional `teleport` seam.
Its `beforeWrite` commits the native pose only
after staging and validating the local pose and checking the native-space
position and rotation at Float32 precision. The native set must succeed before
unlocking or updating the node. A rejected automatic parent write warns once and keeps the previous
local pose; a successful write re-arms the warning.

### Translation forward-error budget

Solve local position as
`A⁻¹ · (world − t)` for parent linear basis `A` and translation `t`, subtracting
the translation before multiplying by the inverse. Round the staged translation to
the storage that composes the node's local TRS, and round the reconstructed world
translation separately to the child world buffer's precision. Detect both widths
using `BYTES_PER_ELEMENT`. The forward-error budget is eight epsilons of the
coarser of those two buffers times the larger of the infinity norms of
`t` and `world − t`, not the potentially
huge local coordinates produced by nearly cancelling basis columns. This lets
different world axes contribute roundoff to the same reconstructed coordinate
without accepting significant drift caused by cancellation. A non-finite result
also rejects the write.

### Scratch storage and dispatch

All storage (pose arrays, parent quaternion, inverse matrix, sort arrays)
is owned by the context and reused, so steady-state stepping allocates nothing
beyond the Havok binding's own return values.
The parent context owns ordering and scratch cleanup for the post-step loop;
without it, both stepping paths iterate dynamic bodies in their original order.
Aggregate creation uses the completed `shapeParams` result when available and
otherwise falls back to ordinary inference. The seam prepares reflected bounds
and supplies the X/Z midpoint for any missing endpoint to the shared primitive
inference in `havok-primitive-shape-params.ts`. Both paths import this pure
leaf module; the optional parented module has no runtime dependency on its loader.

For thin-instance ACTION, the thin context passes the carrier's world matrix
to its pose writer, reusing its own scratch and omitting instance scale output.
This keeps the target consistent with seeding even for mirrored root carriers
and does not require the optional parent context.
Thin body creation publishes its instance handles only after every initial
native pose is accepted. If Havok rejects a pose, creation removes and releases
all native bodies; an implicit aggregate shape is released by the aggregate.
Core Havok gives the installed thin context the first chance to handle an
explicit teleport. The context owns instance matrix staging and commit, shared
with dynamic write-back. Its optional `havok-thin-teleport` leaf runs the
transaction using those primitives. `enableHavokThinInstancePhysics(world)`
loads that leaf separately by default; `{ teleport: false }` skips it and
rejects explicit thin teleports without falling through to ordinary handling.
The synchronous enabler installs full support by default and accepts the same
options, but links the teleport implementation statically. The optional parent context
handles ordinary-body teleport preflight and automatic parent write-back. Ordinary
teleport-only and ACTION/prestep builds retain neither the parented setter nor the
checked region recovery; explicit thin teleport stays separate as well.
Invalid native poses and native write rejections with a successful rollback
warn in thin-only worlds and throw when parented physics is enabled. If a
rollback fails or an unexpected exception occurs, the error propagates in
either world. Staged matrices are published only after all native writes succeed.

The pure `rigid-pose.ts` leaf is shared by the optional parent, thin-instance
and constraint-viewer code. **Handedness matches renderer winding:** only
`mat4Determinant3(matrix) < 0` negates the Y column. This evaluates the same
world matrix, or the effective instance matrix composed in double from the
stored carrier and instance entries, as the renderer. Exactly zero (including
underflow to zero) is non-mirrored. Basic thin collider scale follows the same
sign. The inverse conditioning check does not participate in handedness.

**Inverse safety is a write-back policy.** Ordinary parent inversion computes
cofactors from the stored entries in double and requires
`|det| > 64 × 2^-52 × ‖c0‖ × ‖c1‖ × ‖c2‖`. The margin protects the double
cofactor products and determinant sum against cancellation without excluding
independently flattened axes or valid Float32 parents. The staged translation must
also satisfy the [translation forward-error budget](#translation-forward-error-budget).
Thin carrier preflight uses the coarser of carrier and instance buffer precision for the
relative test (`2^-23` for Float32, `2^-52` for Float64), since rounded instance
matrices must reconstruct the rigid world pose after multiplication by the
carrier. This also applies when the carrier itself is Float64. The check uses
element width, including for Float32 buffers from another realm. The cofactors
undo the power-of-two column scales on the inverse rows; staged thin matrices
must remain finite after conversion into the destination buffer.
Creation and TELEPORT use the same staged validation and pose submission. The
carrier preparation caches its inverse and coarser precision together. The
thin context implements `com`, `matrix`, and `impulse` for instance-aware
operations. The character controller delegates its center-of-mass and matrix
queries to `com` and `matrix`; the implicit-point impulse API delegates to
`impulse` so the context can apply the impulse at each native center of mass.

The rigid frame is the proper polar factor of the resulting raw 3×3 basis:
the rotation closest in Frobenius norm. This weights all three columns
without choosing an axis pair. For orthogonal columns, the result is the
rotation given by normalizing the signed columns. To preserve their relative
weights and avoid injecting rounding into zero minors, the implementation
rescales the entire polar basis by a single power of two and runs six
balanced iterations. With `C = cofactor(Q)` (the cross products
Y × Z, Z × X, X × Y), each update is `Q = Q / ‖Q‖F + C / ‖C‖F`. For
positive determinant this is the scaled Newton polar iteration up to a
common positive factor, without division by a potentially tiny determinant.
The Frobenius norms use scalar sums of squares; tiny cofactor entries are
rescaled before squaring to avoid underflow. It extends to a rank-two basis
using its cofactor to supply the missing direction; if there is no finite
cofactor direction, the helper returns the identity rotation. The trace-based
conversion retains the polar iterate's common scale and only normalizes
the final quaternion.

Thin instances also keep the effective matrix's original column lengths for
scale (negative on Y for a reflection); this is independent of the rotation fit.
Write-back composes the native pose with those scales into reusable Float64
scratch and clears world-basis roundoff before applying the carrier inverse,
so extreme inverse scaling cannot cause legitimate world components to be zeroed.
Seeding and TELEPORT use the effective instance matrix; the shared ACTION
target uses the carrier matrix, equivalent to the effective matrix of an
identity instance. The constraint viewer uses the helper on the first
instance's effective matrix without importing either optional Havok context.
Showing a constraint installs its per-frame updater; viewers that only show
body wireframes do not retain that code or pull in the pose helper through the viewer.

### Math

For a node `N` with parent world matrix `P` (column-major):

- **World position** = translation column of `N.worldMatrix`.
- **Local position** = `inverse(P) · worldPosition` (exact affine inverse,
  `tryInvertConditionedBasis`). A parent that fails the shared basis guard or
  has no finite inverse makes `write` return `"singular"` without changing local TRS.
- **Parent orientation** `Rp` is the rigid factor of `P` computed above.
  Ordinary bodies extract the parent's orientation separately and compose it
  with the authored local rotation, rather than fitting the child's world
  matrix. A 55° parent with scale `(3, 0.5, 0.5)` and a 15° child therefore
  give 70° of world rotation.
- **Mirrored parent** (negative determinant): the reflection is folded into a negative Y
  axis, matching `decomposeMat4`. The polar fit uses `P · F` and the local
  rotation is conjugated by `F = diag(1, −1, 1)`; for a quaternion that negates
  X and Z.
- **World rotation** `qW = qRp ⊗ Fq(qL)`; **local rotation**
  `qL = normalize(Fq(qRp⁻¹ ⊗ qW))`, where `Fq` is the identity unless mirrored.

`read` and `write` use the same convention, so node → body → node round-trips
exactly (up to quaternion sign and float rounding).

### Raw-matrix nodes

A node created by `createSceneNodeFromMatrix` without TRS is
`_localMatrixLocked`, and its TRS writes are ignored. Whenever a node carries a
`_localMatrix` (locked, or unlocked as kept by `setParent` for shear), `read`
derives the world pose from that matrix, since it is what the renderer uses. On
the first `write`, the module seeds TRS from `decomposeMat4(_localMatrix)` and
clears `_localMatrix` / `_localMatrixLocked`, as `setParent` does. This applies
to root raw-matrix nodes too. A locked sheared matrix is rejected up front by
`validateWritable` (see above); an unlocked matrix already accepts TRS writes,
so its shear is dropped as soon as physics drives it.

### Ordering

The post-step writes bodies ancestors-first, so a child's local pose is
computed against its parent's freshly written world matrix (world matrices are
lazy with push invalidation). `order` performs a stable counting sort by
hierarchy depth into reused arrays. When no body has a parent, it returns the
input array unchanged.

## State Machine / Lifecycle

1. `createHavokWorld` → `_parent` is undefined.
2. `await enableHavokParentedPhysics(world)` dynamically imports the module and
   installs `_parent` (idempotent).
3. `createPhysicsBody` seeds the Havok body from `read(node)`.
4. Each step: pre-step `read` → Havok step → `order` → `write`.
5. `disposePhysics` drops the world, and the context with it.

### Floating origin interaction

`havok-floating-origin.ts` uses the same seam. It adds or subtracts
`body._region.origin` on the world pose. It also fixes three region rules that
parented teleports depend on:

- `_placeBody` and `_reRegionBody` call `HP_World_AddBody` **before**
  `HP_Body_SetQTransform`, because Havok resets the transform on add.
- The floating-origin pre-step has the same TELEPORT/ACTION/DISABLED and
  `_preStep` semantics as the single-world step.
- `setTransform(world, body, worldPose)` is the generic region-relative TELEPORT:
    - The destination region is chosen from the **requested** world position.
      The current region is kept when the position is within `radius × 1.2`.
    - Velocities are preserved across the move.
    - The body stores `requested − destination.origin`, computed in float64.
      Automatic same-region submissions reuse the context's nested pose scratch.
- The parent-enabled explicit setter and ACTION-enabled animated prestep install
  optional handlers on top of generic region lookup and body moves. The
  parent-enabled setter resolves its handler at write time, so either feature
  may be enabled first; selecting ACTION installs the prestep handler on the
  body only in a floating-origin world. Both use the
  same optional dispatch before falling back to an ordinary unchecked move. They
  validate before creating any destination world; a native failure
  after migration restores the original region, pose and activation state (and
  releases a newly created destination). Floating-origin enablement alone does
  not retain validation, rollback, or rollback-failure diagnostics.
- ACTION targets cannot cross regions. Havok's target velocity is computed
  inside the body's current region, so an ACTION target farther than
  `radius × 1.2` from that region's origin is skipped with a warning that
  points to TELEPORT or `setPhysicsBodyTransform`; the frame continues and a
  later in-region target is applied normally.
- `removePhysicsBody` removes a body from the region that currently owns it,
  including after a cross-region teleport.
- `onPhysicsCollision`, `onPhysicsTrigger` and `onPhysicsTriggerBodies` throw
  on a floating-origin world: Havok reports events per region world, so
  contact points and pairs would be region-local and incomplete. The event
  drains also return early under floating origin. `onPhysicsAfterStep` is
  unaffected.

## Babylon.js Equivalence Map

| Babylon.js                                                                       | Lite                                                        |
| -------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `HavokPlugin` parent-aware `_getTransformInfos` / `setPhysicsBodyTransformation` | `HavokParentContext.read` / `write`                         |
| `PhysicsBody.setTargetTransform` on a parented node                              | ACTION pre-step with `read`                                 |
| Implicit, always on                                                              | Opt-in `enableHavokParentedPhysics` (bundle-size isolation) |

## Dependencies

- `physics/rigid-pose.ts` (shared signed-Y polar decomposition and quaternion extraction)
- `math/conditioned-basis.ts` (relative determinant guard and optional carrier inverse)
- `math/basis-cofactor.ts` (minors for the polar step and carrier inverse)
- `math/mat4-determinant3.ts` (renderer winding rule shared by rigid pose extraction)
- `math/decompose-mat4.ts` (raw-matrix unlock and canonical scale)
- `physics/havok-native-pose.ts` (native Float32 preflight and result validation)
- `physics/havok-primitive-shape-params.ts` (shared primitive inference)
- Type-only: `physics/havok.ts`, `mesh/mesh.ts`, `scene/scene-node.ts`, `scene/parentable.ts`

## Test Specification

`tests/lite/unit/physics-parented-bodies.test.ts`:

- Parent 55° Y, scale `(3, 0.5, 0.5)`, child local 15° Y: the world pose is a
  70° Y rotation, and node → body → node → body round-trips position and local
  quaternion (up to sign).
- Mirrored parent (`scaling.x = −1`) and a nested, animated two-level parent
  round-trip.
- Root TRS nodes use the ordinary pose and shape sizing paths. Detaching a
  scaled mesh or providing the same transform as a raw matrix leaves its
  inferred capsule/cylinder endpoints unchanged.
- Raw-matrix nodes are unlocked into TRS once.
- `order` returns ancestors first and the input array when no body is parented.
  A thin instance retains its simulated world pose after its dynamic ancestor
  moves, and all instances receive the carrier's world-space ACTION target.
  A stationary mirrored carrier with an identity instance receives its seeded
  pose as the ACTION target. Under non-uniform parent X scale `4` or `−4`,
  rotating the carrier through 110–120° around Z starts at its seeded
  identity-instance pose and produces continuous shared ACTION targets.
- For a thin carrier or an ordinary body's parent with nearly parallel X/Y
  columns, consecutive ACTION targets track a `0–2°` local X tilt without
  amplifying it, with positive and mirrored parent scales. The first target
  agrees with the seed pose.
- Ill-conditioned Float32 carriers with a fixed positive determinant are
  rejected for thin physics, but ordinary parent reads keep a continuous
  non-mirrored orientation. Ordinary write-back preserves local TRS under a
  parent that fails the shared guard and accepts near-parallel Float32 and Float64
  bases that still have finite conditioned inverses. The public setter tests
  accepted and rejected poses on a static body, including a Float32 local-position
  overflow. Crossing the former Float32 cutoff does not flip an ordinary ACTION
  target. The engine frame-loop test verifies that rejecting thin ACTION, TELEPORT
  and dynamic write-back keeps frames scheduled and other bodies stepping, then
  recovers and re-arms the diagnostic. A small rescale of a rank-two basis never
  introduces a reflection, including nearly rank-one input with adjacent
  Float32 Z scales. A quarter turn with subnormal cofactors keeps its signed-Y
  convention; a determinant that rounds to zero is non-mirrored.

`tests/lite/unit/physics-thin-instances.test.ts` checks that the guard rejects
a cancellation-prone Float64 carrier before native body creation, rejects a
carrier that passes only in Float64 when the destination is Float32, and prevents
instance write-back when an already-simulating carrier becomes ill-conditioned.
Explicit teleports likewise leave every native body and the matrix buffer
unchanged when the carrier or a staged local matrix is rejected. Thin-only and
parented tests also check non-unit quaternion rejection and both successful and
failed rollback after a later native write fails. A failed rollback or unexpected
native exception throws without committing the staged matrices in either world.
Write-back retains significant world-basis elements under extreme inverse scaling and
does not touch the buffer when a later local matrix overflows Float32 storage.
A stationary thin instance keeps its negative parity across write-back even
when its basis falls below the inverse cutoff.

`tests/lite/unit/right-handed-pairs.test.ts` checks Standard's back-face culling
winding for a nearly dependent mirrored YZ quad, without enabling physics.

- Floating origin with a float32-emulating Havok mock: teleporting from origin
  X=0 to X=5,000,000.125 with a region at X=5,000,000 stores local X=0.125,
  calls AddBody before SetQTransform, and preserves velocities.
- DYNAMIC bodies on locked sheared matrices are rejected before Havok is
  called (an aggregate releases its implicit shape); ANIMATED bodies follow a
  moving parent without touching the locked matrix; unlocked matrices are
  authoritative on read.
- Aggregate colliders use the inherited (and mirrored) world scale, including
  offset capsule/cylinder bounds under a Y-mirrored parent with an X-mirrored
  child, both as an ordinary mesh and with one identity thin instance.
- Parented capsule and cylinder aggregates pass getter-backed explicit
  endpoints unchanged to Havok while centering any missing endpoint.
- `removePhysicsBody` after a cross-region teleport releases from the owning
  region; out-of-region ACTION targets are skipped and recover once corrected;
  collision/trigger subscriptions
  throw under floating origin.

`tests/lite/unit/physics-viewer.test.ts` checks that a mirrored Float64 carrier with a
Float32 identity instance agrees across seed, ACTION target and viewer. It also checks that
views recorded in one submission keep their own offsets and that a standalone
graph reuses slots as it replaces cameras after unregistering the source scene.

`tests/lite/build/lazy-import-cycles.test.ts` checks the shipped module graph
for dependencies that lead from a lazy module back to its loader and bundles
the parented context directly to verify it does not retain the Havok loader.

Parity scenes:

- `scene381-physics-parents`: root, offset, mirrored, nested-animated (TELEPORT
  pre-step), animated ACTION, raw-matrix and non-uniformly scaled parents.
- `scene382-lwr-physics-parents`: root, offset, mirrored and nested-animated
  parent cases at far-from-origin coordinates, including an animated ACTION body
  and a dynamic ACTION body that bobs at world-identity orientation (the Babylon.js
  reference uses `setTargetTransform`). It does not include the raw-matrix body
  or the non-uniformly scaled parent.

## File Manifest

| File                                                                | Role                                                      |
| ------------------------------------------------------------------- | --------------------------------------------------------- |
| `packages/babylon-lite/src/physics/havok-parented-bodies.ts`        | Lazy context (math, raw-matrix unlock, ordering)          |
| `packages/babylon-lite/src/physics/rigid-pose.ts`                   | Shared, side-effect-free rigid basis extraction           |
| `packages/babylon-lite/src/physics/havok.ts`                        | `_parent` seam, `enableHavokParentedPhysics`, sync hooks  |
| `packages/babylon-lite/src/physics/havok-primitive-shape-params.ts` | Shared primitive parameter inference                      |
| `packages/babylon-lite/src/physics/havok-floating-origin.ts`        | Region-aware use of the seam, `setTransform` hook         |
| `packages/babylon-lite/src/physics/havok-region-teleport.ts`        | Checked region moves and automatic rollback diagnostics   |
| `packages/babylon-lite/src/physics/havok-parented-teleport.ts`      | Checked explicit setter for parent-enabled worlds         |
| `packages/babylon-lite/src/physics/havok-native-pose.ts`            | Native Float32 pose validation and teleport errors        |
| `packages/babylon-lite/src/physics/havok-thin-instances.ts`         | Thin seam, coordinated instance matrix staging and commit |
| `packages/babylon-lite/src/physics/havok-thin-teleport.ts`          | Optional explicit thin-instance teleport transaction      |
| `packages/babylon-lite/src/physics/physics-viewer.ts`               | World-pose debug drawing                                  |
| `tests/lite/unit/physics-parented-bodies.test.ts`                   | Numerical and floating-origin tests                       |
