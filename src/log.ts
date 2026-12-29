/**
 * An error fit for the platform log. Discord's errors carry the whole request,
 * seat links included, and the database's carry every parameter: neither belongs there.
 */
export function explain(e: unknown): string {
  if (!(e instanceof Error)) return typeof e === 'string' ? e : 'unknown error'
  const code = (e as { code?: unknown }).code
  const said = e.message.split(/\nparams:/)[0]!.slice(0, 500)
  const at = (e.stack ?? '').split('\n').filter((l) => /^\s+at /.test(l)).slice(0, 5).join('\n')
  return `${e.name}${code === undefined ? '' : ` (${String(code)})`}: ${said}${e.cause instanceof Error ? ` [${explain(e.cause).split('\n')[0]}]` : ''}${at ? `\n${at}` : ''}`
}
