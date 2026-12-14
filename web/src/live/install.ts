import { useSyncExternalStore } from 'react'

/** The browser offers once to install the app as a program. The offer is kept until somebody opens the settings. */
interface Offer extends Event { prompt(): Promise<void>; userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }> }
let offer: Offer | null = null
const subs = new Set<() => void>(), tell = () => subs.forEach(f => f())
addEventListener('beforeinstallprompt', e => { e.preventDefault(); offer = e as Offer; tell() })
addEventListener('appinstalled', () => { offer = null; tell() })
export const useOffer = () => useSyncExternalStore(f => { subs.add(f); return () => { subs.delete(f) } }, () => offer)
export const installed = () => matchMedia('(display-mode: standalone)').matches
export async function install() { const o = offer; if (!o) return false; await o.prompt(); const r = await o.userChoice; offer = null; tell(); return r.outcome === 'accepted' }
