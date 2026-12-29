import {
  DEVICE_CAMERA_FOV_DEGREES,
  deviceBodySpec,
  frameDistance,
  orbitYawFromDrag,
  orbitYawFromWheel,
  pictureOrientationFor,
  restOrbit,
  screenAspectFromSize,
  screenGeometry,
  screenPointAt,
  stepOrbitSpring,
  textureUvForOrientation,
} from '../../domain/device-3d.ts'
import type { DeviceBodySpec, ScreenGeometry } from '../../domain/device-3d.ts'
import { isDuoDevice } from '../../domain/device-controls.ts'
import type { LiveInputEvent } from '../../domain/device-input.ts'
import { attachLiveKeyboardInput, keyboardControlOf } from './live-keyboard.ts'
import type { LiveKeyboardControl } from './live-keyboard.ts'
import type { DeviceInputControl, PictureSource } from './device-workspace-types.ts'

interface ThreeDRendererArgs {
  readonly deviceName: string
  readonly platform: 'ios' | 'android'
  readonly orientation: 'portrait' | 'landscape_left' | 'portrait_upside_down' | 'landscape_right'
  readonly restoreSeq: number
  readonly visible: boolean
  readonly pictureSource?: PictureSource | null | undefined
  readonly control?: DeviceInputControl | null | undefined
}

export interface ThreeDRendererEvents {
  readonly onContextLost: () => void
  readonly onHinge: (shape: 'closed' | 'open') => void
}

export interface Device3DRenderer {
  readonly update: (args: ThreeDRendererArgs) => void
  readonly dispose: () => void
}

interface Vec3 {
  readonly x: number
  readonly y: number
  readonly z: number
}

interface Point2 {
  readonly x: number
  readonly y: number
}

type Mat4 = Float32Array

const multiply = (a: Mat4, b: Mat4): Mat4 => {
  const out = new Float32Array(16)
  for (let column = 0; column < 4; column += 1) {
    for (let row = 0; row < 4; row += 1) {
      let value = 0
      for (let k = 0; k < 4; k += 1) {
        value += (a[k * 4 + row] ?? 0) * (b[column * 4 + k] ?? 0)
      }
      out[column * 4 + row] = value
    }
  }
  return out
}

const modelViewProjection = (yaw: number, distance: number, aspect: number): Mat4 => {
  const f = 1 / Math.tan((DEVICE_CAMERA_FOV_DEGREES * Math.PI) / 360)
  const near = 0.1
  const far = 100
  const nf = 1 / (near - far)
  const projection = new Float32Array([f / Math.max(0.01, aspect), 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) * nf, -1, 0, 0, 2 * far * near * nf, 0])
  const view = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, -distance, 1])
  const c = Math.cos(yaw)
  const s = Math.sin(yaw)
  const rotation = new Float32Array([c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, 0, 0, 0, 1])
  return multiply(multiply(projection, view), rotation)
}

const roundedRectPoints = (width: number, height: number, radius: number, segments = 6): ReadonlyArray<Point2> => {
  const hw = width / 2
  const hh = height / 2
  const r = Math.max(0, Math.min(radius, Math.min(hw, hh)))
  const corners = [
    { cx: hw - r, cy: hh - r, start: 0 },
    { cx: -hw + r, cy: hh - r, start: 90 },
    { cx: -hw + r, cy: -hh + r, start: 180 },
    { cx: hw - r, cy: -hh + r, start: 270 },
  ]
  const points: Array<Point2> = []
  for (const corner of corners) {
    for (let index = 0; index <= segments; index += 1) {
      const angle = ((corner.start + (90 * index) / segments) * Math.PI) / 180
      points.push({ x: corner.cx + Math.cos(angle) * r, y: corner.cy + Math.sin(angle) * r })
    }
  }
  return points
}

interface MeshData {
  readonly positions: Array<number>
  readonly normals: Array<number>
  readonly uvs: Array<number>
  readonly indices: Array<number>
}

const emptyMesh = (): MeshData => ({ positions: [], normals: [], uvs: [], indices: [] })

