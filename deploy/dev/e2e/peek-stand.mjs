// Signs in on the bare phone page and prints what it says: node peek-stand.mjs ann
import { chromium } from 'playwright'
const who = process.argv[2] ?? 'ann', b = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--no-sandbox'] }), p = await (await b.newContext({ ignoreHTTPSErrors: true })).newPage(), log = []
p.on('console', m => log.push(m.type() + ': ' + m.text())); p.on('response', r => { if (r.url().includes('/api/')) log.push(r.status() + ' ' + r.url().replace('https://phone.test', '')) })
await p.goto('https://phone.test/stand.html'); await p.fill('input[type=email]', who + '@e2e.test'); await p.fill('input[type=password]', 'e2e local password'); await p.click('button[type=submit]'); await p.waitForTimeout(2500)
await p.click('text=Turn on the phone').catch(e => log.push('no button: ' + e.message.split('\n')[0])); await p.waitForTimeout(8000)
console.log((await p.locator('body').innerText()).slice(0, 400).replace(/\n/g, ' | ')); console.log(log.slice(-25).join('\n')); await b.close()
