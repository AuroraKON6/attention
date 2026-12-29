import * as THREE from 'three'
import type { Emotion } from '../../api/types'
import type { Voice } from './useTutor'

// Screen-space derivatives keep the facets crisp as the vertices move.
// Barycentric highlights stay about a pixel wide regardless of depth.
const vertexShader = `
  attribute vec3 corner;
  varying vec3 vCorner;
  varying vec3 vView;
  varying vec3 vSmooth;
  uniform float motion;
  uniform float time;
  void main() {
    vCorner = corner;
    float ripple = sin(3.0 * position.y + 2.0 * position.x + time) * cos(position.z * 3.0 - time);
    vec3 p = position * (1.0 + ripple * (0.035 + 0.085 * motion));
    vView = (modelViewMatrix * vec4(p, 1.0)).xyz;
    vSmooth = normalMatrix * position;
    gl_Position = projectionMatrix * vec4(vView, 1.0);
  }
`
const fragmentShader = `
  varying vec3 vCorner;
  varying vec3 vView;
  varying vec3 vSmooth;
  uniform float pulse;
  uniform float night;
  void main() {
    vec3 face = normalize(cross(dFdx(vView), dFdy(vView)));
    vec3 smoothN = normalize(vSmooth) * (gl_FrontFacing ? 1.0 : -1.0);
    vec3 n = normalize(mix(face, smoothN, .49));
    vec3 eye = normalize(-vView);
    vec3 r = reflect(-eye, n);
    float fresnel = pow(1.0 - clamp(dot(n, eye), 0.0, 1.0), 2.5);
    float key = dot(n, normalize(vec3(-.55, .72, .34)));
    float film = .5 + .5 * sin(3.7 * r.x - 3.0 * r.y + 1.6 * r.z + .9 * pulse);
    vec3 ice = vec3(.43, .89, 1.);
    vec3 lilac = vec3(.72, .60, 1.);
    vec3 blue = vec3(.16, .34, .85);
    vec3 c = mix(blue, mix(ice, lilac, film), smoothstep(-.92, .58, key));
    c = mix(c, vec3(.94, .99, 1.), .72 * smoothstep(.08, .92, key));
    c = mix(c, vec3(.98, .72, .90), .54 * smoothstep(.31, .98, r.x));
    c *= 1.0 - .16 * night;
    // Softbox reflections, internal illumination and narrow polished seams.
    float gloss = pow(max(0., dot(r, normalize(vec3(-.6,.75,.3)))), 20.);
    float strip = 1.0 - smoothstep(.01, .17, abs(r.y - .28 * r.x + .57));
    c += .44 * gloss + (.14 + .22 * film) * strip;
    c += vec3(.15,.25,.29) * pow(max(0., r.z), 2.) * (.85 + pulse);
    c = mix(c, vec3(.85,.97,1.), fresnel * .84);
    vec3 edge = smoothstep(vec3(0.), fwidth(vCorner) * 1.45, vCorner);
    c += (1.0 - min(edge.x, min(edge.y, edge.z))) * (.18 + .14 * fresnel);
    float grain = fract(52.982 * fract(dot(gl_FragCoord.xy, vec2(.06711,.00584))));
    c += (grain - .5) * .045 + .06 * pulse;
    gl_FragColor = vec4(c, gl_FrontFacing ? .81 + .18 * fresnel : .7);
  }
`

function glow(radius: number, color: string) {
  return new THREE.Mesh(new THREE.PlaneGeometry(radius * 2, radius * 2), new THREE.ShaderMaterial({
    transparent: true, depthWrite: false,
    uniforms: { tint: { value: new THREE.Color(color) }, strength: { value: 1 } },
    vertexShader: `
      varying vec2 coord;
      void main(){
        coord = uv * 2.0 - 1.0;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform vec3 tint;
      uniform float strength;
      varying vec2 coord;
      void main(){
        float fade = max(0.0, 1.0 - dot(coord, coord));
        gl_FragColor = vec4(tint, strength * fade * fade * fade);
        #include <colorspace_fragment>
      }
    `,
  }))
}

