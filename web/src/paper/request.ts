import { ApiError } from '../api/http'

/** Direct authenticated call: never constructs a lazy transport that triggers an extra /me. */
export async function paperCall<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const base = import.meta.env.VITE_LUMINA_API_BASE ?? (import.meta.env.PROD ? '' : '/api')
  const token = localStorage.getItem('lumina_bearer_token')?.trim()
  const user = new URLSearchParams(location.search).get('user') ?? import.meta.env.VITE_LUMINA_USER ?? 'demo'
  let res: Response
  try {
    res = await fetch(base + path, {
      method,
      signal,
      headers: {
        ...(token ? { Authorization: 'Bearer ' + token } : { 'X-User-Id': user }),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
  } catch (error) {
    if ((error as Error).name === 'AbortError') throw error
    throw new ApiError(0, (error as Error).message || 'network_error')
  }
  if (!res.ok) {
    const data = await res.json().catch(() => null) as { detail?: unknown } | null
    throw new ApiError(res.status, data?.detail ?? res.statusText, data)
  }
  return res.status === 204 ? (undefined as T) : res.json()
}
