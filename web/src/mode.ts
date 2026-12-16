/** Two modes share the same screens: demo (fictional data in the browser) and live (the call service). */
export const mode = { live: false, signOut: () => {}, takePhone: () => {}, /** Conference rooms through the browser phone, live mode only. */ joinRoom: async (_id: string) => {}, leaveRoom: async (_id: string) => {} }
/** Id of the signed-in person. */
export let ME = 'u1'
export const setMe = (id: string) => { ME = id }