const pushVertex = (mesh: MeshData, position: Vec3, normal: Vec3, uv: Point2): number => {
  const index = mesh.positions.length / 3
  mesh.positions.push(position.x, position.y, position.z)
  mesh.normals.push(normal.x, normal.y, normal.z)
  mesh.uvs.push(uv.x, uv.y)
  return index
}

const pushTriangle = (mesh: MeshData, a: number, b: number, c: number): void => {
  mesh.indices.push(a, b, c)
}

const roundedRectFace = (mesh: MeshData, width: number, height: number, radius: number, z: number, normal: Vec3, uvFor: (point: Point2) => Point2): void => {
  const points = roundedRectPoints(width, height, radius)
  const center = pushVertex(mesh, { x: 0, y: 0, z }, normal, uvFor({ x: 0, y: 0 }))
  const ring = points.map(point => pushVertex(mesh, { x: point.x, y: point.y, z }, normal, uvFor(point)))
  for (let index = 0; index < ring.length; index += 1) {
    const current = ring[index]
    const next = ring[(index + 1) % ring.length]
    if (current !== undefined && next !== undefined) {
      pushTriangle(mesh, center, current, next)
    }
  }
}

const roundedRectSide = (mesh: MeshData, width: number, height: number, radius: number, depth: number): void => {
  const points = roundedRectPoints(width, height, radius)
  const half = depth / 2
  for (let index = 0; index < points.length; index += 1) {
    const a = points[index]
    const b = points[(index + 1) % points.length]
    if (a === undefined || b === undefined) {
      continue
    }
    const dx = b.x - a.x
    const dy = b.y - a.y
    const length = Math.hypot(dx, dy) || 1
    const normal: Vec3 = { x: dy / length, y: -dx / length, z: 0 }
    const a0 = pushVertex(mesh, { x: a.x, y: a.y, z: half }, normal, { x: 0, y: 0 })
    const b0 = pushVertex(mesh, { x: b.x, y: b.y, z: half }, normal, { x: 0, y: 0 })
    const a1 = pushVertex(mesh, { x: a.x, y: a.y, z: -half }, normal, { x: 0, y: 0 })
    const b1 = pushVertex(mesh, { x: b.x, y: b.y, z: -half }, normal, { x: 0, y: 0 })
    pushTriangle(mesh, a0, b0, b1)
    pushTriangle(mesh, a0, b1, a1)
  }
}

const cameraDisc = (mesh: MeshData, centerX: number, centerY: number, z: number, radius: number, segments = 18): void => {
  const center = pushVertex(mesh, { x: centerX, y: centerY, z }, { x: 0, y: 0, z: -1 }, { x: 0, y: 0 })
  const ring: Array<number> = []
  for (let index = 0; index < segments; index += 1) {
    const angle = (index / segments) * Math.PI * 2
    ring.push(pushVertex(mesh, { x: centerX + Math.cos(angle) * radius, y: centerY + Math.sin(angle) * radius, z }, { x: 0, y: 0, z: -1 }, { x: 0, y: 0 }))
  }
  for (let index = 0; index < ring.length; index += 1) {
    const a = ring[index]
    const b = ring[(index + 1) % ring.length]
    if (a !== undefined && b !== undefined) {
      pushTriangle(mesh, center, b, a)
    }
  }
}

interface GpuMesh {
  readonly positions: WebGLBuffer
  readonly normals: WebGLBuffer
  readonly uvs: WebGLBuffer
  readonly indices: WebGLBuffer
  readonly count: number
}

const uploadMesh = (gl: WebGLRenderingContext, mesh: MeshData): GpuMesh | null => {
  const positions = gl.createBuffer()
  const normals = gl.createBuffer()
  const uvs = gl.createBuffer()
  const indices = gl.createBuffer()
  if (positions === null || normals === null || uvs === null || indices === null) {
    return null
  }
  gl.bindBuffer(gl.ARRAY_BUFFER, positions)
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(mesh.positions), gl.STATIC_DRAW)
  gl.bindBuffer(gl.ARRAY_BUFFER, normals)
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(mesh.normals), gl.STATIC_DRAW)
  gl.bindBuffer(gl.ARRAY_BUFFER, uvs)
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(mesh.uvs), gl.STATIC_DRAW)
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indices)
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(mesh.indices), gl.STATIC_DRAW)
  return { positions, normals, uvs, indices, count: mesh.indices.length }
}

