// SPEC-REF:
//   docs/rebuild/04-PROTOCOL-SPEC.md §3.5 (inject:request, F-2350 image fields)
//   docs/ui-design/REDESIGN-PLAN.md §6.1 (the 「+」 panel — album picture is its
//     B3 signature action),
//     §6.2-6 (cloud-instance home-page differences: no PC focus window ⇒ no
//     injection-class operations)
//   docs/strategy/2026-07-23-relaunch-master-plan.md §4.2 (the image pipeline in 0.1.0)
//   docs/decisions/2026-07-31-no-cloud-sync-for-phone-pc.md (the light note is
//     the phone-local source of truth;
//     e2e:v1: blind store not yet built ⇒ this card only lands on the phone
//     locally, no cloud upload)
//   docs/archive/strategy/R6-BACKLOG-AND-PLAN.md Wave 2 T-4 ①
//   CLAUDE.md red line: no silent failure / status only records the delivery
//     truth / the timeline is the source of truth
//
// TWO destinations, ONE picker/encode/thumb pipeline — deliberately NOT one
// state machine:
//
//   · paired PC  → pick image → compress → base64 → inject:request{source:'image'}
//     (ManualDelivery: request-id, D10 row-before-emit, inject:result settle).
//   · cloud light note → pick image → compress → local noted row (origin:'cloud', delivery:'none')
//     carrying thumb_b64. No inject, no 「未注入」("not injected"), no HTTP
//     upload, no cloud blob
//     (e2e:v1: chain not built; TimelineSyncGate unconditionally withholds for
//     origin:cloud).
//
// Three refusals are deliberate and are NOT failures:
//   - the user cancelling the picker returns null and says nothing at all;
//   - a second tap while a send is in flight is ignored rather than queued;
//   - [ImageSendFailure.noPcTarget] is retained for exhaustiveness / a defensive
//     call site, but the cloud path no longer raises it — local save IS the
//     product answer (owner 2026-07-31).
// Everything else is said out loud, with the real numbers.

import 'dart:async';
import 'dart:typed_data';

import 'package:flutter/foundation.dart' show ValueNotifier;

import 'compose_gate.dart';
import 'delivery_outbox.dart';
import 'image_downscale.dart';
import 'image_payload.dart';
import 'image_thumbnail.dart';
import 'image_upload.dart';
import 'manual_delivery.dart';
import 'outbox_blob_store.dart';
import 'outbox_destination.dart';
import 'outbox_item.dart';
import 'row_image_lookup.dart';
import 'platform_device_info.dart';
import '../diag/diag_log.dart';
import '../signaling/album_away.dart';
import '../signaling/inbound_payloads.dart' show InjectResult;
import '../signaling/wire_payloads.dart';
import '../timeline/timeline_entry.dart';

import 'image_send_vocabulary.dart';

// Re-exported so every existing `import '.../image_send_controller.dart'` keeps
// resolving ImageSendFailure / ImageSendOutcome / ImageOriginalBlock /
// ImagePickDenied / ImagePickerPort exactly as before the split.
export 'image_send_vocabulary.dart';

// 800-line cap (RV-97): the LAN http delivery leg moved VERBATIM to its own
// `part` file — see its header for why it is a move and what the two mechanical
// changes were.
part 'image_send_http.dart';
// REQ-12-09 09-J — the 「send a picture the phone already has」 leg. Same library,
// same reason as the part above (800-line cap), same rule: it adds no emission
// point, it ends in `_send` like every other picture delivery.
part 'image_send_stored.dart';
// PH-5 — the cloud light-note save (no wire at all) moved VERBATIM to its own
// `part`, same convention as the two above.
part 'image_send_local_note.dart';
// Multi-picture sequential batch sender (up to 5 photos, single-image memory,
// per-item progress/isolation, focus-lost pause, target/account/screen abort).
part 'image_send_batch.dart';
part 'image_send_batch_guards.dart';
part 'image_send_claim.dart';

