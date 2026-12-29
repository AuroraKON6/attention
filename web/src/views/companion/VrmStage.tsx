import { useEffect, useRef, type RefObject } from 'react'
import * as THREE from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { VRMLoaderPlugin, VRMUtils, type VRM } from '@pixiv/three-vrm'
import type { Emotion } from '../../api/types'
import { useApp } from '../../state/app'
import type { Voice } from './useTutor'
import { animateCrystal } from './crystal'

export type StageState =
  | { status: 'loading'; progress?: number; message?: string }
  | { status: 'ready' }
  | { status: 'error'; message: string }

const expressions: Record<string, string> = {
  happy: 'happy', encouraging: 'happy', thinking: 'relaxed', surprised: 'surprised', concerned: 'sad',
}
const visemes = ['aa', 'ih', 'ou', 'ee', 'oh']
const { lerp, clamp, smoothstep } = THREE.MathUtils

function animateModel(vrm: VRM) {
  const h = vrm.humanoid
  const chest = h.getNormalizedBoneNode('chest') ?? h.getNormalizedBoneNode('spine')
  const head = h.getNormalizedBoneNode('head')
  const weights: Record<string, number> = {}
  let t = 0
  let blinkAt = 1 + Math.random() * 3
  let blinkLength = 0.18
  let followX = 0
  let followY = 0
  const blend = (name: string, target: number, amount: number) => {
    weights[name] = lerp(weights[name] ?? 0, target, amount)
    vrm.expressionManager?.setValue(name, weights[name])
  }

  return (now: number, dt: number, gaze: THREE.Vector2, emotion: Emotion, voice: Voice, reduced: boolean) => {
    t += dt
    const motion = reduced ? 0 : 1
    const breath = motion * (Math.sin(t * 1.32) + 0.22 * Math.sin(t * 2.1))
    if (chest) chest.rotation.x = breath * 0.014
    followX = lerp(followX, motion * gaze.x, 1 - Math.exp(-dt * 5))
    followY = lerp(followY, motion * gaze.y, 1 - Math.exp(-dt * 5))
    if (head) {
      head.rotation.y = followX * 0.09 + motion * Math.sin(t * 0.43) * 0.025
      head.rotation.x = followY * 0.055 - breath * 0.009
    }
    if (vrm.lookAt) {
      vrm.lookAt.yaw = followX * 7
      vrm.lookAt.pitch = followY * 4
    }
    // Eyelids close faster than they open. Sometimes a second, shorter blink follows.
    const phase = (t - blinkAt) / blinkLength
    const blink = phase < 0.35 ? smoothstep(phase, 0, 0.35) : 1 - smoothstep(phase, 0.35, 1)
    vrm.expressionManager?.setValue('blink', blink)
    if (phase >= 1) {
      const double = blinkLength > 0.15 && Math.random() < 0.12
      blinkAt = t + (double ? 0.12 : 2.1 + Math.random() * 4.2)
      blinkLength = double ? 0.14 : 0.16 + Math.random() * 0.07
    }
    for (const name of ['happy', 'relaxed', 'surprised', 'sad']) {
      blend(name, name === expressions[emotion] ? (emotion === 'encouraging' ? 0.42 : 0.68) : 0, 1 - Math.exp(-dt * 5))
    }
    // Time-based interpolation lets adjacent vowels crossfade at any refresh rate.
    const age = Math.max(0, now - voice.at)
    const energy = voice.level * Math.exp(-Math.max(0, age - 35) / 90)
    for (const name of visemes) {
      blend(name, name === voice.viseme ? energy : 0, 1 - Math.exp(-dt * 19))
    }
    vrm.update(dt)
  }
}

