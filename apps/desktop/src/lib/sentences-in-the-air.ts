// Which spoken sentences are still on their way: being said, being recognised, or
// recognised and without a result yet. Contract: docs/rebuild/07-DESKTOP-SPEC.md §4,
// "几句话同时在路上".
//
// It only counts. Whether the capsule is on screen is decided in capsule-visibility.ts.
//
// WHY A COUNT AND NOT A FLAG. No frame says which recording an `inject:result` answers:
// `audio:start` and `stt:final` carry no delivery id. A flag cleared by any result would
// let the late result of one sentence end the wait for the next one. So every sentence is
// remembered by its text, and a result settles the one its own timeline row contains.

/** Letters and digits only: the phone may join, trim or punctuate what it delivers. */
function bare(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

/** How many sentences a late result can still name. */
const OVERDUE_MAX = 20;

export class SentencesInTheAir {
  /** The button is down. */
  private held = false;
  /** Neither released nor cancelled yet. Unlike `held` it survives the silence limit:
   *  a piece that is recognised after that shows the button is still down. */
  private down = false;
  /** Released recordings whose closing final has not come. */
  private closing = 0;
  /** Recognised, no result yet, oldest first. */
  private owed: string[] = [];
  /** Given up on after the silence limit; their results may still come. */
  private overdue: string[] = [];
  /** Settled by a guess: their own results may still come. They are never waited for and
   *  only looked up by their exact text. */
  private guessed: string[] = [];
  /** The open segment's latest preview. */
  private preview = '';
  /** Finished segments of a recording that is delivered as one text. */
  private parts = '';
  /** In realtime mode the phone delivers every segment by itself (utterance-view.ts). */
  private perSegment = false;

  start(mode: string): void {
    if (this.closing === 0) this.dropWords();
    this.held = true;
    this.down = true;
    this.perSegment = mode === 'realtime';
  }

  release(): void {
    this.down = false;
    if (!this.held) return; // its closing final came first
    this.held = false;
    this.closing += 1;
  }

  /** The recording is void: no final will follow. What it already delivered stays owed. */
  discard(): void {
    this.down = false;
    if (this.held) this.held = false;
    else if (this.closing > 0) this.closing -= 1;
    this.dropWords();
  }

  interim(text: string): void {
    if (text.trim() !== '') this.preview = text;
  }

  final(text: string, isSegment: boolean): void {
    // An empty final over a preview keeps the preview, as utterance-view.ts does.
    const words = text.trim() !== '' ? text : this.preview;
    this.preview = '';
    if (isSegment && this.down) this.held = true;
    if (isSegment && !this.perSegment) {
      this.parts += words;
      return;
    }
    const whole = this.parts + words;
    this.parts = '';
    if (whole.trim() !== '') this.owed.push(whole);
    if (isSegment) return;
    if (this.closing > 0) this.closing -= 1;
    else this.held = false; // the engine ended it before the button did
  }

  /** A result came for a delivery whose row reads `texts`. One text may hold several
   *  sentences (a draft sent by hand). When no sentence is in it (the text was edited on
   *  the phone, or the row is unknown) the oldest one is settled. Returns whether the row
   *  names a sentence that was spoken. */
  settle(texts: readonly string[]): boolean {
    const landed = texts.map(bare).filter((t) => t !== '');
    // A row that reads exactly like one sentence answers for that one only: the same word
    // may be said twice, and a longer sentence may contain a short one.
    for (const list of [this.owed, this.overdue, this.guessed]) {
      const i = list.findIndex((t) => landed.includes(bare(t)));
      if (i < 0) continue;
      list.splice(i, 1);
      return true;
    }
    const inIt = (t: string): boolean => landed.some((l) => l.includes(bare(t)));
    const named = this.owed.some(inIt) || this.overdue.some(inIt);
    const settled = named ? this.owed.filter(inIt) : this.owed.slice(0, 1);
    this.owed = named ? this.owed.filter((t) => !inIt(t)) : this.owed.slice(1);
    this.overdue = this.overdue.filter((t) => !inIt(t));
    this.guessed = [...this.guessed, ...settled].slice(-OVERDUE_MAX);
    return named;
  }

  /** Nothing was heard for the watchdog's 6 s. Returns whether words were left without
   *  a result. */
  giveUp(): boolean {
    const left = [...this.owed];
    if ((this.parts + this.preview).trim() !== '') left.push(this.parts + this.preview);
    this.overdue = [...this.overdue, ...left].slice(-OVERDUE_MAX);
    this.owed = [];
    this.held = false;
    this.closing = 0;
    this.dropWords();
    return left.length > 0;
  }

  /** The phone left: nothing it said is waited for any more. */
  clear(): void {
    this.giveUp();
    this.down = false;
    this.overdue = [];
    this.guessed = [];
  }

  busy(): boolean {
    return this.held || this.closing > 0 || this.owed.length > 0 || (this.parts + this.preview) !== '';
  }

  private dropWords(): void {
    this.preview = '';
    this.parts = '';
  }
}