/// Where an in-flight image delivery currently is — the top progress bar's
/// model (owner 2026-07-30:「图片传输要增加进度条在界面的TOP上」 ("add a progress bar
/// for image transfer at the TOP of the UI")). [fraction] is
/// REAL bytes-on-the-wire over the http ingress; null = indeterminate (the
/// socket path has no byte-level truth to show, so it does not invent one).
///
/// RV-30: [waitingHttpVerdict] and [waitingSocketAck] must stay distinct —
/// one value used to answer two questions (HTTP: bytes reached the server;
/// socket: we only handed the frame to the client). Collapsing them lied as
/// 「已送达」("delivered") on the socket path.
enum ImageSendStage {
  preparing,
  uploading,

  /// LAN HTTP: upload bytes finished; awaiting the response body (the PC's
  /// verdict). The server HAS the picture.
  waitingHttpVerdict,

  /// Cloud/socket: `emitInject` returned; awaiting `inject:result`. We do NOT
  /// yet know the server received anything.
  waitingSocketAck,
}

/// True for either "waiting" stage — the bar's auto-clear / keep-alive gates.
bool imageSendStageIsWaiting(ImageSendStage? s) =>
    s == ImageSendStage.waitingHttpVerdict ||
    s == ImageSendStage.waitingSocketAck;

class ImageSendProgress {
  const ImageSendProgress(
    this.stage, {
    this.fraction,
    this.index,
    this.total,
  });
  final ImageSendStage stage;
  final double? fraction;

  /// 1-based index of the current picture in a batch (>1 pictures), or null
  /// when sending a single picture.
  final int? index;

  /// Total pictures in the current batch (>1 pictures), or null for single.
  final int? total;
}

/// The DI default for the channel seam: 「不知道」("don't know").
///
/// Anti-façade ②: a DI default must be the real thing or it must throw — never a
/// friendly empty. This one is neither friendly nor empty, it is the honest
/// answer, and it is honest in the SAFE direction: unknown ⇒ [imagePickSpecFor]
/// treats the leg as cloud ⇒ no original image and the smaller tier. A caller that forgets
/// to wire this gets owner's restriction applied too widely, which is visible
/// and complainable — never an original quietly crossing the relay.
ServerChannel? _noChannel() => null;

class ImageSendController {
  ImageSendController({
    required ManualDeliveryHost host,
    required ComposeGate gate,
    required ManualDelivery delivery,
    required ImagePickerPort picker,
    // owner 2026-07-27: the thumbnail encoder is a seam so no unit test needs a
    // real image codec — dart:ui's is unavailable in the plain test binding.
    ThumbnailEncoder? thumbnailEncoder,
    // 2026-07-29: same seam, same reason, for the over-budget rescue ladder.
    ImageDownscaler? downscaler,
    // RCA-v3: the http ingress seam (image_upload.dart). Tests pass a fake.
    ImageUploadPoster? uploadPoster,
    // owner 2026-08-01 cloud image policy: 「this delivery's live channel」.
    //
    // 🔴 A seam of its own, NOT `_host.lanImageIngress`. That one answers 「is
    // there an http ingress for pictures」 and is ALSO null when the session
    // holds no endpoint/token (link_recovery.dart `sessionLanIngress`) — so
    // `lanImageIngress == null` does not mean 「cloud」. Reading it as a channel
    // would be this repo's #1 bug shape (one value, two questions), and the
    // wrong answer would land exactly on owner's original-image rule.
    //
    // A closure rather than a captured value: the picker is a full-screen
    // activity that can sit open for minutes, so the channel has to be readable
    // AT SEND TIME, not at construction.
    ServerChannel? Function()? liveChannel,
    LiveConnection Function()? liveConnection,
    String? Function()? accountIdentity,
    // REQ-12-09 09-I/09-J — the ROW's picture store (outbox_blob_store.dart's
    // header: the bytes belong to the row, the queue is one user of them).
    //
    // 🔴 REQUIRED, WITH NO DEFAULT, for the reason Book 13 §7 F1 ② gives: a
    // nullable one would make `_saveLocal` skip the write and `sendStoredImage`
    // find nothing, and BOTH failures are silent — a light-note picture that
    // simply cannot be sent, with no error anywhere and no symbol to grep. The
    // one production call site passes the SAME object `ChatController.rowImages`
    // exposes, so this is one identity being handed over, not a second store.
    required OutboxBlobStore rowImages,
  }) : _liveChannel = liveChannel ?? _noChannel,
       _liveConnection = liveConnection,
       _accountIdentity = accountIdentity,
       _host = host,
       _gate = gate,
       _delivery = delivery,
       _picker = picker,
       _rowImages = rowImages,
       _thumbnail = thumbnailEncoder ?? encodeThumbnail,
       _downscaler = downscaler ?? downscalePngForSend,
       _uploadPoster = uploadPoster;

