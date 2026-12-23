/** @internal Keeps the diagnostic available without importing the optional transaction. */
export function throwThinTeleportDisabled(): never {
    throw new Error("Thin-instance teleport support is disabled. Enable thin-instance physics with teleport: true to use setPhysicsBodyTransform on thin bodies.");
}
