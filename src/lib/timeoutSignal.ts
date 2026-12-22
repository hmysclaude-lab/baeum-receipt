/**
 * `AbortSignal.timeout`, also for browsers without it (Safari 15, Chrome 102 and older): a signal that aborts after
 * `ms`, for a request that must not hang.
 */
export function timeoutSignal(ms: number): AbortSignal {
  if (typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms);
  const controller = new AbortController();
  setTimeout(() => controller.abort(new DOMException('The operation timed out.', 'TimeoutError')), ms);
  return controller.signal;
}
