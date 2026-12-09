import type { NeuralGrid, NeuralGroup, NeuralTextureDefinition, NeuralTextureOptions } from "./neural-types.js";
import { NEURAL_WEIGHT_TEXTURE_WIDTH } from "./neural-weights.js";

type Weights = "texture" | "uniform";
type Precision = "f32" | "f16";

function denseLayers(def: NeuralTextureDefinition, precision: Precision): string {
    const half = precision === "f16";
    const activation = def.grids ? "z*clamp(z/NtScalar(3.0)+NtScalar(0.5),NtScalar(0.0),NtScalar(1.0))" : "max(z,NtScalar(0.0))";
    let offset = 0;
    const code = def.network.layers.map((layer, l) => {
        const rows = layer.inStride / 4;
        const start = offset;
        const biases = start + rows * layer.out;
        offset = biases + Math.ceil(layer.out / 4);
        return `
fn ntDense${l}(x:array<NtScalar,${layer.inStride}>)->array<NtScalar,${Math.ceil(layer.out / 4) * 4}> {
var y:array<NtScalar,${Math.ceil(layer.out / 4) * 4}>;
for (var o=0u;o<${layer.out}u;o++) {
var z=NtScalar(ntWeight(${biases}u+o/4u)[o%4u]);
for (var g=0u;g<${rows}u;g++) {
let k=g*4u;
let w=NtVec(ntWeight(${start}u+o*${rows}u+g));
z+=dot(NtVec(x[k],x[k+1u],x[k+2u],x[k+3u]),w);
}
y[o]=${l < 2 ? activation : "z"};
}
return y;
}`;
    });
    return `alias NtScalar=${half ? "f16" : "f32"};alias NtVec=vec4<${precision}>;${code.join("")}`;
}

function v4Grid(grid: NeuralGrid, g: number): string {
    const [w, h] = grid.resolution;
    const mask = (1 << grid.bits) - 1;
    const zero = mask >> 1;
    const perCell = grid.channels;
    const c = Array.from({ length: perCell }, (_, i) => {
        const bit = i * grid.bits;
        const byte = Math.floor(bit / 8);
        const shift = 8 - grid.bits - (bit % 8);
        return `v[${i}]=f32(i32((p${Math.floor(byte / 4)}[${byte % 4}]>>${shift}u)&${mask}u)-${zero})/${mask + 1}.0;`;
    }).join("");
    const loads = grid.textures.map((index, j) => `let p${j}=vec4u(round(textureLoad(ntLatent${index},address,0)*255.0));`).join("");
    return `
fn ntGrid${g}(p:vec2i,s:vec2i,origin:vec2i)->array<f32,${perCell}> {
let address=ntWrap(p,s)+origin;
${loads}
var v:array<f32,${perCell}>;
${c}
return v;
}
fn ntGridPosition${g}(level:i32)->vec4i {
var y=0;
for (var k=1;k<level;k++) {y+=${h}>>(2u*u32(k));}
return vec4i(vec2i(${w},${h})>>vec2u(u32(2*level)),select(0,${w},level>0),y);
}
`;
}

