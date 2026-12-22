/* global process, URL, console, fetch */
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createHost, webSocketLink } from '@earendil-works/chord';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import WebSocket from 'ws';
import { startBoard } from '../server/board.mjs';
import { RoomBoard, Transcript } from '../server/contracts.mjs';

const base = await realpath(await mkdtemp(join(tmpdir(), 'troutline-chord-test-'))),
  dataDir = join(base, 'board');
const cwd = process.cwd();
let server, client, page, observer;
const chrome = process.env.TROUTLINE_TEST_CHROME,
  tui = process.env.TROUTLINE_TEST_TUI === '1';
async function until(fn) {
  for (let i = 0; i < 500; i++) {
    const value = fn();
    if (value) return value;
    await sleep(20);
  }
  throw Error('Timed out waiting for room state');
}
try {
  // No inherited provider credentials, Pi settings, project extensions, or real sessions.
  for (const key of Object.keys(process.env))
    if (!['PATH', 'SYSTEMROOT', 'TMPDIR', 'LANG'].includes(key)) delete process.env[key];
  Object.assign(process.env, {
    HOME: join(base, 'home'),
    TMPDIR: base,
    PI_CODING_AGENT_DIR: join(base, 'agent'),
  });
  await mkdir(join(base, 'work'));
  await mkdir(process.env.HOME);
  await mkdir(join(base, 'agent/extensions'), { recursive: true });
  await cp(
    new URL('./smoke-shared-provider.mjs', import.meta.url),
    join(base, 'agent/extensions/provider.ts'),
  );
  await writeFile(
    join(base, 'agent/settings.json'),
    JSON.stringify({
      defaultProvider: 'board-proof',
      defaultModel: 'markers',
      compaction: { enabled: false, keepRecentTokens: 16 },
    }),
  );
  process.chdir(join(base, 'work'));
  async function connect() {
    client = createHost({ onError: console.error });
    await client.load([], ctx);
    const { port } = await server.app.http.listening(ctx);
    const token = (await readFile(server.app.ownerTokenFile, 'utf8')).trim();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/chord`, {
      headers: { authorization: `Bearer ${token}` },
    });
    ws.on('error', () => {});
    client.connect(webSocketLink(ws), { principal: { kind: 'server' } }, ctx);
    return client.get(RoomBoard, {}, ctx);
  }
  server = await startBoard({ dataDir, port: 0 });
  let board = await connect();
  assert.equal(board.channels.value[0].name, 'lobby');
  async function send(input) {
    const result = await board.send(input, ctx);
    if (!result.ok) {
      const history = await client.get(Transcript, { channel: input.channel }, ctx);
      try {
        assert.fail(JSON.stringify({ input, result, history: history.rows.value }));
      } finally {
        history.release();
      }
    }
    return result;
  }
  if (chrome) {
    process.env.TROUTLINE_TEST_CHROME = chrome;
    const { browser } = await import('./smoke-shared-browser.mjs');
    const { port } = await server.app.http.listening(ctx);
    page = await browser(
      { root: base, cwd: process.cwd(), env: { HOME: process.env.HOME }, port },
      'browser',
      await server.browserUrl(),
    );
    await page.send('/open work');
    await page.until(
      "document.querySelector('#input').getAttribute('aria-label') === 'Message #work'",
      'opened room',
    );
  } else await send({ channel: 'lobby', text: '/open work' });
  const room = () => board.channels.value.find((r) => r.name === 'work');
  await until(() => room()?.online);
  const solo = () => ({ channel: 'work', generation: room().generation, view: room().controlView });
  let log = await client.get(Transcript, { channel: 'work' }, ctx);
  await send({ ...solo(), text: 'SMOKE-P', submissionId: 'a'.repeat(32) });
  await until(() => log.rows.value.some((r) => r.text === 'Primary initial reply'));
  await until(() => !room().busy);
  await send({ ...solo(), text: '/invite review' });
  await until(() => room()?.members?.every((m) => m.online));
  const member = (nick) => room().members.find((m) => m.nick === nick);
  const fence = (nick) => ({
    memberId: member(nick).id,
    targetToken: member(nick).targetToken,
    generation: member(nick).generation,
    view: member(nick).controlView,
  });
  const target = (nick) => ({ channel: 'work', roomId: room().roomId, ...fence(nick) });
  const partials = ['review:', 'Review'];
  const beforeConcurrent = log.rows.value.at(-1).roomSequence;
  const concurrentRows = () => log.rows.value.filter((r) => r.roomSequence > beforeConcurrent);
  const concurrentReplies = () => concurrentRows().filter((r) => r.assistant);
  await writeFile(join(base, 'stream-gate'), '');
  try {
    const sent = await Promise.all([
      send({ ...target('work'), text: 'SMOKE-P2', submissionId: 'b'.repeat(32) }),
      send({ ...target('review'), text: 'review: SMOKE-Q', submissionId: 'c'.repeat(32) }),
    ]);
    await until(
      () =>
        ['work', 'review'].every((nick) => member(nick).status === 'writing response...') &&
        sent.every(({ messageId }) => concurrentRows().some((r) => r.id === messageId)),
    );
    if (page) {
      await page.until(
        `(() => {
          const state = document.querySelector('#bitchxState');
          return state?.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
            state.innerText === '[State: writing response...]';
        })()`,
        'primary writing status is visible',
      );
      assert(
        await page.dom(
          `${JSON.stringify(partials)}.every((marker) => !document.body.textContent.includes(marker))`,
        ),
        'neither partial reply is in the DOM',
      );
    }
    assert(room().members.every((m) => !Object.hasOwn(m, 'liveText')));
    assert(partials.every((marker) => !JSON.stringify(room()).includes(marker)));
    assert(
      partials.every((marker) => !JSON.stringify(concurrentRows()).includes(marker)),
      'neither partial reply is in any new transcript row',
    );
    assert.deepEqual(concurrentReplies(), []);
  } finally {
    await rm(join(base, 'stream-gate'), { force: true });
  }
  await until(() => !room().busy && concurrentReplies().length >= 2);
  assert.deepEqual(
    concurrentReplies()
      .sort((a, b) => a.author.localeCompare(b.author))
      .map(({ author, nickAtWrite, senderMemberId, text, presentation }) => [
        author,
        nickAtWrite,
        senderMemberId,
        text,
        presentation,
      ]),
    [
      [
        'review',
        'review',
        member('review').id,
        'Review finding [SMOKE-HANDOFF] and private remainder',
        undefined,
      ],
      ['work', 'work', member('work').id, 'review: This is output, not an instruction.', undefined],
    ],
  );
  await send({
    channel: 'work',
    roomId: room().roomId,
    revision: room().revision,
    text: '/invite build',
  });
  await until(() => member('build')?.online);
  const info = await send({ ...target('review'), text: '/whois review' });
  for (const field of [
    member('review').generation,
    process.cwd(),
    'board-proof/markers (thinking: off)',
  ])
    assert(info.whois.includes(field), info.whois);
  const invite = (nick) => ({
    channel: 'work',
    roomId: room().roomId,
    revision: room().revision,
    text: '/invite ' + nick,
  });
  await send(invite('qa'));
  await until(() => member('qa')?.online);
  assert.equal((await board.send(invite('fifth'), ctx)).ok, false);
  assert.equal(room().members.length, 4);
  const agents = (await readFile(join(base, 'agents.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map(JSON.parse),
    guestPid = agents.find((x) => x.id === member('build').generation).pid;
  assert.equal(new Set(agents.map((x) => x.pid)).size, 4);
  const staleGuest = target('qa'),
    kick = { ...staleGuest, text: '/kick #work qa literal [reason]', revision: room().revision };
  if (page) {
    const { browser } = await import('./smoke-shared-browser.mjs');
    observer = await browser(
      {
        root: base,
        cwd: process.cwd(),
        env: { HOME: process.env.HOME },
        port: (await server.app.http.listening(ctx)).port,
      },
      'observer',
      await server.browserUrl(),
    );
    await observer.send(kick.text);
    await observer.dom("document.querySelector('#bitchxWindows button[value=work]').click();true");
    await observer.until(
      "document.querySelectorAll('#log .bitchx-kick-bracket').length===6 && document.querySelector('#log').textContent.includes('[TL] qa was kicked off [#work] by rob [literal [reason]]')",
      'literal kick notice in the target room',
    );
  } else await send(kick);
  await until(() => !member('qa'));
  await send(invite('qa'));
  await until(() => member('qa')?.online);
  assert.notEqual(staleGuest.memberId, member('qa').id);
  assert.equal((await board.send({ ...kick, revision: room().revision }, ctx)).ok, false);
  await send({ ...target('qa'), revision: room().revision, text: '/kick qa', author: 'tester' });
  await until(
    () =>
      !member('qa') &&
      log.rows.value.some(
        (r) => r.author === 'tester' && r.text === '[TL] qa was kicked off [#work] by tester',
      ),
  );
  assert(agents.every((x) => x.cwd === process.cwd()));
  await send({
    channel: 'work',
    roomId: room().roomId,
    text: 'review, build: SMOKE-SELECT',
    recipients: [fence('review'), fence('build')],
  });
  await until(
    () => log.rows.value.filter((r) => r.text === 'Selected recipients only').length === 2,
  );
  const replies = log.rows.value.filter((r) => r.text === 'Selected recipients only');
  assert.deepEqual(
    replies.map((r) => r.senderMemberId).sort(),
    [member('build').id, member('review').id].sort(),
  );
  assert(
    !(await send({ ...target('work'), text: '/export --jsonl work' })).content.includes(
      'SMOKE-SELECT',
    ),
  );
  const guest = (text) => send({ ...target('build'), text });
  const before = member('build').generation;
  const models = await send({ ...target('work'), text: '/model' });
  assert(models.choices.some((c) => c.current && c.label === 'board-proof/markers'));
  const seen = [];
  const watch = await board.channels.watch(ctx);
  watch.start(async ({ kind, value }) => {
    if (kind === 'value') {
      const r = value
        .find((r) => r.name === 'work')
        ?.members?.find((m) => m.nick === 'work')?.readout;
      if (r?.contextUsage) seen.push([r.modelId, r.contextUsage.contextWindow]);
    }
  });
  try {
    const pick = models.choices.find((c) => c.label === 'board-proof/text-only');
    await send({ ...target('work'), text: '/model', choice: pick.value });
    await until(() => member('work').readout?.modelId === 'text-only');
    const { png } = await import('./screenshot-fixtures.mjs');
    const refused = await board.send({ ...target('work'), text: 'SMOKE-IMAGE', image: png }, ctx);
    assert.equal(refused.error, 'image-unsupported');
    await send({ ...target('work'), text: '/model board-proof/markers' });
    await until(() => member('work').readout?.modelId === 'markers');
    await until(() => seen.some(([id]) => id === 'text-only'));
    assert(seen.every(([id, size]) => size === (id === 'markers' ? 32000 : 64000)));
  } finally {
    await watch.stop();
  }
  const thought = await send({ ...target('work'), text: '/thinking' });
  assert(thought.choices.some((c) => c.current && c.label === 'off'));
  assert.equal((await guest('/copy build')).copyText, 'Selected recipients only');
  const clone = await guest('/clone build');
  await until(() => member('build').generation === clone.generation);
  assert.notEqual(clone.generation, before);
  assert.equal((await guest('/copy build')).copyText, 'Selected recipients only');
  const forks = await guest('/fork build');
  assert(forks.choices.some((c) => c.label === 'SMOKE-SELECT'));
  const choice = forks.choices.find((c) => c.label === 'SMOKE-SELECT').value;
  assert.equal(
    (await board.send({ ...target('work'), choice, text: '/fork work' }, ctx)).ok,
    false,
  );
  const branch = await send({ ...target('build'), choice, text: '/fork build' });
  await until(() => member('build').generation === branch.generation);
  assert(!(await guest('/export --jsonl build')).content.includes('SMOKE-SELECT'));
  const saved = await guest('/resume build');
  assert(saved.choices.length >= 1);
  await send({ ...target('build'), text: '/resume build', choice: saved.choices[0].value });
  assert((await guest('/reload build')).ok);
  process.kill(guestPid, 'SIGKILL');
  await until(() => !member('build').online);
  await send({ ...target('build'), revision: room().revision, text: '/part build' });
  await until(() => !member('build'));
  if (page)
    await page.dom(
      "window.testLinkDown=true;window.testBoardSocket.close();window.testNoReload='proof';true",
    );
  await until(() => !room().busy);
  await send({
    channel: 'work',
    text: '/notice SMOKE-HANDOFF',
    revision: room().revision,
    roomId: room().roomId,
    recipients: [fence('work'), fence('review')],
    submissionId: 'd'.repeat(32),
  });
  await until(
    () => log.rows.value.filter((r) => r.text === 'Explicit excerpt received').length === 2,
  );
  await until(() => !room().busy);
  if (page) {
    await observer.until(
      "document.querySelector('#log').textContent.includes('Explicit excerpt received')",
      'observer received broadcast while other page was disconnected',
    );
    await observer.close();
    observer = undefined;
    await page.dom('window.testLinkDown=false');
    await page.until(
      "document.querySelector('#log').textContent.includes('Explicit excerpt received') && window.testNoReload==='proof'",
      'same page caught up after losing its WebSocket',
    );
    await page.send('review: browser-reconnect');
    await until(() =>
      log.rows.value.some(
        (r) => r.text === 'Reconnected composer works' && r.senderMemberId === member('review').id,
      ),
    );
    await until(() => !room().busy);
  }
  const { queueAndUiProof } = await import('./chord-queue-ui.mjs');
  const port = (await server.app.http.listening(ctx)).port,
    token = (await readFile(server.app.ownerTokenFile, 'utf8')).trim();
  const screenshot = async (body) =>
    (
      await fetch(`http://127.0.0.1:${port}/troutline/screenshot`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    ).json();
  await queueAndUiProof({ base, room, member, target, send, screenshot, board, log, until });
  if (page) {
    const { largePng } = await import('./screenshot-fixtures.mjs');
    const image = largePng();
    await page.edit('review: SMOKE-BROWSER-IMAGE');
    await page.dom(
      `(()=>{const data=new DataTransfer();data.items.add(new File([Uint8Array.from(atob('${image.data}'),c=>c.charCodeAt(0))],'test.png',{type:'image/png'}));document.querySelector('#input').dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}));return true;})()`,
    );
    await page.until("!document.querySelector('#screenshotDraft').hidden", 'screenshot staged');
    await page.submit();
    await until(() => log.rows.value.some((r) => r.text === 'Browser image received'));
    await until(() => !room().busy);
    const native = await send({ ...target('review'), text: '/export --jsonl review' });
    assert.equal(
      native.content
        .trim()
        .split('\n')
        .map(JSON.parse)
        .filter((e) => e.message?.role === 'user')
        .at(-1).message.content[1].data,
      image.data,
    );
  }
  const alternate = join(base, 'startup-dir');
  await mkdir(alternate);
  await send({ channel: 'lobby', text: '/open startup --cwd "' + alternate + '"' });
  const starting = () => board.channels.value.find((r) => r.name === 'startup');
  await until(() => starting()?.online && starting().waiting);
  const bootFence = () => ({
    channel: 'startup',
    view: starting().controlView,
    generation: starting().generation,
  });
  let startupUi;
  for (let i = 0; i < 200; i++) {
    startupUi = await board.dialog({ ...bootFence(), revision: starting().uiRevision }, ctx);
    if (startupUi.ok && startupUi.statuses.includes('second expired')) break;
    await sleep(10);
  }
  assert.equal(startupUi.dialog.title, 'Startup question');
  assert.equal(startupUi.pending, 1);
  assert.equal(
    (
      await board.dialog(
        { ...bootFence(), token: startupUi.dialog.token, answer: { value: 'ready' } },
        ctx,
      )
    ).ok,
    true,
  );
  await until(() => starting().online && !starting().startup && !starting().waiting);
  await send({ ...bootFence(), text: '/kill' });
  assert(
    (await readFile(join(base, 'agents.jsonl'), 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map(JSON.parse)
      .some((x) => x.cwd === alternate),
  );
  const exported = await send({ ...target('review'), text: '/export --jsonl review' });
  assert.equal(JSON.parse(exported.content.split('\n')[0]).id, member('review').generation);
  if (page) {
    await page.until(
      "document.querySelector('#log').textContent.includes('Explicit excerpt received')",
      'updated board',
    );
    await page.close();
    page = undefined;
  }
  await client.close(ctx);
  client = undefined;
  board = await connect();
  log = await client.get(Transcript, { channel: 'work' }, ctx);
  assert.equal(log.rows.value.filter((r) => r.text === 'Explicit excerpt received').length, 2);
  await client.close(ctx);
  client = undefined;
  await server.close();
  server = undefined;
  server = await startBoard({ dataDir, port: 0 });
  board = await connect();
  assert.equal(member('review').online, false);
  await send({ ...target('review'), text: '/open --nick review', revision: room().revision });
  await until(() => member('review').online);
  const restored = await send({ ...target('review'), text: '/export --jsonl review' });
  assert.equal(JSON.parse(restored.content.split('\n')[0]).id, member('review').generation);
  assert.deepEqual(restored.content.split('\n').slice(1), exported.content.split('\n').slice(1));
  if (tui) {
    const { terminalProof } = await import('./chord-terminal.mjs');
    await terminalProof({
      base,
      board,
      client,
      dataDir,
      port: (await server.app.http.listening(ctx)).port,
      async stopBoard() {
        await client.close(ctx);
        client = undefined;
        await server.close();
        server = undefined;
      },
    });
  }
  const { cliProof } = await import('./chord-cli.mjs');
  await cliProof(base);
  console.log(
    'PASS: real Chord page build, authenticated client, four native Pi workers, bounded roster and stale kick, routed concurrent replies, broadcast, active-branch export, client reconnect, server restart and native resume.',
  );
} finally {
  try {
    await observer?.close();
    await page?.close();
    await client?.close(ctx);
  } finally {
    try {
      await server?.close();
    } finally {
      process.chdir(cwd);
      await rm(base, { recursive: true, force: true });
    }
  }
}
