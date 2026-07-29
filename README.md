# @relintio/firebase

Runtime application security for Firebase Cloud Functions, from
[Relintio](https://relintio.com).

```bash
npm install @relintio/firebase
```

```js
const { onRequest } = require('firebase-functions/v2/https');
const { withRelintio } = require('@relintio/firebase');

exports.api = onRequest(
  { secrets: ['RELINTIO_LICENSE_KEY'] },
  withRelintio(async (req, res) => {
    res.send('protected');
  }),
);
```

```bash
firebase functions:secrets:set RELINTIO_LICENSE_KEY
```

Get the key from **Dashboard → Deployment → Firebase**.

## Which engine this is

Not the edge one, despite sitting beside Vercel and Supabase in the docs.
Firebase Cloud Functions run full Node.js, and `onRequest` hands the handler an
Express request and response rather than a Web-standard `Request`. So this
wraps [`@relintio/agent`](https://www.npmjs.com/package/@relintio/agent), the
same server engine the Node and Express SDKs run.

That is worth more than the tidiness of grouping it with the edge
integrations. The Node engine keeps an on-disk ruleset cache, a reverse-DNS
cache and TLS-fingerprint checks that a stateless edge isolate cannot hold —
and a warm Cloud Function instance keeps all of them between invocations.

## Sharing one agent across several functions

A Firebase deployment usually exports more than one function. Build the agent
once and hand it to each, so there is one ruleset fetch and one set of
rate-limit buckets rather than one per export:

```js
const { createAgent, withRelintio } = require('@relintio/firebase');

const agent = createAgent();

exports.api = onRequest(withRelintio(apiHandler, { agent }));
exports.webhooks = onRequest(withRelintio(webhookHandler, { agent }));
```

## Failing open

Every path, including an unexpected one. A fault inside the agent releases the
request and runs your handler rather than answering 500 — a bug of ours should
not be an outage of your API. Pass `onError` to see what was swallowed:

```js
withRelintio(handler, { onError: (error) => console.error(error) });
```

`onError` is observation, not control. Whatever it does, including throwing,
the request is still released.

## Options

Everything `@relintio/agent` accepts, plus:

| Option | Default | Meaning |
| --- | --- | --- |
| `licenseKey` | `RELINTIO_LICENSE_KEY` | `UP_LIVE_…`. |
| `apiUrl` | `RELINTIO_API_URL`, else `https://api.relintio.com/v1` | Override for staging. |
| `agent` | built on first use | Share one agent across exports. |
| `onError` | none | Called with an unexpected fault. Cannot change the outcome. |

## Licence

See [LICENSE](LICENSE). Same terms as `@relintio/agent`.
