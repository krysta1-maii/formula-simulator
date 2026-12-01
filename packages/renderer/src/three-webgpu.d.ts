// TypeScript ambient declarations for Three.js r180 WebGPU / TSL / Addons and WebGPU DOM APIs.
// Referenced from packages/renderer/src/index.ts so downstream strict consumers (e.g. apps/web)
// resolve @fs01/renderer with zero TS7016 or implicit-any errors.

// ---------------------------------------------------------------------------
// Minimal WebGPU DOM API types (for TypeScript DOM lib without @webgpu/types)
// ---------------------------------------------------------------------------

interface GPUAdapterInfo {
  readonly vendor: string;
  readonly architecture: string;
  readonly device: string;
  readonly description: string;
  readonly isFallbackAdapter?: boolean;
}

interface GPUSupportedFeatures {
  has(feature: string): boolean;
  readonly size: number;
  [Symbol.iterator](): IterableIterator<string>;
}

interface GPUSupportedLimits {
  readonly maxTextureDimension1D: number;
  readonly maxTextureDimension2D: number;
  readonly maxTextureDimension3D: number;
  readonly maxTextureArrayLayers: number;
  readonly maxBindGroups: number;
  readonly maxBufferSize: number;
  readonly maxUniformBufferBindingSize: number;
  readonly maxStorageBufferBindingSize: number;
}

interface GPUDeviceDescriptor {
  label?: string;
  requiredFeatures?: Iterable<string>;
  requiredLimits?: Record<string, number>;
}

interface GPURequestAdapterOptions {
  powerPreference?: 'low-power' | 'high-performance';
  forceFallbackAdapter?: boolean;
}

interface GPUAdapter {
  readonly features: GPUSupportedFeatures;
  readonly limits: GPUSupportedLimits;
  readonly info?: GPUAdapterInfo;
  readonly isFallbackAdapter?: boolean;
  requestDevice(descriptor?: GPUDeviceDescriptor): Promise<GPUDevice>;
}

interface GPUQueue {
  submit(commandBuffers: Iterable<GPUCommandBuffer>): void;
  writeBuffer(
    buffer: GPUBuffer,
    bufferOffset: number,
    data: BufferSource,
    dataOffset?: number,
    size?: number,
  ): void;
  writeTexture(
    destination: Record<string, unknown>,
    data: BufferSource,
    dataLayout: Record<string, unknown>,
    size: Iterable<number> | Record<string, unknown>,
  ): void;
  onSubmittedWorkDone(): Promise<undefined>;
}

interface GPUBuffer {
  readonly size: number;
  readonly usage: number;
  destroy(): void;
}

interface GPUTextureView {
  label: string;
}

interface GPUTexture {
  readonly width: number;
  readonly height: number;
  readonly depthOrArrayLayers: number;
  readonly mipLevelCount: number;
  readonly sampleCount: number;
  readonly format: string;
  createView(descriptor?: Record<string, unknown>): GPUTextureView;
  destroy(): void;
}

interface GPURenderPassEncoder {
  draw(vertexCount: number, instanceCount?: number, firstVertex?: number, firstInstance?: number): void;
  drawIndexed(
    indexCount: number,
    instanceCount?: number,
    firstIndex?: number,
    baseVertex?: number,
    firstInstance?: number,
  ): void;
  end(): void;
}

interface GPUCommandBuffer {
  label: string;
}

interface GPUCommandEncoder {
  beginRenderPass(descriptor: Record<string, unknown>): GPURenderPassEncoder;
  finish(descriptor?: Record<string, unknown>): GPUCommandBuffer;
}

interface GPUDevice {
  readonly features: GPUSupportedFeatures;
  readonly limits: GPUSupportedLimits;
  readonly queue: GPUQueue;
  readonly lost: Promise<{ readonly reason: string; readonly message: string }>;
  createCommandEncoder(descriptor?: Record<string, unknown>): GPUCommandEncoder;
  destroy(): void;
}

interface GPUCanvasConfiguration {
  device: GPUDevice;
  format: string;
  usage?: number;
  viewFormats?: Iterable<string>;
  colorSpace?: PredefinedColorSpace;
  alphaMode?: 'opaque' | 'premultiplied';
}

interface GPUCanvasContext {
  readonly canvas: HTMLCanvasElement | OffscreenCanvas;
  configure(configuration: GPUCanvasConfiguration): void;
  unconfigure(): void;
  getCurrentTexture(): GPUTexture;
}

interface GPU {
  requestAdapter(options?: GPURequestAdapterOptions): Promise<GPUAdapter | null>;
  getPreferredCanvasFormat(): string;
}

interface Navigator {
  readonly gpu?: GPU;
}

interface HTMLCanvasElement {
  getContext(contextId: 'webgpu'): GPUCanvasContext | null;
}

// ---------------------------------------------------------------------------
// Three.js r180 WebGPU entry (`three/webgpu`)
// ---------------------------------------------------------------------------

declare module 'three/webgpu' {
  export const REVISION: string;

  // Coordinate systems
  export type CoordinateSystem = number;
  export const WebGLCoordinateSystem: CoordinateSystem;
  export const WebGPUCoordinateSystem: CoordinateSystem;

  // Color spaces
  export type ColorSpace = '' | 'srgb' | 'srgb-linear' | (string & {});
  export const NoColorSpace: ColorSpace;
  export const SRGBColorSpace: ColorSpace;
  export const LinearSRGBColorSpace: ColorSpace;

  // Tone mapping
  export type ToneMapping = number;
  export const NoToneMapping: ToneMapping;
  export const LinearToneMapping: ToneMapping;
  export const ReinhardToneMapping: ToneMapping;
  export const CineonToneMapping: ToneMapping;
  export const ACESFilmicToneMapping: ToneMapping;
  export const AgXToneMapping: ToneMapping;
  export const NeutralToneMapping: ToneMapping;

  // Sides
  export type Side = number;
  export const FrontSide: Side;
  export const BackSide: Side;
  export const DoubleSide: Side;

  // Blending
  export type Blending = number;
  export const NoBlending: Blending;
  export const NormalBlending: Blending;
  export const AdditiveBlending: Blending;
  export const SubtractiveBlending: Blending;
  export const MultiplyBlending: Blending;
  export const CustomBlending: Blending;

  export type BlendingEquation = number;
  export const AddEquation: BlendingEquation;
  export const SubtractEquation: BlendingEquation;
  export const ReverseSubtractEquation: BlendingEquation;
  export const MinEquation: BlendingEquation;
  export const MaxEquation: BlendingEquation;

  export type BlendingDstFactor = number;
  export type BlendingSrcFactor = number;
  export const ZeroFactor: number;
  export const OneFactor: number;
  export const SrcColorFactor: number;
  export const OneMinusSrcColorFactor: number;
  export const SrcAlphaFactor: number;
  export const OneMinusSrcAlphaFactor: number;
  export const DstAlphaFactor: number;
  export const OneMinusDstAlphaFactor: number;
  export const DstColorFactor: number;
  export const OneMinusDstColorFactor: number;

  // Wrapping & filtering
  export type Wrapping = number;
  export const RepeatWrapping: Wrapping;
  export const ClampToEdgeWrapping: Wrapping;
  export const MirroredRepeatWrapping: Wrapping;

  export type MagnificationTextureFilter = number;
  export type MinificationTextureFilter = number;
  export const NearestFilter: number;
  export const LinearFilter: number;
  export const NearestMipmapNearestFilter: number;
  export const NearestMipmapLinearFilter: number;
  export const LinearMipmapNearestFilter: number;
  export const LinearMipmapLinearFilter: number;

  // Texture formats, types, mapping, normal map types, shadow map types
  export type PixelFormat = number;
  export const RGBAFormat: PixelFormat;
  export const RGBFormat: PixelFormat;
  export const RGFormat: PixelFormat;
  export const RedFormat: PixelFormat;
  export const DepthFormat: PixelFormat;
  export const DepthStencilFormat: PixelFormat;

