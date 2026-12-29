import type { LinkStatus } from '../api/v3types'

/** `[[目标]]` or `[[目录/目标|别名]]`; images (`![[`) and escaped brackets are not links. */
export const WIKI_RE = /(?<![!\\])\[\[([^[\]|\r\n]+)(?:\|([^[\]\r\n]*))?\]\]/g

/** Case-, width- and whitespace-insensitive key, close to the server's `normalize_key`. */
export const linkKey = (token: string) => token.normalize('NFKC').toLocaleLowerCase().replace(/\s+/g, ' ').trim()

export interface LinkInfo {
  status: LinkStatus
  target_id: string | null
  path?: string | null
}
