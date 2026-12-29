import * as THREE from 'three'

export type OrbitCallbacks = {
  onClick: (x: number, y: number, touch: boolean) => void
  onHover: (x: number, y: number) => void
  onLeave: () => void
  onInteract: () => void
}

type PointerPos = { x: number; y: number }

export class Orbit3D {
  readonly target = new THREE.Vector3()
  readonly desiredTarget = new THREE.Vector3()
  theta = 0.56
  phi = 1.15
  radius = 30
  desiredTheta = 0.56
  desiredPhi = 1.15
  desiredRadius = 30
  baseRadius = 30
  minRadius = 4.2
  maxRadius = 115
  autoRotate = true
  private autoPhase = 0
  private dragging = false
  private controller = new AbortController()
  private camera: THREE.PerspectiveCamera
  private el: HTMLCanvasElement
  private callbacks: OrbitCallbacks

  constructor(el: HTMLCanvasElement, camera: THREE.PerspectiveCamera, callbacks: OrbitCallbacks) {
    this.el = el
    this.camera = camera
    this.callbacks = callbacks
    this.autoRotate = !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    this.bind()
  }

  fit(center: { x: number; y: number; z: number }, sphereRadius: number, aspect: number, immediate = false) {
    const fovRad = THREE.MathUtils.degToRad(this.camera.fov)
    const halfV = Math.tan(fovRad / 2)
    const halfH = halfV * Math.max(0.55, aspect)
    const limiting = Math.min(halfV, halfH)
    const dist = Math.max(13, (sphereRadius * 1.04) / Math.max(0.22, limiting))
    this.baseRadius = dist
    this.minRadius = Math.max(4.5, sphereRadius * 0.28)
    this.maxRadius = Math.max(66, dist * 3.1)
    this.desiredTarget.set(center.x, center.y, center.z)
    this.desiredRadius = dist
    this.desiredTheta = 0.56
    this.desiredPhi = 1.14
    if (immediate) {
      this.target.copy(this.desiredTarget)
      this.radius = this.desiredRadius
      this.theta = this.desiredTheta
      this.phi = this.desiredPhi
      this.applyCamera()
    }
  }

  flyTo(point: THREE.Vector3, focusRadius?: number) {
    this.autoRotate = false
    this.desiredTarget.copy(point)
    const ideal = focusRadius ?? Math.max(this.minRadius * 1.85, Math.min(this.baseRadius * 0.64, 24))
    this.desiredRadius = THREE.MathUtils.clamp(ideal, this.minRadius, this.maxRadius)
    // Gently swing camera to face the node from the outside of the constellation for clear depth
    if (point.lengthSq() > 1.2) {
      const outwardTheta = Math.atan2(point.x, point.z) + 0.34
      const delta = Math.atan2(Math.sin(outwardTheta - this.desiredTheta), Math.cos(outwardTheta - this.desiredTheta))
      this.desiredTheta += delta * 0.55
      this.desiredPhi = THREE.MathUtils.clamp(1.18 - (point.y / Math.max(10, this.baseRadius)) * 0.32, 0.55, 1.75)
    }
  }

  zoomBy(factor: number) {
    this.autoRotate = false
    this.callbacks.onInteract()
    this.desiredRadius = THREE.MathUtils.clamp(this.desiredRadius / factor, this.minRadius, this.maxRadius)
  }

  setAutoRotate(next: boolean) {
    this.autoRotate = next
  }

  zoomPercent() {
    if (!this.radius) return 100
    return Math.max(25, Math.min(400, Math.round((this.baseRadius / this.radius) * 100)))
  }

  get moving() {
    return this.autoRotate || Math.abs(this.desiredTheta - this.theta) > .0001 ||
      Math.abs(this.desiredPhi - this.phi) > .0001 || Math.abs(this.desiredRadius - this.radius) > .001 ||
      this.target.distanceToSquared(this.desiredTarget) > .000001
  }

  step(dt: number) {
    const clamped = Math.min(0.05, Math.max(0.001, dt))
    if (this.autoRotate && !this.dragging) {
      this.autoPhase += clamped
      this.desiredTheta += clamped * 0.115
      // Subtle slow vertical float so parallax stays alive without feeling dizzy
      this.desiredPhi = THREE.MathUtils.clamp(
        1.14 + Math.sin(this.autoPhase * 0.38) * 0.08,
        0.35,
        Math.PI - 0.35,
      )
    }
    const damp = 1 - Math.exp(-clamped * 8.2)
    this.theta += (this.desiredTheta - this.theta) * damp
    this.phi += (this.desiredPhi - this.phi) * damp
    this.radius += (this.desiredRadius - this.radius) * damp
    this.target.lerp(this.desiredTarget, damp)
    this.applyCamera()
  }

  private applyCamera() {
    const sinPhi = Math.sin(this.phi)
    this.camera.position.set(
      this.target.x + this.radius * sinPhi * Math.sin(this.theta),
      this.target.y + this.radius * Math.cos(this.phi),
      this.target.z + this.radius * sinPhi * Math.cos(this.theta),
    )
    this.camera.lookAt(this.target)
  }

