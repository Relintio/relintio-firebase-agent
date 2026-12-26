import { UltimateProtectorNodeAgent } from '@relintio/agent';

export const INTEGRATION_VERSION = '1.1.3';

const HANDLED = Symbol.for('relintio.firebase.handled');

/**
 * Relintio for Firebase Cloud Functions.
 *
 * A note on which engine this is, because it is not the one the name suggests.
 * Firebase Cloud Functions run full Node.js, and `onRequest` hands the handler
 * an Express request and response — not the Web-standard `Request`/`Response`
 * an edge runtime uses. So this integration wraps `@relintio/agent`, the same
 * server engine the Node and Express SDKs run, rather than the edge one. That
 * is worth more than the tidiness of grouping it with Vercel and Supabase: the
 * Node engine has the on-disk ruleset cache, the reverse-DNS cache and the
 * TLS-fingerprint checks that a stateless edge isolate cannot keep, and a
 * Cloud Function can keep all of them between invocations.
 *
 * ```js
 * const { onRequest } = require('firebase-functions/v2/https');
 * const { withRelintio } = require('@relintio/firebase');
 *
 * exports.api = onRequest(withRelintio(async (req, res) => {
 *   res.send('protected');
 * }));
 * ```
 *
 * Set the licence key as a secret rather than in the source:
 *
 * ```bash
 * firebase functions:secrets:set RELINTIO_LICENSE_KEY
 * ```
 */
export function createAgent(options = {}) {
  const licenseKey = options.licenseKey || process.env.RELINTIO_LICENSE_KEY || '';

  if (!licenseKey) {
    throw new Error(
      '[Relintio] No licence key. Set the RELINTIO_LICENSE_KEY secret with `firebase functions:secrets:set RELINTIO_LICENSE_KEY`, or pass `licenseKey`.',
    );
  }

  return new UltimateProtectorNodeAgent({
    ...options,
    licenseKey,
    apiUrl: options.apiUrl || process.env.RELINTIO_API_URL || 'https://api.relintio.com/v1',
    agentKind: 'firebase',
  });
}

/**
 * Wrap a Cloud Function handler.
 *
 * The agent is built once per instance, not once per invocation. Firebase
 * keeps a warm instance between requests, and a new agent each time would
 * refetch the ruleset on every invocation and hand every visitor an empty
 * rate-limit bucket, which is to say no rate limit at all.
 *
 * Fails open on every path, including an unexpected one: a fault inside the
 * agent releases the request rather than answering 500, because a bug of ours
 * should not be an outage of the customer's. Pass `onError` to see what was
 * swallowed.
 *
 * Pass `agent` to share one across several exported functions — a Firebase
 * deployment usually exports more than one, and one agent means one ruleset
 * fetch and one set of rate-limit buckets rather than one per export.
 *
 * @param {(req: object, res: object) => unknown} handler
 * @param {object} [options]
 */
export function withRelintio(handler, options = {}) {
  const onError = typeof options.onError === 'function' ? options.onError : null;
  let agent = options.agent || null;

  const wrapped = async function relintioCloudFunction(req, res) {
    if (!agent) {
      agent = createAgent(options);
      wrapped.agent = agent;
    }

    // A function that is both wrapped and mounted behind another wrapped
    // function would assess, log and meter the same request twice, and the
    // customer would see one request billed as two.
    if (req[HANDLED]) {
      return handler(req, res);
    }

    req[HANDLED] = true;

    // Resolve when the agent's own promise settles, not when it calls `next`.
    // A blocked request never calls `next` — the agent writes its block page
    // and returns — so waiting on `next` alone deadlocks the invocation until
    // Firebase's function timeout kills it. `next` sets the flag; the promise
    // settling is what releases the await.
    const released = await new Promise((resolve) => {
      let proceed = false;
      let settled = false;

      const done = () => {
        if (!settled) {
          settled = true;
          resolve(proceed);
        }
      };

      try {
        agent.handleExpress(req, res, () => { proceed = true; }).then(done, (error) => {
          report(error, req, res, onError);
          proceed = true;
          done();
        });
      } catch (error) {
        report(error, req, res, onError);
        proceed = true;
        done();
      }
    });

    // The agent answered — a block page, a challenge redirect. Running the
    // handler now would write over a finished response.
    if (!released || res.headersSent || res.writableEnded) {
      return undefined;
    }

    return handler(req, res);
  };

  wrapped.agent = agent;

  return wrapped;
}

export { UltimateProtectorNodeAgent };
export default withRelintio;

function report(error, req, res, onError) {
  if (!onError) {
    return;
  }

  try {
    onError(error, req, res);
  } catch {
    // A throwing reporter must not become the failure it was reporting.
  }
}