  final ManualDeliveryHost _host;
  final ComposeGate _gate;
  final ManualDelivery _delivery;
  final ImagePickerPort _picker;
  final OutboxBlobStore _rowImages;
  final ThumbnailEncoder _thumbnail;
  final ImageDownscaler _downscaler;
  final ImageUploadPoster? _uploadPoster;
  final ServerChannel? Function() _liveChannel;
  final LiveConnection Function()? _liveConnection;
  final String? Function()? _accountIdentity;

  /// The top progress bar's state; null = no image delivery in flight.
  ///
  /// ⚠️ RAW, REBUILD-TRIGGER/TESTS ONLY — the screen reads [progressOnScreen]
  /// (G-20 ⑥): this bar does NOT go through the banner table
  /// (`chat_flow_page.dart` binds it directly), so scoping the banner sources
  /// alone would leave it painting one instance's transfer on another's screen.
  final ValueNotifier<ImageSendProgress?> progress =
      ValueNotifier<ImageSendProgress?>(null);
  Timer? _progressAutoClear;

  /// 🔴 G-20 ⑥ — WHICH INSTANCE'S SCREEN the in-flight delivery belongs to.
  /// Stamped once per delivery (the null → non-null edge in [_setProgress]):
  /// stage updates belong to the SAME delivery, so re-stamping them would let a
  /// 20 s socket wait re-scope itself onto whatever screen the user switched to.
  String? _progressInstanceId;
  String? _progressRequestId;
  String? _progressEntryId;
  int? _progressBatchIndex;
  int? _progressBatchTotal;

  // Multi-image batch coordination state (`image_send_batch.dart`).
  bool _inBatchMode = false;
  bool _disposed = false;
  int _sendEpoch = 0;
  _BatchRun? _activeBatch;
  final Map<String, Completer<InjectResult?>> _socketVerdictWaiters =
      <String, Completer<InjectResult?>>{};
  final Map<String, String> _entryToRequestId = <String, String>{};
  final Map<String, String> _batchSummaryPendingEntryToReq = <String, String>{};
  final Map<String, InjectResult> _batchSettledVerdicts = <String, InjectResult>{};
  String? _batchSummaryInFlightEntryId;
  String? _batchSummaryInFlightReqId;
  Timer? _batchSummaryInFlightTimer;
  _BatchEmitResult? _lastBatchItemOutcome;
  Completer<InjectResult?>? _lastItemSocketWaiter;
  String? _lastItemRequestId;
  String? _lastItemEntryId;
  int _screenClosedSerial = 0;
  int _accountChangeSerial = 0;
  ImageBatchSummary? _batchSummary;
  String? _batchSummaryAccountId;
  ImageBatchFocusLostPrompt? _focusLostPrompt;

  /// End-of-batch failure/stop summary for the current screen/instance.
  ImageBatchSummary? get batchSummaryOnScreen => _batchSummaryOnScreenRouted(this);

  /// End-of-batch abort summary for [ConnectionsPage] (e.g. after closing
  /// `ChatFlowPage` mid-batch clears `connectedInstanceId`).
  ImageBatchSummary? get batchSummaryForConnections =>
      _batchSummaryForConnectionsRouted(this);

  /// Active focus-lost pause question for the current instance, if any.
  ImageBatchFocusLostPrompt? get focusLostPromptOnScreen =>
      _focusLostPromptOnScreenRouted(this);

  /// True when [prompt] is still the live paused focus-lost prompt (even if
  /// `deliveryInstanceId` cleared while the dialog was closing).
  bool isActiveFocusLostPrompt(ImageBatchFocusLostPrompt prompt) =>
      _focusLostPrompt == prompt;

  void dismissBatchSummary() {
    if (_batchSummary == null) return;
    _clearBatchSummaryState(this, notify: true);
  }

