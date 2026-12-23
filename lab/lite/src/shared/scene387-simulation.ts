/** Drive both runtimes to the same frozen frame, without changing the render loop's random source. */
export function simulateScene387(step: () => void): void {
    const random = Math.random;
    let seed = 97;
    Math.random = () => {
        const value = Math.sin(seed++) * 10000;
        return value - Math.floor(value);
    };
    try {
        for (let frame = 0; frame < 50; frame++) {
            step();
        }
    } finally {
        Math.random = random;
    }
}