  private panByPixels(dx: number, dy: number) {
    const h = Math.max(1, this.el.clientHeight)
    const fovRad = THREE.MathUtils.degToRad(this.camera.fov)
    const worldPerPx = (2 * this.radius * Math.tan(fovRad / 2)) / h
    const forward = new THREE.Vector3().subVectors(this.target, this.camera.position).normalize()
    const right = new THREE.Vector3().crossVectors(forward, this.camera.up).normalize()
    const up = new THREE.Vector3().crossVectors(right, forward).normalize()
    this.desiredTarget.addScaledVector(right, -dx * worldPerPx)
    this.desiredTarget.addScaledVector(up, dy * worldPerPx)
  }

  private bind() {
    const pointers = new Map<number, PointerPos>()
    let mode: 'orbit' | 'pan' = 'orbit'
    let startPos: PointerPos | null = null
    let lastPos: PointerPos | null = null
    let moved = false
    let downPointerType = 'mouse'

    const local = (e: PointerEvent | WheelEvent): PointerPos => {
      const rect = this.el.getBoundingClientRect()
      return { x: e.clientX - rect.left, y: e.clientY - rect.top }
    }

    const pinchMetrics = () => {
      const [a, b] = pointers.values()
      return {
        x: (a.x + b.x) / 2,
        y: (a.y + b.y) / 2,
        d: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
      }
    }

    const onDown = (e: PointerEvent) => {
      if (e.button !== 0 && e.button !== 1 && e.button !== 2) return
      try { this.el.setPointerCapture(e.pointerId) } catch { /* ignore */ }
      const pos = local(e)
      pointers.set(e.pointerId, pos)
      downPointerType = e.pointerType
      if (pointers.size === 1) {
        mode = e.button === 2 || e.button === 1 || e.shiftKey ? 'pan' : 'orbit'
        startPos = pos
        lastPos = pos
        moved = false
      } else {
        moved = true
      }
    }

    const onMove = (e: PointerEvent) => {
      const pos = local(e)
      if (!pointers.has(e.pointerId)) {
        if (pointers.size === 0 && e.pointerType !== 'touch') {
          this.callbacks.onHover(pos.x, pos.y)
        }
        return
      }
      const prevPinch = pointers.size === 2 ? pinchMetrics() : null
      pointers.set(e.pointerId, pos)
      if (prevPinch && pointers.size === 2) {
        const nextPinch = pinchMetrics()
        if (this.autoRotate) {
          this.autoRotate = false
          this.callbacks.onInteract()
        }
        this.dragging = true
        const ratio = prevPinch.d / nextPinch.d
        this.desiredRadius = THREE.MathUtils.clamp(this.desiredRadius * ratio, this.minRadius, this.maxRadius)
        this.panByPixels(nextPinch.x - prevPinch.x, nextPinch.y - prevPinch.y)
        return
      }
      if (pointers.size !== 1 || !startPos || !lastPos) return
      const totalDist = Math.hypot(pos.x - startPos.x, pos.y - startPos.y)
      if (!moved && totalDist < 5) return
      if (!moved) {
        moved = true
        this.dragging = true
        if (this.autoRotate) {
          this.autoRotate = false
          this.callbacks.onInteract()
        }
        this.el.style.cursor = 'grabbing'
      }
      const dx = pos.x - lastPos.x
      const dy = pos.y - lastPos.y
      lastPos = pos
      if (mode === 'pan') {
        this.panByPixels(dx, dy)
      } else {
        const speed = 0.0062
        this.desiredTheta -= dx * speed
        this.desiredPhi = THREE.MathUtils.clamp(this.desiredPhi - dy * speed, 0.18, Math.PI - 0.18)
      }
    }

    const onUp = (e: PointerEvent) => {
      if (!pointers.delete(e.pointerId)) return
      const wasClick = e.type === 'pointerup' && !moved && startPos !== null && pointers.size === 0
      const clickPos = startPos
      if (pointers.size === 0) {
        this.dragging = false
        startPos = null
        lastPos = null
        this.el.style.cursor = 'grab'
      }
      if (wasClick && clickPos) {
        this.callbacks.onClick(clickPos.x, clickPos.y, downPointerType !== 'mouse')
      }
    }

    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      if (this.autoRotate) {
        this.autoRotate = false
        this.callbacks.onInteract()
      }
      const step = e.deltaMode ? e.deltaY * 0.036 : e.deltaY * 0.0014
      const scale = Math.exp(THREE.MathUtils.clamp(step, -0.45, 0.45))
      this.desiredRadius = THREE.MathUtils.clamp(this.desiredRadius * scale, this.minRadius, this.maxRadius)
    }

    const onContextMenu = (e: MouseEvent) => e.preventDefault()
    const onLeave = () => this.callbacks.onLeave()

    const opts = { signal: this.controller.signal }
    this.el.addEventListener('pointerdown', onDown, opts)
    this.el.addEventListener('pointermove', onMove, opts)
    this.el.addEventListener('pointerup', onUp, opts)
    this.el.addEventListener('pointercancel', onUp, opts)
    this.el.addEventListener('lostpointercapture', onUp, opts)
    this.el.addEventListener('pointerleave', onLeave, opts)
    this.el.addEventListener('wheel', onWheel, { ...opts, passive: false })
    this.el.addEventListener('contextmenu', onContextMenu, opts)
  }

  dispose() {
    this.controller.abort()
  }
}
