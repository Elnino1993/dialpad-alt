/**
 * A pretend Stripe for the test stand: only the requests the core makes (core/src/billing/payments.ts), kept in memory.
 * Checkout opens /pay/<id> here; its Pay button sends the signed events Stripe would and returns to success_url.
 * POST /_test/event { type, data } sends any other event, such as a failed payment. Changes made through the API send no events.
 *   node fake.mjs   (FAKE_STRIPE_PORT=12111, FAKE_STRIPE_WEBHOOK=https://phone.test/stripe/webhook, FAKE_STRIPE_WEBHOOK_SECRET=whsec_stand)
 */
import http from 'node:http'
import https from 'node:https'
import { createHmac, randomBytes } from 'node:crypto'
import { pathToFileURL } from 'node:url'

const now = () => Math.floor(Date.now() / 1000), DAY = 86400
// Random ids, so a restarted fake never hands out an id the database already holds.
const id = prefix => `${prefix}_${randomBytes(10).toString('hex')}`
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)
class Fail extends Error { constructor(status, message, type) { super(message); this.status = status; this.type = type } }

/** Stripe's form encoding: a[b][0][c]=x becomes { a: { b: [{ c: 'x' }] } }. Values stay strings, as Stripe receives them. */
function form(s) {
  const out = {}
  for (const [k, v] of new URLSearchParams(s)) {
    const path = k.replace(/\]/g, '').split('['); let o = out
    path.forEach((p, i) => { if (i === path.length - 1) o[p] = v; else o = o[p] ??= /^\d+$/.test(path[i + 1]) ? [] : {} })
  }
  return out
}

/** Sends to a webhook over http or https; the stand's certificate is its own, so it is not checked. */
function deliver(url, body, headers) {
  return new Promise((ok, fail) => {
    const u = new URL(url), req = (u.protocol === 'https:' ? https : http).request(u, { method: 'POST', headers: { ...headers, 'content-length': Buffer.byteLength(body) }, rejectUnauthorized: false }, res => {
      let text = ''; res.on('data', c => text += c); res.on('end', () => ok({ status: res.statusCode, text }))
    })
    req.on('error', fail); req.end(body)
  })
}

