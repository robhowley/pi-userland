// Guard fixture HTTP access and keep board listeners on loopback.
const childProcess = require('node:child_process');
const dns = require('node:dns/promises');
const fs = require('node:fs');
const http = require('node:http');
const { syncBuiltinESMExports } = require('node:module');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { guardBoardFetch, identityHeader } = require('./board-fetch.cjs');

const lanIp = process.env.TEST_LAN_IP;
os.networkInterfaces = () =>
  lanIp ? { testLan: [{ family: 'IPv4', internal: false, address: lanIp }] } : {};
const script = process.argv[1];
const entry = script && fs.existsSync(script) && fs.realpathSync(script);
const token = process.env.TEST_BOARD_TOKEN;
if (entry && entry === process.env.TEST_BOARD_SCRIPT) {
  fs.writeFileSync(process.env.TEST_BOARD_PID, String(process.pid));

  // Advance board deadlines without changing worker or HTTP client timers.
  const deadlineClock = process.env.TEST_BOARD_CLOCK ? require('node:test').mock.timers : null;
  if (deadlineClock) {
    const performance = require('node:perf_hooks').performance;
    const origin = Date.now() - performance.now();
    deadlineClock.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    performance.now = () => Date.now() - origin;
  }

  // Stub Bonjour discovery without changing the platform Chord uses for its lock.
  if (process.env.TEST_BONJOUR) {
    const lookup = dns.lookup;
    dns.lookup = (host, options) => {
      if (host !== 'troutline.local') return lookup(host, options);
      return Promise.resolve(options.family === 4 ? [{ address: '127.0.0.1', family: 4 }] : []);
    };
  }
  const spawn = childProcess.spawn;
  childProcess.spawn = function (command, args, options) {
    if (!/(^|\/)dns-sd$/.test(command)) return spawn(command, args, options);
    const child = spawn(`${process.env.TEST_BONJOUR_LOG}.missing`, [], options);
    fs.appendFileSync(
      process.env.TEST_BONJOUR_LOG,
      JSON.stringify({ args, pid: child.pid }) + '\n',
    );
    return child;
  };
  syncBuiltinESMExports();

  if (token) {
    const createServer = http.createServer;
    http.createServer = function (...args) {
      if (deadlineClock) {
        const listener = args.pop();
        args.push((req, res) => {
          const tick = /^\/__test\/tick\/(\d+)$/.exec(req.url);
          if (!tick) return listener(req, res);
          deadlineClock.tick(Number(tick[1]));
          res.end('{"ok":true}');
        });
      }
      const server = createServer.apply(this, args);
      server.prependListener('request', (_req, res) => res.setHeader(identityHeader, token));
      return server;
    };
  }

  const listen = net.Server.prototype.listen;
  net.Server.prototype.listen = function (port, host, ...args) {
    // Chord holds its data-directory lock via an OS-local socket, never a TCP listener.
    if (
      typeof port === 'string' &&
      typeof host === 'function' &&
      (/^\0chord-lock-[a-f0-9]{32}$/.test(port) ||
        (/^[a-f0-9]{32}$/.test(path.basename(path.dirname(port))) &&
          path.basename(port) === 's.sock' &&
          path.basename(path.dirname(path.dirname(port))) === 'chord-lock'))
    )
      return listen.call(this, port, host, ...args);

    if (
      typeof port === 'string' &&
      path.dirname(path.dirname(port)) === fs.realpathSync(process.env.PI_TROUTLINE_DIR) &&
      /^\.p[\w-]{6}$/.test(path.basename(path.dirname(port))) &&
      path.basename(port) === 's'
    )
      return listen.call(this, port, host, ...args);

    fs.appendFileSync(process.env.TEST_BOARD_BINDS, `${host}:${port}\n`);
    if (host !== '127.0.0.1') throw new Error(`Unexpected non-loopback test bind: ${host}`);
    const gate = process.env.TEST_BIND_GATE;
    if (!gate) return listen.call(this, port, host, ...args);
    fs.writeFileSync(`${gate}.waiting`, '');
    const interval = setInterval(() => {
      if (!fs.existsSync(gate)) return;
      clearInterval(interval);
      listen.call(this, port, host, ...args);
    }, 10);
    return this;
  };
} else if (token && process.env.TEST_CHORD_CLIENT !== '1') {
  const fetchBoard = guardBoardFetch(`http://127.0.0.1:${process.env.PI_TROUTLINE_PORT}`, token);
  // Pi installs Undici's globals during startup. That assignment must not remove the guard.
  Object.defineProperty(globalThis, 'fetch', {
    configurable: false,
    get: () => fetchBoard,
    set: () => {},
  });
}