const deleteMesh = (gl: WebGLRenderingContext, mesh: GpuMesh | null): void => {
  if (mesh === null) {
    return
  }
  gl.deleteBuffer(mesh.positions)
  gl.deleteBuffer(mesh.normals)
  gl.deleteBuffer(mesh.uvs)
  gl.deleteBuffer(mesh.indices)
}

interface GeometryMeshes {
  readonly frame: GpuMesh | null
  readonly front: GpuMesh | null
  readonly back: GpuMesh | null
  readonly cameraRing: GpuMesh | null
  readonly cameraLens: GpuMesh | null
  readonly glass: GpuMesh | null
  readonly screen: GpuMesh | null
}

const buildGeometry = (
  gl: WebGLRenderingContext,
  spec: DeviceBodySpec,
  geometry: ScreenGeometry,
  orientation: ThreeDRendererArgs['orientation'],
): GeometryMeshes => {
  const frame = emptyMesh()
  roundedRectSide(frame, geometry.bodyWidth, geometry.bodyHeight, geometry.bodyRadius, geometry.depth)
  const front = emptyMesh()
  roundedRectFace(front, geometry.bodyWidth, geometry.bodyHeight, geometry.bodyRadius, geometry.depth / 2, { x: 0, y: 0, z: 1 }, () => ({ x: 0, y: 0 }))
  const back = emptyMesh()
  roundedRectFace(back, geometry.bodyWidth, geometry.bodyHeight, geometry.bodyRadius, -geometry.depth / 2, { x: 0, y: 0, z: -1 }, () => ({ x: 0, y: 0 }))
  const glass = emptyMesh()
  roundedRectFace(glass, geometry.width, geometry.height, geometry.screenRadius, geometry.depth / 2 + 0.001, { x: 0, y: 0, z: 1 }, () => ({ x: 0, y: 0 }))
  const screen = emptyMesh()
  roundedRectFace(screen, geometry.width, geometry.height, geometry.screenRadius, geometry.depth / 2 + 0.002, { x: 0, y: 0, z: 1 }, point => {
    const u = (point.x + geometry.width / 2) / geometry.width
    const vTop = (geometry.height / 2 - point.y) / geometry.height
    const raw = textureUvForOrientation(orientation, u, vTop)
    return { x: raw.x, y: 1 - raw.y }
  })
  const cameraX = spec.shape === 'ios-phone' || spec.shape === 'android-phone' ? -geometry.bodyWidth * 0.24 : -geometry.bodyWidth * 0.14
  const cameraY = geometry.bodyHeight * 0.36
  const cameraRing = emptyMesh()
  cameraDisc(cameraRing, cameraX, cameraY, -geometry.depth / 2 - 0.004, 0.17)
  const cameraLens = emptyMesh()
  cameraDisc(cameraLens, cameraX, cameraY, -geometry.depth / 2 - 0.005, 0.105)
  return {
    frame: uploadMesh(gl, frame),
    front: uploadMesh(gl, front),
    back: uploadMesh(gl, back),
    cameraRing: uploadMesh(gl, cameraRing),
    cameraLens: uploadMesh(gl, cameraLens),
    glass: uploadMesh(gl, glass),
    screen: uploadMesh(gl, screen),
  }
}

const vertexSource = `
attribute vec3 aPosition;
attribute vec3 aNormal;
attribute vec2 aUv;
uniform mat4 uModelViewProjection;
varying vec3 vNormal;
varying vec2 vUv;
void main() {
  vNormal = aNormal;
  vUv = aUv;
  gl_Position = uModelViewProjection * vec4(aPosition, 1.0);
}
`