  /// Re-check active batch environment (computer, channel, account) when
  /// session or destination state changes.
  void checkActiveBatchEnvironment() => _checkActiveBatchEnvironmentRouted(this);

  /// Answer a focus-lost pause question (`continueBatch`: true to resume with
  /// remaining unstarted pictures, false to stop and leave them on the phone).
  void resolveFocusLostStop({required bool continueBatch}) =>
      _resolveBatchFocusLost(this, continueBatch: continueBatch);

  /// Stop any unstarted pictures in an active batch when the screen closes.
  void abortForScreenClose({bool deferNotify = false}) =>
      _abortActiveBatch(
        this,
        ImageBatchAbortReason.screenClosed,
        deferNotify: deferNotify,
      );

  /// Stop any unstarted pictures in an active batch when the account changes.
  void abortForAccountChange() =>
      _abortActiveBatch(this, ImageBatchAbortReason.accountChanged);

  /// The progress **for the instance whose screen is asking** — hidden while
  /// the transfer belongs to another instance's screen, never dropped (its own
  /// auto-clear / verdict still end it). Same `null == null` judgement as
  /// [failure].
  ImageSendProgress? get progressOnScreen =>
      progress.value == null || _progressInstanceId == _host.deliveryInstanceId
      ? progress.value
      : null;

  void _setProgress(ImageSendProgress? p) {
    if (_disposed) return;
    if (p == null) {
      _progressInstanceId = null;
      _progressRequestId = null;
      _progressEntryId = null;
      progress.value = null;
    } else {
      if (progress.value == null) {
        // G-20 ⑥: scope read at the START of the delivery (§2.5.1 fourth rule).
        _progressInstanceId = _host.deliveryInstanceId;
      }
      final int? idx = p.index ?? _progressBatchIndex;
      final int? tot = p.total ?? _progressBatchTotal;
      progress.value = ImageSendProgress(
        p.stage,
        fraction: p.fraction,
        index: (tot != null && tot > 1) ? idx : null,
        total: (tot != null && tot > 1) ? tot : null,
      );
    }
    _progressAutoClear?.cancel();
    _progressAutoClear = null;
    if (p != null && imageSendStageIsWaiting(p.stage)) {
      // Either wait ends outside this method (HTTP response / inject:result /
      // ManualDelivery's 20 s watchdog). The bar must not outlive them.
      _progressAutoClear = Timer(
        _delivery.resultTimeout,
        () => _setProgress(null),
      );
    }
  }

  /// Socket-path inject:result just wrote the row. Retreat the bar, note F3
  /// ack→visible latency, complete any waiting batch image step, and retire a
  /// watchdog banner that would otherwise contradict a late ✓.
  void onInjectSettled(
    InjectResult result,
    ManualDelivery delivery,
    int ackToVisibleMs,
  ) => _onInjectSettledRouted(this, result, delivery, ackToVisibleMs);

  /// Release the auto-clear timer + notifier (ChatController.dispose).
  void dispose() {
    _disposed = true;
    _abortActiveBatch(this, ImageBatchAbortReason.screenClosed);
    for (final Completer<InjectResult?> c in _socketVerdictWaiters.values) {
      if (!c.isCompleted) c.complete(null);
    }
    _socketVerdictWaiters.clear();
    _entryToRequestId.clear();
    _batchSettledVerdicts.clear();
    _batchSummaryPendingEntryToReq.clear();
    _batchSummaryInFlightEntryId = null;
    _batchSummaryInFlightReqId = null;
    _batchSummaryInFlightTimer?.cancel();
    _batchSummaryInFlightTimer = null;
    _progressAutoClear?.cancel();
    _progressAutoClear = null;
    progress.dispose();
  }

  bool _sending = false;

  /// True from the moment the picker opens until the frame is away. The tile
  /// goes inert for this so a second tap cannot race the first into a duplicate
  /// delivery.
  bool get isSending => _sending;

  ImageSendOutcome? _failure;

