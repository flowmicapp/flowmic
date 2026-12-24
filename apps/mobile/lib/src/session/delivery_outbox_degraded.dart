// Card D9 ② / 800-line cap — the DISK-DEGRADATION seam of delivery_outbox.dart,
// moved VERBATIM into a `part` of the same library.
//
// 🔴 NOTHING WAS CHANGED IN THE MOVE except the receiver: the three members
// below were instance methods of [DeliveryOutbox] and are now library-private
// top-level functions taking it explicitly ([box]) — the same shape
// delivery_outbox_settle.dart established (and chat_outbox_host.dart before
// it), and it works for the same reason: a `part` shares the library, so
// `box._store` / `box._unpersisted` are still in scope. The class keeps
// one-line delegates under the ORIGINAL names, so not one call site — including
// the eight in delivery_outbox_settle.dart — had to be edited.
// **Any diff here beyond 「moved」 is a bug.**
//
// ── D9 ② — a broken disk must not abort a delivery ──────────────────────────
//
// 🔴 THE CONTRACT ALL FOUR ENQUEUE CALL SITES ALREADY STATE (chat_utterance /
// manual_delivery / manual_delivery_reinject / image_send_controller, verbatim
// family: 「That degrades DURABILITY, never delivery」/「A NULL IS NOT FATAL AND
// MUST NOT ABORT THE SEND」) — and which this class broke: a THROW out of
// `_store.upsert` inside `_admit` aborted the entire send at every one of
// them, turning a persistence problem into a failed delivery. The call sites
// wrote the contract; this is the layer that now honours it.
//
// MECHANISM: `DeliveryOutbox._unpersisted` is the in-memory shadow of every
// item whose LATEST state could not be written to disk. A failed write parks
// the item there (loudly — `outbox.persist_degraded`); every read merges the
// shadow over the stored rows (shadow wins: it is strictly newer), so the
// drain, the settle path, the watchdog and the banner all keep working on a
// dead disk. A later successful write for the same request_id evicts the
// shadow — the disk is current again, self-healing per item.
//
// WHAT IS HONESTLY LOST, said out loud rather than papered over: a shadow item
// does not survive a process death — that is what 「persistence degraded」
// MEANS, and it is precisely the loss the diag line exists to make
// attributable. 「落盘先于发送」("write to disk before sending") is unchanged
// whenever the disk works: the write
// is still awaited before any emit; only its FAILURE no longer cancels the
// attempt.
//
// Pinned by outbox_persist_degraded_test.dart (throwing store ⇒ the send still
// goes out and settles; the pre-D9 path throws out of `enqueueText`).

part of 'delivery_outbox.dart';

/// One serialized section per `requestId`: reads, decisions, writes, and
/// timer updates run sequentially with no network wait or cross-item locking.
Future<T> outboxWithItemSection<T>(
  DeliveryOutbox box,
  String requestId,
  Future<T> Function() work,
) async {
  while (true) {
    final Completer<void>? prev = box._itemSections[requestId];
    if (prev == null) break;
    await prev.future;
  }
  final Completer<void> done = Completer<void>();
  box._itemSections[requestId] = done;
  try {
    return await work();
  } finally {
    if (identical(box._itemSections[requestId], done)) {
      box._itemSections.remove(requestId);
    }
    done.complete();
  }
}

/// Every write to an item's state goes through here (inside the item's
/// serialized section). Memory copy updates first and never reverts a
/// `delivered` item; disk persists best-effort into `_store.upsert`. On failure
/// the item remains tracked in `_unpersisted` until a later write for the same
/// memory object succeeds.
Future<void> outboxPersistItem(
  DeliveryOutbox box,
  OutboxItem item, {
  required String op,
}) async {
  final OutboxItem? prev = box._memory[item.requestId];
  if (prev?.state == OutboxDeliveryState.delivered &&
      item.state != OutboxDeliveryState.delivered) {
    return;
  }
  box._memory[item.requestId] = item;
  if (item.isTerminal) {
    outboxCancelWatchdog(box, item.requestId);
    outboxClearNoAnswerRetry(box, item.requestId);
    box._holdOutUntil.remove(item.requestId);
  }
  try {
    await box._store.upsert(item);
    if (identical(box._memory[item.requestId], item)) {
      box._unpersisted.remove(item.requestId);
    }
  } catch (e) {
    if (identical(box._memory[item.requestId], item)) {
      box._unpersisted[item.requestId] = item;
    }
    // ⚠️ SELF-EXPOSING LINE — 「这一条现在只活在内存里」("this item now only lives
    // in memory"). If the process dies
    // before a later write lands, THIS is the line that says which delivery
    // the restart will not remember, and why.
    diag('outbox.persist_degraded', <String, Object?>{
      'request_id': item.requestId,
      'op': op,
      'state': item.state.name,
      'error': diagFault(e),
    });
  }
}

