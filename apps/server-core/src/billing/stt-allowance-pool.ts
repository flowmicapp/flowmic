// EMB-14: reserve before opening an engine, settle before releasing the hold.
// The pool belongs to the server's shared factory, never to an individual socket.
export interface SttAllowance {
  userId: string;
  keyId?: string;
  /** The website visitor these seconds are taken from, beside the account that pays.
   *  All visitors share that account, so the two are counted apart (book 22 §4.3). */
  visitorId?: string;
  ms: number;
}

export interface VisitorRemainder { id: string; ms: number }

export class SttAllowancePool {
  private readonly active = new Set<SttAllowance>();

  available(userId: string, payerMs: number, keyId?: string, keyMs = Infinity, own?: SttAllowance,
    visitor?: VisitorRemainder): number {
    let payerHeld = 0;
    let keyHeld = 0;
    let visitorHeld = 0;
    for (const hold of this.active) {
      if (hold === own) continue;
      if (hold.userId === userId) payerHeld += hold.ms;
      if (keyId !== undefined && hold.keyId === keyId) keyHeld += hold.ms;
      if (visitor !== undefined && hold.visitorId === visitor.id) visitorHeld += hold.ms;
    }
    return Math.max(0, Math.min(payerMs === Infinity ? Infinity : payerMs - payerHeld,
      keyMs === Infinity ? Infinity : keyMs - keyHeld,
      visitor === undefined || visitor.ms === Infinity ? Infinity : visitor.ms - visitorHeld));
  }

  reserve(userId: string, payerMs: number, capMs: number, keyId?: string, keyMs = Infinity,
    visitor?: VisitorRemainder): SttAllowance {
    const hold = { userId, keyId, visitorId: visitor?.id,
      ms: Math.min(capMs, this.available(userId, payerMs, keyId, keyMs, undefined, visitor)) };
    this.active.add(hold);
    return hold;
  }

  release(hold: SttAllowance): void { this.active.delete(hold); }
}