  export type TextureDataType = number;
  export const UnsignedByteType: TextureDataType;
  export const HalfFloatType: TextureDataType;
  export const FloatType: TextureDataType;
  export const UnsignedShortType: TextureDataType;
  export const UnsignedIntType: TextureDataType;

  export type Mapping = number;
  export const UVMapping: Mapping;
  export const CubeReflectionMapping: Mapping;
  export const CubeRefractionMapping: Mapping;
  export const EquirectangularReflectionMapping: Mapping;
  export const EquirectangularRefractionMapping: Mapping;
  export const CubeUVReflectionMapping: Mapping;

  export type NormalMapTypes = number;
  export const TangentSpaceNormalMap: NormalMapTypes;
  export const ObjectSpaceNormalMap: NormalMapTypes;

  export type Usage = number;
  export const StaticDrawUsage: Usage;
  export const DynamicDrawUsage: Usage;
  export const StreamDrawUsage: Usage;

  export type ShadowMapType = number;
  export const BasicShadowMap: ShadowMapType;
  export const PCFShadowMap: ShadowMapType;
  export const PCFSoftShadowMap: ShadowMapType;
  export const VSMShadowMap: ShadowMapType;

  export const TimestampQuery: {
    readonly COMPUTE: string;
    readonly RENDER: string;
  };

  export type TypedArray =
    | Int8Array
    | Uint8Array
    | Uint8ClampedArray
    | Int16Array
    | Uint16Array
    | Int32Array
    | Uint32Array
    | Float32Array
    | Float64Array;

  export type ColorRepresentation = Color | string | number;

  // Math
  export class Vector2 {
    x: number;
    y: number;
    readonly isVector2: true;
    constructor(x?: number, y?: number);
    set(x: number, y: number): this;
    setScalar(scalar: number): this;
    copy(v: Vector2): this;
    clone(): Vector2;
    add(v: Vector2): this;
    sub(v: Vector2): this;
    multiplyScalar(s: number): this;
    length(): number;
    lengthSq(): number;
    normalize(): this;
    dot(v: Vector2): number;
    distanceTo(v: Vector2): number;
    toArray(array?: number[], offset?: number): number[];
    fromArray(array: ArrayLike<number>, offset?: number): this;
  }

  export class Vector3 {
    x: number;
    y: number;
    z: number;
    readonly isVector3: true;
    constructor(x?: number, y?: number, z?: number);
    set(x: number, y: number, z: number): this;
    setScalar(scalar: number): this;
    copy(v: Vector3): this;
    clone(): Vector3;
    add(v: Vector3): this;
    addVectors(a: Vector3, b: Vector3): this;
    addScaledVector(v: Vector3, s: number): this;
    sub(v: Vector3): this;
    subVectors(a: Vector3, b: Vector3): this;
    multiply(v: Vector3): this;
    multiplyScalar(s: number): this;
    divideScalar(s: number): this;
    negate(): this;
    dot(v: Vector3): number;
    cross(v: Vector3): this;
    crossVectors(a: Vector3, b: Vector3): this;
    length(): number;
    lengthSq(): number;
    normalize(): this;
    distanceTo(v: Vector3): number;
    distanceToSquared(v: Vector3): number;
    lerp(v: Vector3, alpha: number): this;
    lerpVectors(v1: Vector3, v2: Vector3, alpha: number): this;
    applyEuler(euler: Euler): this;
    applyAxisAngle(axis: Vector3, angle: number): this;
    applyMatrix3(m: Matrix3): this;
    applyMatrix4(m: Matrix4): this;
    applyQuaternion(q: Quaternion): this;
    transformDirection(m: Matrix4): this;
    setFromMatrixPosition(m: Matrix4): this;
    setFromMatrixColumn(m: Matrix4, index: number): this;
    setFromSphericalCoords(radius: number, phi: number, theta: number): this;
    fromBufferAttribute(attribute: BufferAttribute, index: number): this;
    project(camera: Camera): this;
    unproject(camera: Camera): this;
    min(v: Vector3): this;
    max(v: Vector3): this;
    clamp(min: Vector3, max: Vector3): this;
    equals(v: Vector3): boolean;
    toArray(array?: number[], offset?: number): number[];
    fromArray(array: ArrayLike<number>, offset?: number): this;
  }

  export class Vector4 {
    x: number;
    y: number;
    z: number;
    w: number;
    readonly isVector4: true;
    constructor(x?: number, y?: number, z?: number, w?: number);
    set(x: number, y: number, z: number, w: number): this;
    copy(v: Vector4): this;
    clone(): Vector4;
    toArray(array?: number[], offset?: number): number[];
    fromArray(array: ArrayLike<number>, offset?: number): this;
  }

  export class Euler {
    x: number;
    y: number;
    z: number;
    order: string;
    readonly isEuler: true;
    constructor(x?: number, y?: number, z?: number, order?: string);
    set(x: number, y: number, z: number, order?: string): this;
    copy(euler: Euler): this;
    clone(): Euler;
    setFromRotationMatrix(m: Matrix4, order?: string): this;
    setFromQuaternion(q: Quaternion, order?: string): this;
  }

  export class Quaternion {
    x: number;
    y: number;
    z: number;
    w: number;
    readonly isQuaternion: true;
    constructor(x?: number, y?: number, z?: number, w?: number);
    set(x: number, y: number, z: number, w: number): this;
    copy(q: Quaternion): this;
    clone(): Quaternion;
    setFromEuler(euler: Euler, update?: boolean): this;
    setFromAxisAngle(axis: Vector3, angle: number): this;
    setFromRotationMatrix(m: Matrix4): this;
    setFromUnitVectors(vFrom: Vector3, vTo: Vector3): this;
    multiply(q: Quaternion): this;
    premultiply(q: Quaternion): this;
    multiplyQuaternions(a: Quaternion, b: Quaternion): this;
    slerp(qb: Quaternion, t: number): this;
    invert(): this;
    conjugate(): this;
    normalize(): this;
    identity(): this;
    length(): number;
    lengthSq(): number;
    dot(v: Quaternion): number;
    angleTo(q: Quaternion): number;
    toArray(array?: number[], offset?: number): number[];
    fromArray(array: ArrayLike<number>, offset?: number): this;
  }

  export type Matrix3Tuple = [
    number, number, number,
    number, number, number,
    number, number, number,
  ];

  export type Matrix4Tuple = [
    number, number, number, number,
    number, number, number, number,
    number, number, number, number,
    number, number, number, number,
  ];

  export class Matrix3 {
    elements: Matrix3Tuple;
    readonly isMatrix3: true;
    constructor();
    set(
      n11: number, n12: number, n13: number,
      n21: number, n22: number, n23: number,
      n31: number, n32: number, n33: number,
    ): this;
    identity(): this;
    copy(m: Matrix3): this;
    clone(): Matrix3;
    setFromMatrix4(m: Matrix4): this;
    getNormalMatrix(matrix4: Matrix4): this;
    invert(): this;
    transpose(): this;
  }

  export class Matrix4 {
    elements: Matrix4Tuple;
    readonly isMatrix4: true;
    constructor();
    set(
      n11: number, n12: number, n13: number, n14: number,
      n21: number, n22: number, n23: number, n24: number,
      n31: number, n32: number, n33: number, n34: number,
      n41: number, n42: number, n43: number, n44: number,
    ): this;
    identity(): this;
    copy(m: Matrix4): this;
    clone(): Matrix4;
    makeTranslation(x: number | Vector3, y?: number, z?: number): this;
    makeRotationX(theta: number): this;
    makeRotationY(theta: number): this;
    makeRotationZ(theta: number): this;
    makeRotationAxis(axis: Vector3, angle: number): this;
    makeRotationFromEuler(euler: Euler): this;
    makeRotationFromQuaternion(q: Quaternion): this;
    makeScale(x: number, y: number, z: number): this;
    makeBasis(xAxis: Vector3, yAxis: Vector3, zAxis: Vector3): this;
    compose(position: Vector3, quaternion: Quaternion, scale: Vector3): this;
    decompose(position: Vector3, quaternion: Quaternion, scale: Vector3): this;
    multiply(m: Matrix4): this;
    premultiply(m: Matrix4): this;
    multiplyMatrices(a: Matrix4, b: Matrix4): this;
    invert(): this;
    transpose(): this;
    determinant(): number;
    setPosition(x: number | Vector3, y?: number, z?: number): this;
    lookAt(eye: Vector3, target: Vector3, up: Vector3): this;
    toArray(array?: number[], offset?: number): number[];
    fromArray(array: ArrayLike<number>, offset?: number): this;
  }

