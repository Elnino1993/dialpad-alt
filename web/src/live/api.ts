export class ApiError extends Error { code: string; data: any; constructor(code: string, message: string, data?: unknown) { super(message); this.code = code; this.data = data } }
/** Any answer 'billing' means the company is paused for non-payment: the app shows only the billing view. */
export const onBillingHold = { fn: () => {} }
export async function api<T>(path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST'): Promise<T> {
  let r: Response
  try { r = await fetch('/api' + path, { method, headers: body === undefined ? undefined : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }) } catch { throw new ApiError('network', 'No connection to the server. Check your internet.') }
  const j = await r.json().catch(() => null)
  if (j === null) throw new ApiError('server', 'The server is starting or unavailable. Try again in a moment.')
  if (!r.ok) { if (j.code === 'billing') onBillingHold.fn(); throw new ApiError(j.code ?? 'server', j.message ?? 'Something broke on our side. Try again.', j) }
  return j
}
