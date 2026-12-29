import type { ControllerDeps } from './controllerTypes'
import type { Preferences, UpdateState } from './types'
import { mandatoryFloor, mandatoryTarget, mergeMandatory, newer, validVersion } from './updater'

export type MandatoryDeps = Pick<ControllerDeps, 'updater' | 'meta' | 'store'>

export async function lockUpdaterFlow(deps: MandatoryDeps, minVersion: string): Promise<void> {
  if (typeof deps.updater.lockMandatory === 'function') {
    await deps.updater.lockMandatory(minVersion)
    return
  }
  deps.updater.state = {
    ...deps.updater.state, phase: 'error', currentVersion: deps.meta.appVersion, mandatory: true,
    minVersion, error: `当前版本低于最低要求 v${minVersion}，请升级后继续使用`,
  }
}

export async function persistMandatoryFlow(
  deps: MandatoryDeps, prefs: Preferences, dirty: boolean,
): Promise<{ prefs: Preferences; dirty: boolean }> {
  const pinned = mandatoryFloor(prefs, deps.meta.appVersion)
  if (pinned) deps.updater.pinFloor?.(pinned)
  const live = deps.updater.state
  let next = prefs, pending = dirty
  if (live.mandatory === true) {
    const raw = live.minVersion || live.latestVersion
    if (typeof raw === 'string' && validVersion(raw) && newer(raw, deps.meta.appVersion)) {
      deps.updater.pinFloor?.(raw)
      const current = next.mandatoryMinVersion ?? ''
      const keep = mergeMandatory(current, raw)
      if (keep !== current) {
        next = { ...next, mandatoryMinVersion: keep }
        pending = true
      }
    }
  }
  if (!pending) return { prefs: next, dirty: false }
  try {
    await deps.store.save(next)
    pending = false
  } catch { /* keep the memory gate and retry on the next state change or save */ }
  return { prefs: next, dirty: pending }
}

export async function enforceMandatoryFlow(
  deps: MandatoryDeps, prefs: Preferences, dirty: boolean, state?: UpdateState,
): Promise<{ prefs: Preferences; dirty: boolean }> {
  const floor = mandatoryFloor(prefs, deps.meta.appVersion)
  const fromArg = state?.mandatory === true ? mandatoryTarget(state) : undefined
  let target = mandatoryTarget(deps.updater.state)
  if (!target && fromArg) {
    await lockUpdaterFlow(deps, fromArg)
    target = fromArg
  }
  if (floor) {
    target = target ? mergeMandatory(target, floor) : floor
    const current = deps.updater.state
    if (current.mandatory !== true) {
      if (current.phase === 'available' && current.latestVersion && validVersion(current.latestVersion) &&
          !newer(floor, current.latestVersion)) {
        deps.updater.state = { ...current, mandatory: true, minVersion: floor }
      } else await lockUpdaterFlow(deps, floor)
    }
  }
  if (target) {
    deps.updater.pinFloor?.(target)
    const current = deps.updater.state
    if (current.mandatory === true && current.phase === 'available' && target !== current.minVersion &&
        (!current.minVersion || newer(target, current.minVersion))) {
      deps.updater.state = { ...current, minVersion: target }
    }
  }
  return persistMandatoryFlow(deps, prefs, dirty)
}
