// Original in-memory VRM 1.0 fixture. A single triangle attached to a humanoid
// hierarchy exercises real GLB parsing, WebGL drawing and context restoration.
export function makeVrm() {
  const nodes = []
  const humanBones = {}
  function bone(name, parent, x, y) {
    const id = nodes.push({ name, translation: [x, y, 0] }) - 1
    humanBones[name] = { node: id }
    if (parent != null) (nodes[parent].children ??= []).push(id)
    return id
  }
  const hips = bone('hips', null, 0, 0.9)
  const spine = bone('spine', hips, 0, 0.25)
  const chest = bone('chest', spine, 0, 0.22)
  const head = bone('head', chest, 0, 0.24)
  for (const [side, sign] of [['left', 1], ['right', -1]]) {
    const arm = bone(side + 'UpperArm', chest, sign * 0.18, 0.04)
    const elbow = bone(side + 'LowerArm', arm, sign * 0.25, 0)
    bone(side + 'Hand', elbow, sign * 0.22, 0)
    const thigh = bone(side + 'UpperLeg', hips, sign * 0.1, -0.05)
    const knee = bone(side + 'LowerLeg', thigh, 0, -0.4)
    bone(side + 'Foot', knee, 0, -0.4)
  }
  nodes[head].mesh = 0
  const bin = Buffer.from(new Float32Array([-0.1, -0.1, 0, 0.1, -0.1, 0, 0, 0.1, 0]).buffer)
  const json = JSON.stringify({
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [hips] }], nodes,
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [-0.1, -0.1, 0], max: [0.1, 0.1, 0] }],
    bufferViews: [{ buffer: 0, byteLength: bin.length }], buffers: [{ byteLength: bin.length }],
    extensionsUsed: ['VRMC_vrm'],
    extensions: {
      VRMC_vrm: {
        specVersion: '1.0', humanoid: { humanBones },
        meta: { name: 'Triangle', authors: ['Lumina'], licenseUrl: 'https://vrm.dev/licenses/1.0/' },
      },
    },
  })
  const data = Buffer.from(json.padEnd(Math.ceil(json.length / 4) * 4))
  const words = (...numbers) => Buffer.from(new Uint32Array(numbers).buffer)
  return Buffer.concat([words(0x46546c67, 2, 28 + data.length + bin.length, data.length, 0x4e4f534a),
    data, words(bin.length, 0x004e4942), bin])
}