  export class Color {
    r: number;
    g: number;
    b: number;
    readonly isColor: true;
    constructor(r?: ColorRepresentation, g?: number, b?: number);
    set(color: ColorRepresentation): this;
    setHex(hex: number, colorSpace?: ColorSpace): this;
    setRGB(r: number, g: number, b: number, colorSpace?: ColorSpace): this;
    setHSL(h: number, s: number, l: number, colorSpace?: ColorSpace): this;
    setScalar(scalar: number): this;
    copy(color: Color): this;
    clone(): Color;
    getHex(colorSpace?: ColorSpace): number;
    getHexString(colorSpace?: ColorSpace): string;
    convertSRGBToLinear(): this;
    convertLinearToSRGB(): this;
    lerp(color: Color, alpha: number): this;
    lerpColors(color1: Color, color2: Color, alpha: number): this;
    multiplyScalar(s: number): this;
    equals(c: Color): boolean;
    toArray(array?: number[], offset?: number): number[];
  }

  export class Box3 {
    min: Vector3;
    max: Vector3;
    readonly isBox3: true;
    constructor(min?: Vector3, max?: Vector3);
    set(min: Vector3, max: Vector3): this;
    setFromObject(object: Object3D, precise?: boolean): this;
    setFromBufferAttribute(attribute: BufferAttribute): this;
    expandByPoint(point: Vector3): this;
    expandByObject(object: Object3D, precise?: boolean): this;
    getCenter(target: Vector3): Vector3;
    getSize(target: Vector3): Vector3;
    isEmpty(): boolean;
    makeEmpty(): this;
    clone(): Box3;
    copy(box: Box3): this;
  }

  export class Sphere {
    center: Vector3;
    radius: number;
    constructor(center?: Vector3, radius?: number);
    clone(): Sphere;
    copy(sphere: Sphere): this;
  }

  export class Curve<T extends Vector2 | Vector3 = Vector3> {
    getPoint(t: number, optionalTarget?: T): T;
    getPoints(divisions?: number): T[];
    getSpacedPoints(divisions?: number): T[];
    getLength(): number;
  }

  export class CatmullRomCurve3 extends Curve<Vector3> {
    points: Vector3[];
    closed: boolean;
    curveType: 'centripetal' | 'chordal' | 'catmullrom';
    tension: number;
    constructor(
      points?: Vector3[],
      closed?: boolean,
      curveType?: 'centripetal' | 'chordal' | 'catmullrom',
      tension?: number,
    );
  }

  export class Path extends Curve<Vector2> {
    moveTo(x: number, y: number): this;
    lineTo(x: number, y: number): this;
    quadraticCurveTo(aCPx: number, aCPy: number, aX: number, aY: number): this;
    bezierCurveTo(aCP1x: number, aCP1y: number, aCP2x: number, aCP2y: number, aX: number, aY: number): this;
    absarc(aX: number, aY: number, aRadius: number, aStartAngle: number, aEndAngle: number, aClockwise?: boolean): this;
    absellipse(
      aX: number, aY: number, xRadius: number, yRadius: number,
      aStartAngle: number, aEndAngle: number, aClockwise?: boolean, aRotation?: number,
    ): this;
    closePath(): this;
  }

  export class Shape extends Path {
    holes: Path[];
    constructor(points?: Vector2[]);
  }

  // Attributes & Geometries
  export class BufferAttribute {
    name: string;
    array: TypedArray;
    itemSize: number;
    count: number;
    normalized: boolean;
    usage: Usage;
    version: number;
    needsUpdate: boolean;
    readonly isBufferAttribute: true;
    constructor(array: TypedArray, itemSize: number, normalized?: boolean);
    setUsage(value: Usage): this;
    getX(index: number): number;
    getY(index: number): number;
    getZ(index: number): number;
    getW(index: number): number;
    setX(index: number, x: number): this;
    setY(index: number, y: number): this;
    setZ(index: number, z: number): this;
    setW(index: number, w: number): this;
    setXY(index: number, x: number, y: number): this;
    setXYZ(index: number, x: number, y: number, z: number): this;
    setXYZW(index: number, x: number, y: number, z: number, w: number): this;
    copy(source: BufferAttribute): this;
    clone(): BufferAttribute;
  }

  export class InstancedBufferAttribute extends BufferAttribute {
    meshPerAttribute: number;
    readonly isInstancedBufferAttribute: true;
    constructor(array: TypedArray, itemSize: number, normalized?: boolean, meshPerAttribute?: number);
  }

  export class BufferGeometry {
    id: number;
    uuid: string;
    name: string;
    type: string;
    index: BufferAttribute | null;
    attributes: Record<string, BufferAttribute>;
    groups: Array<{ start: number; count: number; materialIndex?: number }>;
    boundingBox: Box3 | null;
    boundingSphere: Sphere | null;
    userData: Record<string, any>;
    readonly isBufferGeometry: true;
    constructor();
    getIndex(): BufferAttribute | null;
    setIndex(index: BufferAttribute | number[] | null): this;
    getAttribute(name: string): BufferAttribute;
    setAttribute(name: string, attribute: BufferAttribute): this;
    deleteAttribute(name: string): this;
    hasAttribute(name: string): boolean;
    applyMatrix4(matrix: Matrix4): this;
    rotateX(angle: number): this;
    rotateY(angle: number): this;
    rotateZ(angle: number): this;
    translate(x: number, y: number, z: number): this;
    scale(x: number, y: number, z: number): this;
    center(): this;
    computeVertexNormals(): void;
    computeTangents(): void;
    computeBoundingBox(): void;
    computeBoundingSphere(): void;
    toNonIndexed(): BufferGeometry;
    setDrawRange(start: number, count: number): void;
    clone(): BufferGeometry;
    copy(source: BufferGeometry): this;
    dispose(): void;
  }

  export class BoxGeometry extends BufferGeometry {
    constructor(
      width?: number, height?: number, depth?: number,
      widthSegments?: number, heightSegments?: number, depthSegments?: number,
    );
  }

  export class PlaneGeometry extends BufferGeometry {
    constructor(width?: number, height?: number, widthSegments?: number, heightSegments?: number);
  }

  export class CircleGeometry extends BufferGeometry {
    constructor(radius?: number, segments?: number, thetaStart?: number, thetaLength?: number);
  }

  export class RingGeometry extends BufferGeometry {
    constructor(
      innerRadius?: number, outerRadius?: number, thetaSegments?: number,
      phiSegments?: number, thetaStart?: number, thetaLength?: number,
    );
  }

  export class CylinderGeometry extends BufferGeometry {
    constructor(
      radiusTop?: number, radiusBottom?: number, height?: number,
      radialSegments?: number, heightSegments?: number, openEnded?: boolean,
      thetaStart?: number, thetaLength?: number,
    );
  }

  export class ConeGeometry extends CylinderGeometry {
    constructor(
      radius?: number, height?: number, radialSegments?: number,
      heightSegments?: number, openEnded?: boolean, thetaStart?: number, thetaLength?: number,
    );
  }

  export class SphereGeometry extends BufferGeometry {
    constructor(
      radius?: number, widthSegments?: number, heightSegments?: number,
      phiStart?: number, phiLength?: number, thetaStart?: number, thetaLength?: number,
    );
  }

  export class IcosahedronGeometry extends BufferGeometry {
    constructor(radius?: number, detail?: number);
  }

  export class OctahedronGeometry extends BufferGeometry {
    constructor(radius?: number, detail?: number);
  }

