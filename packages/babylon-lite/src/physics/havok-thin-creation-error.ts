export function throwThinCreationError(name: string): never {
    throw new Error(`Cannot create thin-instance physics for "${name}": Havok rejected an initial body pose.`);
}