const fragmentSource = `
precision mediump float;
varying vec3 vNormal;
varying vec2 vUv;
uniform vec3 uColor;
uniform sampler2D uTexture;
uniform float uUseTexture;
uniform vec3 uLightDirection;
void main() {
  vec3 normal = normalize(vNormal);
  float light = 0.56 + 0.44 * max(dot(normal, normalize(uLightDirection)), 0.0);
  vec3 color = uColor;
  if (uUseTexture > 0.5) {
    color = texture2D(uTexture, vUv).rgb;
    light = 0.94;
  }
  gl_FragColor = vec4(color * light, 1.0);
}
`

const compileShader = (gl: WebGLRenderingContext, type: number, source: string): WebGLShader | null => {
  const shader = gl.createShader(type)
  if (shader === null) {
    return null
  }
  gl.shaderSource(shader, source)
  gl.compileShader(shader)
  if (gl.getShaderParameter(shader, gl.COMPILE_STATUS) !== true) {
    gl.deleteShader(shader)
    return null
  }
  return shader
}

const createProgram = (gl: WebGLRenderingContext): WebGLProgram | null => {
  const vertex = compileShader(gl, gl.VERTEX_SHADER, vertexSource)
  const fragment = compileShader(gl, gl.FRAGMENT_SHADER, fragmentSource)
  if (vertex === null || fragment === null) {
    if (vertex !== null) {
      gl.deleteShader(vertex)
    }
    if (fragment !== null) {
      gl.deleteShader(fragment)
    }
    return null
  }
  const program = gl.createProgram()
  if (program === null) {
    gl.deleteShader(vertex)
    gl.deleteShader(fragment)
    return null
  }
  gl.attachShader(program, vertex)
  gl.attachShader(program, fragment)
  gl.linkProgram(program)
  gl.deleteShader(vertex)
  gl.deleteShader(fragment)
  if (gl.getProgramParameter(program, gl.LINK_STATUS) !== true) {
    gl.deleteProgram(program)
    return null
  }
  return program
}

const metalColor: readonly [number, number, number] = [0.72, 0.75, 0.78]
const glassColor: readonly [number, number, number] = [0.035, 0.04, 0.05]
const cameraRingColor: readonly [number, number, number] = [0.55, 0.58, 0.61]
const lensColor: readonly [number, number, number] = [0.02, 0.025, 0.035]

const aspectOfPicture = (picture: PictureSource | null): number | null =>
  picture === null ? null : screenAspectFromSize(picture.canvas.width, picture.canvas.height)

const sameAspect = (left: number | null, right: number | null): boolean => left === right || (left !== null && right !== null && Math.abs(left - right) < 1e-6)