  export class TorusGeometry extends BufferGeometry {
    constructor(
      radius?: number, tube?: number, radialSegments?: number,
      tubularSegments?: number, arc?: number,
    );
  }

  export class LatheGeometry extends BufferGeometry {
    constructor(points?: Vector2[], segments?: number, phiStart?: number, phiLength?: number);
  }

  export interface ExtrudeGeometryOptions {
    curveSegments?: number;
    steps?: number;
    depth?: number;
    bevelEnabled?: boolean;
    bevelThickness?: number;
    bevelSize?: number;
    bevelOffset?: number;
    bevelSegments?: number;
    extrudePath?: Curve<Vector3>;
    UVGenerator?: Record<string, unknown>;
  }

  export class ExtrudeGeometry extends BufferGeometry {
    constructor(shapes?: Shape | Shape[], options?: ExtrudeGeometryOptions);
  }

  export class TubeGeometry extends BufferGeometry {
    constructor(
      path?: Curve<Vector3>, tubularSegments?: number, radius?: number,
      radialSegments?: number, closed?: boolean,
    );
  }

  // Textures & RenderTargets
  export class Texture {
    id: number;
    uuid: string;
    name: string;
    image: any;
    mipmaps: any[];
    mapping: Mapping;
    wrapS: Wrapping;
    wrapT: Wrapping;
    magFilter: MagnificationTextureFilter;
    minFilter: MinificationTextureFilter;
    anisotropy: number;
    format: PixelFormat;
    type: TextureDataType;
    offset: Vector2;
    repeat: Vector2;
    center: Vector2;
    rotation: number;
    matrixAutoUpdate: boolean;
    generateMipmaps: boolean;
    premultiplyAlpha: boolean;
    flipY: boolean;
    unpackAlignment: number;
    colorSpace: ColorSpace;
    userData: Record<string, any>;
    needsUpdate: boolean;
    isPMREMTexture?: boolean;
    readonly isTexture: true;
    constructor(
      image?: any,
      mapping?: Mapping,
      wrapS?: Wrapping,
      wrapT?: Wrapping,
      magFilter?: MagnificationTextureFilter,
      minFilter?: MinificationTextureFilter,
      format?: PixelFormat,
      type?: TextureDataType,
      anisotropy?: number,
      colorSpace?: ColorSpace,
    );
    clone(): Texture;
    copy(source: Texture): this;
    dispose(): void;
  }

  export class DataTexture extends Texture {
    readonly isDataTexture: true;
    constructor(
      data?: TypedArray | null,
      width?: number,
      height?: number,
      format?: PixelFormat,
      type?: TextureDataType,
      mapping?: Mapping,
      wrapS?: Wrapping,
      wrapT?: Wrapping,
      magFilter?: MagnificationTextureFilter,
      minFilter?: MinificationTextureFilter,
      anisotropy?: number,
      colorSpace?: ColorSpace,
    );
  }

  export class DepthTexture extends Texture {
    readonly isDepthTexture: true;
    constructor(
      width: number,
      height: number,
      type?: TextureDataType,
      mapping?: Mapping,
      wrapS?: Wrapping,
      wrapT?: Wrapping,
      magFilter?: MagnificationTextureFilter,
      minFilter?: MinificationTextureFilter,
      anisotropy?: number,
      format?: PixelFormat,
    );
  }

  export class RenderTarget {
    width: number;
    height: number;
    depth: number;
    texture: Texture;
    textures: Texture[];
    depthBuffer: boolean;
    stencilBuffer: boolean;
    depthTexture: DepthTexture | null;
    samples: number;
    readonly isRenderTarget: true;
    constructor(width?: number, height?: number, options?: Record<string, any>);
    setSize(width: number, height: number, depth?: number): void;
    clone(): RenderTarget;
    dispose(): void;
  }

  // Nodes
  export class Node {
    id: number;
    uuid: string;
    name: string;
    nodeType: string | null;
    readonly isNode: true;
    static get type(): string;
    constructor(nodeType?: string | null);
    setup(builder: any): any;
    build(builder: any, output?: string | null): any;
    dispose(): void;
  }

  export class TempNode extends Node {
    readonly isTempNode: true;
    constructor(type?: string | null);
  }

  // Materials
  export interface MaterialParameters {
    name?: string;
    opacity?: number;
    transparent?: boolean;
    alphaTest?: number;
    blending?: Blending;
    blendSrc?: BlendingSrcFactor;
    blendDst?: BlendingDstFactor;
    blendEquation?: BlendingEquation;
    blendSrcAlpha?: number | null;
    blendDstAlpha?: number | null;
    blendEquationAlpha?: number | null;
    depthTest?: boolean;
    depthWrite?: boolean;
    colorWrite?: boolean;
    polygonOffset?: boolean;
    polygonOffsetFactor?: number;
    polygonOffsetUnits?: number;
    premultipliedAlpha?: boolean;
    side?: Side;
    toneMapped?: boolean;
    visible?: boolean;
    vertexColors?: boolean;
    fog?: boolean;
    wireframe?: boolean;
    userData?: Record<string, any>;
  }

  export class Material {
    id: number;
    uuid: string;
    name: string;
    type: string;
    opacity: number;
    transparent: boolean;
    alphaTest: number;
    blending: Blending;
    blendSrc: BlendingSrcFactor;
    blendDst: BlendingDstFactor;
    blendEquation: BlendingEquation;
    blendSrcAlpha: number | null;
    blendDstAlpha: number | null;
    blendEquationAlpha: number | null;
    depthTest: boolean;
    depthWrite: boolean;
    colorWrite: boolean;
    polygonOffset: boolean;
    polygonOffsetFactor: number;
    polygonOffsetUnits: number;
    premultipliedAlpha: boolean;
    side: Side;
    toneMapped: boolean;
    visible: boolean;
    vertexColors: boolean;
    fog: boolean;
    wireframe: boolean;
    version: number;
    needsUpdate: boolean;
    userData: Record<string, any>;
    readonly isMaterial: true;
    constructor();
    customProgramCacheKey(): string;
    clone(): this;
    copy(source: Material): this;
    dispose(): void;
  }

  export interface MeshBasicMaterialParameters extends MaterialParameters {
    color?: ColorRepresentation;
    map?: Texture | null;
    alphaMap?: Texture | null;
    aoMap?: Texture | null;
    aoMapIntensity?: number;
    envMap?: Texture | null;
    reflectivity?: number;
  }

  export class MeshBasicMaterial extends Material {
    color: Color;
    map: Texture | null;
    alphaMap: Texture | null;
    envMap: Texture | null;
    readonly isMeshBasicMaterial: true;
    constructor(parameters?: MeshBasicMaterialParameters);
  }

  export interface MeshStandardMaterialParameters extends MaterialParameters {
    color?: ColorRepresentation;
    roughness?: number;
    metalness?: number;
    map?: Texture | null;
    roughnessMap?: Texture | null;
    metalnessMap?: Texture | null;
    normalMap?: Texture | null;
    normalMapType?: NormalMapTypes;
    normalScale?: Vector2;
    bumpMap?: Texture | null;
    bumpScale?: number;
    aoMap?: Texture | null;
    aoMapIntensity?: number;
    emissive?: ColorRepresentation;
    emissiveIntensity?: number;
    emissiveMap?: Texture | null;
    envMap?: Texture | null;
    envMapIntensity?: number;
    alphaMap?: Texture | null;
    flatShading?: boolean;
  }

  export class MeshStandardMaterial extends Material {
    color: Color;
    roughness: number;
    metalness: number;
    map: Texture | null;
    roughnessMap: Texture | null;
    metalnessMap: Texture | null;
    normalMap: Texture | null;
    normalMapType: NormalMapTypes;
    normalScale: Vector2;
    bumpMap: Texture | null;
    bumpScale: number;
    aoMap: Texture | null;
    aoMapIntensity: number;
    emissive: Color;
    emissiveIntensity: number;
    emissiveMap: Texture | null;
    envMap: Texture | null;
    envMapIntensity: number;
    alphaMap: Texture | null;
    flatShading: boolean;
    readonly isMeshStandardMaterial: true;
    constructor(parameters?: MeshStandardMaterialParameters);
  }

