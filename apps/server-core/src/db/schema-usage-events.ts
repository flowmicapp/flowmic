// SPEC-REF:
//   docs/archive/strategy/2026-08-12-req1208-usage-log-storage-audit-and-design.md
//   ./schema.ts (INIT_SQL -- USAGE_EVENTS_SQL is interpolated there
//     unconditionally, in one exec, at the position the table always had)
//   ./connection.ts (the usage_events ALTER block -- one block, DDL order)
//   *** HUMAN-AUDIT SENSITIVE (schema) ***
//
// STRUCTURAL SPLIT ONLY (card RL-1 / NR-150, 2026-12-16) -- moved VERBATIM out
// of db/schema.ts, comments included, because that file stood at exactly the
// 800-line file-size cap and NR-150 adds columns to this table. NO DDL CHANGED
// in this move: the SQL text below is byte-for-byte what schema.ts held, and it
// is interpolated at the same position, so the rendered INIT_SQL is identical.
//
// SAME TEMPLATE-LITERAL TRAP AS schema.ts: this is ONE template literal, so a
// backtick anywhere inside it -- even inside a SQL comment -- terminates it
// early and breaks the whole server-core build. Quote identifiers with corner
// brackets.

export const USAGE_EVENTS_SQL = /* sql */ `
-- 14. usage_events (card A2-5 / REQ-12-08, 2026-08-12 -- ONE ROW PER METERED
--     EVENT. Design: docs/strategy/2026-08-12-req1208-usage-log-storage-audit-
--     and-design.md section 5.2, which argues each column on its own.)
--
-- 🔴 THIS IS NOT usage_records AND IT MUST NEVER FEED THE QUOTA. Table 6 is the
-- month bucket the quota guard reads (billing/quota-guard.ts, symbol budget);
-- this is the per-event log behind it. The reconciliation relationship is
-- deliberately an INEQUALITY -- SUM over usage_events is <= usage_records --
-- and the ONE reason for the gap is that retention swept old events (table 6 is
-- never swept, db/retention.ts). Re-pointing ensureQuota here would give
-- "how much was used this month, in total" two answers that are GUARANTEED to
-- diverge, and the one
-- that drifts is the one that silently refunds quota nobody granted.
--
-- 🔴 NO CONTENT, AND THE COLUMN LIST IS THE WHITELIST (design 3.2/3.3): no
-- transcript, no excerpt, no summary, no keyword, no content-derived value
-- other than counts, no IP, no location, no window title, no target app, no
-- request id. A WHITELIST rather than a blacklist, for the M2-7 reason: a
-- blacklist leaks by default every field somebody adds later.
--
-- 🔴 WRITING A ROW IS BEHIND A SWITCH THAT DEFAULTS OFF
-- (FLOWMIC_USAGE_EVENTS_ENABLED, config.ts usageEventsEnabled; the shape and
-- the precedent are FLOWMIC_MANAGED_STT_ENABLED). The table, the repo, the
-- sweep and the read route all exist with the switch off -- what does not
-- happen is COLLECTION, because the published privacy policy owes users 30
-- days notice before this granularity begins and a later ruling cannot
-- un-collect a row that already exists. The switch is announced at startup
-- (billing/usage-tracker.ts) so no operator has to guess which state a machine
-- is in.
--
-- id INTEGER PRIMARY KEY AUTOINCREMENT, the second table here that is not
-- TEXT-keyed, for the SAME two reasons ops_audit_log states above: strictly
-- increasing so "A happened before B" has an exact answer (two rows in one
-- millisecond ordered by a timestamp is a coin flip), and a used number is
-- never reused so a hole in the sequence says "there used to be a row here". It is also the
-- keyset cursor the two read APIs page on (next_after_id).
--
-- occurred_at is INTEGER ms-since-epoch, NOT this file's older TEXT datetime
-- shape. TEXT timestamps in this database sort AS TEXT, and billing.repo.ts
-- carries the account of a +08:00 offset that silently shuffled a whole table.
-- Same INTEGER shape as timeline_keymeta / timeline_grants / email_verifications.
--
-- kind is 'stt' or 'llm' -- the SAME two values as QuotaKind
-- (billing/quota-guard.ts). Deliberately not a third word for the same idea.
--
-- stt_ms / tokens_in / tokens_out coexist and do not exclude one another: an
-- stt event carries tokens 0 and that 0 is a TRUE VALUE, not a missing one.
--
-- 🔴 transcript_chars / delivered_chars are NULLABLE, and every other count in
-- this table is NOT NULL DEFAULT 0. The difference is deliberate and it is the
-- "no permanently-zero column" rule made structural: the LLM leg has no text to
-- measure and never will, so NOT NULL DEFAULT 0 there would make every llm row
-- ASSERT "zero characters" about something nobody counted. NULL means "this leg
-- does not measure character counts";
-- 0 means "measured, and it was zero" (a silent utterance that still consumed audio ms). A
-- quota-refused row is NULL for the same reason — the session never ran, so
-- there was nothing to count, and outcome is what says so.
--   · transcript_chars = what the ENGINE produced for this utterance, summed
--     over every final AFTER the pure two-stage pipeline and BEFORE polish;
--   · delivered_chars  = what actually LEFT the server on stt:final frames,
--     i.e. post-polish and counted only where the emit really happened.
-- They differ for two real reasons rather than by rounding: polish rewrites the
-- text, and a session torn down mid-polish drops a final that was already
-- transcribed. 🔴 A SINGLE chars COLUMN COULD NOT SAY BOTH — that is this
-- repo's number-one shape, and "how much did I say" vs "how much did you
-- actually send out" is exactly the
-- pair a user disputing a bill asks about.
-- ⚠️ UTF-16 code units (JS String.length), not graphemes: it is the same
-- quantity stt.polish's "chars" log lines and stt-factory's interim
-- instrument already report, and two different definitions of "character
-- count" in one
-- system is worse than one imperfect definition. An emoji counts as 2.
-- 🔴 NOT A CONTENT FIELD, and the policy says so out loud: docs/legal/
-- privacy-policy.md "Character counts in usage events are counts only — not
-- excerpts, keywords, or summaries". A count is a function OF the content, which
-- is why it is named in the policy table rather than smuggled in as a number.
--
-- 🔴 is_byok is INTEGER, never TEXT. schema.ts already spells out why one
-- column up: a TEXT '0' is TRUTHY in JS, which is how permanent_free nearly
-- read every account as exempt. And unlike usage_records, a BYOK session DOES
-- get a row here (is_byok=1) while still being billed nothing -- the metering
-- early-return answered two questions at once, and a user looking at their own
-- usage page must not see a blank that is indistinguishable from "I just
-- wasn't talking during that stretch". The one line that decides this is named in billing/usage-tracker.ts.
--
-- 🔴 channel is NULLABLE, and since 2026-08-12 it IS written -- with 'cloud',
-- always, and never with 'lan'. owner closed ruling ⑨'s ambiguity that day
-- (docs/decisions/2026-08-12-owner-c5-usage-channel-is-cloud-relay.md):
-- "channel"
-- means the DELIVERY channel (a), and this detail table records ONLY traffic
-- that went through the cloud relay. The meter is unreachable outside
-- mode === 'saas', and a saas process IS the cloud relay, so the value is
-- derived from a fact this layer has rather than assumed -- the full argument
-- is at billing/usage-tracker.ts USAGE_EVENT_CHANNEL.
-- ⚠️ THIS PARAGRAPH USED TO SAY "NOTHING WRITES IT TODAY, on purpose … inventing
-- 'cloud' because the relay is the saas process would be a guess wearing a
-- measurement's clothes". That was TRUE while the word had two possible
-- meanings; the ruling is what retired it, not a change of mind about guessing.
-- The column stays NULLABLE because NULL is what a row written before the
-- ruling says, and "unknown" is not "lan". Same argument as
-- ops_audit_log.target_kind being nullable.
--
-- 🔴 outcome is a SEPARATE column from the numbers, and that separation is the
-- point: a quota refusal has stt_ms = 0, and "zero minutes" and "blocked" must
-- be two
-- statements. Folding the refusal into a zero makes one value mean both
-- "unused" and "not allowed to use" -- this repo's number-one bug shape.
-- ⚠️ The design also listed 'torn_down'. It is NOT here: SttSessionBridge
-- settles through the SAME onComplete seam from finish() and from dispose()
-- (engine/stt-session.ts), so the meter physically cannot tell a clean ending
-- from an unclean one. A value that can never appear would let a reader
-- conclude "no session was ever interrupted" from its absence -- an absence
-- read as evidence.
-- Adding it needs the seam to carry the fact first.
--
-- 🔴 refused_user_id (2026-08-17) -- WHOSE QUOTA SAID NO. Since QTA-2 there are
-- TWO accounts in front of an audio:start: the ACTING one (this row's user_id,
-- the account the minutes are metered to) and the PAIRED PC OWNER's, which is a
-- GATE only and is never billed. Either can refuse, and until this column the
-- row named only the acting one -- so a row reading "user_id=A, quota_refused"
-- asserted that A had hit A's ceiling when A's ceiling was fine. The SUBJECT of
-- the sentence was wrong, which is a worse failure than a missing one.
--   · equals user_id  -- the acting account's own quota refused;
--   · differs         -- the PC owner's quota did, and this account's is intact.
-- Same pair the refusal LOG line already names (audio.handler.ts K-5 writes
-- gate + the judged user_id); this makes it durable, since the journal rotates
-- and the ledger is what a billing question is answered from months later.
-- 🔴 IT DOES NOT CHANGE user_id's MEANING (owner's ruling, 2026-08-17): that
-- column still says whose attempt this was, so rows written before today keep
-- meaning exactly what they meant. NULL = "not recorded" -- a pre-column row,
-- or an outcome='ok' row where nobody refused anything. NOT backfilled: only
-- the refusal path knows the answer, and inventing user_id there would forge
-- the very statement this column exists to stop forging.
-- 🔴 NULLABLE TEXT WITH NO FK, DELIBERATELY. A second REFERENCES users(id) ON
-- DELETE CASCADE here would let the PC OWNER deleting their account delete the
-- PHONE user's usage rows -- one account erasing another's record. The FK count
-- on this table therefore stays at exactly one, pinned by the cascade census.
--
-- 🔴 payer_reason / speaker_ref (2026-09-11, card MP-6) -- WHY THESE SECONDS
-- LANDED ON THIS ACCOUNT, and WHO WAS SPEAKING WHEN THEY DID. owner SS11 asks
-- that every second of recognition name a payer somebody can look up, so "how
-- much did the site demo burn this month" and "is a guest spending my minutes"
-- are answerable from the ledger.
--   . payer_reason -- 'self' | 'peer' | 'host' | 'demo': the branch of
--     auth/metering-principal.ts resolvePayer that chose user_id. A DIFFERENT
--     QUESTION from user_id, the separation refused_user_id above is built on:
--     user_id says WHOSE ledger moved, this says WHY -- one account appears with
--     opposite reasons for its owner recording and for a guest spending it.
--   . speaker_ref  -- WHO SPOKE: the speaker's users.id when signed in, else the
--     browser/device identity (mobile_pairings.device_uid). 🔴 NEVER AN EMAIL
--     and never anything else off the users row: this table's column list IS the
--     privacy whitelist (top of this DDL), and an opaque id already present
--     elsewhere adds no new fact about a person. It repeats user_id on a 'self'
--     row and differs everywhere else, so it is not redundant.
-- 🔴 integrator_key_id (2026-09-11, card MP-1) -- WHICH of T's publishable keys
-- spent these seconds, on a payer_reason='host' row. A THIRD question: user_id
-- says whose ledger moved, payer_reason why, this WHICH PAGE -- T may set a
-- different ceiling per key, and without this the ceiling is enforceable but not
-- auditable. NO FK (refused_user_id's reason, plus: an account deletion cascades
-- integrator_keys away and a usage row must not die because a key did).
-- Both NULLABLE TEXT, no default, NO BACKFILL, for refused_user_id's reason:
-- only the admission knows the answer and NULL says so -- inventing 'self' for a
-- pre-column row would manufacture the claim these columns exist to make
-- checkable. 🔴 AND NO FK ON speaker_ref, also for
-- refused_user_id's reason: it can hold ANOTHER account's id (a second cascade
-- would let one account's deletion erase another's usage rows) or a device uid,
-- which is not a users id at all. The FK count stays at exactly one.
-- operation_id / recording_id / attempt_id / session_kind (2026-12-16, NR-150)
-- -- WHICH operation, recording and attempt this row metered, and whether it
-- came from a live press or a recovery leg. Until these, a row could not be
-- joined to the claim (usage_effects, keyed by operation) or to the recording
-- (recording_coverage), so 「was this recording charged twice?」 had no answer
-- from this table. They are COPIED from facts the meter already holds (the
-- frame's operation, its binding or coverage, its attempt); the meter derives
-- nothing new. session_kind is 'recovery' when the frame named a job and range
-- (only a recovery leg sends a job id), 'live' when it declared a live attempt,
-- and NULL when it declared neither -- an older phone, a legacy recovery segment,
-- the compose turn, the scenario inference -- because NULL is 「nobody said」,
-- and 'live' would be a guess. All four NULLABLE TEXT, no FK, NO BACKFILL, for
-- refused_user_id's reason. Identifiers only, never content.
-- FK CASCADE to users like every per-account table here: the delete census
-- (http/account-lifecycle.ts USER_CASCADING_TABLES) relies on the FK graph
-- being THE answer to "which tables does deleting an account delete", and a
-- usage log outliving its account is
-- exactly what a hand-written delete list forgets.
CREATE TABLE IF NOT EXISTS usage_events (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  occurred_at  INTEGER NOT NULL,          -- ms since epoch (never TEXT)
  kind         TEXT NOT NULL,             -- 'stt' | 'llm' (= QuotaKind)
  stt_ms       INTEGER NOT NULL DEFAULT 0,
  tokens_in    INTEGER NOT NULL DEFAULT 0,
  tokens_out   INTEGER NOT NULL DEFAULT 0,
  is_byok      INTEGER NOT NULL DEFAULT 0,-- 🔴 INTEGER, see above
  channel      TEXT,                      -- 'lan' | 'cloud' | NULL = unknown
  outcome      TEXT NOT NULL,             -- 'ok' | 'quota_refused'
  transcript_chars INTEGER,                -- 🔴 NULLABLE = "this leg does not measure character counts", see above
  delivered_chars  INTEGER,                -- 🔴 NULLABLE, same reason
  refused_user_id  TEXT,                   -- 🔴 NULLABLE, and NO FK on purpose, see above
  payer_reason     TEXT,                   -- 🔴 'self'|'peer'|'host'|'demo' -- WHY this account, see above
  speaker_ref      TEXT,                   -- 🔴 NULLABLE, NO FK, never an email, see above
  integrator_key_id TEXT,                  -- 🔴 NULLABLE, NO FK -- WHICH key, see above
  operation_id     TEXT,                   -- NR-150: NULLABLE -- the claim this row was metered under, see above
  recording_id     TEXT,                   -- NR-150: NULLABLE -- the frame's recording, see above
  attempt_id       TEXT,                   -- NR-150: NULLABLE -- the frame's attempt, see above
  session_kind     TEXT                    -- NR-150: 'live' | 'recovery' | NULL = not declared, see above
);
-- "this account's events, in the order they occurred" -- the ONLY read shape both APIs use, so the index
-- is exactly it. (user_id, id) rather than (user_id, occurred_at): id is both
-- the ORDER BY key and the keyset cursor, so this index seeks instead of
-- sorting. The occurred_at window is then a residual filter WITHIN one
-- account's own rows -- bounded by that account's history, not by the platform's
-- -- and the retention sweep deletes through the same prefix. If a single
-- account ever grows enough rows for that residual scan to matter, the fix is a
-- second index on (user_id, occurred_at); it is named here so nobody has to
-- rediscover it.
CREATE INDEX IF NOT EXISTS idx_usage_events_user_seq ON usage_events(user_id, id);`;
