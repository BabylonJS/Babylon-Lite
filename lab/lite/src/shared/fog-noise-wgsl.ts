export const fogNoiseWgsl = `fn fogHash3(cell:vec3i,frame:i32)->f32{
let p=vec3u(cell);
var h=(p.x*1597334677u)^(p.y*3812015801u)^(p.z*2798796415u)^(bitcast<u32>(frame)*374761393u);
h=(h^(h>>16u))*2246822519u;
h=(h^(h>>13u))*3266489917u;
return f32(h^(h>>16u))*(1.0/4294967296.0);
}
fn fogNoise3(pos:vec3f,frame:i32)->f32{
let cell=vec3i(floor(pos));
let f=fract(pos);
let s=f*f*(vec3f(3.0)-2.0*f);
let x00=mix(fogHash3(cell,frame),fogHash3(cell+vec3i(1,0,0),frame),s.x);
let x10=mix(fogHash3(cell+vec3i(0,1,0),frame),fogHash3(cell+vec3i(1,1,0),frame),s.x);
let x01=mix(fogHash3(cell+vec3i(0,0,1),frame),fogHash3(cell+vec3i(1,0,1),frame),s.x);
let x11=mix(fogHash3(cell+vec3i(0,1,1),frame),fogHash3(cell+vec3i(1,1,1),frame),s.x);
return mix(mix(x00,x10,s.y),mix(x01,x11,s.y),s.z);
}`;