  export interface MeshPhysicalMaterialParameters extends MeshStandardMaterialParameters {
    clearcoat?: number;
    clearcoatMap?: Texture | null;
    clearcoatRoughness?: number;
    clearcoatRoughnessMap?: Texture | null;
    clearcoatNormalScale?: Vector2;
    clearcoatNormalMap?: Texture | null;
    ior?: number;
    reflectivity?: number;
    iridescence?: number;
    iridescenceIOR?: number;
    sheen?: number;
    sheenRoughness?: number;
    sheenColor?: ColorRepresentation;
    specularIntensity?: number;
    specularColor?: ColorRepresentation;
    transmission?: number;
    thickness?: number;
    attenuationDistance?: number;
    attenuationColor?: ColorRepresentation;
    anisotropy?: number;
    anisotropyRotation?: number;
    anisotropyMap?: Texture | null;
  }

  export class MeshPhysicalMaterial extends MeshStandardMaterial {
    clearcoat: number;
    clearcoatMap: Texture | null;
    clearcoatRoughness: number;
    clearcoatRoughnessMap: Texture | null;
    clearcoatNormalScale: Vector2;
    clearcoatNormalMap: Texture | null;
    ior: number;
    reflectivity: number;
    iridescence: number;
    iridescenceIOR: number;
    sheen: number;
    sheenRoughness: number;
    sheenColor: Color;
    specularIntensity: number;
    specularColor: Color;
    transmission: number;
    thickness: number;
    anisotropy: number;
    anisotropyRotation: number;
    anisotropyMap: Texture | null;
    readonly isMeshPhysicalMaterial: true;
    constructor(parameters?: MeshPhysicalMaterialParameters);
  }

  export interface NodeMaterialNodeSlots {
    colorNode?: any;
    opacityNode?: any;
    alphaTestNode?: any;
    normalNode?: any;
    positionNode?: any;
    emissiveNode?: any;
    roughnessNode?: any;
    metalnessNode?: any;
    aoNode?: any;
    envNode?: any;
    mrtNode?: any;
    outputNode?: any;
    fragmentNode?: any;
    vertexNode?: any;
    backdropNode?: any;
    backdropAlphaNode?: any;
    clearcoatNode?: any;
    clearcoatRoughnessNode?: any;
    clearcoatNormalNode?: any;
    anisotropyNode?: any;
    castShadowPositionNode?: any;
    setup?(builder: any): any;
  }

  export class NodeMaterial extends Material implements NodeMaterialNodeSlots {
    colorNode: any;
    opacityNode: any;
    alphaTestNode: any;
    normalNode: any;
    positionNode: any;
    emissiveNode: any;
    roughnessNode: any;
    metalnessNode: any;
    aoNode: any;
    envNode: any;
    mrtNode: any;
    outputNode: any;
    fragmentNode: any;
    vertexNode: any;
    backdropNode: any;
    backdropAlphaNode: any;
    clearcoatNode: any;
    clearcoatRoughnessNode: any;
    clearcoatNormalNode: any;
    anisotropyNode: any;
    castShadowPositionNode: any;
    setup(builder: any): any;
    readonly isNodeMaterial: true;
    constructor(parameters?: MaterialParameters & NodeMaterialNodeSlots);
  }

  export class MeshBasicNodeMaterial extends MeshBasicMaterial implements NodeMaterialNodeSlots {
    colorNode: any;
    opacityNode: any;
    alphaTestNode: any;
    normalNode: any;
    positionNode: any;
    emissiveNode: any;
    roughnessNode: any;
    metalnessNode: any;
    aoNode: any;
    envNode: any;
    mrtNode: any;
    outputNode: any;
    fragmentNode: any;
    vertexNode: any;
    backdropNode: any;
    backdropAlphaNode: any;
    clearcoatNode: any;
    clearcoatRoughnessNode: any;
    clearcoatNormalNode: any;
    anisotropyNode: any;
    castShadowPositionNode: any;
    setup(builder: any): any;
    readonly isNodeMaterial: true;
    readonly isMeshBasicNodeMaterial: true;
    constructor(parameters?: MeshBasicMaterialParameters & NodeMaterialNodeSlots);
  }

  export class MeshStandardNodeMaterial extends MeshStandardMaterial implements NodeMaterialNodeSlots {
    colorNode: any;
    opacityNode: any;
    alphaTestNode: any;
    normalNode: any;
    positionNode: any;
    emissiveNode: any;
    roughnessNode: any;
    metalnessNode: any;
    aoNode: any;
    envNode: any;
    mrtNode: any;
    outputNode: any;
    fragmentNode: any;
    vertexNode: any;
    backdropNode: any;
    backdropAlphaNode: any;
    clearcoatNode: any;
    clearcoatRoughnessNode: any;
    clearcoatNormalNode: any;
    anisotropyNode: any;
    castShadowPositionNode: any;
    setup(builder: any): any;
    readonly isNodeMaterial: true;
    readonly isMeshStandardNodeMaterial: true;
    constructor(parameters?: MeshStandardMaterialParameters & NodeMaterialNodeSlots);
  }

  export class MeshPhysicalNodeMaterial extends MeshPhysicalMaterial implements NodeMaterialNodeSlots {
    colorNode: any;
    opacityNode: any;
    alphaTestNode: any;
    normalNode: any;
    positionNode: any;
    emissiveNode: any;
    roughnessNode: any;
    metalnessNode: any;
    aoNode: any;
    envNode: any;
    mrtNode: any;
    outputNode: any;
    fragmentNode: any;
    vertexNode: any;
    backdropNode: any;
    backdropAlphaNode: any;
    clearcoatNode: any;
    clearcoatRoughnessNode: any;
    clearcoatNormalNode: any;
    anisotropyNode: any;
    castShadowPositionNode: any;
    setup(builder: any): any;
    readonly isNodeMaterial: true;
    readonly isMeshPhysicalNodeMaterial: true;
    constructor(parameters?: MeshPhysicalMaterialParameters & NodeMaterialNodeSlots);
  }

  // Scene graph
  export class Object3D {
    id: number;
    uuid: string;
    name: string;
    type: string;
    parent: Object3D | null;
    children: Object3D[];
    up: Vector3;
    position: Vector3;
    rotation: Euler;
    quaternion: Quaternion;
    scale: Vector3;
    matrix: Matrix4;
    matrixWorld: Matrix4;
    matrixAutoUpdate: boolean;
    matrixWorldAutoUpdate: boolean;
    matrixWorldNeedsUpdate: boolean;
    visible: boolean;
    castShadow: boolean;
    receiveShadow: boolean;
    frustumCulled: boolean;
    renderOrder: number;
    userData: Record<string, any>;
    readonly isObject3D: true;
    constructor();
    add(...object: Object3D[]): this;
    remove(...object: Object3D[]): this;
    removeFromParent(): this;
    clear(): this;
    traverse(callback: (object: Object3D) => any): void;
    traverseVisible(callback: (object: Object3D) => any): void;
    getObjectByName(name: string): Object3D | undefined;
    lookAt(vector: Vector3 | number, y?: number, z?: number): void;
    updateMatrix(): void;
    updateMatrixWorld(force?: boolean): void;
    updateWorldMatrix(updateParents: boolean, updateChildren: boolean): void;
    getWorldPosition(target: Vector3): Vector3;
    getWorldQuaternion(target: Quaternion): Quaternion;
    getWorldScale(target: Vector3): Vector3;
    getWorldDirection(target: Vector3): Vector3;
    localToWorld(vector: Vector3): Vector3;
    worldToLocal(vector: Vector3): Vector3;
    rotateX(angle: number): this;
    rotateY(angle: number): this;
    rotateZ(angle: number): this;
    clone(recursive?: boolean): this;
    copy(source: Object3D, recursive?: boolean): this;
  }

  export class Group extends Object3D {
    readonly isGroup: true;
    constructor();
  }

