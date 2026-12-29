import type { AgentController } from './agentController'

type Register = (name: string, fn: (...args: any[]) => unknown) => void

/** Short IPC wiring used by main.ts; sender and mandatory-update checks stay in the shared handler. */
export function registerAgentIpc(handle: Register, agent: AgentController): void {
  handle('agentPickDirectory', () => agent.pickDirectory())
  handle('agentRevoke', () => agent.revokeAll())
}
