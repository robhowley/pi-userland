// Record board bind attempts. Simulate the fixture LAN address on a separate loopback socket.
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
  if (process.env.TEST_RPC_STARTUP_TIMERS) {
    const setTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (callback, ms, ...args) =>
      setTimeout(callback, ms === 10_000 ? 500 : ms === 30_000 ? 2_000 : ms, ...args);
  }
  // Advance board deadlines without changing worker or HTTP client timers.
  const deadlineClock = process.env.TEST_RPC_DEADLINE_CLOCK
    ? require('node:test').mock.timers
    : null;
  if (deadlineClock) {
    const performance = require('node:perf_hooks').performance;
    const origin = Date.now() - performance.now();
    deadlineClock.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    performance.now = () => Date.now() - origin;
  }
  const heartbeatMs = Number(process.env.TEST_SSE_HEARTBEAT_MS);
  if (heartbeatMs) {
    const setInterval = globalThis.setInterval;
    globalThis.setInterval = (callback, ms, ...args) =>
      setInterval(callback, ms === 15_000 ? heartbeatMs : ms, ...args);
  }
  const bonjour = process.env.TEST_BONJOUR;
  if (bonjour) {
    Object.defineProperty(process, 'platform', {
      value: bonjour === 'unsupported' ? 'linux' : 'darwin',
    });
  }
  if (process.env.TEST_FAIL_SELECTION_RENAME) {
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (to.endsWith('/active.json') && fs.existsSync(process.env.TEST_FAIL_SELECTION_RENAME)) {
        if (fs.readFileSync(process.env.TEST_FAIL_SELECTION_RENAME, 'utf8') === 'crash-after') {
          rename(from, to);
          process.kill(process.pid, 'SIGKILL');
        }
        throw new Error('fixture rename fault');
      }
      return rename(from, to);
    };
  }
  // Arm one filesystem failure after the test board is healthy. The uncertain
  // directory fsync also releases requests whose bodies started before the fault.
  const fault = process.env.TEST_STORE_FAULT;
  const delayed = [];
  let afterSync = false;
  if (fault) {
    let renamed;
    const rename = fs.renameSync,
      sync = fs.fsyncSync,
      append = fs.appendFileSync;
    fs.appendFileSync = (file, text, options) => {
      if (
        typeof file === 'number' &&
        typeof text === 'string' &&
        text.includes('"type":"kick"') &&
        fs.existsSync(fault) &&
        fs.readFileSync(fault, 'utf8') === 'kick:short-append'
      ) {
        append(file, text.slice(0, 32), options);
        throw new Error('fixture partial kick notice append');
      }
      return append(file, text, options);
    };
    fs.renameSync = (from, to) => {
      const mode = fs.existsSync(fault) && fs.readFileSync(fault, 'utf8');
      if (!mode || !to.endsWith('/' + mode.split(':')[0])) return rename(from, to);
      const stage = mode.split(':')[1];
      if (stage === 'before') throw new Error('fixture before rename');
      rename(from, to);
      renamed = stage;
    };
    fs.fsyncSync = (fd) => {
      if (!renamed || !fs.fstatSync(fd).isDirectory()) return sync(fd);
      const stage = renamed;
      renamed = undefined;
      if (stage === 'uncertain') {
        for (const release of delayed.splice(0)) queueMicrotask(release);
        throw new Error('fixture uncertain directory sync');
      }
      sync(fd);
      afterSync = stage === 'after-sync';
    };
  }
  const lookup = dns.lookup;
  dns.lookup = (host, options) => {
    if (host !== 'troutline.local') return lookup(host, options);
    if (bonjour !== 'running' || options.family !== 4) return Promise.resolve([]);
    const address = process.env.TEST_BONJOUR_ADDRESS || '127.0.0.1';
    return Promise.resolve([{ address, family: 4 }]);
  };

  const spawn = childProcess.spawn;
  childProcess.spawn = function (command, args, options) {
    if (afterSync && args.includes('rpc')) process.exit(87);
    if (!/(^|\/)dns-sd$/.test(command)) {
      const child = spawn(command, args, options);
      if (process.env.TEST_SESSION_TRACE && args.includes('rpc')) {
        const write = child.stdin.write.bind(child.stdin);
        child.stdin.write = (chunk, ...rest) => {
          const record = JSON.parse(String(chunk));
          fs.appendFileSync(
            process.env.TEST_PI_WIRE,
            JSON.stringify({ pid: child.pid, record }) + '\n',
          );
          const result = write(chunk, ...rest);
          // Read the actual model context on this pipe. Do not substitute any board replies.
          if (process.env.TEST_SESSION_TRACE === '1' && record.type === 'get_state')
            write(JSON.stringify({ type: 'get_messages', id: `proof-${record.id}` }) + '\n');
          return result;
        };
      }
      return child;
    }
    // Stub every registrar attempt, even when the test expects none.
    const child =
      bonjour === 'running' || bonjour === 'exit'
        ? spawn(
            process.execPath,
            ['-e', `setTimeout(() => process.exit(1), ${bonjour === 'exit' ? 0 : 8000})`],
            options,
          )
        : spawn(`${process.env.TEST_BONJOUR_LOG}.missing`, [], options);
    fs.appendFileSync(
      process.env.TEST_BONJOUR_LOG,
      JSON.stringify({ args, pid: child.pid }) + '\n',
    );
    return child;
  };
  if (process.env.TEST_LOCK_HELPER === 'missing') {
    const spawnSync = childProcess.spawnSync;
    childProcess.spawnSync = function (command, args, options) {
      if (command === '/usr/bin/lockf' || command === '/usr/bin/flock') {
        command = `${process.env.TEST_BOARD_PID}.missing-helper`;
      }
      return spawnSync(command, args, options);
    };
  } else if (process.env.TEST_LOCK_HELPER === 'unsupported') {
    os.type = () => 'UnverifiedOS';
  }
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
      server.prependListener('request', (req, res) => {
        res.setHeader(identityHeader, token);
        if (lanIp && req.headers['x-test-remote'] === '1') {
          const socket = req.socket;
          Object.defineProperty(socket, 'remoteAddress', { value: lanIp, configurable: true });
          res.once('finish', () => delete socket.remoteAddress);
        }
        if (!fault || !req.headers['x-test-delay']) return;
        const on = req.on;
        req.on = function (name, fn) {
          if (name !== 'end') return on.call(this, name, fn);
          return on.call(this, name, () => {
            delayed.push(fn);
            fs.appendFileSync(fault + '.waiting', '1');
          });
        };
      });
      return server;
    };
  }
  const listen = net.Server.prototype.listen;
  net.Server.prototype.listen = function (port, host, ...args) {
    if (
      typeof port === 'string' &&
      port === path.join(fs.realpathSync(process.env.PI_TROUTLINE_DIR), 'portless.sock')
    )
      return listen.call(this, port, host, ...args);
    fs.appendFileSync(process.env.TEST_BOARD_BINDS, `${host}:${port}\n`);
    if (
      host === lanIp &&
      host === process.env.PI_TROUTLINE_LAN_BIND &&
      process.env.TEST_BOARD_LAN_PORT
    ) {
      this.prependListener('request', (req) => {
        Object.defineProperty(req.socket, 'localAddress', { value: lanIp });
      });
      this.once('listening', () => {
        fs.writeFileSync(process.env.TEST_BOARD_LAN_PORT, String(this.address().port));
      });
      return listen.call(this, 0, '127.0.0.1', ...args);
    }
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
} else if (token) {
  const fetchBoard = guardBoardFetch(`http://127.0.0.1:${process.env.PI_TROUTLINE_PORT}`, token);
  // Pi installs Undici's globals during startup. That assignment must not remove the guard.
  Object.defineProperty(globalThis, 'fetch', {
    configurable: false,
    get: () => fetchBoard,
    set: () => {},
  });
}

// For the installed-Pi smoke, record RPC state responses without changing the stream.
if (process.env.TEST_PI_WIRE && process.argv.includes('rpc')) {
  const write = process.stdout.write;
  process.stdout.write = function (chunk, ...args) {
    let record;
    try {
      record = JSON.parse(String(chunk));
    } catch {
      /* not a JSON record */
    }
    if (
      record?.type === 'response' &&
      ['get_state', 'new_session', 'get_messages'].includes(record.command)
    ) {
      fs.appendFileSync(
        process.env.TEST_PI_WIRE,
        `${JSON.stringify({ entry, pid: process.pid, record })}\n`,
      );
    }
    return write.call(this, chunk, ...args);
  };
}
