/// <reference path="./three-webgpu.d.ts" />
export type { LoadedR2Assets, RendererInitOptions } from './types';
export { loadR2Assets } from './assets';
export { FrameCanonicalizer } from './canonicalize';
export { RendererEngine, createRendererEngine } from './engine';
export { ZONE } from './shaders/bodyDeform';
export { createCar, type SourcePart } from './car';