export const createDevice3DRenderer = (canvas: HTMLCanvasElement, events: ThreeDRendererEvents): Device3DRenderer | null => {
  const context = (() => {
    try {
      return canvas.getContext('webgl', { alpha: true, antialias: true, premultipliedAlpha: false })
    } catch {
      return null
    }
  })()
  if (context === null) {
    events.onContextLost()
    return null
  }
  const program = createProgram(context)
  if (program === null) {
    events.onContextLost()
    return null
  }
  context.useProgram(program)
  const attributePosition = context.getAttribLocation(program, 'aPosition')
  const attributeNormal = context.getAttribLocation(program, 'aNormal')
  const attributeUv = context.getAttribLocation(program, 'aUv')
  const uniformMvp = context.getUniformLocation(program, 'uModelViewProjection')
  const uniformColor = context.getUniformLocation(program, 'uColor')
  const uniformTexture = context.getUniformLocation(program, 'uTexture')
  const uniformUseTexture = context.getUniformLocation(program, 'uUseTexture')
  const uniformLight = context.getUniformLocation(program, 'uLightDirection')

  const texture = context.createTexture()
  if (texture !== null) {
    context.bindTexture(context.TEXTURE_2D, texture)
    context.texParameteri(context.TEXTURE_2D, context.TEXTURE_MIN_FILTER, context.LINEAR)
    context.texParameteri(context.TEXTURE_2D, context.TEXTURE_MAG_FILTER, context.LINEAR)
    context.texParameteri(context.TEXTURE_2D, context.TEXTURE_WRAP_S, context.CLAMP_TO_EDGE)
    context.texParameteri(context.TEXTURE_2D, context.TEXTURE_WRAP_T, context.CLAMP_TO_EDGE)
  }

  context.clearColor(0, 0, 0, 0)
  context.enable(context.DEPTH_TEST)
  context.depthFunc(context.LEQUAL)
  context.disable(context.CULL_FACE)

  let args: ThreeDRendererArgs = {
    deviceName: '',
    platform: 'ios',
    orientation: 'portrait',
    restoreSeq: 0,
    visible: false,
    pictureSource: null,
    control: null,
  }
  let spec = deviceBodySpec('ios', '')
  let geometry = screenGeometry(spec, 'portrait')
  let meshes: GeometryMeshes = { frame: null, front: null, back: null, cameraRing: null, cameraLens: null, glass: null, screen: null }
  let renderedOrientation: ThreeDRendererArgs['orientation'] = 'portrait'
  let renderedAspect: number | null = null
  let distance = frameDistance(1, 2, 0.085, 1)
  let currentDistance = distance
  let orbit = restOrbit
  let draggingOrbit = false
  let orbitStartYaw = 0
  let orbitStartX = 0
  let activePointer: { readonly id: number; readonly mode: 'touch' | 'orbit' } | null = null
  let lastTouch: Point2 = { x: 0.5, y: 0.5 }
  let pinchAccum = 0
  let gestureScale = 1
  let orbitHoldUntil = 0
  let restoreSeen = -1
  let disposed = false
  let raf: number | null = null
  let textureReady = false
  const reducedMotion = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true

  const clearMeshes = () => {
    deleteMesh(context, meshes.frame)
    deleteMesh(context, meshes.front)
    deleteMesh(context, meshes.back)
    deleteMesh(context, meshes.cameraRing)
    deleteMesh(context, meshes.cameraLens)
    deleteMesh(context, meshes.glass)
    deleteMesh(context, meshes.screen)
    meshes = { frame: null, front: null, back: null, cameraRing: null, cameraLens: null, glass: null, screen: null }
  }

  const currentPicture = (): PictureSource | null => args.pictureSource ?? null

  const rebuildGeometry = (orientation: ThreeDRendererArgs['orientation'], screenAspect: number | null) => {
    renderedOrientation = orientation
    renderedAspect = screenAspect
    spec = deviceBodySpec(args.platform, args.deviceName)
    geometry = screenGeometry(spec, orientation, screenAspect)
    clearMeshes()
    meshes = buildGeometry(context, spec, geometry, orientation)
    const rect = canvas.getBoundingClientRect()
    const aspect = rect.width > 0 && rect.height > 0 ? rect.width / rect.height : 1
    distance = frameDistance(geometry.bodyWidth, geometry.bodyHeight, geometry.depth, aspect)
    if (Math.abs(currentDistance - distance) > 0.05 && currentDistance > 0 && !reducedMotion) {
      currentDistance = Math.max(currentDistance, distance * 1.2)
    } else {
      currentDistance = distance
    }
  }

  const sendTouch = (event: Extract<LiveInputEvent, { readonly _tag: 'pointer' }>): void => {
    if (!args.visible) {
      return
    }
    const control = args.control
    if (control !== null && control !== undefined) {
      control.sendTouch([event])
    }
  }

  const touchPointAt = (clientX: number, clientY: number): Point2 | null => {
    const rect = canvas.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) {
      return null
    }
    const ndcX = ((clientX - rect.left) / rect.width) * 2 - 1
    const ndcY = 1 - ((clientY - rect.top) / rect.height) * 2
    return screenPointAt({
      ndcX,
      ndcY,
      yaw: orbit.yaw,
      canvasAspect: rect.width / rect.height,
      distance: currentDistance,
      width: geometry.width,
      height: geometry.height,
      depth: geometry.depth,
    })
  }

  const endPointer = (commitTouch: boolean) => {
    if (activePointer === null) {
      return
    }
    const activeMode = activePointer.mode
    const activeId = activePointer.id
    activePointer = null
    if (activeMode === 'touch' && commitTouch) {
      sendTouch({ _tag: 'pointer', action: 'end', x: lastTouch.x, y: lastTouch.y })
    }
    if (activeMode === 'orbit') {
      draggingOrbit = false
      if (reducedMotion) {
        orbit = restOrbit
      }
    }
    if (canvas.hasPointerCapture(activeId)) {
      canvas.releasePointerCapture(activeId)
    }
  }

  const onPointerDown = (event: PointerEvent) => {
    if (event.button !== 0 || activePointer !== null) {
      return
    }
    event.preventDefault()
    canvas.focus({ preventScroll: true })
    try {
      canvas.setPointerCapture(event.pointerId)
    } catch {
      canvas.focus({ preventScroll: true })
    }
    const hit = event.altKey ? null : touchPointAt(event.clientX, event.clientY)
    if (hit !== null) {
      activePointer = { id: event.pointerId, mode: 'touch' }
      lastTouch = hit
      sendTouch({ _tag: 'pointer', action: 'begin', x: hit.x, y: hit.y })
      return
    }
    activePointer = { id: event.pointerId, mode: 'orbit' }
    draggingOrbit = true
    orbitStartYaw = orbit.yaw
    orbitStartX = event.clientX
    orbit = { yaw: orbit.yaw, velocity: 0 }
  }

  const onPointerMove = (event: PointerEvent) => {
    if (activePointer === null || activePointer.id !== event.pointerId) {
      return
    }
    if (activePointer.mode === 'touch') {
      const hit = touchPointAt(event.clientX, event.clientY)
      if (hit !== null) {
        lastTouch = hit
        sendTouch({ _tag: 'pointer', action: 'move', x: hit.x, y: hit.y })
      }
      return
    }
    const rect = canvas.getBoundingClientRect()
    orbit = { yaw: orbitYawFromDrag(orbitStartYaw, event.clientX - orbitStartX, rect.width), velocity: 0 }
  }

  const onPointerUp = (event: PointerEvent) => {
    if (activePointer === null || activePointer.id !== event.pointerId) {
      return
    }
    if (activePointer.mode === 'touch') {
      const hit = touchPointAt(event.clientX, event.clientY)
      endPointer(false)
      sendTouch({ _tag: 'pointer', action: 'end', x: hit?.x ?? lastTouch.x, y: hit?.y ?? lastTouch.y })
    } else {
      endPointer(true)
    }
  }

  const onPointerCancel = (event: PointerEvent) => {
    if (activePointer === null || activePointer.id !== event.pointerId) {
      return
    }
    endPointer(true)
  }

  const onWheel = (event: WheelEvent) => {
    event.preventDefault()
    if (event.ctrlKey || event.metaKey) {
      if (!isDuoDevice(args.deviceName)) {
        return
      }
      pinchAccum += event.deltaY
      if (Math.abs(pinchAccum) >= 24) {
        const shape = pinchAccum < 0 ? 'open' : 'closed'
        pinchAccum = 0
        events.onHinge(shape)
      }
      return
    }
    orbit = { yaw: orbitYawFromWheel(orbit.yaw, event.deltaY), velocity: 0 }
    orbitHoldUntil = reducedMotion ? 0 : performance.now() + 160
  }

  const onGestureStart = (event: Event) => {
    event.preventDefault()
    gestureScale = 1
  }

  const onGestureChange = (event: Event) => {
    event.preventDefault()
    if (!isDuoDevice(args.deviceName)) {
      return
    }
    const scale = 'scale' in event && typeof event.scale === 'number' ? event.scale : 1
    if (gestureScale > 0 && Math.abs(scale - gestureScale) >= 0.12) {
      events.onHinge(scale > gestureScale ? 'open' : 'closed')
      gestureScale = scale
    }
  }

  const onGestureEnd = (event: Event) => {
    event.preventDefault()
    gestureScale = 1
  }

  const onBlur = () => {
    if (activePointer !== null) {
      endPointer(true)
    }
    draggingOrbit = false
    pinchAccum = 0
    gestureScale = 1
    orbitHoldUntil = 0
    if (reducedMotion) {
      orbit = restOrbit
    }
  }

  const onContextLost = (event: Event) => {
    event.preventDefault()
    events.onContextLost()
  }

  canvas.addEventListener('pointerdown', onPointerDown)
  canvas.addEventListener('pointermove', onPointerMove)
  canvas.addEventListener('pointerup', onPointerUp)
  canvas.addEventListener('pointercancel', onPointerCancel)
  canvas.addEventListener('lostpointercapture', onPointerCancel)
  canvas.addEventListener('wheel', onWheel, { passive: false })
  canvas.addEventListener('gesturestart', onGestureStart)
  canvas.addEventListener('gesturechange', onGestureChange)
  canvas.addEventListener('gestureend', onGestureEnd)
  canvas.addEventListener('webglcontextlost', onContextLost)
  globalThis.addEventListener('blur', onBlur)

  let keyboard: { readonly control: LiveKeyboardControl; readonly detach: () => void } | null = null
  const syncKeyboard = () => {
    const next = keyboardControlOf(args.control)
    if (next === keyboard?.control) {
      return
    }
    keyboard?.detach()
    keyboard = next === null ? null : { control: next, detach: attachLiveKeyboardInput(canvas, next) }
  }

  const drawMesh = (mesh: GpuMesh | null, color: readonly [number, number, number], textured: boolean) => {
    if (mesh === null) {
      return
    }
    context.bindBuffer(context.ARRAY_BUFFER, mesh.positions)
    context.enableVertexAttribArray(attributePosition)
    context.vertexAttribPointer(attributePosition, 3, context.FLOAT, false, 0, 0)
    context.bindBuffer(context.ARRAY_BUFFER, mesh.normals)
    context.enableVertexAttribArray(attributeNormal)
    context.vertexAttribPointer(attributeNormal, 3, context.FLOAT, false, 0, 0)
    context.bindBuffer(context.ARRAY_BUFFER, mesh.uvs)
    context.enableVertexAttribArray(attributeUv)
    context.vertexAttribPointer(attributeUv, 2, context.FLOAT, false, 0, 0)
    context.bindBuffer(context.ELEMENT_ARRAY_BUFFER, mesh.indices)
    context.uniform3f(uniformColor, color[0], color[1], color[2])
    context.uniform1f(uniformUseTexture, textured && textureReady ? 1 : 0)
    if (textured && texture !== null) {
      context.activeTexture(context.TEXTURE0)
      context.bindTexture(context.TEXTURE_2D, texture)
      context.uniform1i(uniformTexture, 0)
    }
    context.drawElements(context.TRIANGLES, mesh.count, context.UNSIGNED_SHORT, 0)
  }

  let previousTime = performance.now()

  const stopLoop = (): void => {
    if (raf !== null) {
      cancelAnimationFrame(raf)
      raf = null
    }
  }

  const startLoop = (): void => {
    if (disposed || raf !== null || !args.visible) {
      return
    }
    previousTime = performance.now()
    raf = requestAnimationFrame(frame)
  }

  const frame = (time: number) => {
    raf = null
    if (disposed || !args.visible) {
      return
    }
    raf = requestAnimationFrame(frame)
    const dt = Math.min(0.05, Math.max(0, (time - previousTime) / 1000))
    previousTime = time
    const picture = currentPicture()
    const wantedOrientation = pictureOrientationFor(args.platform, picture?.orientation ?? args.orientation, picture !== null)
    const wantedAspect = aspectOfPicture(picture)
    if (wantedOrientation !== renderedOrientation || !sameAspect(wantedAspect, renderedAspect)) {
      rebuildGeometry(wantedOrientation, wantedAspect)
    }

    const rect = canvas.getBoundingClientRect()
    const pixelRatio = Math.max(1, Math.min(2, globalThis.devicePixelRatio || 1))
    const width = Math.max(1, Math.round(rect.width * pixelRatio))
    const height = Math.max(1, Math.round(rect.height * pixelRatio))
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width
      canvas.height = height
      const aspect = rect.width > 0 && rect.height > 0 ? rect.width / rect.height : 1
      distance = frameDistance(geometry.bodyWidth, geometry.bodyHeight, geometry.depth, aspect)
    }
    context.viewport(0, 0, width, height)
    context.clear(context.COLOR_BUFFER_BIT | context.DEPTH_BUFFER_BIT)

    if (!draggingOrbit && time >= orbitHoldUntil) {
      if (reducedMotion) {
        orbit = restOrbit
      } else {
        orbit = stepOrbitSpring(orbit, dt, false)
      }
    }
    if (reducedMotion) {
      currentDistance = distance
    } else {
      currentDistance += (distance - currentDistance) * Math.min(1, dt * 8)
    }

    textureReady = false
    if (picture !== null && texture !== null && picture.canvas.width > 0 && picture.canvas.height > 0) {
      try {
        context.activeTexture(context.TEXTURE0)
        context.bindTexture(context.TEXTURE_2D, texture)
        context.pixelStorei(context.UNPACK_FLIP_Y_WEBGL, true)
        context.texImage2D(context.TEXTURE_2D, 0, context.RGBA, context.RGBA, context.UNSIGNED_BYTE, picture.canvas)
        textureReady = true
      } catch {
        textureReady = false
      }
    }

    const aspect = rect.width > 0 && rect.height > 0 ? rect.width / rect.height : 1
    context.uniformMatrix4fv(uniformMvp, false, modelViewProjection(orbit.yaw, currentDistance, aspect))
    context.uniform3f(uniformLight, -0.35, 0.55, 0.8)

    drawMesh(meshes.front, spec.backColor, false)
    drawMesh(meshes.back, spec.backColor, false)
    drawMesh(meshes.cameraRing, cameraRingColor, false)
    drawMesh(meshes.cameraLens, lensColor, false)
    drawMesh(meshes.frame, metalColor, false)
    drawMesh(meshes.glass, glassColor, false)
    drawMesh(meshes.screen, [1, 1, 1], true)
  }

  rebuildGeometry(pictureOrientationFor(args.platform, args.orientation, currentPicture() !== null), aspectOfPicture(currentPicture()))
  currentDistance = distance

  return {
    update: (next: ThreeDRendererArgs) => {
      const deviceChanged = next.deviceName !== args.deviceName || next.platform !== args.platform
      const restored = next.restoreSeq !== restoreSeen && next.restoreSeq !== 0
      const becameVisible = next.visible && !args.visible
      args = next
      if (restoreSeen === -1) {
        restoreSeen = next.restoreSeq
      } else if (restored) {
        restoreSeen = next.restoreSeq
        orbit = restOrbit
        draggingOrbit = false
        orbitHoldUntil = 0
        pinchAccum = 0
        gestureScale = 1
        currentDistance = distance
      }
      if (deviceChanged) {
        rebuildGeometry(pictureOrientationFor(next.platform, next.orientation, currentPicture() !== null), aspectOfPicture(currentPicture()))
      }
      syncKeyboard()
      if (!next.visible) {
        stopLoop()
      } else if (becameVisible) {
        startLoop()
      }
    },
    dispose: () => {
      if (disposed) {
        return
      }
      disposed = true
      stopLoop()
      canvas.removeEventListener('pointerdown', onPointerDown)
      canvas.removeEventListener('pointermove', onPointerMove)
      canvas.removeEventListener('pointerup', onPointerUp)
      canvas.removeEventListener('pointercancel', onPointerCancel)
      canvas.removeEventListener('lostpointercapture', onPointerCancel)
      canvas.removeEventListener('wheel', onWheel)
      canvas.removeEventListener('gesturestart', onGestureStart)
      canvas.removeEventListener('gesturechange', onGestureChange)
      canvas.removeEventListener('gestureend', onGestureEnd)
      canvas.removeEventListener('webglcontextlost', onContextLost)
      globalThis.removeEventListener('blur', onBlur)
      keyboard?.detach()
      keyboard = null
      clearMeshes()
      if (texture !== null) {
        context.deleteTexture(texture)
      }
      context.deleteProgram(program)
      const loseContext = context.getExtension('WEBGL_lose_context')
      if (loseContext !== null) {
        loseContext.loseContext()
      }
    },
  }
}
