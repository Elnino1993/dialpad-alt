import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'

const derive = (p: string, salt: Buffer) => new Promise<Buffer>((ok, no) => scrypt(p, salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (e, k) => e ? no(e) : ok(k)))
export async function hashPassword(p: string) {
  const s = randomBytes(16)
  return ['scrypt', s.toString('base64'), (await derive(p, s)).toString('base64')].join('$')
}
const DUMMY = await hashPassword(randomBytes(12).toString('hex'))
/** Takes the same time whether or not the user exists. */
export async function checkPassword(p: string, stored?: string) {
  const [, s, k] = (stored ?? DUMMY).split('$')
  return timingSafeEqual(await derive(p, Buffer.from(s, 'base64')), Buffer.from(k, 'base64')) && !!stored
}
export const token = () => randomBytes(32).toString('base64url')
export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')
/** The session cookie of the web app. */
export const COOKIE = '__Host-sy'
export const same = (a: string, b: string) => timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest())
/** coturn "use-auth-secret" credentials: valid for a few hours, nothing to store. */
export function turn(secret: string, user: string, ttl = 12 * 3600) {
  const username = `${Math.floor(Date.now() / 1000) + ttl}:${user}`
  return { username, credential: createHmac('sha1', secret).update(username).digest('base64') }
}

// No XML declaration: FreeSWITCH drops the whole line that contains "<?".
export const NOT_FOUND = '<document type="freeswitch/xml"><section name="result"><result status="not found"/></section></document>'
/** Short-lived phone logins. Kept in memory only: after a restart browsers fetch new ones. */
export class SipLogins {
  private m = new Map<string, { hash: string; until: number }>()
  private domain: string
  constructor(domain: string) { this.domain = domain }
  issue(user: string, ttl = 12 * 3600_000) {
    const password = token()
    this.m.set(user, { hash: createHash('md5').update(`${user}:${this.domain}:${password}`).digest('hex'), until: Date.now() + ttl })
    return password
  }
  revoke(user: string) { this.m.delete(user) }
  directory(user: string, domain: string): string {
    const e = this.m.get(user)
    if (domain !== this.domain || !/^u[0-9a-f]{32}$/.test(user) || !e || e.until < Date.now()) return NOT_FOUND
    return `<document type="freeswitch/xml"><section name="directory"><domain name="${this.domain}"><user id="${user}"><params><param name="a1-hash" value="${e.hash}"/></params><variables><variable name="user_context" value="browser"/></variables></user></domain></section></document>`
  }
}
