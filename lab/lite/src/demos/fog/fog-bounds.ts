/** Demo-only horizontal footprint for the global height fog: a star-shaped outline around `center` (world XZ), given by
 *  its distance from the center at `FOG_BOUNDS_SAMPLES` uniform angles (sample i along (cos 2πi/N, sin 2πi/N)). Fog
 *  fades out over the last `fade` metres inside the outline, so a cropped scene does not show fog past its edge. */
export interface FogBounds {
    readonly center: readonly [number, number];
    readonly radii: readonly number[];
    readonly fade: number;
}

export const FOG_BOUNDS_SAMPLES = 32;
/** Uniform floats used by `writeFogBounds`: center and fade, then the radii. */
export const FOG_BOUNDS_FLOATS = 4 + FOG_BOUNDS_SAMPLES;

/** WGSL `fn <name>(p:vec3f)->f32`: 1 inside, 0 outside, reading the bounds from `<uniforms>[<base>...]` (vec4 array). */
export function fogBoundsWgsl(name: string, uniforms: string, base: number): string {
    const n = FOG_BOUNDS_SAMPLES;
    return `fn ${name}(p:vec3f)->f32{
let b=${uniforms}[${base}u];
let d=p.xz-b.xy;
var f=atan2(d.y,d.x)*${(n / (2 * Math.PI)).toFixed(8)};
f=select(f,f+${n}.0,f<0.0);
let i=min(u32(f),${n - 1}u);
let j=(i+1u)%${n}u;
let edge=mix(${uniforms}[${base + 1}u+i/4u][i%4u],${uniforms}[${base + 1}u+j/4u][j%4u],f-f32(i));
return 1.0-smoothstep(edge-b.z,edge,length(d));
}`;
}

export function writeFogBounds(out: Float32Array, offset: number, bounds: FogBounds): void {
    out.set([bounds.center[0], bounds.center[1], bounds.fade, 0], offset);
    out.set(bounds.radii, offset + 4);
}

/** Validates a bounds description before it reaches a shader. */
export function checkFogBounds(bounds: FogBounds): FogBounds {
    if (bounds.radii.length !== FOG_BOUNDS_SAMPLES || !bounds.radii.every((radius) => radius > 0) || !(bounds.fade > 0)) {
        throw new RangeError(`Fog bounds need ${FOG_BOUNDS_SAMPLES} positive radii and a positive fade.`);
    }
    return bounds;
}

/** Bounds from an outline given in glTF space, for a scene whose loader root mirrors glTF X (Lite's `__root__`): a glTF
 *  angle θ becomes π - θ, so with an even sample count world sample j is glTF sample (N/2 - j) mod N. */
export function fogBoundsFromGltfOutline(outline: { readonly center: readonly [number, number]; readonly radii: readonly number[] }, fade: number): FogBounds {
    const n = outline.radii.length;
    return checkFogBounds({
        center: [-outline.center[0], outline.center[1]],
        radii: outline.radii.map((_, j) => outline.radii[(n / 2 - j + n) % n]!),
        fade,
    });
}
