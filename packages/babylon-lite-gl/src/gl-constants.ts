// Shared WebGL2 values, not a runtime enum object. The DOM literal types check
// the numbers without requiring a context (or a browser global) at import time.
export const ARRAY_BUFFER: WebGL2RenderingContext["ARRAY_BUFFER"] = 0x8892;
export const ELEMENT_ARRAY_BUFFER: WebGL2RenderingContext["ELEMENT_ARRAY_BUFFER"] = 0x8893;
export const STATIC_DRAW: WebGL2RenderingContext["STATIC_DRAW"] = 0x88e4;
export const DYNAMIC_DRAW: WebGL2RenderingContext["DYNAMIC_DRAW"] = 0x88e8;
export const FLOAT: WebGL2RenderingContext["FLOAT"] = 0x1406;
export const TRIANGLES: WebGL2RenderingContext["TRIANGLES"] = 0x0004;
export const UNSIGNED_SHORT: WebGL2RenderingContext["UNSIGNED_SHORT"] = 0x1403;
export const UNSIGNED_INT: WebGL2RenderingContext["UNSIGNED_INT"] = 0x1405;

export const COLOR_BUFFER_BIT: WebGL2RenderingContext["COLOR_BUFFER_BIT"] = 0x4000;
export const DEPTH_BUFFER_BIT: WebGL2RenderingContext["DEPTH_BUFFER_BIT"] = 0x0100;
export const STENCIL_BUFFER_BIT: WebGL2RenderingContext["STENCIL_BUFFER_BIT"] = 0x0400;
export const DEPTH_TEST: WebGL2RenderingContext["DEPTH_TEST"] = 0x0b71;
export const CULL_FACE: WebGL2RenderingContext["CULL_FACE"] = 0x0b44;
export const STENCIL_TEST: WebGL2RenderingContext["STENCIL_TEST"] = 0x0b90;
export const KEEP: WebGL2RenderingContext["KEEP"] = 0x1e00;
export const FRONT: WebGL2RenderingContext["FRONT"] = 0x0404;
export const BACK: WebGL2RenderingContext["BACK"] = 0x0405;
export const FRONT_AND_BACK: WebGL2RenderingContext["FRONT_AND_BACK"] = 0x0408;

export const MAX_TEXTURE_SIZE: WebGL2RenderingContext["MAX_TEXTURE_SIZE"] = 0x0d33;
export const MAX_COMBINED_TEXTURE_IMAGE_UNITS: WebGL2RenderingContext["MAX_COMBINED_TEXTURE_IMAGE_UNITS"] = 0x8b4d;
export const TEXTURE_2D: WebGL2RenderingContext["TEXTURE_2D"] = 0x0de1;
export const TEXTURE0: WebGL2RenderingContext["TEXTURE0"] = 0x84c0;
export const TEXTURE_MIN_FILTER: WebGL2RenderingContext["TEXTURE_MIN_FILTER"] = 0x2801;
export const TEXTURE_MAG_FILTER: WebGL2RenderingContext["TEXTURE_MAG_FILTER"] = 0x2800;
export const TEXTURE_WRAP_S: WebGL2RenderingContext["TEXTURE_WRAP_S"] = 0x2802;
export const TEXTURE_WRAP_T: WebGL2RenderingContext["TEXTURE_WRAP_T"] = 0x2803;
export const UNPACK_FLIP_Y_WEBGL: WebGL2RenderingContext["UNPACK_FLIP_Y_WEBGL"] = 0x9240;
export const UNPACK_PREMULTIPLY_ALPHA_WEBGL: WebGL2RenderingContext["UNPACK_PREMULTIPLY_ALPHA_WEBGL"] = 0x9241;
export const UNPACK_ALIGNMENT: WebGL2RenderingContext["UNPACK_ALIGNMENT"] = 0x0cf5;
export const LINEAR: WebGL2RenderingContext["LINEAR"] = 0x2601;
export const CLAMP_TO_EDGE: WebGL2RenderingContext["CLAMP_TO_EDGE"] = 0x812f;
export const RED: WebGL2RenderingContext["RED"] = 0x1903;
export const RG: WebGL2RenderingContext["RG"] = 0x8227;
export const RGB: WebGL2RenderingContext["RGB"] = 0x1907;
export const RGBA: WebGL2RenderingContext["RGBA"] = 0x1908;
export const R8: WebGL2RenderingContext["R8"] = 0x8229;
export const RG8: WebGL2RenderingContext["RG8"] = 0x822b;
export const RGB8: WebGL2RenderingContext["RGB8"] = 0x8051;
export const RGBA8: WebGL2RenderingContext["RGBA8"] = 0x8058;
export const UNSIGNED_BYTE: WebGL2RenderingContext["UNSIGNED_BYTE"] = 0x1401;
export const HALF_FLOAT: WebGL2RenderingContext["HALF_FLOAT"] = 0x140b;