/// Pending items with the authoritative memory copy merged over stored rows,
/// oldest first — the ONE pending read every path in this library uses. A read
/// failure degrades to RAM alone instead of aborting the caller.
Future<List<OutboxItem>> outboxLoadPendingMerged(DeliveryOutbox box) async {
  List<OutboxItem> stored;
  try {
    stored = await box._store.loadPending();
  } catch (e) {
    stored = const <OutboxItem>[];
    diag('outbox.store_read_degraded', <String, Object?>{
      'op': 'load_pending',
      'shadow_items': box._unpersisted.length,
      'error': diagFault(e),
    });
  }
  final Map<String, OutboxItem> byId = <String, OutboxItem>{};
  for (final OutboxItem i in stored) {
    final OutboxItem current = box._memory.putIfAbsent(i.requestId, () => i);
    byId[i.requestId] = current;
  }
  for (final OutboxItem i in box._memory.values) {
    byId[i.requestId] = i;
  }
  for (final OutboxItem i in box._unpersisted.values) {
    byId.putIfAbsent(i.requestId, () => i);
  }
  return byId.values.where((OutboxItem i) => i.isPending).toList()
    ..sort((OutboxItem a, OutboxItem b) => a.enqueuedAt.compareTo(b.enqueuedAt));
}

/// One item by request_id, memory copy first — the settle/watchdog lookup.
Future<OutboxItem?> outboxFindItemByRequestId(
  DeliveryOutbox box,
  String requestId, {
  bool cache = true,
}) async {
  final OutboxItem? mem = box._memory[requestId] ?? box._unpersisted[requestId];
  if (mem != null) return mem;
  try {
    final OutboxItem? stored = await box._store.findByRequestId(requestId);
    if (stored != null) {
      return cache ? box._memory.putIfAbsent(requestId, () => stored) : stored;
    }
    return null;
  } catch (e) {
    diag('outbox.store_read_degraded', <String, Object?>{
      'op': 'find_by_request_id',
      'request_id': requestId,
      'error': diagFault(e),
    });
    return null;
  }
}

Future<void> outboxLoad(DeliveryOutbox box) async {
  final List<OutboxItem> pending = await box._loadPendingMerged();
  int revived = 0;
  for (final OutboxItem p in pending) {
    await box._withItemSection(p.requestId, () async {
      final OutboxItem? item = await box._findItemByRequestId(p.requestId);
      if (item == null || item.state != OutboxDeliveryState.inflight) return;
      await box._persistItem(
        item.copyWith(
          state: OutboxDeliveryState.queued,
          lastRefusalNote: 'REVIVED_FROM_INFLIGHT_ON_BOOT',
        ),
        op: 'revive_on_boot',
      );
      revived++;
    });
  }
  if (box._disposed) return;
  await box._refreshDerived();
  if (box._disposed) return;
  box._loadedOnce = true;
  diag('outbox.loaded', <String, Object?>{
    'pending': box.pendingCountTotal,
    'revived_from_inflight': revived,
  });
  box._host.onOutboxChanged();
}

/// Checks live `_memory` before falling back to `_derived`, so a newly-admitted
/// or newly-settled delivery is reflected synchronously even while
/// `_enforceCapacity` / `_refreshDerived` awaits disk I/O.
bool outboxIsEntryOwed(DeliveryOutbox box, String entryId) {
  bool sawTerminal = false;
  for (final OutboxItem i in box._memory.values) {
    if (!i.coveredEntryIds.contains(entryId)) continue;
    if (!i.isTerminal) return true;
    sawTerminal = true;
  }
  if (sawTerminal) return false;
  return box._derived.owedEntryIds.contains(entryId);
}

/// Live-memory check paired with [outboxIsEntryOwed] for picture resends.
bool outboxIsImageResendable(DeliveryOutbox box, String entryId) {
  bool sawKnown = false;
  for (final OutboxItem i in box._memory.values) {
    if (i.kind != OutboxPayloadKind.image ||
        !i.coveredEntryIds.contains(entryId)) {
      continue;
    }
    if (i.isPending && i.imagePath != null && i.imagePath!.isNotEmpty) {
      return true;
    }
    sawKnown = true;
  }
  if (sawKnown) return false;
  return box._derived.resendableImageEntryIds.contains(entryId);
}

/// True when an active image item covering [entryId] holds an unsent
/// first-frame claim (`_firstFrames[rid] == true`).
bool outboxHasUnsentImageClaim(DeliveryOutbox box, String entryId) {
  for (final OutboxItem i in box._memory.values) {
    if (i.kind == OutboxPayloadKind.image &&
        !i.isTerminal &&
        i.coveredEntryIds.contains(entryId) &&
        box._firstFrames[i.requestId] == true) {
      return true;
    }
  }
  return false;
}

/// True when [requestId] has already moved to `inflight` or settled
/// terminally (`delivered` / `refused`), so an async caller returning from an
/// await must not start a duplicate send or park a failure banner.
bool outboxIsInflightOrTerminal(DeliveryOutbox box, String requestId) {
  final OutboxItem? item = box._memory[requestId];
  return item != null && item.state != OutboxDeliveryState.queued;
}
