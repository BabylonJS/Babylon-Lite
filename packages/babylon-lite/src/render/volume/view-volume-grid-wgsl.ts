import type { ViewVolumeDepthMapping } from "./view-volume-grid.js";
import { validateViewVolumeDepthMapping } from "./view-volume-grid.js";
import { wgsl, type WgslSource } from "../../shader/wgsl.js";

export function buildViewVolumeDepthWgsl(depthMapping: ViewVolumeDepthMapping): WgslSource {
    const mapping = validateViewVolumeDepthMapping(depthMapping);
    const depthToSlice = depthToSliceExpression(mapping);
    const sliceToDepth = sliceToDepthExpression(mapping);
    const shiftedHelpers =
        mapping.kind === "log" && mapping.offset
            ? wgsl`fn viewVolumeLog1p(x:f32)->f32{
if(abs(x)<0.01){return x*(1.0+x*(-0.5+x*(0.3333333333333333+x*(-0.25+x*0.2))));}
return log(1.0+x);
}
fn viewVolumeExpm1(x:f32)->f32{
if(abs(x)<0.01){return x*(1.0+x*(0.5+x*(0.1666666666666667+x*(0.0416666666666667+x*0.0083333333333333))));}
return exp(x)-1.0;
}
`
            : "";
    return wgsl`${shiftedHelpers}fn viewVolumeDepthToSlice(viewDepth:f32,nearDepth:f32,farDepth:f32,sliceCount:f32)->f32{
let normalizedDepth=clamp((viewDepth-nearDepth)/(farDepth-nearDepth),0.0,1.0);
return ${depthToSlice};
}
fn viewVolumeSliceToDepth(sliceCoordinate:f32,nearDepth:f32,farDepth:f32,sliceCount:f32)->f32{
let normalizedSlice=clamp(sliceCoordinate/sliceCount,0.0,1.0);
return ${sliceToDepth};
}
fn viewVolumeSliceThickness(sliceIndex:u32,nearDepth:f32,farDepth:f32,sliceCount:u32)->f32{
let count=f32(sliceCount);
let z0=viewVolumeSliceToDepth(f32(sliceIndex),nearDepth,farDepth,count);
let z1=viewVolumeSliceToDepth(f32(sliceIndex+1u),nearDepth,farDepth,count);
return max(z1-z0,0.0);
}`;
}

function depthToSliceExpression(mapping: ViewVolumeDepthMapping): string {
    switch (mapping.kind) {
        case "linear":
            return "normalizedDepth*sliceCount";
        case "log":
            if (mapping.offset) {
                const offset = wgslFloat(mapping.offset);
                return `clamp(viewVolumeLog1p((clamp(viewDepth,nearDepth,farDepth)-nearDepth)/(nearDepth+${offset}))/viewVolumeLog1p((farDepth-nearDepth)/(nearDepth+${offset})),0.0,1.0)*sliceCount`;
            }
            return "clamp(log(clamp(viewDepth,nearDepth,farDepth)/nearDepth)/log(farDepth/nearDepth),0.0,1.0)*sliceCount";
        case "power":
            return `pow(normalizedDepth,${wgslFloat(1 / mapping.exponent)})*sliceCount`;
    }
}

function sliceToDepthExpression(mapping: ViewVolumeDepthMapping): string {
    switch (mapping.kind) {
        case "linear":
            return "nearDepth+(farDepth-nearDepth)*normalizedSlice";
        case "log":
            if (mapping.offset) {
                const offset = wgslFloat(mapping.offset);
                return `nearDepth+(nearDepth+${offset})*viewVolumeExpm1(viewVolumeLog1p((farDepth-nearDepth)/(nearDepth+${offset}))*normalizedSlice)`;
            }
            return "nearDepth*pow(farDepth/nearDepth,normalizedSlice)";
        case "power":
            return `nearDepth+(farDepth-nearDepth)*pow(normalizedSlice,${wgslFloat(mapping.exponent)})`;
    }
}

function wgslFloat(value: number): string {
    if (!Number.isFinite(value)) {
        throw new RangeError(`ViewVolumeGrid WGSL: expected a finite value, got ${value}.`);
    }
    const text = String(value);
    return text.includes(".") || text.includes("e") ? text : `${text}.0`;
}
