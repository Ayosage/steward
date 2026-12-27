const MAX_CHARS = 20
/** The longest name the games accept, in UTF-16 units; one emoji can be eleven of them. */
const MAX_UNITS = 64

/**
 * A Discord name as the table shows it. Both game clients cut names the same
 * way (`launchName`), so this is also how a seat in the game is matched to the
 * person Steward gave it to.
 */
export function tableName(raw: string): string {
  const clean = raw.replace(/[\p{Cc}\u202A-\u202E\u2066-\u2069]/gu, '').trim()
  let name = ''
  let count = 0
  for (const { segment } of new Intl.Segmenter().segment(clean)) {
    if (count === MAX_CHARS || name.length + segment.length > MAX_UNITS) break
    name += segment
    count++
  }
  // a name of nothing but invisible characters would leave a blank seat
  return /[\p{L}\p{N}\p{P}\p{S}]/u.test(name) ? name.trim() : ''
}
