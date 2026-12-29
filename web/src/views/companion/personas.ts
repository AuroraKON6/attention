import type { Avatar } from '../../api/types'

export interface PersonaPreset {
  id: string
  name: string
  style: string
  voice_id: string
  /** Core, secondary, pearl and aurora colours for the orb. */
  palette: [number, number, number][]
}

export const PERSONAS: PersonaPreset[] = [
  {
    id: 'linxi',
    name: '林溪',
    style: '温柔耐心',
    voice_id: 'linxi-soft',
    palette: [
      [43, 89, 255],
      [64, 190, 230],
      [214, 236, 255],
      [162, 126, 255],
    ],
  },
  {
    id: 'baiyu',
    name: '白羽',
    style: '清冷理性',
    voice_id: 'baiyu-clear',
    palette: [
      [118, 104, 238],
      [176, 160, 255],
      [240, 236, 255],
      [78, 211, 236],
    ],
  },
  {
    id: 'xiaoyuan',
    name: '小圆',
    style: '元气鼓励',
    voice_id: 'xiaoyuan-bright',
    palette: [
      [236, 104, 92],
      [250, 170, 110],
      [255, 238, 222],
      [226, 112, 190],
    ],
  },
]

export function presetFor(avatar: Avatar | undefined): PersonaPreset {
  return PERSONAS.find((p) => p.name === avatar?.persona.name) ?? PERSONAS[0]
}

export function avatarFor(p: PersonaPreset, vrmUrl = ''): Avatar {
  return { vrm_url: vrmUrl, voice_id: p.voice_id, persona: { name: p.name, style: p.style } }
}

export const EMOTION_LABEL: Record<string, string> = {
  neutral: '倾听中',
  happy: '愉快',
  encouraging: '鼓励中',
  thinking: '思考中',
  surprised: '惊讶',
  concerned: '关切',
}