  /// 🔴 RV-97 (b) — WHICH INSTANCE'S SCREEN [_failure] IS NEWS FOR.
  ///
  /// `main.dart` builds ONE ChatController for the whole app, so this object
  /// outlives any single instance: owner's 0.2.35 screenshot showed a cloud-relay
  /// header with a banner naming a **LAN** address, i.e. a failure raised on the
  /// LAN instance still standing after switching to the relay one. Same defect
  /// class as RV-91 (「还有 N 条未投递」("still N undelivered") crossing instances), different banner —
  /// so it takes the same scope, `ManualDeliveryHost.deliveryInstanceId`.
  String? _failureInstanceId;

  /// 🔴 RV-97 ② — WHICH DELIVERY [_failure] IS ABOUT.
  ///
  /// Empty for failures with no delivery behind them (picker denied, over
  /// budget): nothing can ever contradict those. Non-empty for the transport
  /// outcomes, which CAN be contradicted — by the PC saying it pasted the
  /// picture after all. See [onInjectSettled].
  Set<String> _failureCoveredIds = const <String>{};

  /// The last image failure, held until dismissed (fail-loud) — **for the
  /// instance whose screen is asking**.
  ///
  /// A parked failure is not discarded when the user switches instances; it is
  /// simply not this screen's news. Coming back to that instance shows it again,
  /// which is exactly how RV-91's count behaves.
  ///
  /// ⚠️ `null == null` is a REAL match, not a wildcard: two cloud instances have
  /// no `connectedInstanceId` to tell apart, and the honest disposition there is
  /// to keep showing it rather than to hide a failure nobody has seen.
  ImageSendOutcome? get failure =>
      _failure == null || _failureInstanceId == _host.deliveryInstanceId
      ? _failure
      : null;

  void dismissFailure() {
    if (_failure == null) return;
    _failure = null;
    _failureCoveredIds = const <String>{};
    _failureInstanceId = null;
    _host.deliveryNotify();
  }

  /// Whether the 「+」 panel's image tile is live.
  ///
  /// Cloud / light note (`noPcTarget`): local noted save — no PC, no link required.
  /// Paired PC: still needs the compose link (there is nowhere to paste offline).
  bool get canSend =>
      !_sending && (_host.noPcTarget || _host.canCompose);

  /// Whether the original image may be OFFERED right now (owner 2026-08-01: LAN only).
  ///
  /// The panel asks this to decide between a tick box and a sentence explaining
  /// why there is none. It is the SAME expression [pickAndSend] enforces with,
  /// so the control and the rule cannot drift — but the panel's answer is
  /// advisory: the channel is re-read at send time, which is the one that binds.
  bool get canSendOriginal => imageOriginalAllowed(_liveChannel());

  /// Why the original image is not on offer, for the panel's explanation. Null ⇒ it IS on
  /// offer. Two values because the two need different sentences: 「云端不发原图」
  /// ("the cloud doesn't send the original image") tells the user to switch
  /// networks, 「还不知道走哪条」("we don't yet know which channel it's on") tells
  /// them to wait — and collapsing them would make the app assert 「你在云端」
  /// ("you're on the cloud") about a channel it could not read.
  ImageOriginalBlock? get originalBlock => switch (_liveChannel()) {
    ServerChannel.lan => null,
    ServerChannel.cloudRelay => ImageOriginalBlock.cloudChannel,
    null => ImageOriginalBlock.channelUnknown,
  };

  /// Pick a picture and either deliver it to the PC or save it as a local
  /// light-note row. Returns null on success OR on a user cancel (see the header:
  /// a cancel is not a failure), else the fail-loud reason — which is also
  /// parked on [failure] for the banner.
  /// [original] is passed per send, never remembered (owner 2026-08-01 chose
  /// 「每次发图时勾一下」("tick it each time you send a picture") over a settings
  /// switch, because a switch left on quietly
  /// eats the send budget forever). Nothing here stores it — the panel's tick
  /// box is rebuilt unticked every time the panel opens, so 「default off」 is
  /// structural rather than a value someone has to remember to reset.
  ///
  /// 🔴 [original] is a REQUEST, not a decision. The channel is re-read here and
  /// [imagePickSpecFor] overrides it on the cloud leg. The panel decides before
  /// the system picker opens — a full-screen activity that can sit there for
  /// minutes — so the channel it saw is not necessarily the channel this
  /// delivery leaves on. The last word has to be at send time.
  Future<ImageSendFailure?> pickAndSend({bool original = false}) =>
      _pickAndSendBatch(this, original: original);