/** `o.webhook` and `o.secret` are read when an event is sent, so a test may set the address after both servers listen. */
export function fakeStripe(o) {
  const products = new Map(), prices = new Map(), sessions = new Map(), lines = new Map(), customers = new Map(), subs = new Map(), invoices = new Map(), charges = new Map(), coupons = new Map(), configs = new Map(), done = new Map(), pending = new Map()
  const save = (m, x) => { m.set(x.id, x); return x }
  const need = (m, key, what) => { const x = m.get(key); if (!x) throw new Fail(404, `No such ${what}: '${key}'`); return x }
  const list = data => ({ object: 'list', data, has_more: false, url: '' })

  async function send(type, object) {
    const event = { id: id('evt'), object: 'event', api_version: '2025-01-01', created: now(), livemode: false, pending_webhooks: 1, request: { id: null, idempotency_key: null }, type, data: { object } }
    const body = JSON.stringify(event), t = now(), sig = createHmac('sha256', o.secret).update(`${t}.${body}`).digest('hex')
    // Like Stripe, a busy or failed answer is tried again.
    for (let i = 0; ; i++) {
      const r = await deliver(o.webhook, body, { 'content-type': 'application/json', 'stripe-signature': `t=${t},v1=${sig}` })
      if ((r.status < 500 && r.status !== 409) || i === 3) return { event: event.id, object: object.id, status: r.status, text: r.text }
      await new Promise(w => setTimeout(w, 500))
    }
  }

  const total = s => s.items.data.reduce((n, i) => n + i.price.unit_amount * i.quantity, 0)
  /** An invoice of the subscription's current items; a paid one with money has a charge and a payment, for refunds. */
  function invoice(s, status, reason, amount = total(s)) {
    const paid = status === 'paid' && amount > 0, charge = paid ? save(charges, { id: id('ch'), object: 'charge', amount, amount_refunded: 0, customer: s.customer, payment_intent: id('pi'), currency: 'usd' }) : null, start = s.items.data[0]?.current_period_start ?? now()
    return save(invoices, {
      id: id('in'), object: 'invoice', customer: s.customer, charge: charge?.id ?? null, status, billing_reason: reason, currency: 'usd', amount_due: amount, amount_paid: status === 'paid' ? amount : 0, subtotal: amount, total: amount,
      period_start: start, period_end: s.items.data[0]?.current_period_end ?? start + 30 * DAY, parent: { type: 'subscription_details', subscription_details: { subscription: s.id } },
      lines: list(s.items.data.map(i => ({ id: id('il'), object: 'line_item', amount: i.price.unit_amount * i.quantity, quantity: i.quantity, pricing: { type: 'price_details', price_details: { price: i.price.id, product: i.price.product } }, parent: { type: 'subscription_item_details', subscription_item_details: { subscription_item: i.id, proration: false } } }))),
      payments: list(charge ? [{ id: id('inpay'), object: 'invoice_payment', status: 'paid', amount_paid: amount, payment: { type: 'payment_intent', payment_intent: charge.payment_intent } }] : []),
    })
  }

  function update(s, b) {
    for (const it of b.items ?? []) {
      const item = it.id ? s.items.data.find(i => i.id === it.id) : null
      if (it.id && !item) throw new Fail(400, `No such subscription item: '${it.id}'`)
      if (item) { if (it.quantity !== undefined) item.quantity = Number(it.quantity); if (it.price) item.price = need(prices, it.price, 'price') }
      else { const [first] = s.items.data; s.items.data.push({ id: id('si'), object: 'subscription_item', price: need(prices, it.price, 'price'), quantity: Number(it.quantity ?? 1), current_period_start: first?.current_period_start ?? now(), current_period_end: first?.current_period_end ?? now() + 30 * DAY }) }
    }
    if (b.discounts !== undefined) s.discounts = (Array.isArray(b.discounts) ? b.discounts : []).map(d => ({ id: id('di'), object: 'discount', coupon: need(coupons, d.coupon, 'coupon') }))
    if (b.trial_end !== undefined) { s.trial_end = Number(b.trial_end); if (s.trial_end > now() && s.status !== 'canceled') s.status = 'trialing' }
    if (b.cancel_at_period_end !== undefined) s.cancel_at_period_end = b.cancel_at_period_end === 'true'
    return s
  }

  function checkout(b) {
    if (b.mode !== 'subscription') throw new Fail(400, 'Only subscription mode is faked.')
    if (JSON.stringify(b.allowed_payment_method_types) !== '["card"]') throw new Fail(400, 'allowed_payment_method_types must be [card].')
    if (!b.success_url || !b.cancel_url || !b.line_items?.length) throw new Fail(400, 'success_url, cancel_url and line_items are required.')
    if (b.customer) need(customers, b.customer, 'customer')
    const items = b.line_items.map(l => ({ price: need(prices, l.price, 'price'), quantity: Number(l.quantity) })), s = { id: id('cs'), object: 'checkout.session', mode: 'subscription', status: 'open', payment_status: 'unpaid',
      client_reference_id: b.client_reference_id ?? null, customer: b.customer ?? null, customer_email: b.customer_email ?? null, customer_details: null, metadata: b.metadata ?? {}, success_url: b.success_url, cancel_url: b.cancel_url,
      payment_method_types: ['card'], subscription: null, invoice: null, trial_days: Number(b.subscription_data?.trial_period_days ?? 0) }
    lines.set(s.id, items); return save(sessions, s)
  }

  /** The Pay button: a customer, a subscription and its first invoice (paid, $0 in a trial), then the events in the order Stripe usually sends them: Checkout's last.
   * As in Stripe, the card becomes the subscription's default_payment_method, not the customer's invoice default. */
  async function pay(s) {
    if (s.status === 'complete') return []
    const start = now(), trial = s.trial_days, end = start + (trial ? trial * DAY : 30 * DAY)
    const customer = s.customer ?? save(customers, { id: id('cus'), object: 'customer', email: s.customer_email, invoice_settings: { default_payment_method: null } }).id, email = customers.get(customer)?.email ?? s.customer_email
    const sub = save(subs, { id: id('sub'), object: 'subscription', customer, status: trial ? 'trialing' : 'active', trial_start: trial ? start : null, trial_end: trial ? end : null, cancel_at_period_end: false, discounts: [], metadata: {}, default_payment_method: id('pm'),
      items: list(lines.get(s.id).map(l => ({ id: id('si'), object: 'subscription_item', price: l.price, quantity: l.quantity, current_period_start: start, current_period_end: end }))) })
    const inv = invoice(sub, 'paid', 'subscription_create', trial ? 0 : undefined); sub.latest_invoice = inv.id
    Object.assign(s, { status: 'complete', payment_status: inv.amount_paid > 0 ? 'paid' : 'no_payment_required', customer, customer_details: { email }, subscription: sub.id, invoice: inv.id })
    return [await send('customer.subscription.created', sub), await send('invoice.paid', inv), await send('checkout.session.completed', s)]
  }

  /** Fills in what the core reads, so a check names only the subscription: { subscription } for invoices, { id } for subscriptions, { charge } for disputes. */
  function object(type, d) {
    const { subscription, ...rest } = d
    if (type.startsWith('invoice.')) {
      const s = need(subs, subscription, 'subscription'), status = type === 'invoice.paid' ? 'paid' : type === 'invoice.created' ? 'draft' : 'open'
      if (type === 'invoice.paid' && s.status === 'past_due') s.status = 'active'
      if (type === 'invoice.payment_failed') s.status = 'past_due'
      const i = Object.assign(invoice(s, status, 'subscription_cycle'), rest); s.latest_invoice = i.id; return i
    }
    if (type.startsWith('customer.subscription.')) return Object.assign(need(subs, d.id ?? subscription, 'subscription'), rest)
    if (type === 'charge.dispute.created') { const c = need(charges, d.charge, 'charge'); return { id: id('dp'), object: 'dispute', charge: c.id, amount: c.amount, reason: 'fraudulent', status: 'needs_response', ...rest } }
    return d
  }

  const routes = [
    ['POST', /^\/v1\/products$/, b => save(products, { id: id('prod'), object: 'product', active: true, name: b.name, metadata: b.metadata ?? {} })],
    ['POST', /^\/v1\/products\/([^/]+)$/, (b, [p]) => Object.assign(need(products, p, 'product'), b.name ? { name: b.name } : {})],
    ['GET', /^\/v1\/prices$/, q => list([...prices.values()].filter(p => (!q.product || p.product === q.product) && (q.active === undefined || String(p.active) === q.active)))],
    ['POST', /^\/v1\/prices$/, b => { need(products, b.product, 'product'); return save(prices, { id: id('price'), object: 'price', active: true, product: b.product, currency: b.currency, unit_amount: Number(b.unit_amount), recurring: { interval: b.recurring?.interval ?? 'month' }, metadata: b.metadata ?? {}, created: now() }) }],
    ['GET', /^\/v1\/prices\/([^/]+)$/, (b, [p]) => need(prices, p, 'price')],
    ['POST', /^\/v1\/checkout\/sessions$/, (b, m, base) => { const s = checkout(b); s.url = `${base}/pay/${s.id}`; return s }],
    ['GET', /^\/v1\/billing_portal\/configurations$/, q => list([...configs.values()].filter(c => q.active === undefined || String(c.active) === q.active))],
    ['POST', /^\/v1\/billing_portal\/configurations$/, b => save(configs, { id: id('bpc'), object: 'billing_portal.configuration', active: true, features: b.features ?? {}, metadata: b.metadata ?? {} })],
    ['POST', /^\/v1\/billing_portal\/sessions$/, (b, m, base) => { need(customers, b.customer, 'customer'); if (b.configuration) need(configs, b.configuration, 'configuration'); return { id: id('bps'), object: 'billing_portal.session', customer: b.customer, configuration: b.configuration, return_url: b.return_url, url: `${base}/portal?back=${encodeURIComponent(b.return_url ?? '')}` } }],
    ['GET', /^\/v1\/subscriptions\/([^/]+)$/, (q, [s]) => { const x = need(subs, s, 'subscription'); return Object.values(q.expand ?? {}).includes('latest_invoice') ? { ...x, latest_invoice: invoices.get(x.latest_invoice) ?? null } : x }],
    ['POST', /^\/v1\/subscriptions\/([^/]+)$/, (b, [s]) => update(need(subs, s, 'subscription'), b)],
    ['DELETE', /^\/v1\/subscriptions\/([^/]+)$/, (b, [s]) => { const x = need(subs, s, 'subscription'); x.status = 'canceled'; x.canceled_at = now(); x.cancellation_details = { comment: b.cancellation_details?.comment ?? null, feedback: null, reason: 'cancellation_requested' }; return x }],
    ['POST', /^\/v1\/invoiceitems$/, b => {
      need(customers, b.customer, 'customer'); const item = { id: id('ii'), object: 'invoiceitem', customer: b.customer, invoice: b.invoice ?? null, amount: Number(b.amount), currency: b.currency, description: b.description }
      if (!b.invoice) return save(pending, item) // waits for the customer's next invoice
      const i = need(invoices, b.invoice, 'invoice')
      if (i.status !== 'draft') throw new Fail(400, 'Only a draft invoice takes new items.')
      i.lines.data.push({ id: id('il'), object: 'line_item', amount: item.amount, quantity: 1, description: item.description, pricing: null, parent: { type: 'invoice_item_details', invoice_item_details: { invoice_item: item.id, proration: false } } }); i.subtotal += item.amount; i.total += item.amount; i.amount_due += item.amount; return item
    }],
    ['GET', /^\/v1\/invoices$/, q => list([...invoices.values()].filter(i => !q.customer || i.customer === q.customer))],
    ['GET', /^\/v1\/invoices\/([^/]+)$/, (b, [i]) => need(invoices, i, 'invoice')],
    /** A one-off invoice; it takes the customer's waiting items only when asked to, as in Stripe. */
    ['POST', /^\/v1\/invoices$/, b => {
      need(customers, b.customer, 'customer'); const mine = b.pending_invoice_items_behavior === 'include' ? [...pending.values()].filter(x => x.customer === b.customer) : [], amount = mine.reduce((n, x) => n + x.amount, 0)
      for (const x of mine) pending.delete(x.id)
      const i = save(invoices, { id: id('in'), object: 'invoice', customer: b.customer, charge: null, status: 'draft', billing_reason: 'manual', collection_method: b.collection_method ?? 'charge_automatically', auto_advance: b.auto_advance === 'true', default_payment_method: b.default_payment_method ?? null, currency: 'usd', amount_due: amount, amount_paid: 0, subtotal: amount, total: amount, parent: null,
        lines: list(mine.map(x => ({ id: id('il'), object: 'line_item', amount: x.amount, quantity: 1, description: x.description, pricing: null, parent: { type: 'invoice_item_details', invoice_item_details: { invoice_item: x.id, proration: false } } }))), payments: list([]) })
      for (const x of mine) x.invoice = i.id; return i
    }],
    /** A charge_automatically invoice is charged at once here (Stripe waits about an hour): to its own card, else the customer's invoice default. Without either it stays open, unpaid. */
    ['POST', /^\/v1\/invoices\/([^/]+)\/finalize$/, (b, [i]) => {
      const x = need(invoices, i, 'invoice'); if (x.status !== 'draft') throw new Fail(400, 'This invoice is already finalized.'); x.status = 'open'
      const card = x.default_payment_method ?? customers.get(x.customer)?.invoice_settings?.default_payment_method
      if (x.collection_method === 'charge_automatically' && x.auto_advance && x.amount_due > 0) {
        x.attempted = true; if (!card) return x
        const c = save(charges, { id: id('ch'), object: 'charge', amount: x.amount_due, amount_refunded: 0, customer: x.customer, payment_intent: id('pi'), payment_method: card, currency: 'usd' })
        Object.assign(x, { status: 'paid', charge: c.id, amount_paid: x.amount_due, payments: list([{ id: id('inpay'), object: 'invoice_payment', status: 'paid', amount_paid: x.amount_due, payment: { type: 'payment_intent', payment_intent: c.payment_intent } }]) })
      }
      return x
    }],
    ['GET', /^\/v1\/charges\/([^/]+)$/, (b, [c]) => need(charges, c, 'charge')],
    ['POST', /^\/v1\/refunds$/, b => {
      const c = b.charge ? need(charges, b.charge, 'charge') : [...charges.values()].find(x => x.payment_intent === b.payment_intent); if (!c) throw new Fail(404, `No such payment_intent: '${b.payment_intent}'`)
      const amount = b.amount === undefined ? c.amount - c.amount_refunded : Number(b.amount); if (!(amount > 0) || amount > c.amount - c.amount_refunded) throw new Fail(400, 'The refund is more than what is left of the charge.')
      c.amount_refunded += amount; return { id: id('re'), object: 'refund', amount, charge: c.id, payment_intent: c.payment_intent, status: 'succeeded' }
    }],
    ['POST', /^\/v1\/coupons$/, b => save(coupons, { id: id('co'), object: 'coupon', percent_off: Number(b.percent_off), duration: b.duration, duration_in_months: b.duration_in_months === undefined ? null : Number(b.duration_in_months) })],
  ]

  async function api(req, path, query, raw) {
    const auth = req.headers.authorization ?? '', secret = auth.startsWith('Basic ') ? Buffer.from(auth.slice(6), 'base64').toString().split(':')[0] : auth.replace(/^Bearer /, '')
    if (!secret.startsWith('sk_test_')) throw new Fail(401, 'Invalid API key provided.')
    // A retried request with the same key gets the first answer, as in Stripe; the same key with other parameters is refused.
    const key = req.method === 'POST' ? req.headers['idempotency-key'] : undefined, asked = `${path}?${raw}`, seen = key && done.get(key)
    if (seen) { if (seen.asked !== asked) throw new Fail(400, `Keys for idempotent requests can only be used with the same parameters they were first used with. Try using a key other than '${key}'.`, 'idempotency_error'); return seen.out }
    const route = routes.find(([m, re]) => m === req.method && re.test(path)); if (!route) throw new Fail(404, `Unrecognized request URL (${req.method}: ${path}). The fake Stripe does not do this.`)
    const out = route[2]({ ...query, ...form(raw) }, route[1].exec(path).slice(1), o.base ?? `http://${req.headers.host}`)
    if (key) done.set(key, { asked, out }); return out
  }

  return http.createServer((req, res) => {
    let raw = ''; req.on('data', c => raw += c); req.on('end', async () => {
      const url = new URL(req.url, 'http://x'), path = url.pathname, query = form(url.search.slice(1))
      const json = (status, x) => { res.writeHead(status, { 'content-type': 'application/json', 'request-id': id('req') }); res.end(JSON.stringify(x)) }
      const page = (status, title, body) => { res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' }); res.end(`<!doctype html><meta charset="utf-8"><title>${esc(title)}</title><body style="font:16px system-ui;max-width:420px;margin:10vh auto"><h1>${esc(title)}</h1>${body}</body>`) }
      try {
        if (path.startsWith('/v1/')) return json(200, await api(req, path, query, raw))
        const p = /^\/pay\/([\w]+)$/.exec(path)
        if (p && req.method === 'GET') { const s = need(sessions, p[1], 'checkout session'), sum = lines.get(s.id).reduce((n, l) => n + l.price.unit_amount * l.quantity, 0); return page(200, 'Fake Stripe Checkout', `<p>${esc(s.customer_email ?? s.customer)} pays $${(sum / 100).toFixed(2)} a month${s.trial_days ? ` after a ${s.trial_days}-day free trial` : ''}. No card is needed on the stand.</p><form method="post"><button type="submit">Pay</button></form><p><a href="${esc(s.cancel_url)}">Back</a></p>`) }
        if (p && req.method === 'POST') {
          const s = need(sessions, p[1], 'checkout session'), bad = (await pay(s)).find(r => r.status < 200 || r.status > 299)
          if (bad) return page(502, 'The webhook was refused', `<p>${esc(bad.status)}: ${esc(bad.text.slice(0, 300))}</p>`)
          res.writeHead(303, { location: s.success_url }); return res.end()
        }
        if (path === '/portal') return page(200, 'Fake Stripe portal', `<p>Card and invoices would be here.</p><p><a href="${esc(url.searchParams.get('back'))}">Return</a></p>`)
        if (path === '/_test/event' && req.method === 'POST') { const b = JSON.parse(raw || '{}'); if (!b.type) throw new Fail(400, 'type is required.'); return json(200, await send(b.type, object(b.type, b.data ?? {}))) }
        throw new Fail(404, 'Not here.')
      } catch (e) {
        const status = e instanceof Fail ? e.status : 500; if (status === 500) console.error('fake stripe:', e)
        json(status, { error: { type: e.type ?? (status === 401 ? 'authentication_error' : status < 500 ? 'invalid_request_error' : 'api_error'), message: e.message } })
      }
    })
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.FAKE_STRIPE_PORT || 12111), o = { webhook: process.env.FAKE_STRIPE_WEBHOOK || 'https://phone.test/stripe/webhook', secret: process.env.FAKE_STRIPE_WEBHOOK_SECRET || 'whsec_stand' }
  fakeStripe(o).listen(port, '127.0.0.1', () => console.log(`fake Stripe on 127.0.0.1:${port}, events to ${o.webhook}`))
}