  export class Fog {
    name: string;
    color: Color;
    near: number;
    far: number;
    readonly isFog: true;
    constructor(color: ColorRepresentation, near?: number, far?: number);
  }

  export class FogExp2 {
    name: string;
    color: Color;
    density: number;
    readonly isFogExp2: true;
    constructor(color: ColorRepresentation, density?: number);
  }

  export class Scene extends Object3D {
    background: Color | Texture | null;
    backgroundNode: any;
    environment: Texture | null;
    environmentNode: any;
    environmentIntensity: number;
    environmentRotation: Euler;
    fog: Fog | FogExp2 | null;
    overrideMaterial: Material | null;
    readonly isScene: true;
    constructor();
  }

  export class Mesh<
    TGeometry extends BufferGeometry = BufferGeometry,
    TMaterial extends Material | Material[] = Material | Material[],
  > extends Object3D {
    geometry: TGeometry;
    material: TMaterial;
    readonly isMesh: true;
    constructor(geometry?: TGeometry, material?: TMaterial);
  }

  export class InstancedMesh<
    TGeometry extends BufferGeometry = BufferGeometry,
    TMaterial extends Material | Material[] = Material | Material[],
  > extends Mesh<TGeometry, TMaterial> {
    count: number;
    instanceMatrix: InstancedBufferAttribute;
    instanceColor: InstancedBufferAttribute | null;
    boundingBox: Box3 | null;
    boundingSphere: Sphere | null;
    readonly isInstancedMesh: true;
    constructor(geometry: TGeometry | undefined, material: TMaterial | undefined, count: number);
    setMatrixAt(index: number, matrix: Matrix4): void;
    getMatrixAt(index: number, matrix: Matrix4): void;
    setColorAt(index: number, color: Color): void;
    getColorAt(index: number, color: Color): void;
    computeBoundingBox(): void;
    computeBoundingSphere(): void;
    dispose(): void;
  }

  // Cameras
  export class Camera extends Object3D {
    matrixWorldInverse: Matrix4;
    projectionMatrix: Matrix4;
    projectionMatrixInverse: Matrix4;
    readonly isCamera: true;
    constructor();
  }

  export class PerspectiveCamera extends Camera {
    fov: number;
    zoom: number;
    near: number;
    far: number;
    aspect: number;
    view: {
      enabled: boolean;
      fullWidth: number;
      fullHeight: number;
      offsetX: number;
      offsetY: number;
      width: number;
      height: number;
    } | null;
    readonly isPerspectiveCamera: true;
    constructor(fov?: number, aspect?: number, near?: number, far?: number);
    updateProjectionMatrix(): void;
    setViewOffset(fullWidth: number, fullHeight: number, x: number, y: number, width: number, height: number): void;
    clearViewOffset(): void;
  }

  export class OrthographicCamera extends Camera {
    zoom: number;
    left: number;
    right: number;
    top: number;
    bottom: number;
    near: number;
    far: number;
    view: {
      enabled: boolean;
      fullWidth: number;
      fullHeight: number;
      offsetX: number;
      offsetY: number;
      width: number;
      height: number;
    } | null;
    readonly isOrthographicCamera: true;
    constructor(left?: number, right?: number, top?: number, bottom?: number, near?: number, far?: number);
    updateProjectionMatrix(): void;
    setViewOffset(fullWidth: number, fullHeight: number, x: number, y: number, width: number, height: number): void;
    clearViewOffset(): void;
  }

  // Lights
  export class LightShadow {
    camera: Camera;
    bias: number;
    normalBias: number;
    radius: number;
    blurSamples: number;
    mapSize: Vector2;
    map: RenderTarget | null;
    matrix: Matrix4;
    autoUpdate: boolean;
    needsUpdate: boolean;
    constructor(camera: Camera);
    dispose(): void;
  }

  export class DirectionalLightShadow extends LightShadow {
    override camera: OrthographicCamera;
    constructor();
  }

  export class SpotLightShadow extends LightShadow {
    override camera: PerspectiveCamera;
    focus: number;
    constructor();
  }

  export class Light extends Object3D {
    color: Color;
    intensity: number;
    readonly isLight: true;
    constructor(color?: ColorRepresentation, intensity?: number);
    dispose(): void;
  }

  export class DirectionalLight extends Light {
    target: Object3D;
    shadow: DirectionalLightShadow;
    readonly isDirectionalLight: true;
    constructor(color?: ColorRepresentation, intensity?: number);
  }

  export class HemisphereLight extends Light {
    groundColor: Color;
    readonly isHemisphereLight: true;
    constructor(skyColor?: ColorRepresentation, groundColor?: ColorRepresentation, intensity?: number);
  }

  export class SpotLight extends Light {
    target: Object3D;
    distance: number;
    angle: number;
    penumbra: number;
    decay: number;
    shadow: SpotLightShadow;
    readonly isSpotLight: true;
    constructor(
      color?: ColorRepresentation,
      intensity?: number,
      distance?: number,
      angle?: number,
      penumbra?: number,
      decay?: number,
    );
  }

  // Raycaster
  export interface Intersection {
    distance: number;
    point: Vector3;
    object: Object3D;
    face?: { a: number; b: number; c: number; normal: Vector3; materialIndex: number } | null;
    faceIndex?: number;
    uv?: Vector2;
    instanceId?: number;
  }

  export class Raycaster {
    ray: { origin: Vector3; direction: Vector3 };
    near: number;
    far: number;
    camera: Camera;
    constructor(origin?: Vector3, direction?: Vector3, near?: number, far?: number);
    set(origin: Vector3, direction: Vector3): void;
    setFromCamera(coords: Vector2, camera: Camera): void;
    intersectObject(object: Object3D, recursive?: boolean, optionalTarget?: Intersection[]): Intersection[];
    intersectObjects(objects: Object3D[], recursive?: boolean, optionalTarget?: Intersection[]): Intersection[];
  }

  // WebGPU Renderer & PostProcessing
  export interface WebGPURendererParameters {
    canvas?: HTMLCanvasElement | OffscreenCanvas;
    antialias?: boolean;
    alpha?: boolean;
    depth?: boolean;
    stencil?: boolean;
    powerPreference?: 'default' | 'high-performance' | 'low-power';
    forceWebGL?: boolean;
    trackTimestamp?: boolean;
    preserveDrawingBuffer?: boolean;
    samples?: number;
  }

  export interface RendererInfoRender {
    frame: number;
    calls: number;
    drawCalls: number;
    triangles: number;
    points: number;
    lines: number;
    timestamp?: number;
  }

  export interface RendererInfo {
    autoReset: boolean;
    render: RendererInfoRender;
    compute: {
      frame: number;
      calls: number;
      timestamp?: number;
    };
    memory: {
      geometries: number;
      textures: number;
    };
    reset(): void;
  }

  export class WebGPURenderer {
    domElement: HTMLCanvasElement;
    backend: {
      isWebGPUBackend?: boolean;
      isWebGLBackend?: boolean;
      trackTimestamp?: boolean;
      hasFeature?: (name: string) => boolean;
      device?: GPUDevice;
      gl?: WebGL2RenderingContext;
      [key: string]: any;
    };
    shadowMap: {
      enabled: boolean;
      type: ShadowMapType;
    };
    toneMapping: ToneMapping;
    toneMappingExposure: number;
    outputColorSpace: ColorSpace;
    info: RendererInfo;
    readonly isWebGPURenderer: true;
    readonly isRenderer: true;
    constructor(parameters?: WebGPURendererParameters);
    init(): Promise<this>;
    setPixelRatio(value: number): void;
    getPixelRatio(): number;
    setSize(width: number, height: number, updateStyle?: boolean): void;
    getSize(target: Vector2): Vector2;
    getDrawingBufferSize(target: Vector2): Vector2;
    setClearColor(color: ColorRepresentation, alpha?: number): void;
    setClearAlpha(alpha: number): void;
    render(scene: Scene, camera: Camera): void;
    renderAsync(scene: Scene, camera: Camera): Promise<void>;
    resolveTimestampsAsync(type?: string): Promise<number>;
    setAnimationLoop(callback: ((time: number, frame?: any) => void) | null): void;
    hasFeature(name: string): boolean;
    dispose(): void;
  }

