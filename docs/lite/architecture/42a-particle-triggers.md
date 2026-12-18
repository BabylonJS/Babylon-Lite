# NPE particle triggers

`ParticleTriggerBlock` adds a step to the parent's update chain. Its `input`
is particle flow; `system` references the `system` output of a separate
`SystemBlock`. Like Babylon.js, the set still exposes each root once. A
template normally has `doNoStart` set. A spawned system belongs to the scene,
not the set, and is discoverable through `getParticleSystems(scene)`.

## Build and replay

`buildNodeParticleSet` collects a post-order plan per root, walking `particle`
first and never descending through another system. Block class loads are
parallel and shared across roots. An evaluator either initializes the block
synchronously or resolves a synchronous initializer for a lazy variant. The
plan records that initializer so spawning requires no evaluator imports or
resource promises. All plans are ready before the set is returned, independent
of root order. A trigger checks the target output and walks the target's
trigger dependencies at build time. A missing target or a cycle rejects the
build: a cycle can recurse during pre-warm or grow a live frame without bound.
Validated plans are weakly cached. Each prepared trigger retains its target
plan rather than the build context or all roots. The builder and the lazy
trigger evaluator share `npe-context.ts`, which never loads the block manifest.
Similarly, the random block and its lazy caches share `particle-random-draw.ts`
without importing the loader from either cache. Both unconnected socket
literals and constant input blocks use `parseNpeComponents` in `npe-value.ts`
for vector and color defaults, accepting class names and numeric tags respectively.

Each spawn creates a fresh system, buffer, translation matrix, getter table
and update steps. Replay uses the template's prepared texture resources, not
the parent's live emitter provider. The root's `texture` and optional exact
blend registration are read at spawn time. Each texture descriptor keeps its
decoded CPU pixels (or null for a failed decode) so the first child step can
already sample a noise or flow map. Local columns, random locks, sprite cells,
and frame preparation belong to the new system. Scene access goes through
the detachable NPE scene source. The trigger evaluator and spawning machinery
are loaded only for graphs containing a trigger.

## Simulation

Evaluate `condition` for every live particle at the trigger's position in the
update chain, including its final partial step. Zero means no trigger. `limit`
defaults to five live children per trigger; zero is unlimited. `delay` defaults
to 250 milliseconds of wall-clock time since the last successful spawn, not
simulation time. A stopped child still draining particles occupies its slot.

Snapshot the current world position, override `doNoStart` and `disposeOnStop`,
and start the child. Track live children in a set per trigger instance.
Disposal releases the slot synchronously without scanning other children.
Stopping a parent does not stop its children; disposing it releases them,
including nested children and those waiting on a delayed start. A disposed
scene cannot accept new children.

## Scene integration

`registerNodeParticleSet(scene, set, options)` installs the live registration
function on each system before start. Queue the parent's tick before pre-warm.
The scene walks a live list, so an appended child can emit in its birth frame.
Attach its billboard on its first textured tick, after registration, so a
throwing membership listener cannot orphan a billboard. Remove disposed ticks,
list entries and billboards after the walk, not while iterating.

With `startParticleSystem(system)` and `animateParticleSystem(system, ratio)`
alone, a child is started but has no automatic tick or billboard. Step the
unregistered roots in `set.systems`, then walk `getParticleSystems(scene)`
in order for their children on each frame in a manual-only scene. Fetch the
list after stepping the roots, as the first spawn creates it. Manual and
live simulation share the list but not the renderer dependency. A manual
parent marked disposed releases all its children when the parent or a child
is next stepped, or when a delayed child tries to start. Their list entries
are removed in a microtask so an in-progress walk cannot skip a sibling.

Scene 387 uses six rising particles, an age step at 0.39, a limit of four
and zero delay. At frame 21 four bursts emit 90 particles each. At the frozen
frame 50 the parent has moved beyond their origins and the template has
emitted nothing. Both runtimes use the same serialized graph and random seed.
Wait for the lab loading overlay to detach before capturing the frozen canvas:
the ready signal starts its fade rather than completing it.
