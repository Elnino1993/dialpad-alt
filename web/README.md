# Switchyard web (working name)

Frontend for the phone system. React 19, Vite, TypeScript. Three pages:

- `index.html`: the full interface on demo data.
- `app.html`: the same interface on the call service. Sections without a server behind them are hidden.
- `stand.html`: a bare phone for checks.

    npm install
    npm run dev      # http://localhost:5178
    npm run build

- `src/brand.ts`: product and demo company name.
- `src/phone/PhoneClient.ts`: the only link to telephony. `MockPhone` is the demo, `src/stand/ApiPhone.ts` is the real one (JsSIP and the call service).
- `src/mode.ts`, `src/store.ts`: demo or live. Screens call the same actions in both.
- `src/data/mock.ts`: fictional people and 555-01xx numbers.

In the demo nothing is real: audio, recordings, texts, sign-in, 911, carriers, integrations. Calling hours, do-not-call and spend limits in the interface are hints; the call service enforces them.
