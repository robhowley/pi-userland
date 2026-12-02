import {
  aggregateOwners,
  classifyOwner,
  createCoordinatorCore,
  decodeWireLine,
  decodeWireMessage,
} from '../oracle/coordinator.mjs';

type Json = Record<string, any>;
const clone = (value: any): any => JSON.parse(JSON.stringify(value));

/** The unchanged JavaScript implementation is the parity oracle. */
export async function lifecycleOracle(input: Json): Promise<any> {
  const target = input['target'] ?? {
    socketPath: '/tmp/cmux fixture.sock',
    workspaceId: 'workspace-fixture',
  };
  let now = input['now'] ?? 1_700_000_001_000;
  let probeValue = input['probe'] ?? 'match';
  const probe = (pid: number) =>
    typeof probeValue === 'object'
      ? (probeValue[String(pid)] ?? probeValue['default'] ?? 'unverifiable')
      : probeValue;
  if (input['op'] === 'decode') {
    return typeof input['line'] === 'string'
      ? decodeWireLine(input['line'], target)
      : decodeWireMessage(input['message'], target);
  }
  if (input['op'] === 'aggregate') return aggregateOwners(input['owners'] ?? [], now);
  if (input['op'] === 'classify') return classifyOwner(input['owner'], now, probe);

  let writes = 0;
  let failRemaining = 0;
  let finalized = 0;
  let currentAction: Json = {};
  const publications: any[] = [];
  const events: any[] = [];
  const scheduled: Array<{ at: number; callback: () => void }> = [];
  const held: Array<{ attempted: Json; resolve: (value: any) => void }> = [];
  let core: ReturnType<typeof createCoordinatorCore>;
  const makeCore = (initialLedger: any) =>
    createCoordinatorCore({
      target,
      initialLedger,
      now: () => now,
      probePid: probe,
      persist: async (ledger: any) => {
        writes += 1;
        events.push({ type: 'persist', ledger: clone(ledger) });
        if (failRemaining > 0) {
          failRemaining -= 1;
          throw new Error('injected persistence failure');
        }
      },
      publish: async (status: any) => {
        publications.push(clone(status));
        events.push({ type: 'publish', status: clone(status) });
        if (currentAction['hold'] || input['autoPublish'] === false) {
          return await new Promise((resolve) => {
            held.push({ attempted: clone(core.ledger().desired), resolve });
          });
        }
        return currentAction['publishResult'] ?? { ok: true };
      },
      schedule: (callback: () => void, delay: number) => {
        scheduled.push({ at: now + delay, callback });
      },
      onFinalClear: () => {
        finalized += 1;
      },
    });
  core = makeCore(input['initialLedger']);
  const initial = core.ledger();
  const steps: any[] = [];
  for (const action of input['actions'] ?? []) {
    currentAction = action;
    if (action['now'] !== undefined) now = action['now'];
    if (action['advance'] !== undefined) now += action['advance'];
    if (action['probe'] !== undefined) probeValue = action['probe'];
    if (action['failNextPersist'] !== undefined) failRemaining = action['failNextPersist'];
    const socket = action['socket'] ?? 'socket-a';
    const op = action['op'] ?? 'snapshot';
    let result: any;
    try {
      switch (op) {
        case 'snapshot':
          result = await core.acceptSnapshot(action['message'], socket);
          break;
        case 'goodbye':
          result = await core.goodbye(action['message'], socket);
          break;
        case 'close':
          result = await core.connectionClosed(socket);
          break;
        case 'maintain':
          result = await core.maintain();
          break;
        case 'reconcile':
          await core.reconcile();
          result = { ok: true };
          break;
        case 'begin':
          result = held[0]?.attempted ?? null;
          break;
        case 'complete':
          held.shift()?.resolve(action['result']);
          result = { ok: true };
          break;
        case 'restart':
          core = makeCore(action['initialLedger'] ?? core.ledger());
          result = { ok: true };
          break;
        case 'advance':
          result = { ok: true };
          break;
        default:
          result = { ok: false, reason: 'unknown-action' };
      }
    } catch (error) {
      result = { error: (error as Error).message };
    }
    if (!action['hold'] && input['autoPublish'] !== false && op !== 'begin') {
      for (;;) {
        const due = scheduled.findIndex((timer) => timer.at <= now);
        if (due < 0) break;
        scheduled.splice(due, 1)[0]!.callback();
        await core.drain();
      }
      await core.drain();
    }
    steps.push({
      result,
      ledger: core.ledger(),
      diagnostics: core.diagnostics(),
      quiescent: core.isQuiescent(),
      deadline: scheduled.length ? Math.min(...scheduled.map((timer) => timer.at)) : null,
      writes,
      publications: publications.length,
      finalized,
    });
  }
  return { initial, steps, publications, events };
}

/** Held-effect tests compare committed state and eventual external effects;
 * the explicit Rust effect boundary differs from JavaScript's microtask entry. */
export function heldMaterialState(result: Json): Json {
  return {
    initial: result['initial'],
    steps: result['steps'].map((step: Json) => ({
      ledger: step['ledger'],
      quiescent: step['quiescent'],
    })),
    publications: result['publications'],
    events: result['events'],
  };
}
