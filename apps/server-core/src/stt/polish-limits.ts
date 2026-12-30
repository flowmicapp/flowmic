// SPEC-REF:
//   docs/rebuild/06-STT-ENGINE-LAYER.md §5 (how long a line can be polished)
//
// A polish or a refine pass reads one line. The longest one a person can say in
// one press is about 27,000 characters (30 minutes of fast English into a
// recogniser of their own that gives no word times); what is far past that is
// delivered as it was said, without asking the model, because comparing it with
// an answer would hold up everybody else on the relay.

/** UTF-16 units of a line that is still polished: 1.5 times the longest press. */
export const POLISH_MAX_CHARS = 40_000;

/** UTF-16 units of a model's answer that are still read: the check never allows
 *  an answer more than half as long again as what was said. */
export const POLISH_ANSWER_MAX_CHARS = 60_000;

/** The internal reason of a line that was never sent to the model for its length
 *  (on the wire: `guard_reject`). The model answered nothing, so this says nothing about it. */
export const TOO_LONG = 'too-long';
