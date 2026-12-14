/** What a caller asked for with the keypad: one key of the menu, or somebody's extension. */
export interface Dialed { key?: string; ext?: string }
/** Extensions begin with any digit, also one that is a menu key. While both are possible, the caller gets a moment to go on. */
export class Digits {
  private typed = ''
  private keys: string[]
  private exts: string[]
  constructor(keys: string[], exts: string[]) { this.keys = keys; this.exts = exts }
  get waiting() { return this.typed !== '' }
  push(d: string): Dialed | null {
    if (d === '#') return this.flush()
    this.typed += d
    if (this.exts.some(e => e.length > this.typed.length && e.startsWith(this.typed))) return null
    return this.flush()
  }
  /** Nothing more is coming. A number that means nothing is forgotten, and the caller can start again. */
  flush(): Dialed | null { const t = this.typed; this.typed = ''; return this.exts.includes(t) ? { ext: t } : this.keys.includes(t) ? { key: t } : null }
}