  /// Cloud light note: pick → validate → local noted image row. Body + full
  /// argument: [imageSendSaveLocalNote] (this file is at the 800-line source
  /// cap).
  Future<ImageSendFailure?> _saveLocal(Uint8List bytes, String? thumbB64, {
    bool Function()? stillValid, void Function()? onAborted,
  }) => imageSendSaveLocalNote(this, bytes, thumbB64, stillValid: stillValid, onAborted: onAborted);

  /// REQ-12-09 09-J — deliver a picture this phone ALREADY has, as its OWN
  /// message and its OWN row. Body + full argument: [imageSendStoredPicture]
  /// (this file is at the 800-line source cap).
  Future<ImageSendFailure?> sendStoredImage(TimelineEntry note) =>
      imageSendStoredPicture(this, note);

  /// PH-5 — every way out of a send reports its first frame: a send that ends
  /// without reporting (an exception) releases its claim here, so a drain may
  /// send the picture. A no-op for a frame already reported.
  Future<ImageSendFailure?> _send(
    Uint8List bytes,
    String? thumbB64, {
    required bool original,
    OutboxDestination? expectedDest,
    String? expectedInstanceId,
    String? expectedAccount,
    bool Function()? stillValid,
  }) async {
    final List<String> claimed = <String>[];
    try {
      return await _sendClaiming(
        bytes,
        thumbB64,
        original: original,
        claimed: claimed,
        expectedDest: expectedDest,
        expectedInstanceId: expectedInstanceId,
        expectedAccount: expectedAccount,
        stillValid: stillValid,
      );
    } finally {
      for (final String id in claimed) {
        unawaited(_firstFrame(id, out: false));
      }
    }
  }