  export class PostProcessing {
    renderer: WebGPURenderer;
    outputNode: any;
    outputColorTransform: boolean;
    needsUpdate: boolean;
    _quadMesh?: any;
    constructor(renderer: WebGPURenderer, outputNode?: any);
    render(): void;
    renderAsync(): Promise<void>;
    dispose(): void;
  }
}

// ---------------------------------------------------------------------------
// Three.js r180 Shading Language (`three/tsl`)
// ---------------------------------------------------------------------------

declare module 'three/tsl' {
  import type { Camera, ColorRepresentation, Scene, Texture } from 'three/webgpu';

  export type TSLInput = TSLNode | number | boolean | any;

  export interface TSLNode {
    // Swizzles
    x: TSLNode;
    y: TSLNode;
    z: TSLNode;
    w: TSLNode;
    r: TSLNode;
    g: TSLNode;
    b: TSLNode;
    a: TSLNode;
    xy: TSLNode;
    xz: TSLNode;
    yz: TSLNode;
    yx: TSLNode;
    zw: TSLNode;
    xyz: TSLNode;
    rgb: TSLNode;
    rgba: TSLNode;
    xyzw: TSLNode;

    // Arithmetic & math
    add(...nodes: TSLInput[]): TSLNode;
    sub(...nodes: TSLInput[]): TSLNode;
    mul(...nodes: TSLInput[]): TSLNode;
    div(...nodes: TSLInput[]): TSLNode;
    mod(node: TSLInput): TSLNode;
    negate(): TSLNode;
    abs(): TSLNode;
    sign(): TSLNode;
    floor(): TSLNode;
    ceil(): TSLNode;
    round(): TSLNode;
    fract(): TSLNode;
    sin(): TSLNode;
    cos(): TSLNode;
    tan(): TSLNode;
    asin(): TSLNode;
    acos(): TSLNode;
    atan(node?: TSLInput): TSLNode;
    sqrt(): TSLNode;
    pow(node: TSLInput): TSLNode;
    pow2(): TSLNode;
    pow3(): TSLNode;
    exp(): TSLNode;
    log(): TSLNode;
    min(node: TSLInput): TSLNode;
    max(node: TSLInput): TSLNode;
    clamp(min?: TSLInput, max?: TSLInput): TSLNode;
    saturate(): TSLNode;
    oneMinus(): TSLNode;
    reciprocal(): TSLNode;
    mix(node: TSLInput, alpha: TSLInput): TSLNode;
    step(edge: TSLInput): TSLNode;
    smoothstep(edge0: TSLInput, edge1: TSLInput): TSLNode;
    dot(node: TSLInput): TSLNode;
    cross(node: TSLInput): TSLNode;
    length(): TSLNode;
    distance(node: TSLInput): TSLNode;
    normalize(): TSLNode;
    reflect(normal: TSLInput): TSLNode;

    // Comparisons & logic
    equal(node: TSLInput): TSLNode;
    notEqual(node: TSLInput): TSLNode;
    lessThan(node: TSLInput): TSLNode;
    greaterThan(node: TSLInput): TSLNode;
    lessThanEqual(node: TSLInput): TSLNode;
    greaterThanEqual(node: TSLInput): TSLNode;
    and(node: TSLInput): TSLNode;
    or(node: TSLInput): TSLNode;
    not(): TSLNode;
    select(a: TSLInput, b: TSLInput): TSLNode;

    // Assignment & casting
    assign(node: TSLInput): TSLNode;
    addAssign(node: TSLInput): TSLNode;
    subAssign(node: TSLInput): TSLNode;
    mulAssign(node: TSLInput): TSLNode;
    divAssign(node: TSLInput): TSLNode;
    toVar(name?: string): TSLNode;
    toConst(name?: string): TSLNode;
    toFloat(): TSLNode;
    toInt(): TSLNode;
    toUint(): TSLNode;
    toBool(): TSLNode;
    toVec2(): TSLNode;
    toVec3(): TSLNode;
    toVec4(): TSLNode;
    element(index: TSLInput): TSLNode;
    setName(name: string): TSLNode;
    context(ctx: Record<string, any>): TSLNode;
    dispose?(): void;

    [key: string]: any;
  }

  export interface UniformNode<T = any> extends TSLNode {
    value: T;
  }

  export interface UniformArrayNode<T = any> extends TSLNode {
    array: T[];
    elementType: string | null;
  }

  export interface PassNode extends TSLNode {
    setMRT(mrtNode: TSLNode): PassNode;
    getTextureNode(name?: string): TSLNode;
    getTexture(name?: string): Texture;
    getLinearDepthNode?(): TSLNode;
    setResolutionScale(scale: number): PassNode;
    dispose(): void;
  }

  export interface ConditionalNode extends TSLNode {
    ElseIf(condition: TSLInput, method: () => void): ConditionalNode;
    Else(method: () => void): ConditionalNode;
  }

  // Control flow & function wrappers
  export function Fn(jsFunc: (...args: any[]) => any): (...args: any[]) => TSLNode;
  export function If(condition: TSLInput, method: () => void): ConditionalNode;
  export function Var(node: TSLInput, name?: string): TSLNode;
  export function Return(value?: TSLInput): TSLNode;
  export function Discard(conditional?: TSLInput): TSLNode;

  // Constructors & uniforms
  export function uniform<T>(value: T, type?: string): UniformNode<T>;
  export function uniformArray<T>(values: T[], type?: string): UniformArrayNode<T>;
  export function attribute(name: string, type?: string): TSLNode;
  export function instancedBufferAttribute(attribute: any, type?: string): TSLNode;
  export function float(value?: TSLInput): TSLNode;
  export function int(value?: TSLInput): TSLNode;
  export function uint(value?: TSLInput): TSLNode;
  export function bool(value?: TSLInput): TSLNode;
  export function vec2(x?: TSLInput, y?: TSLInput): TSLNode;
  export function vec3(x?: TSLInput, y?: TSLInput, z?: TSLInput): TSLNode;
  export function vec4(x?: TSLInput, y?: TSLInput, z?: TSLInput, w?: TSLInput): TSLNode;
  export function color(value?: ColorRepresentation): TSLNode;
  export function uv(index?: number): TSLNode;

  // Sampling & passes
  export function texture(value: Texture, uvNode?: TSLInput, levelNode?: TSLInput): TSLNode;
  export function textureCubeUV(
    textureNode: TSLInput,
    directionNode: TSLInput,
    levelNode: TSLInput,
    texelWidthNode?: TSLInput,
    texelHeightNode?: TSLInput,
    maxMipNode?: TSLInput,
  ): TSLNode;
  export function getShIrradianceAt(normalNode: TSLInput, shCoefficients: TSLInput): TSLNode;
  export function normalMap(node: TSLInput, scaleNode?: TSLInput): TSLNode;
  export function convertToTexture(
    node: TSLInput,
    width?: number | null,
    height?: number | null,
    options?: Record<string, any>,
  ): TSLNode;
  export function pass(scene: Scene, camera: Camera, options?: Record<string, any>): PassNode;
  export function mrt(outputs: Record<string, TSLInput>): TSLNode;
  export function toneMapping(mapping: number, exposure: TSLInput, color: TSLInput): TSLNode;
  export function renderOutput(node: TSLInput, toneMapping?: number, outputColorSpace?: string): TSLNode;

