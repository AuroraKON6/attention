/** What the reading surfaces may ask of the tutor. Implemented by the lazily loaded companion. */
export interface TutorPort {
  say: (text: string) => void
  pausedAt: (sourceId: string, sec: number, label: string) => void
  tick: (sourceId: string, sec: number) => void
}

type Request = (port: TutorPort) => void

let port: TutorPort | null = null
const queue: Request[] = []

/**
 * Tiny bridge between the always-loaded workspace and the optional companion chunk.
 * Requests made before the companion finished loading run once it attaches.
 */
export const companionBus = {
  attach(p: TutorPort) {
    port = p
    for (const run of queue.splice(0)) run(p)
  },
  detach(p: TutorPort) {
    if (port === p) port = null
    queue.length = 0
  },
  get active() {
    return port != null
  },
  send(run: Request) {
    if (port) run(port)
    else queue.push(run)
  },
}
