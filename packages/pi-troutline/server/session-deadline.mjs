/* global AbortController, setTimeout, clearTimeout */
import { performance } from 'node:perf_hooks';
import { UI_WAIT_LIMIT } from './worker-ui.mjs';

// A human answering a Pi dialog is not a stalled agent. Give the SDK a fresh
// reply window after the last dialog closes, without extending the hard cap.
/**
 * @param {string} action
 * @param {{timeout?: number,onWait?:(seconds?:number)=>void}} options
 * @returns {{signal:AbortSignal, update:(waiting:boolean)=>void, close:()=>void, abort:(reason?:string)=>void, silence:()=>void}}
 */
export function sessionDeadline(action, { timeout, onWait } = {}) {
  timeout ??=
    action === 'new'
      ? 20_000
      : action === 'compact'
        ? 120_000
        : action === 'prompt'
          ? 11_000
          : 4_000;
  const controller = new AbortController();
  const end = performance.now() + UI_WAIT_LIMIT + timeout;
  const notices = [];
  let waiting,
    timer,
    announced = false,
    report = action === 'new',
    closed = false;
  function clearNotices() {
    for (const timer of notices.splice(0)) clearTimeout(timer);
    if (announced) onWait?.(undefined);
    announced = false;
  }
  function close() {
    closed = true;
    clearTimeout(timer);
    clearNotices();
  }
  function abort(reason = 'disconnected') {
    close();
    controller.abort(reason);
  }
  function update(value) {
    if (closed || waiting === value) return;
    waiting = value;
    clearNotices();
    clearTimeout(timer);
    const left = Math.max(1, end - performance.now());
    const duration = waiting ? left : Math.min(left, timeout);
    timer = setTimeout(() => abort('timeout'), duration);
    if (!waiting && report && onWait)
      for (const sec of [5, 10, 15]) {
        if (sec * 1000 >= duration) break;
        notices.push(
          setTimeout(() => {
            announced = true;
            onWait(sec);
          }, sec * 1000),
        );
      }
  }
  update(false);
  return {
    signal: controller.signal,
    update,
    close,
    abort,
    silence() {
      report = false;
      clearNotices();
    },
  };
}
