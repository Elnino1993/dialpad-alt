/** Two modes share the same screens: demo (fictional data in the browser) and live (the call service). */
export const mode = { live: false, signOut: () => {}, takePhone: () => {} }
/** Id of the signed-in person. */
export let ME = 'u1'
export const setMe = (id: string) => { ME = id }
