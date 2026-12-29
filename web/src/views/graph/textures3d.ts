import * as THREE from 'three'
import { categories, type Category } from './model'

export type Theme3D = {
  dark: boolean
  colors: Map<Category, string>
  accent: string
  edgeIdle: string
}

export function readTheme3D(el: HTMLElement): Theme3D {
  const dark = document.documentElement.getAttribute('data-theme') === 'dark'
  const style = getComputedStyle(el)
  const css = (name: string) => style.getPropertyValue('--' + name).trim()
  const fallback = dark ? '#e08b6c' : '#c96442'
  const colors = new Map<Category, string>(categories.map(k => [k, css('kg-' + k) || fallback]))
  return {
    dark,
    colors,
    accent: css('accent') || fallback,
    edgeIdle: dark ? '#9a9088' : '#7f786b',
  }
}

export function createHaloTexture(dark: boolean): THREE.CanvasTexture {
  const size = 128
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size
  const ctx = canvas.getContext('2d')!
  const half = size / 2
  const grad = ctx.createRadialGradient(half, half, 0, half, half, half)
  if (dark) {
    grad.addColorStop(0, 'rgba(255,255,255,0.95)')
    grad.addColorStop(0.24, 'rgba(255,255,255,0.58)')
    grad.addColorStop(0.56, 'rgba(255,255,255,0.16)')
    grad.addColorStop(1, 'rgba(255,255,255,0)')
  } else {
    grad.addColorStop(0, 'rgba(255,255,255,0.82)')
    grad.addColorStop(0.32, 'rgba(255,255,255,0.36)')
    grad.addColorStop(0.68, 'rgba(255,255,255,0.09)')
    grad.addColorStop(1, 'rgba(255,255,255,0)')
  }
  ctx.fillStyle = grad
  ctx.fillRect(0, 0, size, size)
  const tex = new THREE.CanvasTexture(canvas)
  tex.colorSpace = THREE.SRGBColorSpace
  tex.needsUpdate = true
  return tex
}

export function createStudioEnv(renderer: THREE.WebGLRenderer, dark: boolean): THREE.WebGLRenderTarget {
  const pmrem = new THREE.PMREMGenerator(renderer)
  pmrem.compileEquirectangularShader()
  const envScene = new THREE.Scene()
  envScene.background = new THREE.Color(dark ? '#1a1917' : '#faf9f5')

  const panelGeo = new THREE.PlaneGeometry(14, 14)
  const mats: THREE.MeshBasicMaterial[] = []
  const addPanel = (color: string, pos: [number, number, number], scale: [number, number, number]) => {
    const mat = new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide })
    mats.push(mat)
    const m = new THREE.Mesh(panelGeo, mat)
    m.position.set(...pos)
    m.scale.set(...scale)
    m.lookAt(0, 0, 0)
    envScene.add(m)
  }

  // Warm key overhead softbox + cool rim softbox + soft floor bounce
  addPanel(dark ? '#ffe4c4' : '#fffdf8', [8, 12, 9], [1.4, 1.1, 1])
  addPanel(dark ? '#7dd3fc' : '#d6eef8', [-11, 5, -8], [1.2, 1.0, 1])
  addPanel(dark ? '#c4b5fd' : '#e6ebe3', [0, -10, 4], [1.8, 1.8, 1])
  addPanel(dark ? '#6ee7b7' : '#f6ecd9', [-7, 9, 10], [0.8, 0.8, 1])

  const target = pmrem.fromScene(envScene, 0.04)
  panelGeo.dispose()
  for (const m of mats) m.dispose()
  pmrem.dispose()
  return target
}