  Future<ImageSendFailure?> _sendClaiming(
    Uint8List bytes,
    String? thumbB64, {
    required bool original,
    required List<String> claimed,
    OutboxDestination? expectedDest,
    String? expectedInstanceId,
    String? expectedAccount,
    bool Function()? stillValid,
  }) async {
    final OutboxDestination? capturedDest =
        expectedDest ?? _host.outbox.captureRedeemableDestination();
    final String? intendedInstanceId =
        expectedInstanceId ?? _host.deliveryInstanceId;
    final String? startAccount = expectedAccount ?? _accountIdentity?.call();
    final bool startNoPcTarget = _host.noPcTarget;
    bool isAborted() =>
        _disposed ||
        (stillValid != null && !stillValid()) ||
        _accountIdentity?.call() != startAccount ||
        _host.noPcTarget != startNoPcTarget;
    if (isAborted()) return null;
    if (_destinationSwitchedForSend(this, capturedDest)) {
      _recordSingleTargetChangedAbort(this, intendedInstanceId, accountId: startAccount);
      return null;
    }

    final ({
      Uint8List sendBytes,
      ImagePayload? payload,
      ImageSendFailure? earlyFailure,
      bool aborted,
    }) prepared = await _prepareImagePayloadForSend(
      this,
      bytes,
      original: original,
      capturedDest: capturedDest,
      intendedInstanceId: intendedInstanceId,
      accountId: startAccount,
      isAborted: isAborted,
    );
    if (prepared.aborted) return null;
    if (prepared.payload == null) return prepared.earlyFailure;
    final Uint8List sendBytes = prepared.sendBytes;
    final ImagePayload payload = prepared.payload!;

    // In batch mode on the socket leg, prove the link before minting/enqueueing
    // so an abort during `ensureLink()` leaves zero phantom outbox items/rows.
    bool batchSocketLinkChecked = false;
    bool batchSocketLinkOk = true;
    if (_inBatchMode && _host.lanImageIngress == null) {
      _setProgress(const ImageSendProgress(ImageSendStage.uploading));
      batchSocketLinkOk = await _delivery.ensureLink();
      batchSocketLinkChecked = true;
      if (isAborted() || _destinationSwitchedForSend(this, capturedDest)) {
        return null;
      }
    }

    // The timeline is the source of truth: the delivery gets its row BEFORE
    // the emit, so the truth has somewhere to land the instant it returns
    // (D10). `source_text` is the descriptor; thumbnail identifies the frame.
    // owner 2026-08-01 amendment: `enqueueImage` keeps delivered bytes on disk.
    final String requestId = _delivery.mintRequestId('i');
    final TimelineEntry entry = _delivery.buildDeliveryRow(
      clientId: requestId,
      text: payload.label,
      entryType: TimelineEntry.kImage,
      thumbB64: thumbB64,
    );
    _lastItemRequestId = requestId;
    _lastItemEntryId = entry.id;
    _lastBatchItemOutcome = null;
    _lastItemSocketWaiter = null;
    _progressRequestId = requestId;
    _progressEntryId = entry.id;

    // write-to-disk-before-sending (RV-60 / RCA-v3): persist compressed bytes
    // before emitting; null return degrades durability rather than refusing.
    // For single pictures, let PC switch during enqueue/ensureLink freeze PC-A
    // so existing durable-hold and non-durable `pcUnreachable` contracts hold.
    bool shouldCancelPersist() => _inBatchMode
        ? (isAborted() || _destinationSwitchedForSend(this, capturedDest))
        : isAborted();
    claimed.add(requestId);
    final OutboxItem? queued = await _host.outbox.enqueueImage(
      requestId: requestId,
      entryId: entry.id,
      bytes: sendBytes,
      imageMime: payload.mime.wire,
      extension: imageBlobExtension(payload.mime),
      label: payload.label,
      mode: entry.mode.name,
      createdAt: entry.createdAt,
      thumbB64: thumbB64,
      deviceLabel: cachedDeviceLabel(),
      firstFrameByCaller: true,
      destination: capturedDest,
      cancelIf: shouldCancelPersist,
    );
    if (shouldCancelPersist()) {
      await _retireAbortedBeforeSend(
        this,
        requestId: requestId,
        entryId: entry.id,
        claimed: claimed,
      );
      return null;
    }
    diag('image.enqueued', <String, Object?>{
      'request_id': requestId,
      'durable': queued != null,
      'bytes': sendBytes.length,
    });
    final OutboxDestination? frozenDest = queued?.destination ?? capturedDest;
    if (_releaseIfAlreadySettled(this, entry.id, requestId, durable: queued != null)) {
      return null;
    }

    InjectRequestPayload buildRequest(String? targetPcId) =>
        _buildImageInjectRequest(
          requestId: requestId,
          entry: entry,
          payload: payload,
          targetPcId: targetPcId,
        );

    final ({bool send, String? pcId, ImageSendFailure? failure}) preCheck =
        _imageResolveFirstFrameTarget(
          this,
          frozenDest,
          requestId,
          entry: entry,
          durable: queued != null,
          instanceId: intendedInstanceId,
        );
    if (!preCheck.send) return preCheck.failure;

    // RCA-v3: on LAN, upload via HTTP POST to avoid background-severed TCP.
    final LanImageIngress? ingress = _host.lanImageIngress;
    if (ingress != null) {
      return imageSendViaHttp(
        this,
        ingress,
        entry,
        buildRequest(preCheck.pcId),
        durable: queued != null,
        destination: frozenDest,
        instanceId: intendedInstanceId,
        isAborted: _inBatchMode ? shouldCancelPersist : isAborted,
      );
    }

    // Cloud relay socket path: prove link with heartbeat before emitting.
    final bool linkOk;
    if (batchSocketLinkChecked) {
      linkOk = batchSocketLinkOk;
    } else {
      _setProgress(const ImageSendProgress(ImageSendStage.uploading));
      linkOk = await _delivery.ensureLink();
    }
    if (shouldCancelPersist()) {
      await _retireAbortedBeforeSend(
        this,
        requestId: requestId,
        entryId: entry.id,
        claimed: claimed,
      );
      return null;
    }
    if (_releaseIfAlreadySettled(this, entry.id, requestId, durable: queued != null)) {
      return null;
    }
    final ({bool send, String? pcId, ImageSendFailure? failure}) postCheck =
        _imageResolveFirstFrameTarget(
          this,
          frozenDest,
          requestId,
          entry: entry,
          durable: queued != null,
          instanceId: intendedInstanceId,
        );
    if (!postCheck.send) return postCheck.failure;
    if (!linkOk) {
      unawaited(_firstFrame(requestId, out: false));
      if (!_host.store.isDisposed) {
        _host.store.applyInjectResult(
          correlationId: entry.id,
          ok: false,
          failureReason: kRowLinkDownCode,
        );
      }
      return _raise(
        ImageSendFailure.linkDown,
        covers: <String>{requestId, entry.id},
        instanceId: intendedInstanceId,
      );
    }
    final LanImageIngress? postLinkIngress = _host.lanImageIngress;
    final InjectRequestPayload request = buildRequest(postCheck.pcId);
    if (postLinkIngress != null) {
      return imageSendViaHttp(
        this,
        postLinkIngress,
        entry,
        request,
        durable: queued != null,
        destination: frozenDest,
        instanceId: intendedInstanceId,
        isAborted: _inBatchMode ? shouldCancelPersist : isAborted,
      );
    }
    final Completer<InjectResult?>? waiter =
        _inBatchMode ? Completer<InjectResult?>() : null;
    if (waiter != null) {
      _activeBatch?.inFlightRequestId = requestId;
      _activeBatch?.inFlightEntryId = entry.id;
      _activeBatch?.activeItemWireSent = true;
      _socketVerdictWaiters[requestId] = waiter;
      _lastItemSocketWaiter = waiter;
      _entryToRequestId[entry.id] = requestId;
    }
    final bool ok = _gate.emitInject(request);
    unawaited(_firstFrame(requestId, out: ok));
    if (!ok) {
      _activeBatch?.inFlightRequestId = null;
      _activeBatch?.inFlightEntryId = null;
      _activeBatch?.activeItemWireSent = false;
      _socketVerdictWaiters.remove(requestId);
      if (identical(_lastItemSocketWaiter, waiter)) {
        _lastItemSocketWaiter = null;
      }
      _entryToRequestId.remove(entry.id);
      if (!_host.store.isDisposed) {
        _host.store.applyInjectResult(
          correlationId: entry.id,
          ok: false,
          failureReason: kRowWireEmitFailedCode,
        );
      }
      return _raise(
        ImageSendFailure.wireFailed,
        covers: <String>{requestId, entry.id},
        instanceId: intendedInstanceId,
      );
    }
    final bool alreadySettled = _imageEmitAlreadySettled(
      this,
      entryId: entry.id,
      requestId: requestId,
      durable: queued != null,
      waiter: waiter,
    );
    if (!alreadySettled) {
      _delivery.armInFlight(
        requestId,
        <String>[entry.id],
        raiseOnTimeout: !_inBatchMode,
      );
      _setProgress(const ImageSendProgress(ImageSendStage.waitingSocketAck));
    }
    _failure = null;
    return null;
  }

