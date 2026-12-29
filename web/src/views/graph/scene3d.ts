import * as THREE from 'three'
import type { Display } from './model'
import type { Node3D, Scene3DData } from './layout3d'
import { pickNode3D, projectLabels3D, type ProjectedLabel } from './hud3d'
import { createHaloTexture, createStudioEnv, type Theme3D } from './textures3d'

export type { ProjectedLabel }
export type Highlights3D = {
  hover: string | null
  selected: string | null
  result: string | null
  matches: Set<string> | null
  display: Display
}

function point(n: Node3D) {
  return new THREE.Vector3(n.x, n.y, n.z)
}

export class GraphScene3D {
  readonly scene = new THREE.Scene()
  private env: THREE.WebGLRenderTarget
  private haloTex: THREE.CanvasTexture
  private sphere = new THREE.SphereGeometry(1, 28, 20)
  private sprites = new Map<Node3D, THREE.Sprite>()
  private meshes: THREE.Mesh<THREE.SphereGeometry, THREE.MeshStandardMaterial>[] = []
  private raycaster = new THREE.Raycaster()
  private lines = new THREE.LineSegments(new THREE.BufferGeometry(),
    new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false, toneMapped: false }))
  private spans: { first: number; end: number; alpha: number; target: number }[] = []
  private arrows = false
  private focus?: Node3D
  private elapsed = 0
  private active = new Set<Node3D>()
  private fading = false

  constructor(private renderer: THREE.WebGLRenderer, private data: Scene3DData, private theme: Theme3D) {
    this.env = createStudioEnv(renderer, theme.dark)
    this.scene.environment = this.env.texture
    this.haloTex = createHaloTexture(theme.dark)
    const key = new THREE.DirectionalLight('#fff9ed', 2.1)
    key.position.set(14, 22, 12)
    const rim = new THREE.DirectionalLight('#bcdeff', 1.3)
    rim.position.set(-12, 4, -18)
    this.scene.add(new THREE.HemisphereLight('#ffffff', '#938878', .95), key, rim, this.lines)
    for (const n of data.nodes) {
      const mat = new THREE.MeshStandardMaterial({
        color: this.color(n), roughness: .36, metalness: .11, transparent: true,
      })
      const mesh = new THREE.Mesh(this.sphere, mat)
      mesh.position.copy(point(n))
      mesh.scale.setScalar(n.r)
      mesh.userData.nodeId = n.node.id
      this.meshes.push(mesh)
      const sprite = new THREE.Sprite(new THREE.SpriteMaterial({
        map: this.haloTex, color: this.color(n), depthWrite: false, transparent: true, opacity: .25,
      }))
      sprite.position.copy(mesh.position)
      sprite.scale.setScalar(n.r * 5)
      this.sprites.set(n, sprite)
      this.scene.add(mesh, sprite)
    }
    this.buildLines()
  }

  private color(n: Node3D) {
    return this.theme.colors.get(n.node.type)!
  }

  // Pack solid links, automatic dashes and optional arrowheads into one draw call.
  private buildLines() {
    const vertices: number[] = []
    const segment = (a: THREE.Vector3, b: THREE.Vector3) => vertices.push(a.x, a.y, a.z, b.x, b.y, b.z)
    this.spans = this.data.edges.map(({ a, b, type }) => {
      const from = point(a), to = point(b)
      const first = vertices.length / 3
      if (type === 'related') {
        const steps = Math.ceil(from.distanceTo(to) / .65)
        for (let i = 0; i < steps; i++) {
          segment(from.clone().lerp(to, i / steps), from.clone().lerp(to, (i + .54) / steps))
        }
      } else {
        segment(from, to)
        if (this.arrows && type !== 'member') {
          const dir = from.clone().sub(to).normalize()
          const normal = new THREE.Vector3(0, 1, 0).cross(dir).normalize()
          const tip = to.clone().addScaledVector(dir, b.r + .08)
          const base = tip.clone().addScaledVector(dir, .34)
          segment(tip, base.clone().addScaledVector(normal, .16))
          segment(tip, base.addScaledVector(normal, -.16))
        }
      }
      return { first, end: vertices.length / 3, alpha: .66, target: .66 }
    })
    this.lines.geometry.dispose()
    const geo = this.lines.geometry = new THREE.BufferGeometry()
    geo.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3))
    geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(vertices.length / 3 * 4), 4))
  }

  applyTheme(theme: Theme3D) {
    this.theme = theme
    this.haloTex.dispose()
    this.env.dispose()
    this.env = createStudioEnv(this.renderer, theme.dark)
    this.scene.environment = this.env.texture
    this.haloTex = createHaloTexture(theme.dark)
    for (const sprite of this.sprites.values()) sprite.material.map = this.haloTex
  }

  applyHighlights(state: Highlights3D) {
    const focus = this.data.byId.get(state.hover ?? state.result ?? state.selected ?? '')
    if (focus !== this.focus) this.elapsed = 0
    this.focus = focus
    this.active.clear()
    if (this.arrows !== state.display.arrows) {
      this.arrows = state.display.arrows
      this.buildLines()
    }
    for (const n of this.data.nodes) {
      const match = !state.hover && state.matches?.has(n.node.id)
      const near = focus === n || focus?.near.has(n.node.id)
      if ((!focus && !state.matches) || near || match) this.active.add(n)
      const material = this.meshes[n.index].material
      const color = focus === n ? this.theme.accent : this.color(n)
      material.color.set(color)
      material.emissive.set(color).multiplyScalar(near || match ? .38 : .085)
      this.sprites.get(n)!.material.color.set(color)
    }
    const attribute = this.lines.geometry.getAttribute('color')
    this.data.edges.forEach(({ a, b, type }, i) => {
      const active = a === focus || b === focus
      const color = new THREE.Color(active ? this.theme.accent : this.theme.edgeIdle)
      const span = this.spans[i]
      span.target = active ? .98 : (focus || state.matches ? .14 : 1) * (type === 'related' ? .46 : .72)
      for (let j = span.first; j < span.end; j++) attribute.setXYZW(j, color.r, color.g, color.b, span.alpha)
    })
    attribute.needsUpdate = true
    this.fading = true
  }

  animate(dt: number) {
    this.elapsed += dt
    if (!this.fading) return
    const pulse = Math.sin(Math.PI * Math.min(1, this.elapsed / .4))
    this.fading = pulse > .001
    const ease = (from: number, to: number) => {
      if (Math.abs(to - from) < .012) return to
      this.fading = true
      return THREE.MathUtils.lerp(from, to, 1 - Math.exp(-dt * 34))
    }
    for (const [n, sprite] of this.sprites) {
      const mesh = this.meshes[n.index]
      const highlight = this.focus === n
      mesh.material.opacity = ease(mesh.material.opacity, this.active.has(n) ? 1 : .14)
      mesh.material.depthWrite = mesh.material.opacity > .9
      mesh.scale.setScalar(n.r * (highlight ? 1.1 + pulse * .14 : 1))
      sprite.material.opacity = mesh.material.opacity * (highlight ? .87 : this.focus ? .53 : .29)
      sprite.scale.setScalar(n.r * (highlight ? 7 + pulse * 2 : 5))
    }
    const colors = this.lines.geometry.getAttribute('color')
    for (const span of this.spans) {
      span.alpha = ease(span.alpha, span.target)
      for (let j = span.first; j < span.end; j++) colors.setW(j, span.alpha)
    }
    colors.needsUpdate = true
  }

  get animating() { return this.fading }

  projectLabels(camera: THREE.PerspectiveCamera, width: number, height: number, hl: Highlights3D, zoom: number) {
    return projectLabels3D(this.data, camera, width, height, hl, zoom, n => this.color(n))
  }

  nodePosition(id: string) {
    const node = this.data.byId.get(id)
    return node && point(node)
  }

  pick(x: number, y: number, w: number, h: number, camera: THREE.PerspectiveCamera, touch: boolean) {
    return pickNode3D(x, y, w, h, camera, this.raycaster, this.meshes, this.data.nodes, touch)
  }

  dispose() {
    for (const mesh of this.meshes) mesh.material.dispose()
    for (const sprite of this.sprites.values()) sprite.material.dispose()
    this.sphere.dispose()
    this.haloTex.dispose()
    this.env.dispose()
    this.lines.geometry.dispose()
    this.lines.material.dispose()
    this.scene.clear()
  }
}
