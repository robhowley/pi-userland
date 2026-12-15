const http = require('node:http');
const { Readable } = require('node:stream');
const { finished } = require('node:stream/promises');

const identityHeader = 'x-troutline-test-board';

/**
 * @param {string} origin
 * @param {string} token
 * @returns {(input: string | URL, init?: { method?: string, headers?: import('node:http').OutgoingHttpHeaders, body?: string, signal?: AbortSignal }) => Promise<Response>}
 */
function guardBoardFetch(origin, token) {
  return async (input, init = {}) => {
    const url = new URL(input);
    if (url.origin !== origin) throw new Error(`Not the test board origin: ${url.origin}`);

    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    function request(target, { method, headers, body } = {}) {
      return new Promise((resolve, reject) => {
        const req = http.request(target, { agent, method, headers, signal: init.signal }, resolve);
        req.on('error', reject);
        req.end(body);
      });
    }

    try {
      const healthOnly = url.pathname === '/api/health' && (!init.method || init.method === 'GET');
      const health = await request(new URL('/api/health', origin), healthOnly ? init : undefined);
      if (health.headers[identityHeader] !== token) {
        throw new Error('Refusing HTTP access to a foreign responder on the test board port');
      }

      let response = health;
      if (!healthOnly) {
        // Never let the protected request reconnect to a different listener after the check.
        agent.createConnection = (_options, callback) => {
          callback(new Error('The verified test board connection closed before the request'));
        };
        const drained = finished(health, { cleanup: true });
        health.resume();
        await drained;
        response = await request(url, init);
      }

      response.once('close', () => agent.destroy());
      return new Response(Readable.toWeb(response), {
        status: response.statusCode,
        headers: response.headers,
      });
    } catch (err) {
      agent.destroy();
      throw err;
    }
  };
}

module.exports = { guardBoardFetch, identityHeader };