  /// NR-292 — tell the queue how this send's own first frame ended (see
  /// `DeliveryOutbox.firstFrameOutcome`). Also used by the HTTP leg.
  Future<void> _firstFrame(String requestId, {required bool out}) =>
      _host.outbox.firstFrameOutcome(requestId, out: out);

  /// Park a fail-loud outcome.
  ///
  /// [covers] names the delivery this outcome is about (`request_id` + the row
  /// id), so [onInjectSettled] can retire the banner if that delivery later
  /// lands — the other half of the red line 「没有静默失败」("no silent failure"):
  /// **must not say a thing that succeeded never happened**. Omit it
  /// only where there is no delivery to name.
  ImageSendFailure? _raise(
    ImageSendFailure reason, {
    String? detail,
    int? retryAfterMs,
    Set<String> covers = const <String>{},
    Object? instanceId = _unsetFailureInstance,
  }) {
    if (_disposed) return reason;
    if (_inBatchMode) {
      _host.deliveryNotify();
      return reason;
    }
    _failure = ImageSendOutcome(
      reason: reason,
      detail: detail,
      retryAfterMs: retryAfterMs,
    );
    _failureCoveredIds = covers;
    _failureInstanceId = identical(instanceId, _unsetFailureInstance)
        ? _host.deliveryInstanceId
        : instanceId as String?;
    _host.deliveryNotify();
    return reason;
  }
}
