/**
 * Whose gesture a pad follows when more than one thing touches it. A hand rests on the glass before the pen arrives,
 * so a pen always wins over fingers; nothing else interrupts a gesture that is running.
 */

export type GestureOwner = 'fingers' | 'pen' | 'mouse';

/** `begin`: no gesture runs. `take-over`: end the running one without keeping it, then begin. `ignore`: leave it alone. */
export type GestureClaim = 'begin' | 'take-over' | 'ignore';

export function claimGesture(incoming: string, running: GestureOwner | null): GestureClaim {
  if (!running) return 'begin';
  return incoming === 'pen' && running === 'fingers' ? 'take-over' : 'ignore';
}
