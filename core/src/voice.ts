import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { access, mkdir, rename, unlink } from 'node:fs/promises'
import path from 'node:path'

/** Turns text into an audio file FreeSWITCH can play. Returns the file's path. */
/** plain: a text that fails to play is replaced by the greeting without the recording sentence, for a call that is not recorded. */
export type Speak = (text: string, plain?: boolean) => Promise<string>

/** Texts every company starts with. */
export const DEFAULT_TEXT = {
  notice: 'This call may be recorded and transcribed.',
  greeting: 'Thank you for calling. This call may be recorded and transcribed. Please hold while we connect you.',
  greetingPlain: 'Thank you for calling. Please hold while we connect you.',
  voicemail: 'Nobody is available right now. Please leave a message after the tone.',
  closed: 'Thank you for calling. We are closed right now. Please leave a message after the tone, and we will call you back.',
  wait: 'All of our people are helping other customers. Please stay on the line, or press 1 to leave a message.',
  offer: 'Or press 2, and we will call you back when it is your turn. You keep your place in line.',
  later: 'Thank you. You keep your place in line, and we will call you back at this number. Goodbye.',
  mobile: 'You have a call from your business number. Press 1 to answer.',
  drop: 'Hello, we are calling about your request. Please call us back on this number when it suits you. Thank you.',
  survey: 'How did we do today? Please press a number from 1 to 5. 5 means very good, and 1 means bad.',
  thanks: 'Thank you. Goodbye.',
  roomCode: 'Please enter your room number, then press pound.',
  roomPin: 'Please enter the PIN, then press pound.',
  roomWrong: 'That did not work. Please try again.',
  roomBye: 'Sorry, we could not let you in. Goodbye.',
  roomWait: 'The meeting starts when the host joins. Please hold.',
  roomFull: 'This room is full.',
  roomClosed: 'This room is closed.',
  roomsBusy: 'All rooms are busy right now. Please try again later.',
  roomTimeUp: 'This meeting has reached its time limit. Goodbye.',
} as const
export const MAX_TEXT = 600

const run = (cmd: string, args: string[]) => new Promise<void>((ok, no) => execFile(cmd, args, { timeout: 20_000 }, e => e ? no(e) : ok()))
/** The text goes through stdin, never through a command line or a shell. */
const say = (text: string, out: string) => new Promise<void>((ok, no) => {
  const p = spawn('espeak-ng', ['-v', 'en-us', '-s', '150', '--stdin', '-w', out], { stdio: ['pipe', 'ignore', 'ignore'], timeout: 20_000 })
  p.on('error', no); p.on('close', code => code === 0 ? ok() : no(new Error('espeak-ng failed'))); p.stdin.on('error', () => {}); p.stdin.end(text + '\n')
})

const tidy = (text: string) => text.replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT)
/** The file a text is spoken into: named after the text, so the same text is one file whoever uses it. */
export const speechFile = (dir: string, text: string) => path.posix.join(dir, createHash('sha256').update('v1:' + tidy(text)).digest('hex').slice(0, 40) + '.wav')
/** The same text is spoken once and reused, so a call never waits for speech to be made twice. */
export function speaker(dir: string): Speak {
  const making = new Map<string, Promise<string>>()
  return text => {
    const clean = tidy(text), file = speechFile(dir, clean), name = path.posix.basename(file)
    const old = making.get(name); if (old) return old
    const job = (async () => {
      try { await access(file); return file } catch { /* not made yet */ }
      await mkdir(dir, { recursive: true })
      const tmp = path.posix.join(dir, '.' + randomUUID())
      try { await say(clean, tmp + '.wav'); await run('sox', [tmp + '.wav', '-r', '8000', '-c', '1', '-b', '16', tmp + '.out.wav']); await rename(tmp + '.out.wav', file) } finally { await unlink(tmp + '.wav').catch(() => {}) }
      return file
    })()
    making.set(name, job); job.catch(() => {}).finally(() => making.delete(name))
    return job
  }
}
