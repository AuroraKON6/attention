import { apiMode } from '../api'
import { ApiError, invalidateMe } from '../api/http'
import type { LearningProfile } from './types'
import { paperCall } from './request'

function requireLive() {
  if (apiMode !== 'live') throw new ApiError(503, 'live_required')
}

/** Reads the learning-stage gate without touching legacy study settings. */
export function fetchLearningProfile(signal?: AbortSignal): Promise<LearningProfile> {
  try { requireLive() } catch (error) { return Promise.reject(error) }
  return paperCall<LearningProfile>('GET', '/v3/settings/learning-profile', undefined, signal)
}

/** PATCH always carries both fields; non-paper stages send `paper_suite_enabled: false`. */
export function updateLearningProfile(profile: LearningProfile, signal?: AbortSignal): Promise<LearningProfile> {
  try { requireLive() } catch (error) { return Promise.reject(error) }
  return paperCall<LearningProfile>('PATCH', '/v3/settings/learning-profile', {
    learning_stage: profile.learning_stage,
    paper_suite_enabled: profile.paper_suite_enabled === true,
  }, signal).then((saved) => { invalidateMe(); return saved })
}
