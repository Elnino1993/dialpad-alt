# API and webhooks

Base address: `https://YOUR_DOMAIN/api/v1`. Send the key from Admin → API and webhooks with every request. A key sees the whole company, so keep it on a server, never in a web page.

```
Authorization: Bearer sy_...
```

Limit: 120 requests per minute per key, then `429` with `Retry-After`. Errors look like `{"code": "...", "message": "..."}`.

| Request | What it does |
|---|---|
| `GET /calls?since=&until=&phone=&limit=&cursor=` | Finished calls, newest first, up to 100. Pass `next` from the answer as `cursor` to continue |
| `GET /calls/{id}` | One call with its text in `text` |
| `GET /calls/{id}/recording` | WAV file |
| `GET /contacts?phone=` | A contact by phone |
| `POST /contacts` | `{"contacts": [{"phone": "305 555 0123", "name": "Dana", "email": ""}]}`, up to 500. Needs a key that may write. Names people already wrote are kept |

## A call

```json
{ "id": "…", "direction": "in", "status": "answered", "startedAt": "2026-12-14T15:00:00.000Z", "endedAt": "…", "talkSeconds": 192, "line": "+19545550140", "link": "https://…",
  "customer": { "id": "…", "phone": "+13055550123", "name": "Dana Whitlock" }, "person": { "name": "Ann", "email": "ann@example.com" }, "department": "Sales",
  "outcome": "Booked", "note": null, "summary": null, "nextStep": null, "score": null, "rating": null, "voicemail": null, "recorded": true, "hasText": false }
```

Status: `answered`, `missed`, `abandoned`, `voicemail`, `callback` (the caller asked to be called back), `no-answer`, `busy`, `failed`, `cancelled`, `interrupted`, or `active` while the call runs.

## Webhooks

We send `POST` with `{"id": "…", "event": "call.finished", "at": "…", "call": {…}}`. Events: `call.started`, `call.finished`, `call.updated`, and `test`.

- Answer with any 2xx within 10 seconds. Anything else is repeated after 1 and 5 minutes, 30 minutes, 2, 6 and 24 hours. `410` switches the webhook off.
- The same message can arrive twice. Remember `id`.
- Check the signature: header `X-Switchyard-Signature: t=TIME,v1=HASH`, where HASH is the hex HMAC-SHA256 of `TIME.BODY` with your signing secret. Refuse messages older than five minutes.
