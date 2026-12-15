// Opens a page of the stand as a person and saves a screenshot: node peek.mjs bob '#/admin/departments'
import { chromium } from 'playwright'
const [who = 'bob', hash = '#/inbox'] = process.argv.slice(2), b = await chromium.launch({ args: ['--no-sandbox'] }), p = await (await b.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 860 } })).newPage(), log = []
p.on('pageerror', e => log.push(e.message)); p.on('console', m => m.type() === 'error' && log.push(m.text()))
await p.goto('https://phone.test'); await p.fill('input[type=email]', who + '@e2e.test'); await p.fill('input[type=password]', 'e2e local password'); await p.click('button[type=submit]'); await p.waitForTimeout(4000)
await p.evaluate(h => { location.hash = h }, hash); await p.waitForTimeout(3000); await p.screenshot({ path: process.env.HOME + '/stand/peek.png' }); console.log((await p.locator('.view').innerText()).slice(0, 600).replace(/\n/g, ' | ')); console.log(log.join('\n')); await b.close()