  // Math functions
  export function abs(x: TSLInput): TSLNode;
  export function sign(x: TSLInput): TSLNode;
  export function floor(x: TSLInput): TSLNode;
  export function ceil(x: TSLInput): TSLNode;
  export function round(x: TSLInput): TSLNode;
  export function fract(x: TSLInput): TSLNode;
  export function mod(x: TSLInput, y: TSLInput): TSLNode;
  export function min(a: TSLInput, b: TSLInput): TSLNode;
  export function max(a: TSLInput, b: TSLInput): TSLNode;
  export function clamp(x: TSLInput, minVal?: TSLInput, maxVal?: TSLInput): TSLNode;
  export function saturate(x: TSLInput): TSLNode;
  export function mix(a: TSLInput, b: TSLInput, t: TSLInput): TSLNode;
  export function step(edge: TSLInput, x: TSLInput): TSLNode;
  export function smoothstep(edge0: TSLInput, edge1: TSLInput, x: TSLInput): TSLNode;
  export function select(cond: TSLInput, a: TSLInput, b: TSLInput): TSLNode;
  export function dot(a: TSLInput, b: TSLInput): TSLNode;
  export function cross(a: TSLInput, b: TSLInput): TSLNode;
  export function length(v: TSLInput): TSLNode;
  export function distance(a: TSLInput, b: TSLInput): TSLNode;
  export function normalize(v: TSLInput): TSLNode;
  export function pow(x: TSLInput, y: TSLInput): TSLNode;
  export function exp(x: TSLInput): TSLNode;
  export function log(x: TSLInput): TSLNode;
  export function sqrt(x: TSLInput): TSLNode;
  export function sin(x: TSLInput): TSLNode;
  export function cos(x: TSLInput): TSLNode;
  export function tan(x: TSLInput): TSLNode;
  export function atan(y: TSLInput, x?: TSLInput): TSLNode;

  // Built-in shader nodes
  export const positionGeometry: TSLNode;
  export const positionLocal: TSLNode;
  export const positionWorld: TSLNode;
  export const positionView: TSLNode;
  export const normalGeometry: TSLNode;
  export const normalLocal: TSLNode;
  export const normalWorld: TSLNode;
  export const normalView: TSLNode;
  export const tangentGeometry: TSLNode;
  export const tangentLocal: TSLNode;
  export const screenUV: TSLNode;
  export const screenCoordinate: TSLNode;
  export function viewportDepthTexture(uvNode?: TSLInput, levelNode?: TSLInput): TSLNode;
  export const viewportLinearDepth: TSLNode;
  export const linearDepth: (depth?: TSLInput) => TSLNode;
  export const cameraPosition: TSLNode;
  export const cameraNear: TSLNode;
  export const cameraFar: TSLNode;
  export const instanceIndex: TSLNode;
  export const materialEnvRotation: TSLNode;
  export const output: TSLNode;
}

// ---------------------------------------------------------------------------
// Three.js r180 TSL display post-processing nodes (`three/addons/tsl/display/*`)
// ---------------------------------------------------------------------------

declare module 'three/addons/tsl/display/GTAONode.js' {
  import type { Camera } from 'three/webgpu';
  import type { TSLInput, TSLNode, UniformNode } from 'three/tsl';

  export interface GTAONode extends TSLNode {}
  export class GTAONode {
    radius: UniformNode<number>;
    thickness: UniformNode<number>;
    scale: UniformNode<number>;
    samples: UniformNode<number>;
    distanceExponent: UniformNode<number>;
    distanceFallOff: UniformNode<number>;
    resolutionScale: number;
    setResolutionScale(scale: number): this;
    getTextureNode(): TSLNode;
    dispose(): void;
  }

  export function ao(depthNode: TSLInput, normalNode: TSLInput, camera: Camera): GTAONode;
  export default GTAONode;
}

declare module 'three/addons/tsl/display/BloomNode.js' {
  import type { TSLInput, TSLNode, UniformNode } from 'three/tsl';

  export interface BloomNode extends TSLNode {}
  export class BloomNode {
    strength: UniformNode<number>;
    radius: UniformNode<number>;
    threshold: UniformNode<number>;
    smoothWidth: UniformNode<number>;
    dispose(): void;
  }

  export function bloom(
    node: TSLInput,
    strength?: number,
    radius?: number,
    threshold?: number,
  ): BloomNode;
  export default BloomNode;
}

declare module 'three/addons/tsl/display/SMAANode.js' {
  import type { TSLInput, TSLNode } from 'three/tsl';

  export interface SMAANode extends TSLNode {}
  export class SMAANode {
    dispose(): void;
  }

  export function smaa(node: TSLInput): SMAANode;
  export default SMAANode;
}

declare module 'three/addons/tsl/display/DenoiseNode.js' {
  import type { Camera } from 'three/webgpu';
  import type { TSLInput, TSLNode, UniformNode } from 'three/tsl';

  export interface DenoiseNode extends TSLNode {}
  export class DenoiseNode {
    lumaPhi: UniformNode<number>;
    depthPhi: UniformNode<number>;
    normalPhi: UniformNode<number>;
    radius: UniformNode<number>;
    index: UniformNode<number>;
    dispose(): void;
  }

  export function denoise(
    node: TSLInput,
    depthNode: TSLInput,
    normalNode: TSLInput,
    camera: Camera,
  ): DenoiseNode;
  export default DenoiseNode;
}

declare module 'three/addons/tsl/display/*' {
  import type { TSLNode } from 'three/tsl';

  export interface DisplayNode extends TSLNode {}
  export class DisplayNode {
    dispose?(): void;
  }
  export default DisplayNode;
}

// ---------------------------------------------------------------------------
// Three.js r180 Addon Loaders & MeshoptDecoder
// ---------------------------------------------------------------------------

declare module 'three/addons/loaders/GLTFLoader.js' {
  import type { Group } from 'three/webgpu';

  export interface GLTF {
    animations: any[];
    scene: Group;
    scenes: Group[];
    cameras: any[];
    asset: Record<string, unknown>;
    parser: any;
    userData: Record<string, any>;
  }

  export class GLTFLoader {
    constructor(manager?: any);
    setMeshoptDecoder(meshoptDecoder: any): this;
    setKTX2Loader(ktx2Loader: any): this;
    setPath(path: string): this;
    load(
      url: string,
      onLoad: (gltf: GLTF) => void,
      onProgress?: (event: ProgressEvent) => void,
      onError?: (err: unknown) => void,
    ): void;
    loadAsync(url: string, onProgress?: (event: ProgressEvent) => void): Promise<GLTF>;
    parse(
      data: ArrayBuffer | string,
      path: string,
      onLoad: (gltf: GLTF) => void,
      onError?: (err: unknown) => void,
    ): void;
    parseAsync(data: ArrayBuffer | string, path: string): Promise<GLTF>;
  }
}

declare module 'three/addons/loaders/KTX2Loader.js' {
  import type { Texture } from 'three/webgpu';

  export interface KTX2WorkerConfig {
    astcSupported: boolean;
    astcHDRSupported?: boolean;
    etc1Supported: boolean;
    etc2Supported: boolean;
    dxtSupported: boolean;
    bptcSupported: boolean;
    pvrtcSupported: boolean;
  }

  export class KTX2Loader {
    workerConfig: KTX2WorkerConfig | null;
    constructor(manager?: any);
    setTranscoderPath(path: string): this;
    setWorkerLimit(workerLimit: number): this;
    detectSupport(renderer: any): this;
    detectSupportAsync(renderer: any): Promise<this>;
    load(
      url: string,
      onLoad: (texture: Texture) => void,
      onProgress?: (event: ProgressEvent) => void,
      onError?: (err: unknown) => void,
    ): void;
    loadAsync(url: string, onProgress?: (event: ProgressEvent) => void): Promise<Texture>;
    parse(
      buffer: ArrayBuffer,
      onLoad: (texture: Texture) => void,
      onError?: (err: unknown) => void,
    ): Promise<void>;
    dispose(): void;
  }
}

declare module 'three/addons/libs/meshopt_decoder.module.js' {
  export const MeshoptDecoder: {
    readonly supported: boolean;
    readonly ready: Promise<void>;
    decodeGltfBuffer(
      target: Uint8Array,
      count: number,
      size: number,
      source: Uint8Array,
      mode: string,
      filter?: string,
    ): void;
    decodeGltfBufferAsync(
      count: number,
      size: number,
      source: Uint8Array,
      mode: string,
      filter?: string,
    ): Promise<Uint8Array>;
  };
}
