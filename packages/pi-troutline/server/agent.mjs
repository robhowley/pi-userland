/* global process, console, queueMicrotask, setImmediate */
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { defineFacet, forbidden } from '@earendil-works/chord';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { WorkerInfo, startWorker } from '@earendil-works/chord/app';
import {
  createAgentSessionRuntime,
  createAgentSessionServices,
  createAgentSessionFromServices,
  createCodemodeExtension,
  createMcpExtension,
  createToolSearchExtension,
  getAgentDir,
  hasTrustRequiringProjectResources,
  initTheme,
  ProjectTrustStore,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import { Owned, Reports } from './contracts.mjs';
import { api, kinds } from './kit.mjs';
import { createWorkerUi } from './worker-ui.mjs';
import { RESERVED_WORKER_NAMES } from './commands.mjs';
import { sessionReadout } from './control-protocol.mjs';

const refused = (error) => ({ ok: false, error });
async function openAgent(start, reports) {
  const { cwd, directory, file, sessionId } = start;
  process.chdir(cwd);
  const agentDir = getAgentDir();
  const trust = new ProjectTrustStore(agentDir);
  if (file && start.materialized && !existsSync(file))
    throw Error('The saved Pi session file is missing.');
  const belongs = (path) => {
    try {
      return (
        dirname(path) === directory &&
        path.endsWith('.jsonl') &&
        lstatSync(path).isFile() &&
        realpathSync(path) === path
      );
    } catch {
      return false;
    }
  };
  if (file && (dirname(file) !== directory || (existsSync(file) && !belongs(file))))
    throw Error('The selected Pi conversation is not in this worker directory.');
  const manager =
    file && existsSync(file)
      ? SessionManager.open(file, directory)
      : SessionManager.create(cwd, directory, sessionId ? { id: sessionId } : undefined);
  if (
    manager.getCwd() !== cwd ||
    (file && existsSync(file) && manager.getSessionId() !== sessionId)
  )
    throw new Error('The selected Pi conversation changed.');
  const runtime = await createAgentSessionRuntime(
    async ({ cwd, sessionManager, sessionStartEvent }) => {
      const projectTrusted = trust.get(cwd) ?? !hasTrustRequiringProjectResources(cwd);
      const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted });
      // Pi extension factories can read the theme during resource loading.
      initTheme(settingsManager.getTheme(), false);
      const services = await createAgentSessionServices({
        cwd,
        agentDir,
        settingsManager,
        resourceLoaderOptions: {
          extensionFactories: [
            ['codemode', createCodemodeExtension()],
            ['tool-search', createToolSearchExtension()],
            ['mcp', createMcpExtension()],
          ].map(([name, factory]) => ({ name, factory, builtin: true, replaceable: true })),
        },
      });
      return {
        ...(await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent })),
        services,
        diagnostics: services.diagnostics,
      };
    },
    { cwd, agentDir, sessionManager: manager },
  );
  let session,
    unsubscribe,
    closed = false,
    binding = true,
    status = 'idle',
    liveText = '',
    slashNames = [],
    write = Promise.resolve(),
    scheduled = false,
    controlling = false,
    admissions = 0;
  const questions = new Map();
  const choices = new Map();
  let modelRevision = 0;
  const send = (method, value) => {
    const next = write.then(() => {
      if (!closed) return reports[method]({ ...value, incarnation: start.incarnation }, ctx);
    });
    write = next.catch((error) => {
      if (!closed) console.error('Troutline agent report:', error.message);
    });
    return next;
  };
  function publish() {
    if (scheduled || closed || !session) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (closed) return;
      void send('activity', {
        sessionId: session.sessionId,
        file: session.sessionFile,
        materialized: existsSync(session.sessionFile),
        status,
        busy: status !== 'idle',
        liveText,
        pending: session.pendingMessageCount,
        images: !!session.model?.input.includes('image'),
        waiting: ui.waiting,
        uiRevision: ui.revision,
        readout: sessionReadout(
          session.model?.provider,
          session.model?.id,
          session.thinkingLevel,
          session.getContextUsage(),
        ),
        slashNames,
      }).catch(() => {});
    });
  }
  const ui = createWorkerUi(publish, ({ id, cancelled, value, confirmed }) => {
    const resolve = questions.get(id);
    if (!resolve) return false;
    questions.delete(id);
    resolve(cancelled ? undefined : (confirmed ?? value));
    return true;
  });
  function ask(method, fields, options) {
    if (closed || options?.signal?.aborted) return Promise.resolve(undefined);
    const id = randomUUID();
    return new Promise((resolve) => {
      const cancel = () => ui.dismiss(id);
      questions.set(id, (result) => {
        options?.signal?.removeEventListener('abort', cancel);
        resolve(result);
      });
      options?.signal?.addEventListener('abort', cancel, { once: true });
      ui.receive({ id, method, ...fields, timeout: options?.timeout });
    });
  }
  const uiContext = {
    select: (title, options, opts) => ask('select', { title, options }, opts),
    confirm: async (title, message, opts) =>
      (await ask('confirm', { title, message }, opts)) === true,
    input: (title, placeholder, opts) => ask('input', { title, placeholder }, opts),
    editor: (title, prefill) => ask('editor', { title, prefill }),
    notify: (message, notifyType) => ui.receive({ method: 'notify', message, notifyType }),
    setStatus: (statusKey, statusText) =>
      ui.receive({ method: 'setStatus', statusKey, statusText }),
    setWidget: (widgetKey, widgetLines) =>
      ui.receive({ method: 'setWidget', widgetKey, widgetLines }),
  };
  function line(text, assistant = false, interrupted = false) {
    if (text)
      void send('line', { sessionId: session.sessionId, text, assistant, interrupted }).catch(
        () => {},
      );
  }
  function observe(ev) {
    switch (ev.type) {
      case 'agent_start':
        status = 'thinking...';
        liveText = '';
        break;
      case 'message_update':
        if (ev.assistantMessageEvent.type !== 'text_delta') return;
        liveText = (liveText + ev.assistantMessageEvent.delta).slice(-65536);
        status = 'writing response...';
        break;
      case 'message_end':
        if (ev.message.role !== 'assistant') return;
        line(
          ev.message.content
            .filter((b) => b.type === 'text')
            .map((b) => b.text)
            .join('\n') || liveText,
          true,
          ['aborted', 'error'].includes(ev.message.stopReason),
        );
        liveText = '';
        break;
      case 'agent_settled':
        status = 'idle';
        liveText = '';
        break;
      case 'tool_execution_start':
        status = 'tool ' + ev.toolName;
        break;
      case 'compaction_start':
        status = 'compacting';
        line('started compacting the conversation.');
        break;
      case 'compaction_end':
        status = session.isStreaming ? 'thinking...' : 'idle';
        if (!ev.aborted && ev.result) line('finished compacting the conversation.');
        break;
      case 'thinking_level_changed':
      case 'turn_end':
      case 'queue_update':
        break;
      default:
        return;
    }
    publish();
  }
  const commands = () =>
    [
      ...new Set([
        ...session.extensionRunner
          .getRegisteredCommands()
          .filter((c) => c.sourceInfo?.source !== 'builtin')
          .map((c) => c.invocationName),
        ...session.promptTemplates.map((c) => c.name),
        ...session.resourceLoader.getSkills().skills.map((c) => 'skill:' + c.name),
      ]),
    ]
      .filter(
        (n) =>
          !RESERVED_WORKER_NAMES.has(n.toLowerCase().replace(/:\d+$/, '')) &&
          /^(?:skill:)?[\w-]+(?::\d+)?$/.test(n),
      )
      .slice(0, 128);
  runtime.setBeforeSessionInvalidate(() => {
    unsubscribe?.();
    ui.cancel();
    ui.clear();
    choices.clear();
  });
  async function bind() {
    binding = true;
    session = runtime.session;
    status = 'idle';
    liveText = '';
    unsubscribe = session.subscribe(observe);
    await session.bindExtensions({
      mode: 'rpc',
      uiContext: { ...session.extensionRunner.getUIContext(), ...uiContext },
      commandContextActions: {
        waitForIdle: () => session.waitForIdle(),
        newSession: (o) => runtime.newSession(o),
        fork: (id, o) => runtime.fork(id, o),
        switchSession: (p, o) => runtime.switchSession(p, o),
        navigateTree: (id, o) => session.navigateTree(id, o),
        reload: () => session.reload(),
      },
      shutdownHandler: () => setImmediate(() => process.disconnect?.()),
      onError: (e) => line(e.error),
    });
    binding = false;
    slashNames = commands();
    publish();
    await Promise.resolve();
    await write;
  }
  runtime.setRebindSession(bind);
  const initialized = bind();
  void initialized.catch((error) => console.error('Pi extension initialization:', error));
  async function control({ sessionId, action, argument, choice }) {
    if (session.sessionId !== sessionId) return refused('stale');
    if (action === 'stop') {
      // Abort the run and its dialogs; only /clearqueue explicitly clears Pi's native queues.
      const abort = session.abort();
      ui.cancel();
      await abort;
      return { ok: true, retained: session.pendingMessageCount };
    }
    if (action === 'status') {
      const stats = session.getSessionStats();
      return {
        ok: true,
        busy: !session.isIdle,
        compacting: session.isCompacting,
        level: session.thinkingLevel,
        levels: session.getAvailableThinkingLevels(),
        pending: session.pendingMessageCount,
        messages: stats.totalMessages,
        toolCalls: stats.toolCalls,
        tokens: stats.tokens.total,
      };
    }
    if (action === 'clearqueue') {
      const cleared = session.clearQueue();
      return { ok: true, steering: cleared.steering.length, followUp: cleared.followUp.length };
    }
    if (binding || controlling || !session.isIdle || session.pendingMessageCount || ui.waiting)
      return refused('busy');
    controlling = true;
    try {
      if (choice) {
        const selected = choices.get(choice);
        if (
          selected?.action !== action ||
          selected.sessionId !== sessionId ||
          (action === 'thinking' && selected.modelRevision !== modelRevision)
        )
          return refused('stale');
        if (
          action === 'resume' &&
          (!belongs(selected.value) ||
            !(await SessionManager.list(cwd, directory)).some(
              (s) => s.path === selected.value && s.cwd === cwd && s.id === selected.savedId,
            ))
        )
          return refused('stale');
        if (
          action === 'fork' &&
          !session.getUserMessagesForForking().some((m) => m.entryId === selected.value)
        )
          return refused('stale');
        argument = selected.value;
        choices.clear();
      }
      if (['resume', 'fork', 'model', 'thinking'].includes(action) && !choice && !argument) {
        const options =
          action === 'resume'
            ? (await SessionManager.list(cwd, directory))
                .filter((s) => s.cwd === cwd && belongs(s.path))
                .map((s) => [s.path, s.name || s.firstMessage || s.id, s.id])
            : action === 'fork'
              ? session.getUserMessagesForForking().map((m) => [m.entryId, m.text])
              : action === 'model'
                ? (await session.modelRuntime.getAvailable()).map((m) => [
                    m.provider + '/' + m.id,
                    m.provider + '/' + m.id,
                  ])
                : session.getAvailableThinkingLevels().map((l) => [l, l]);
        choices.clear();
        return {
          ok: true,
          choices: options.slice(0, 256).map(([value, label, savedId]) => {
            const key = randomUUID();
            choices.set(key, { action, value, sessionId, savedId, modelRevision });
            return {
              value: key,
              label,
              ...(['model', 'thinking'].includes(action)
                ? {
                    current:
                      value ===
                      (action === 'model'
                        ? session.model?.provider + '/' + session.model?.id
                        : session.thinkingLevel),
                  }
                : {}),
            };
          }),
        };
      }
      switch (action) {
        case 'new':
        case 'resume':
        case 'fork':
        case 'clone': {
          if ((action === 'resume' || action === 'fork') && !choice) return refused('stale');
          const outcome =
            action === 'new'
              ? await runtime.newSession()
              : action === 'resume'
                ? await runtime.switchSession(argument)
                : action === 'fork'
                  ? await runtime.fork(argument)
                  : await runtime.fork(session.sessionManager.getLeafId(), { position: 'at' });
          return outcome.cancelled
            ? refused('cancelled')
            : { ok: true, generation: runtime.session.sessionId };
        }
        case 'model': {
          const model = (await session.modelRuntime.getAvailable()).find(
            (m) => m.provider + '/' + m.id === argument,
          );
          if (!model) return refused('settings-empty');
          const previous = session.model;
          await session.setModel(model);
          // Thinking choices depend on the model that offered them, even after a round trip.
          if (previous?.provider !== session.model?.provider || previous?.id !== session.model?.id)
            modelRevision++;
          break;
        }
        case 'thinking':
          if (!session.getAvailableThinkingLevels().includes(argument))
            return refused('unsupported');
          session.setThinkingLevel(argument);
          return { ok: true, level: session.thinkingLevel };
        case 'name':
          if (!argument.trim() || argument.length > 120) return refused('invalid');
          session.setSessionName(argument.trim());
          break;
        case 'copy':
          return { ok: true, copyText: session.getLastAssistantText() ?? '' };
        case 'compact':
          await session.compact();
          break;
        case 'reload':
          await session.reload();
          slashNames = commands();
          return { ok: true, reloaded: true };
        case 'export': {
          const format = argument === 'jsonl' ? 'jsonl' : 'html';
          const dir = mkdtempSync(join(tmpdir(), 'troutline-export-'));
          try {
            const file = join(dir, 'pi-session.' + format);
            if (format === 'jsonl') session.exportToJsonl(file);
            else await session.exportToHtml(file);
            if (statSync(file).size > 32 * 1024 * 1024) return refused('export-size');
            return { ok: true, format, content: readFileSync(file, 'utf8') };
          } finally {
            rmSync(dir, { recursive: true, force: true });
          }
        }
        default:
          return refused('unsupported');
      }
      return { ok: true };
    } finally {
      controlling = false;
      publish();
    }
  }
  return {
    ready: async () => {
      await initialized;
      return null;
    },
    control,
    prompt({ text, sessionId, mode, image, imageModel, pendingLimit }) {
      if (session.sessionId !== sessionId) return refused('stale');
      if (ui.waiting) return refused('needs-reply');
      if (binding || controlling || session.isCompacting) return refused('busy');
      if (image && !session.model?.input.includes('image')) return refused('image-unsupported');
      if (
        image &&
        (imageModel?.provider !== session.model.provider ||
          imageModel?.modelId !== session.model.id)
      )
        return refused('stale');
      const slash = text.startsWith('/');
      if (slash) {
        const name = text.split(' ', 1)[0].slice(1);
        if (!slashNames.includes(name)) return refused('unsupported');
        const command = session.extensionRunner.getCommand(name);
        if (command?.sourceInfo?.source === 'builtin') return refused('unsupported');
        if (!command) {
          if (!session.isIdle || session.pendingMessageCount) return refused('busy');
          const resource = name.startsWith('skill:')
            ? session.resourceLoader.getSkills().skills.find((s) => 'skill:' + s.name === name)
            : session.promptTemplates.find((p) => p.name === name);
          try {
            if (!resource || !statSync(resource.filePath).isFile()) return refused('unsupported');
            accessSync(resource.filePath, constants.R_OK);
          } catch {
            return refused('unsupported');
          }
        }
      }
      // Include concurrent preflights: the board's last activity report can lag a native receipt.
      if (
        !slash &&
        admissions + (session.isStreaming ? session.pendingMessageCount : 0) >= pendingLimit
      )
        return refused('capacity');
      admissions++;
      return new Promise((resolve) => {
        let stopObserving;
        const native = session;
        const run = native.prompt(text, {
          source: 'rpc',
          // Slash and screenshot inputs must not slip into Pi's streaming queue.
          ...(!slash && !image
            ? { streamingBehavior: mode === 'followUp' ? 'followUp' : 'steer' }
            : {}),
          ...(image ? { images: [{ type: 'image', ...image }] } : {}),
          preflightResult(disposition) {
            if (!image) return resolve({ ok: true, disposition });
            if (disposition !== 'started') return resolve(refused('image-handled'));
            // Pi calls this hook after preparing this run, before emitting its starting
            // user message. Later steering, even with the same caption, cannot match it.
            stopObserving = native.subscribe((ev) => {
              if (ev.type !== 'message_end' || ev.message.role !== 'user') return;
              stopObserving();
              stopObserving = undefined;
              const attached =
                Array.isArray(ev.message.content) &&
                ev.message.content.some((b) => b.type === 'image');
              resolve(
                write.then(() => (attached ? { ok: true, disposition } : refused('image-dropped'))),
              );
            });
          },
        });
        void run.then(
          () => {
            stopObserving?.();
            // Completion without this prompt's preflight receipt is not evidence of acceptance.
            resolve(refused('unverified'));
          },
          (error) => {
            stopObserving?.();
            if (!slash) line(error.message);
            resolve(refused('failed'));
          },
        );
      }).finally(() => admissions--);
    },
    async dialog({ revision, token, answer }) {
      if (token) {
        const error = await ui.answer(token, answer);
        return error ? refused(error) : { ok: true };
      }
      return revision === ui.revision ? { ok: true, ...ui.snapshot() } : refused('stale');
    },
    async close() {
      closed = true;
      ui.cancel();
      ui.clear();
      unsubscribe?.();
      await runtime.dispose();
    },
  };
}
const agent = defineFacet((host) =>
  host.serve(Owned, (_, principal, self) => {
    if (principal.kind !== 'server') throw forbidden('Only the board can control owned workers');
    const info = self.get(WorkerInfo, {}),
      reports = self.get(Reports, {});
    const native = self.open(
      () => openAgent(info.start.value, reports),
      (agent) => agent.close(),
    );
    return {
      ready: () => native.value.ready(),
      prompt: (input) => native.value.prompt(input),
      control: (input) => native.value.control(input),
      dialog: (input) => native.value.dialog(input),
    };
  }),
);
startWorker({
  api: api('worker', { agent }),
  kinds,
  onError: (error) => console.error('Troutline worker:', error),
});
