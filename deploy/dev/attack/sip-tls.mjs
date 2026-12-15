/**
 * Attacks the desk phone entrance (TLS 5061) of the test stand the way scanners do, and prints what it learns.
 * Run on the stand only: node sip-tls.mjs <ip> <domain> <phone login> <phone password>
 */
import tls from 'node:tls'
import { createHash, randomBytes } from 'node:crypto'

const [ip, domain, login, password] = process.argv.slice(2)
const md5 = s => createHash('md5').update(s).digest('hex'), id = () => randomBytes(6).toString('hex')

/** One TLS connection, one request, the first final answer. */
function ask(build, auth) {
  return new Promise(done => {
    const s = tls.connect({ host: ip, port: 5061, rejectUnauthorized: false }, () => s.write(build(auth)))
    let buf = ''; const end = r => { s.destroy(); done(r) }
    s.on('data', d => { buf += d; const m = /^SIP\/2\.0 (\d{3}) ([^\r\n]*)/m.exec(buf); if (m && +m[1] >= 200 && /\r\n\r\n/.test(buf)) end({ code: +m[1], text: m[2], head: buf }) })
    s.on('error', e => end({ code: 0, text: e.code ?? e.message })); s.setTimeout(5000, () => end({ code: 0, text: 'no answer' }))
  })
}
let target = '3055550123'
const msg = (method, user, extra = '', body = '') => auth => [`${method} sip:${method === 'REGISTER' ? domain : `${target}@${domain}`} SIP/2.0`, `Via: SIP/2.0/TLS 10.0.0.9:5061;branch=z9hG4bK${id()}`, 'Max-Forwards: 70', `From: <sip:${user}@${domain}>;tag=${id()}`, `To: <sip:${method === 'REGISTER' ? user : target}@${domain}>`, `Call-ID: ${id()}@scanner`, `CSeq: 1 ${method}`, `Contact: <sip:${user}@10.0.0.9:5061;transport=tls>`, 'User-Agent: friendly-scanner', ...(auth ? [auth] : []), ...(extra ? [extra] : []), `Content-Length: ${Buffer.byteLength(body)}`, '', body].join('\r\n')
/** Asks once, answers the challenge with this password, returns the final answer. */
async function withPassword(method, user, pass, body = '', type = '') {
  const build = msg(method, user, type, body), first = await ask(build)
  const ch = /(?:WWW|Proxy)-Authenticate: Digest ([^\r\n]+)/i.exec(first.head ?? ''); if (!ch) return first
  const p = Object.fromEntries([...ch[1].matchAll(/(\w+)="?([^",]+)"?/g)].map(m => [m[1], m[2]])), uri = method === 'REGISTER' ? `sip:${domain}` : `sip:${target}@${domain}`
  const ha1 = md5(`${user}:${p.realm}:${pass}`), ha2 = md5(`${method}:${uri}`), nc = '00000001', cnonce = id(), response = p.qop ? md5(`${ha1}:${p.nonce}:${nc}:${cnonce}:auth:${ha2}`) : md5(`${ha1}:${p.nonce}:${ha2}`)
  const header = `${/^Proxy/i.test(ch[0]) ? 'Proxy-Authorization' : 'Authorization'}: Digest username="${user}", realm="${p.realm}", nonce="${p.nonce}", uri="${uri}", response="${response}", algorithm=MD5${p.qop ? `, qop=auth, nc=${nc}, cnonce="${cnonce}"` : ''}`
  return ask(build, header)
}
const sdp = `v=0\r\no=- 1 1 IN IP4 10.0.0.9\r\ns=-\r\nc=IN IP4 10.0.0.9\r\nt=0 0\r\nm=audio 40000 RTP/AVP 0\r\n`
const out = {}
// 1. Can a scanner tell real logins from made-up ones? It should get the same answers for both.
out.unknownLogin = (await withPassword('REGISTER', 'd' + '0'.repeat(32), 'guess')).code
out.realLoginWrongPassword = (await withPassword('REGISTER', login, 'guess')).code
out.adminLogin = (await withPassword('REGISTER', 'admin', 'admin')).code
// 2. Calls and messages without a password.
out.callWithoutPassword = (await ask(msg('INVITE', 'd' + '1'.repeat(32), 'Content-Type: application/sdp', sdp))).code
out.messageWithoutPassword = (await ask(msg('MESSAGE', login, 'Content-Type: text/plain', 'api status'))).code
out.messageWrongPassword = (await withPassword('MESSAGE', login, 'guess', 'api status', 'Content-Type: text/plain')).code
out.options = (await ask(msg('OPTIONS', 'scanner'))).code
// 3. International and premium numbers with the right password: the call service has to refuse them.
out.rightPassword = (await withPassword('REGISTER', login, password)).code
// Toll fraud: a stolen phone password used for expensive numbers. The call service must not dial them.
for (const n of ['011442071234567', '19005550123', '18765550123', '+442071234567']) { target = n; out['call ' + n] = (await withPassword('INVITE', login, password, sdp, 'Content-Type: application/sdp')).code }
target = '3055550123'
// 4. Guessing: twelve wrong passwords in a row.
for (let i = 0; i < 12; i++) await withPassword('REGISTER', login, 'guess' + i)
console.log(JSON.stringify(out))