function orbit(parent: THREE.Group, radius: number, tilt: number, angle: number, phase: number, color: string) {
  const tint = new THREE.Color(color)
  const uniforms = { tint: { value: tint.clone() }, point: { value: phase }, strength: { value: 0 } }
  const ring = new THREE.Mesh(
    new THREE.TorusGeometry(radius, .008, 8, 160),
    new THREE.ShaderMaterial({
      uniforms, transparent: true, depthWrite: false,
      vertexShader: `
        varying float arc;
        void main() {
          arc = uv.x * 6.2831853;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.);
        }
      `,
      fragmentShader: `
        uniform vec3 tint;
        uniform float point;
        uniform float strength;
        varying float arc;
        void main() {
          float glint = pow(.5 + .5 * cos(arc - point), 9.);
          float reflection = pow(.5 + .5 * sin(2. * arc - point), 3.);
          vec3 c = mix(tint, vec3(.98, 1., 1.), .75 * glint + .2 * reflection);
          gl_FragColor = vec4(c, strength * (.32 + .35 * reflection + .56 * glint));
          #include <colorspace_fragment>
        }
      `,
    }),
  )
  ring.rotation.set(tilt, 0, angle, 'ZXY')
  ring.renderOrder = 2
  const bead = new THREE.Mesh(new THREE.SphereGeometry(.041, 20, 12), new THREE.MeshBasicMaterial({ color: 0xf3fcff }))
  const halo = glow(.155, color)
  halo.renderOrder = 3
  parent.add(ring, bead, halo)
  return (time: number, pulse: number, dark: boolean) => {
    const a = phase + time
    bead.position.set(radius * Math.cos(a), radius * Math.sin(a), 0).applyQuaternion(ring.quaternion)
    halo.position.copy(bead.position)
    halo.material.uniforms.strength.value = .6 + pulse * .4
    uniforms.point.value = a
    uniforms.strength.value = (dark ? 1 : .9) + .16 * pulse
    uniforms.tint.value.copy(tint).multiplyScalar(dark ? 1.55 : .69)
  }
}

// Principal strains along the three axes, cross-faded as each vowel arrives.
const shapes: Record<string, [number, number, number]> = {
  aa: [.02, .21, .06], ih: [.17, -.05, .04], ou: [-.09, .09, .26],
  ee: [.23, -.08, -.04], oh: [.08, .11, .18],
}

export function animateCrystal(scene: THREE.Scene) {
  const geometry = new THREE.IcosahedronGeometry(.87, 1)
  const corners = new Float32Array(geometry.attributes.position.count * 3)
  for (let i = 0; i < corners.length / 3; i++) corners[i * 3 + i % 3] = 1
  geometry.setAttribute('corner', new THREE.BufferAttribute(corners, 3))
  const uniforms = { pulse: { value: 0 }, motion: { value: 0 }, time: { value: 0 }, night: { value: 0 } }
  const shell = new THREE.Mesh(geometry, new THREE.ShaderMaterial({
    uniforms, vertexShader, fragmentShader, side: THREE.DoubleSide, transparent: true,
  }))
  const bloom = glow(2.25, '#84b6ff')
  bloom.position.z = -1.6
  bloom.renderOrder = -1
  const tilt = new THREE.Group()
  const lower = orbit(tilt, 1.58, 1.25, -.31, .22, '#7087fc')
  const upper = orbit(tilt, 1.45, 1.13, .49, 3.42, '#47c2e0')
  scene.add(tilt, bloom)
  tilt.add(shell)
  const strain = new THREE.Vector3()
  const target = new THREE.Vector3()
  const { damp } = THREE.MathUtils
  let t = 0

  return (now: number, dt: number, gaze: THREE.Vector2, _emotion: Emotion, voice: Voice, reduced: boolean, dark: boolean) => {
    if (!reduced) t += dt
    const shape = shapes[voice.viseme]
    const energy = shape ? voice.level * Math.exp(-Math.max(0, now - voice.at - 55) / 140) : 0
    const pulse = uniforms.pulse.value = damp(uniforms.pulse.value, energy, 13, dt)
    const motion = reduced ? 0 : 1
    if (shape) target.fromArray(shape).multiplyScalar(energy * motion)
    else target.setScalar(0)
    strain.lerp(target, 1 - Math.exp(-dt * 13))
    const breath = Math.sin(t * 1.45)
    tilt.rotation.x = damp(tilt.rotation.x, motion * gaze.y * .22, 5, dt)
    tilt.rotation.y = damp(tilt.rotation.y, motion * gaze.x * .34, 5, dt)
    tilt.position.y = .095 + .043 * breath
    shell.rotation.set(.24 + .15 * Math.sin(t * .45), .38 + t * .18, .24 + .09 * Math.sin(t * .74))
    shell.scale.setScalar(1 + breath * .024).add(strain)
    uniforms.night.value = dark ? 1 : 0
    uniforms.motion.value = motion * pulse
    uniforms.time.value = t * 1.3
    bloom.material.uniforms.strength.value = (dark ? .65 : .55) + .36 * pulse
    bloom.scale.setScalar(1 + .12 * pulse + .04 * breath)
    lower(t * .4, pulse, dark)
    upper(-t * .32, pulse, dark)
  }
}
