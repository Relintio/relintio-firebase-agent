/**
 * What the Firebase wrapper adds over the Node engine.
 *
 * Cloud Functions run full Node and `onRequest` hands the handler an Express
 * request and response, so this integration wraps `@relintio/agent` rather
 * than the edge engine. What is tested here is the wrapping: the handler must
 * not run on a refused request, an unexpected fault must release rather than
 * answer 500, and one warm instance must not rebuild the agent per invocation.
 *
 * The agent's decision is scripted rather than driven through a control plane
 * — the engine has its own suite, and what could break here is the wiring.
 *
 * Run: node --test test/function.test.mjs
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

const { withRelintio, createAgent } = await import('../src/index.js');

const OPTIONS = {
  licenseKey: 'UP_LIVE_' + 'a'.repeat(32),
  apiUrl: 'https://api.relintio.test/v1',
};

function req() {
  return {
    method: 'GET',
    url: '/orders',
    originalUrl: '/orders',
    headers: { host: 'api.example.com' },
    socket: { remoteAddress: '203.0.113.10' },
  };
}

function res() {
  return { headersSent: false, writableEnded: false };
}

/** An agent whose assessment is whatever the test says it is. */
function scriptedAgent(assess) {
  const agent = createAgent(OPTIONS);
  agent.handleExpress = assess;

  return agent;
}

const allows = async (_req, _res, next) => next();

describe('the wrapped function', () => {
  it('runs the handler when the agent allows the request', async () => {
    let ran = false;
    const fn = withRelintio(async () => { ran = true; }, { ...OPTIONS, agent: scriptedAgent(allows) });

    await fn(req(), res());

    assert.equal(ran, true);
  });

  it('does not run the handler once the agent has answered', async () => {
    // The agent wrote a block page. Running the handler now writes over a
    // finished response, which Node reports as ERR_HTTP_HEADERS_SENT — our
    // name on a crash in the customer's log.
    let ran = false;
    const agent = scriptedAgent(async (_request, response) => {
      response.headersSent = true;
    });

    const fn = withRelintio(async () => { ran = true; }, { ...OPTIONS, agent });

    await fn(req(), res());

    assert.equal(ran, false);
  });

  it('runs the handler when the agent throws, rather than answering 500', async () => {
    // Every deliberate failure path in the agent fails open. A fault must too:
    // a bug of ours should not be an outage of the customer's API.
    let ran = false;
    const reported = [];
    const agent = scriptedAgent(async () => {
      throw new Error('the agent broke');
    });

    const fn = withRelintio(async () => { ran = true; }, {
      ...OPTIONS,
      agent,
      onError: (error) => reported.push(error.message),
    });

    await fn(req(), res());

    assert.equal(ran, true);
    assert.deepEqual(reported, ['the agent broke']);
  });

  it('runs the handler when the agent throws synchronously', async () => {
    let ran = false;
    const agent = scriptedAgent(() => {
      throw new Error('bad URL');
    });

    await withRelintio(async () => { ran = true; }, { ...OPTIONS, agent })(req(), res());

    assert.equal(ran, true);
  });

  it('survives a reporter that throws', async () => {
    let ran = false;
    const agent = scriptedAgent(async () => {
      throw new Error('the agent broke');
    });

    const fn = withRelintio(async () => { ran = true; }, {
      ...OPTIONS,
      agent,
      onError: () => {
        throw new Error('the reporter is broken too');
      },
    });

    await fn(req(), res());

    assert.equal(ran, true);
  });

  it('assesses a request once however many wrappers it passes through', async () => {
    // A Firebase deployment that exports a wrapped function and mounts another
    // wrapped one behind it would assess, log and meter the same request
    // twice, and the customer would see one request billed as two.
    let assessments = 0;
    const agent = scriptedAgent(async (_request, _response, next) => {
      assessments += 1;
      next();
    });

    const inner = withRelintio(async () => {}, { ...OPTIONS, agent });
    const outer = withRelintio((request, response) => inner(request, response), { ...OPTIONS, agent });

    await outer(req(), res());

    assert.equal(assessments, 1);
  });

  it('does not hang when the agent answers without calling next', async () => {
    // A blocked request never calls `next` — the agent writes its block page
    // and returns. A wrapper that waits on `next` alone deadlocks the
    // invocation until Firebase's function timeout kills it, which reads to
    // the customer as Relintio hanging their API rather than protecting it.
    const agent = scriptedAgent(async (_request, response) => {
      response.headersSent = true;
    });

    const fn = withRelintio(async () => {}, { ...OPTIONS, agent });

    const finished = await Promise.race([
      fn(req(), res()).then(() => 'returned'),
      new Promise((resolve) => setTimeout(() => resolve('hung'), 300)),
    ]);

    assert.equal(finished, 'returned');
  });

  it('keeps one agent across invocations of a warm instance', async () => {
    // Firebase keeps an instance between requests. A new agent each time
    // refetches the ruleset on every invocation and hands every visitor an
    // empty rate-limit bucket, which is to say no rate limit at all.
    //
    // Built lazily, so the first invocation is what creates it. The engine's
    // `handleExpress` is stubbed on the prototype rather than on an instance,
    // because there is no instance to reach until that first call.
    const { UltimateProtectorNodeAgent } = await import('../src/index.js');
    const real = UltimateProtectorNodeAgent.prototype.handleExpress;
    UltimateProtectorNodeAgent.prototype.handleExpress = allows;

    try {
      const fn = withRelintio(async () => {}, OPTIONS);

      assert.equal(fn.agent, null, 'nothing is built until a request arrives');

      await fn(req(), res());
      const first = fn.agent;

      await fn(req(), res());

      assert.ok(first, 'an agent must be built on the first invocation');
      assert.equal(fn.agent, first, 'and reused on the next');
    } finally {
      UltimateProtectorNodeAgent.prototype.handleExpress = real;
    }
  });
});

describe('configuration', () => {
  it('refuses to start with no licence key', () => {
    const saved = process.env.RELINTIO_LICENSE_KEY;
    delete process.env.RELINTIO_LICENSE_KEY;

    try {
      assert.throws(() => createAgent(), /RELINTIO_LICENSE_KEY/);
    } finally {
      if (saved !== undefined) {
        process.env.RELINTIO_LICENSE_KEY = saved;
      }
    }
  });

  it('reports itself as firebase so the console can tell the installs apart', () => {
    assert.equal(createAgent(OPTIONS).agentKind, 'firebase');
  });
});
