# IA de Kino (`kino-ia`)

Kino's own AI, as a plugin with no interface. It is a port of the app's former Kilo client and declares the
`aiProvider` capability (apiVersion 44). It talks only to `api.kilo.ai`, uses Kilo's free models, needs no account
and never sends an `Authorization` header.

## What it answers

One export, `aiAnswer(req)`:

| Ask | Answer |
|---|---|
| no `tools` | `{ request, format: "sse", pick, model }`: Kino runs and streams it. A live ask gets `kilo-auto/free` twice first, then the ranked list |
| with `tools` | `{ text, model, toolCalls }`, asked here with `kino.fetch` |
| every model on hold, or all attempts rate limited | `{ retryAfterMs }` |
| nothing left to ask | throws `unavailable` |

The ranking is kept in `kino.storage`, one memory for Kino (`memory:kino`) and one for other plugins
(`memory:plugin`). The model list is kept for 6 hours.

## Limits

- With tools: at most 4 models, 8 s each, never past `req.timeoutMs`.
- A 429 holds a model for 10 minutes (with tools, its `Retry-After`, at most 1 hour); any other failure for 5.
- A request handed out counts as a success until Kino reports it in `req.tried`.
- Free models are slow and come and go.

## Tests

Node, no dependencies, no network:

```sh
node --test
```

## Publishing

Signed with the Kino author key: sign it again after any change to `plugin.js` or to the version. A copy also ships inside the app
(Kino 1.2.0 and later).
