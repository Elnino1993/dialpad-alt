import { EventEmitter } from 'node:events'
import net from 'node:net'
import { randomUUID } from 'node:crypto'

export type Headers = Record<string, string>
/** FreeSWITCH event-socket framing: header block, blank line, optional body of Content-Length bytes. */
export class Frames {
  private buf = Buffer.alloc(0)
  push(chunk: Buffer): { headers: Headers; body: string }[] {
    this.buf = Buffer.concat([this.buf, chunk])
    if (this.buf.length > 8_000_000) throw new Error('event socket frame too large')
    const out: { headers: Headers; body: string }[] = []
    for (;;) {
      let start = 0; while (this.buf[start] === 10) start++
      const end = this.buf.indexOf('\n\n', start); if (end < 0) break
      const headers = parseHeaders(this.buf.toString('utf8', start, end)), len = Number(headers['Content-Length'] ?? 0)
      if (!Number.isSafeInteger(len) || len < 0) throw new Error('bad Content-Length')
      if (this.buf.length < end + 2 + len) break
      out.push({ headers, body: this.buf.toString('utf8', end + 2, end + 2 + len) }); this.buf = this.buf.subarray(end + 2 + len)
    }
    return out
  }
}
export function parseHeaders(text: string): Headers {
  const h: Headers = {}
  for (const line of text.split('\n')) { const i = line.indexOf(':'); if (i > 0) { const v = line.slice(i + 1).trim(); try { h[line.slice(0, i)] = decodeURIComponent(v) } catch { h[line.slice(0, i)] = v } } }
  return h
}
export interface Esl extends EventEmitter { readonly ready: boolean; api(cmd: string): Promise<string>; bgapi(cmd: string): Promise<string>; /** Fires an event inside FreeSWITCH, such as PRESENCE_IN for the lamps of desk phones. */ sendEvent(name: string, headers: Headers): Promise<string> }
const EVENTS = 'CHANNEL_ANSWER CHANNEL_HANGUP_COMPLETE CHANNEL_BRIDGE CHANNEL_PARK PLAYBACK_STOP DTMF BACKGROUND_JOB CUSTOM sofia::register sofia::unregister sofia::expire sofia::register_failure conference::maintenance PRESENCE_PROBE'