export default function VrmStage({ source, emotion, voice, onState }: {
  source: File | string
  emotion: Emotion
  voice: RefObject<Voice>
  onState: (s: StageState) => void
}) {
  const host = useRef<HTMLDivElement>(null)
  const { theme } = useApp()
  const live = useRef({ emotion, onState, theme })
  live.current = { emotion, onState, theme }

  useEffect(() => {
    const el = host.current!
    const manager = new THREE.LoadingManager()
    const canvas = document.createElement('canvas')
    const scene = new THREE.Scene()
    const camera = new THREE.PerspectiveCamera(24, 1, 0.05, 20)
    const gaze = new THREE.Vector2()
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)')
    let renderer: THREE.WebGLRenderer | undefined
    let disposed = false
    let lost = false
    let raf = 0
    let recovery = 0
    let last = 0
    let animate: ReturnType<typeof animateModel> | ReturnType<typeof animateCrystal> | undefined
    const report = (state: StageState) => {
      if (!disposed) live.current.onState(state)
    }
    const fail = (message: string) => report({ status: 'error', message })
    const resize = () => {
      const w = Math.max(1, el.clientWidth)
      const h = Math.max(1, el.clientHeight)
      renderer?.setSize(w, h, false)
      camera.aspect = w / h
      if (!source) camera.position.z = Math.max(8.1, 9.5 / camera.aspect)
      camera.updateProjectionMatrix()
    }
    const ro = new ResizeObserver(resize)
    const move = (e: PointerEvent) => {
      if (e.pointerType === 'touch') return
      const rect = el.getBoundingClientRect()
      gaze.set(clamp((e.clientX - rect.left) / rect.width * 2 - 1, -1, 1),
        clamp((e.clientY - rect.top) / rect.height * 2 - 1, -1, 1))
    }
    const reset = () => gaze.set(0, 0)
    const frame = (now: number) => {
      if (disposed || lost || !renderer || !animate) return
      try {
        animate(now, Math.min(0.05, (now - last) / 1000), gaze, live.current.emotion, voice.current, reduced.matches,
          live.current.theme === 'dark')
        renderer.render(scene, camera)
        if (!last) report({ status: 'ready' })
        last = now
        raf = requestAnimationFrame(frame)
      } catch {
        fail('无法渲染这个模型，请尝试其他 .vrm 文件。')
      }
    }
    const onLost = (e: Event) => {
      e.preventDefault()
      lost = true
      cancelAnimationFrame(raf)
      // Detach the old context's disposal handlers before Three rebuilds its
      // caches. CPU-side scene data stays available for the first restored frame.
      VRMUtils.deepDispose(scene)
      report({ status: 'loading', message: '正在恢复 3D 舞台…' })
      recovery = window.setTimeout(() => fail('图形设备暂不可用，请稍后重新加载。'), 10000)
    }
    const onRestored = () => {
      if (!lost) return
      window.clearTimeout(recovery)
      lost = false
      last = 0
      resize()
      raf = requestAnimationFrame(frame)
    }

    const start = () => {
      const context = canvas.getContext('webgl2', { alpha: true, antialias: true, powerPreference: 'low-power' })
      if (!context) {
        fail('当前浏览器无法启用 WebGL 2。')
        return
      }
      renderer = new THREE.WebGLRenderer({ canvas, context, alpha: true, antialias: true })
      renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1))
      canvas.addEventListener('webglcontextlost', onLost)
      canvas.addEventListener('webglcontextrestored', onRestored)
      el.appendChild(canvas)
      resize()
      ro.observe(el)
      el.addEventListener('pointermove', move)
      el.addEventListener('pointerleave', reset)
      raf = requestAnimationFrame(frame)
    }

    const load = async () => {
      if (!source) {
        report({ status: 'loading', message: '准备 3D 舞台…' })
        animate = animateCrystal(scene)
        start()
        return
      }
      report({ status: 'loading' })
      const loader = new GLTFLoader(manager).register((parser) => new VRMLoaderPlugin(parser))
      const file = typeof source === 'string' ? null : source
      if (file) {
        const header = new DataView(await file.slice(0, 20).arrayBuffer())
        if (disposed) return
        if (header.getUint32(0, true) !== 0x46546c67 || header.getUint32(4, true) !== 2 ||
            header.getUint32(8, true) !== file.size || header.getUint32(16, true) !== 0x4e4f534a) {
          fail('文件头不完整或格式不符，请选择 VRM 0.x / 1.0 模型。')
          return
        }
        manager.setURLModifier((url) => {
          if (!/^(blob:|data:)/.test(url)) throw new Error('External reference in local model')
          return url
        })
      }
      const url = typeof source === 'string' ? source : URL.createObjectURL(source)
      const gltf = await loader.loadAsync(url, (e) => {
        if (!e.total) return
        report({ status: 'loading', progress: e.loaded / e.total, message: e.loaded === e.total ? '准备 3D 舞台…' : '读取皮套…' })
      }).finally(() => {
        if (file) URL.revokeObjectURL(url)
      })
      const vrm = gltf.userData.vrm as VRM | undefined
      if (disposed || !vrm) {
        VRMUtils.deepDispose(gltf.scene)
        if (!disposed) fail('未找到有效的 VRM 人形骨架。')
        return
      }
      scene.add(vrm.scene)
      const key = new THREE.DirectionalLight(0xffffff, 2.4)
      key.position.set(0.8, 1.6, 1.4)
      scene.add(key, new THREE.HemisphereLight(0xdfe6ff, 0x30343c, 1.1))

      VRMUtils.removeUnnecessaryVertices(vrm.scene)
      VRMUtils.combineSkeletons(vrm.scene)
      VRMUtils.rotateVRM0(vrm)
      vrm.scene.traverse((o) => (o.frustumCulled = false))
      const h = vrm.humanoid
      h.getNormalizedBoneNode('leftUpperArm')?.rotation.set(0, 0, -1.25)
      h.getNormalizedBoneNode('rightUpperArm')?.rotation.set(0, 0, 1.25)
      h.getNormalizedBoneNode('leftLowerArm')?.rotation.set(0, 0, -0.12)
      h.getNormalizedBoneNode('rightLowerArm')?.rotation.set(0, 0, 0.12)
      vrm.update(0)
      const target = new THREE.Vector3(0, 1.35, 0)
      h.getNormalizedBoneNode('head')?.getWorldPosition(target)
      camera.position.set(target.x, target.y + 0.04, target.z + clamp(target.y * 1.05, 0.8, 2.4))
      camera.lookAt(target.x, target.y - 0.03, target.z)
      animate = animateModel(vrm)
      start()
    }
    void load().catch(() => fail('请检查模型格式或链接，远程文件需允许跨域读取。'))

    return () => {
      disposed = true
      manager.abort()
      window.clearTimeout(recovery)
      cancelAnimationFrame(raf)
      ro.disconnect()
      el.removeEventListener('pointermove', move)
      el.removeEventListener('pointerleave', reset)
      canvas.removeEventListener('webglcontextlost', onLost)
      canvas.removeEventListener('webglcontextrestored', onRestored)
      VRMUtils.deepDispose(scene)
      renderer?.dispose()
      if (!lost) renderer?.forceContextLoss()
      canvas.remove()
    }
  }, [source, voice])

  return <div ref={host} className="vrm-host" data-scene={source ? 'vrm' : 'crystal'} role="img"
    aria-label={source ? '3D 导师角色' : '随导师口型和鼠标动态变化的 3D 晶核'} />
}
