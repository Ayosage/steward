/**
 * Says "this server's matches or results changed" to whoever keeps a copy of
 * them in memory. One process runs Steward, so a set of callbacks is enough.
 */
type Listener = (guildId: string) => void

const listeners = new Set<Listener>()

/** Call after the write has finished, or a listener could reload the old rows. */
export function guildChanged(guildId: string): void {
  for (const listener of listeners) listener(guildId)
}

export function onGuildChange(listener: Listener): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