function v4Inputs(def: NeuralTextureDefinition): string {
    const [hi, lo] = def.grids!;
    const hiCount = hi.channels;
    const loCount = lo.channels;
    const pe = 4 * hiCount + loCount;
    return `
${v4Grid(hi, 0)}
${v4Grid(lo, 1)}
fn ntTriangle(t:f32)->f32{return 4.0*abs(fract(t)-0.5)-1.0;}
fn ntInputs(q:vec2i,mipSize:vec2i,mip:i32)->array<NtScalar,${def.network.layers[0]!.inStride}> {
let level=clamp((mip/2)-1,0,${def.levels - 1});
var x:array<NtScalar,${def.network.layers[0]!.inStride}>;
let hi=ntGridPosition0(level);
let p0=vec2i(floor((vec2f(q)+0.5)*vec2f(hi.xy)/vec2f(mipSize)-0.5));
for (var tap=0;tap<4;tap++) {
var grid=ntGrid0(p0+vec2i(tap%2,tap/2),hi.xy,hi.zw);
for (var c=0;c<${hiCount};c++) {x[tap*${hiCount}+c]=NtScalar(grid[c]);}
}
let lo=ntGridPosition1(level);
let p1=(vec2f(q)+0.5)*vec2f(lo.xy)/vec2f(mipSize)-0.5;
let base=vec2i(floor(p1));
let t=fract(p1);
var a=ntGrid1(base,lo.xy,lo.zw);
var b=ntGrid1(base+vec2i(1,0),lo.xy,lo.zw);
var d=ntGrid1(base+vec2i(0,1),lo.xy,lo.zw);
var e=ntGrid1(base+vec2i(1,1),lo.xy,lo.zw);
for (var c=0;c<${loCount};c++) {x[${4 * hiCount}+c]=NtScalar(mix(mix(a[c],b[c],t.x),mix(d[c],e[c],t.x),t.y));}
for (var axis=0;axis<2;axis++) {
for (var octave=0;octave<3;octave++) {
let t0=f32(q[axis])/f32(8u>>u32(octave));
let k=${pe}+axis*6+octave*2;
x[k]=NtScalar(ntTriangle(t0));x[k+1]=NtScalar(ntTriangle(t0-0.25));
}
}
x[${pe + 12}]=NtScalar(f32(mip)/${Math.max(def.mipCount - 1, 1)}.0);
return x;
}`;
}

function legacyInputs(def: NeuralTextureDefinition): string {
    const [w, h] = def.hiResolution!;
    const inputs = [0, 1, 2, 3].map((i) => `textureSampleLevel(ntLatent${i},ntLatentSampler,uv,0.0)`);
    inputs.push("vec4f(sin(p),cos(p))", "vec4f(sin(2.0*p),cos(2.0*p))");
    const loads = inputs.map((v, i) => `let v${i}=${v};`).join("");
    const fields = inputs.flatMap((_, i) => [0, 1, 2, 3].map((j) => `NtScalar(v${i}[${j}])`)).join(",");
    return `
fn ntInputs(uv:vec2f)->array<NtScalar,24> {
let p=fract(uv*vec2f(${w},${h}))*6.283185307179586;
${loads}
return array<NtScalar,24>(${fields});
}`;
}

export function neuralDecoderWgsl(def: NeuralTextureDefinition, weights: Weights, precision: Precision): string {
    const [w, h] = def.resolution;
    const v4 = !!def.grids;
    const hasNetwork = def.network.outputs > 0;
    const code = hasNetwork
        ? `
fn ntWeight(i:u32)->vec4f {
return ${weights === "uniform" ? "bitcast<vec4f>(material.ntWeights[i])" : `textureLoad(ntWeights,vec2i(vec2u(i%${NEURAL_WEIGHT_TEXTURE_WIDTH}u,i/${NEURAL_WEIGHT_TEXTURE_WIDTH}u)),0)`};
}
${denseLayers(def, precision)}
${v4 ? v4Inputs(def) : legacyInputs(def)}`
        : "";
    const outputs = def.channels.map((channel) => {
        if ("const" in channel) {
            return wgslFloat(channel.const);
        }
        const z = `f32(y[${channel.net}])`;
        return channel.activation === "sigmoid" ? `1.0/(1.0+exp(-${z}))` : `saturate(${z})`;
    });
    return `
alias NtResult=array<f32,${outputs.length}>;
const ntSize=vec2i(${w},${h});
fn ntMipSize(m:i32)->vec2i{return max(vec2i(1),ntSize>>vec2u(u32(m)));}
fn ntWrap(p:vec2i,s:vec2i)->vec2i{return ((p%s)+s)%s;}
${code}
fn ntDecode(${v4 ? "p:vec2i,m:i32" : "uv:vec2f"})->NtResult {
${hasNetwork ? `let y=ntDense2(ntDense1(ntDense0(ntInputs(${v4 ? "ntWrap(p,ntMipSize(m)),ntMipSize(m),m" : "uv"}))));` : ""}
return NtResult(${outputs.join(",")});
}`;
}