export class EslClient extends EventEmitter implements Esl {
  ready = false
  private sock?: net.Socket
  private waiting: { ok(v: string): void; fail(e: Error): void }[] = []
  private jobs = new Map<string, { ok(v: string): void; fail(e: Error): void; timer: NodeJS.Timeout }>()
  private stopped = false
  private host: string; private port: number; private password: string
  constructor(host: string, port: number, password: string) { super(); this.setMaxListeners(0); this.host = host; this.port = port; this.password = password }
  start() {
    if (this.stopped) return
    const s = this.sock = net.connect(this.port, this.host), frames = new Frames()
    s.setKeepAlive(true, 10_000)
    s.on('data', (d: Buffer) => { try { for (const f of frames.push(d)) this.onFrame(f) } catch (e) { s.destroy(e as Error) } })
    s.on('error', e => console.error('event socket:', e.message))
    s.on('close', () => {
      const was = this.ready; this.ready = false; const err = new Error('FreeSWITCH is not connected')
      this.waiting.splice(0).forEach(w => w.fail(err)); this.jobs.forEach(j => { clearTimeout(j.timer); j.fail(err) }); this.jobs.clear()
      if (was) this.emit('down'); if (!this.stopped) setTimeout(() => this.start(), 1000)
    })
  }
  stop() { this.stopped = true; this.sock?.destroy() }
  private onFrame({ headers, body }: { headers: Headers; body: string }) {
    switch (headers['Content-Type']) {
      case 'auth/request': void this.login(); break
      case 'command/reply': this.waiting.shift()?.ok(headers['Reply-Text'] ?? ''); break
      case 'api/response': this.waiting.shift()?.ok(body); break
      case 'text/disconnect-notice': this.sock?.end(); break
      case 'text/event-json': {
        const e = JSON.parse(body) as Headers & { _body?: string }
        if (e['Event-Name'] === 'BACKGROUND_JOB') { const j = this.jobs.get(e['Job-UUID']); if (j) { this.jobs.delete(e['Job-UUID']); clearTimeout(j.timer); j.ok((e._body ?? '').trim()) } } else this.emit('event', e)
      }
    }
  }
  private async login() {
    try {
      if (!(await this.send(`auth ${this.password}`)).startsWith('+OK')) throw new Error('wrong event socket password')
      await this.send(`event json ${EVENTS}`); this.ready = true; this.emit('up')
    } catch (e) { console.error('event socket login:', (e as Error).message); this.sock?.destroy() }
  }
  private send(cmd: string): Promise<string> {
    if (/[\r\n]/.test(cmd)) return Promise.reject(new Error('line break in command'))
    return new Promise((ok, fail) => { if (!this.sock?.writable) return fail(new Error('FreeSWITCH is not connected')); this.waiting.push({ ok, fail }); this.sock.write(cmd + '\n\n') })
  }
  sendEvent(name: string, headers: Headers): Promise<string> {
    const lines = Object.entries(headers).map(([k, v]) => `${k}: ${v}`)
    if (!/^[A-Z_]+$/.test(name) || lines.some(l => /[\r\n%]/.test(l))) return Promise.reject(new Error('bad event'))
    return new Promise((ok, fail) => { if (!this.ready || !this.sock?.writable) return fail(new Error('FreeSWITCH is not connected')); this.waiting.push({ ok, fail }); this.sock.write(`sendevent ${name}\n${lines.join('\n')}\n\n`) })
  }
  async api(cmd: string) { if (!this.ready) throw new Error('FreeSWITCH is not connected'); return (await this.send('api ' + cmd)).trim() }
  bgapi(cmd: string): Promise<string> {
    if (!this.ready || /[\r\n]/.test(cmd)) return Promise.reject(new Error(this.ready ? 'line break in command' : 'FreeSWITCH is not connected'))
    const id = randomUUID()
    return new Promise((ok, fail) => {
      const timer = setTimeout(() => { this.jobs.delete(id); fail(new Error('FreeSWITCH did not answer')) }, 120_000)
      this.jobs.set(id, { ok, fail, timer }); this.waiting.push({ ok: () => {}, fail }); this.sock!.write(`bgapi ${cmd}\nJob-UUID: ${id}\n\n`)
    })
  }
}
export interface InboundCall { uuid: string; to: string; from: string; /** Set for calls from a desk phone: its login and the profile it came in on. */ user?: string; profile?: string }
/** FreeSWITCH connects here for each incoming call. If nobody listens, its dialplan continues with the fallback route. */
export function inboundServer(onCall: (c: InboundCall) => void): net.Server {
  return net.createServer(s => {
    const frames = new Frames(); let told = false
    s.on('error', () => {}); s.setTimeout(0); s.write('connect\n\n')
    s.on('data', (d: Buffer) => { try { for (const f of frames.push(d)) {
      // The reply to "connect" carries the channel data either as headers or as a body, depending on version.
      const h = { ...parseHeaders(f.body), ...f.headers }, uuid = h['Unique-ID'] ?? h['Channel-Call-UUID']
      if (!told && uuid) { told = true; // The login FreeSWITCH checked the password of. The From of a call can say anything.
      const user = h['variable_sip_auth_username'] ?? h['variable_sip_from_user'], profile = h['variable_sofia_profile_name']; onCall({ uuid, to: h['Caller-Destination-Number'] ?? '', from: h['Caller-Caller-ID-Number'] ?? '', ...(user ? { user } : {}), ...(profile ? { profile } : {}) }) }
    } } catch { s.destroy() } })
  })
}