export function wgslFloat(value: number): string {
    const text = String(value);
    return /[.e]/.test(text) ? text : `${text}.0`;
}

export function neuralFilterWgsl(def: NeuralTextureDefinition, options: NeuralTextureOptions): string {
    if (!def.grids) {
        return `fn ntSample(uv:vec2f,pixel:vec2f)->NtResult{return ntDecode(uv);}`;
    }
    const filter = options.runtimeFilter ?? "bilinear";
    const bias = options.lodBias ?? 0;
    const mix =
        filter === "bilinear" || filter === "trilinear"
            ? `
fn ntMix(a:NtResult,b:NtResult,t:f32)->NtResult {
return NtResult(${def.channels.map((_, i) => `mix(a[${i}],b[${i}],t)`).join(",")});
}
fn ntBilinear(uv:vec2f,m:i32)->NtResult {
let p=uv*vec2f(ntMipSize(m))-0.5;
let q=vec2i(floor(p));
let t=fract(p);
return ntMix(ntMix(ntDecode(q,m),ntDecode(q+vec2i(1,0),m),t.x),ntMix(ntDecode(q+vec2i(0,1),m),ntDecode(q+vec2i(1,1),m),t.x),t.y);
}`
            : "";
    const max = def.mipCount - 1;
    const body =
        filter === "nearest"
            ? `let m=i32(round(lod));return ntDecode(vec2i(floor(uv*vec2f(ntMipSize(m)))),m);`
            : filter === "trilinear"
              ? `let m=i32(floor(lod));let t=fract(lod);let a=ntBilinear(uv,m);if(t==0.0){return a;}return ntMix(a,ntBilinear(uv,m+1),t);`
              : filter === "stochastic"
                ? `
let seed=vec2u(pixel);
let r=vec3f(vec3u(ntHash(seed.x+ntHash(seed.y)),ntHash(seed.y+ntHash(seed.x+13u)),ntHash(seed.x+ntHash(seed.y+89u))))*(1.0/4294967296.0);
let m=min(i32(floor(lod+r.x)),${max});
return ntDecode(vec2i(floor(uv*vec2f(ntMipSize(m))-0.5+r.yz)),m);`
                : "return ntBilinear(uv,i32(round(lod)));";
    return `
${mix}
${filter === "stochastic" ? "fn ntHash(seed:u32)->u32{var h=seed*747796405u+2891336453u;h=((h>>((h>>28u)+4u))^h)*277803737u;return (h>>22u)^h;}" : ""}
fn ntSample(uv:vec2f,pixel:vec2f)->NtResult {
let dx=dpdx(uv)*vec2f(ntSize);
let dy=dpdy(uv)*vec2f(ntSize);
let lod=clamp(log2(max(max(length(dx),length(dy)),0.000001))+(${wgslFloat(bias)}),0.0,${max}.0);
${body}
}`;
}

export function neuralComponent(def: NeuralTextureDefinition, group: NeuralGroup, index = 0): string {
    const channel = def.outputs[group]?.[index];
    return channel === undefined ? "1.0" : `nt[${channel}]`;
}

export function neuralColor(def: NeuralTextureDefinition, group: "baseColor" | "emissive" | "diffuse" | "specular"): string {
    const rgb = [0, 1, 2].map((i) => neuralComponent(def, group, i));
    const alpha = group === "specular" ? neuralComponent(def, "glossiness") : neuralComponent(def, group, 3);
    return `vec4f(${rgb.join(",")},${alpha})`;
}

export const NEURAL_NORMAL_WGSL = `
fn ntNormal(xy:vec2f)->vec4f {
let d=xy*2.0-1.0;
return vec4f(xy,sqrt(max(0.0,1.0-dot(d,d)))*0.5+0.5,1.0);
}`;
