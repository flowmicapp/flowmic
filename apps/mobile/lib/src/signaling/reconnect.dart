// SPEC-REF:
//   docs/rebuild/08-MOBILE-SPEC.md §4 (reconnect ladder 1→2→4→8→16→30 s;
//     5 s stability threshold before backoff resets; on the connected rising
//     edge that FOLLOWS a drop: re-emit mobile:reconnect once per span and,
//     once its ack lands, replay the 30 s ring buffer; AUTH_TOKEN_INVALID →
//     stop the storm)
//   docs/archive/strategy/2026-07-25-full-gap-audit/03-MOBILE.md GA-04M (replay order)
//   packages/protocol/src/constants.ts AUDIO_DEFAULTS (backoff / grace)
//   13-LESSONS-LEARNED §2 (F-2130 flap guard, F-2124 rejoin-once)
//
// ReconnectCoordinator owns the connection-level reconnect policy. socket.io's
// built-in reconnect is disabled in SocketCore so the policy lives here in one
// explicit ladder. On a successful reconnect it re-joins the room and THEN
// replays the mobile ring buffer (via `bufferedChunksProvider`) so the server —
// whose audio session outlives the socket for a 30 s grace (GA-04) — resumes
// losslessly. Replaying before the rejoin ack (the pre-GA-04M order) fed a
// room-less socket, so every buffered frame was dropped server-side.
//
// Ported from legacy signaling/reconnect.dart. Replay uses AudioEmitter (the
// FlowMicEvents.audioChunk constant), never a literal event name.

import 'dart:async';

import 'package:flutter/foundation.dart';

import '../audio/audio_emitter.dart';
import '../audio/replay_ownership.dart';
import '../diag/diag_log.dart' show diag;
import '../session/replica_lag_window.dart';
import 'http_endpoint.dart' show secureDialUrl;
import 'network_watch.dart';
import 'node_labels.dart';
import 'server_capabilities.dart';
import 'target_caps.dart';
import 'socket_core.dart';

typedef BufferedChunksProvider = List<Map<String, Object?>> Function();

/// Invoked once per reconnect span on the `connected` rising edge that FOLLOWS
/// a drop (never on the initial cold connect). The composition root supplies a
/// callback that re-emits `mobile:reconnect` with the stored token so the
/// server re-establishes roomUuid for this socket — without it the socket is
/// "connected-but-dead" (room-less) and audio is dropped server-side.
///
/// The returned future must complete only once that ack has round-tripped: the
/// ring-buffer replay is chained onto it (GA-04M).
typedef RejoinCallback = Future<void> Function();

/// Predicate deciding whether a given disconnected/error status warrants a
/// reconnect attempt. The composition root returns false on an
/// AUTH_TOKEN_INVALID handshake reject so a dead token does not trigger an
/// infinite reconnect storm. Defaults to always-reconnect.
typedef ReconnectPredicate = bool Function();

/// B4-15 — asked before each rung: 「这个地址还是最好的那个吗」("is this address
/// still the best one").
///
/// A PC with several NICs is reachable at different addresses from different
/// networks, and the ladder without this can only ever re-dial the ONE address
/// pairing happened to record — so a phone whose route changed re-tries a dead
/// host forever while the same PC answers next door.
///
/// Contract, and it is narrow on purpose:
///   · return `null` (or [current], or empty) ⇒ nothing changes, and that is the
///     default for every caller that does not supply one;
///   · a non-null answer REPLACES the ladder's url, so it must name the SAME
///     machine. The resolver owns that guarantee — see
///     `PttSession._resolveReconnectUrl`, which refuses unless [current] is one
///     of the pairing's own recorded candidates (never allow crosstalk — 绝不许串号).
typedef DialUrlResolver = Future<String?> Function(String current);

class ReconnectCoordinator {
  ReconnectCoordinator({
    required this.transport,
    required this.bufferedChunksProvider,
    this.initialBackoff = const Duration(seconds: 1),
    this.maxBackoff = const Duration(seconds: 30),
    this.maxAttempts = 0,
    this.stableThreshold = const Duration(seconds: 5),
    ReconnectPredicate? shouldReconnect,
    RejoinCallback? onReconnected,
    this.dialUrlResolver,
    this.replayGate,
    String? url,
    String? token,
    String? pinFingerprint,
  }) : _shouldReconnect = shouldReconnect ?? _alwaysReconnect,
       _onReconnected = onReconnected,
       _url = url,
       _token = token,
       _pin = pinFingerprint;

  static bool _alwaysReconnect() => true;

  final SocketTransport transport;
  final BufferedChunksProvider bufferedChunksProvider;
  final Duration initialBackoff;
  final Duration maxBackoff;
  final int maxAttempts;

  /// How long a `connected` edge must SURVIVE before the backoff counter is
  /// reset to 0. A flapping link never clears this window, so its `_attempt`
  /// keeps climbing toward [maxBackoff] instead of snapping back to the 1 s
  /// rung — the mobile stops storming reconnects.
  final Duration stableThreshold;

  final ReconnectPredicate _shouldReconnect;
  final RejoinCallback? _onReconnected;

  /// B4-15 — optional per-rung address chooser. `null` (the default, and what
  /// every existing harness constructs) means the ladder re-dials [url] exactly
  /// as it always has.
  final DialUrlResolver? dialUrlResolver;

  String? _url;
  String? _token;

  /// D2LAN-B3 — this pairing's pinned SPKI fingerprint, or null when the pairing
  /// is not pinned (every relay pairing, every pre-D2-LAN row, every sidecar
  /// serving plain).
  ///
  /// 🔴 WHY THE LADDER NEEDS ITS OWN COPY, and what it cost not to have one.
  /// `pair()` / `resumePairing()` each dial ONCE, with the pin, and then hand the
  /// address to this class — which re-dialled it for the rest of the session with
  /// no pin at all. On a pinned pairing that is not 「稍微弱一点」("a little bit
  /// weaker"), it is a dial
  /// that CANNOT SUCCEED: without a pin `SocketCore.connect` installs no
  /// `webSocketConnector`, socket_io_client falls through to
  /// `io.WebSocket.connect` with no `customClient`, and the self-signed sidecar
  /// certificate is rejected by the system trust store — `HandshakeException`,
  /// every rung, forever. The user's only way back was to re-tap the PC by hand
  /// (`resumePairing`, which does pass it).
  ///
  /// ⚠️ It is a SEPARATE field from [_token] and not derived from it: the token
  /// says 「我是谁」("who I am") and the pin says 「你是谁」("who you are").
  /// Clearing one must not clear the
  /// other, which is why [configure] carries `replacePin` alongside
  /// `replaceToken` instead of one flag for both.
  String? _pin;
  StreamSubscription<SocketStatus>? _sub;
  Timer? _timer;
  Timer? _stableTimer;

  int _attempt = 0;
  bool _running = false;

  /// One-shot latch for the 「非正数退避」 diag line in [_backoffFor]. A delay
  /// that is not positive can only come from a bad [initialBackoff], i.e. from
  /// a caller, so it must be SAID — but a ladder is a loop, and a line printed
  /// on every rung is a line nobody reads.
  bool _loggedNonPositiveBackoff = false;
  bool _rejoinInFlight = false;
  bool _droppedSinceConnect = false;

  /// Previous published status, so a `connecting` edge can be read for what it
  /// is: coming down from `connected` means our socket was REPLACED, while
  /// coming up from `disconnected` is just an ordinary dial. See [_onStatus].
  SocketStatus? _lastSeen;

  /// Replay log for tests: each entry is the chunk payload re-emitted.
  final List<Map<String, Object?>> replayed = [];

  /// True while the coordinator is actively trying to bring the connection back
  /// (a reconnect attempt is pending or in flight). The network-status
  /// indicator reads this for the yellow "reconnecting" state.
  final ValueNotifier<bool> reconnecting = ValueNotifier<bool>(false);

  /// NR-96-E2 — the number of the rung most recently scheduled, for the link
  /// banner's 「attempt n」. Written in ONE place ([_scheduleReconnect]). It
  /// answers 「which attempt」 only, never 「is the link up」 — that is
  /// [reconnecting]; a reader shows it only while [reconnecting] is true.
  final ValueNotifier<int> scheduledAttempt = ValueNotifier<int>(0);

  int get attempts => _attempt;
  bool get isRunning => _running;
  String? get token => _token;
  String? get url => _url;

  /// Which relay NODE answered the last ack — `srvny`, `srvjp`.
  ///
  /// 🔴 It lives beside [url] because it is the same question at a coarser
  /// grain — 「where am I dialling」 — and NOT on `PttSession`, which is at the
  /// 800-line cap and would have had to give something else up to hold two
  /// display fields.
  ///
  /// 🔴 THE NODE THAT ANSWERED, never the PC's `home_node`. Those are two
  /// questions, and a badge drawn from the second would show where the PC is
  /// while this phone is somewhere else — which is precisely the state a user
  /// needs to be able to see. Null on LAN and on a single-node deployment;
  /// absence is the honest answer and `NodeBadge` refuses to draw it.
  final ValueNotifier<String?> node = ValueNotifier<String?>(null);

  /// The operator's `id → short` labels (`us` / `asia`); see node_labels.dart.
  final NodeLabels nodeLabels = NodeLabels();

  /// Which node the PAIRED PC lives on — `pc_devices.home_node`, from the ack.
  ///
  /// 🔴 A DIFFERENT QUESTION FROM [node], and the presence probe needs this one:
  /// [node] is where THIS PHONE is, and asking that node about a PC on another
  /// one gets a truthful 「not in my room」 about a computer that is running.
  /// Rooms are per-process (server-core room/store.ts).
  final ValueNotifier<String?> pcHomeNode = ValueNotifier<String?>(null);

  /// 2026-08-31 — has this app run already chosen a node for a session that has
  /// no PC to follow? See node_self_select.dart.
  ///
  /// ⚠️ ONCE PER RUN, matching the desktop's 「startup, and a reconnect after a
  /// network change」. The choice costs three sequential requests per node on a
  /// radio: doing it on every reconnect ack would turn a routing decision into a
  /// battery report, and re-deciding mid-session is how a selector becomes a
  /// flapper — the reason `STICKY_MARGIN_MS` exists on the desktop side.
  ///
  /// 🔴 It lives HERE and not on `PttSession` for two reasons, and the second is
  /// the load-bearing one: `ptt_session.dart` is at the 800-line cap, and 「which
  /// node is this connection on」 is already this class's subject ([node],
  /// [pcHomeNode], [nodeLabels], `url`). A latch about node choice sitting next
  /// to the mic state would be a second place to look for one fact.
  bool selfNodeChoiceMade = false;

  /// 🔴 P0 one-shot pairing — 「is the token this ladder dials with newer than a
  /// replica may know」 (session/replica_lag_window.dart holds the whole
  /// argument, the derivation of its 75 s, and the two writers).
  ///
  /// It lives HERE for the same reason [selfNodeChoiceMade] does, and the reason
  /// is not shelf space: this class OWNS the credential ([_token],
  /// `configure(replaceToken:)`) and it owns the hop that carries that credential
  /// to a node which has never seen it ([configure] + the disconnect in
  /// `_followNodeIfMisplaced`). Both events that can open the window are already
  /// this object's business, and `ptt_session.dart` — where a session fact would
  /// otherwise go — is at the 800-line cap.
  final ReplicaLagWindow lagWindow = ReplicaLagWindow();

  /// Was the accepted ack behind the LAST [PttSession.roomJoins] edge already at
  /// the PC's home node (`settledAtHomeNode`, node_follow.dart)?
  ///
  /// 🔴 TRUE UNTIL AN ACK SAYS OTHERWISE, and that default is the safety
  /// argument rather than optimism: every single-node deployment — which is
  /// every installation that exists today — never carries the two node fields at
  /// all, so 「no information」 has to mean 「nothing to wait for」 or the pairing
  /// confirmation would hang on a fact nobody is ever going to send. False is
  /// produced by exactly one input: an ack whose `home_node` names a node other
  /// than the one that answered.
  ///
  /// Sole writer: [noteJoinAtHomeNode], called from `PttSession.noteRoomJoined`
  /// so the verdict is recorded IMMEDIATELY BEFORE the edge it describes —
  /// `roomJoins` notifies synchronously, so a subscriber reading this field must
  /// be reading this join's answer and not the previous one's.
  bool get lastJoinAtHomeNode => _lastJoinAtHomeNode;
  bool _lastJoinAtHomeNode = true;

  void noteJoinAtHomeNode(bool atHomeNode) => _lastJoinAtHomeNode = atHomeNode;

  /// Card PR-1 — what the LAST accepted pair / reconnect ack said this server
  /// can do (`04 SPEC §3.3-a (c)`).
  ///
  /// 🔴 READ-ONLY AND WITH NO CONSUMER YET — it is **consumed by card RC-1**,
  /// the recovery queue, which fails CLOSED when the bits are missing. Parsing
  /// it now keeps RC-1 from having to change the wire and the policy in one
  /// commit; if RC-1 does not land, this should be deleted rather than left.
  ///
  /// 🔴 It lives HERE and not on `PttSession` for the same two reasons
  /// [selfNodeChoiceMade] and [lagWindow] do, and the second is the load-bearing
  /// one: "what did the server that answered say about itself" is already this
  /// class's subject ([node], [pcHomeNode]), and `ptt_session.dart` is at the
  /// 800-line cap.
  ///
  /// A FRESH ack REPLACES it — never merged. The phone may have hopped to a
  /// different node, and two nodes are two servers; unioning their claims would
  /// let a capability follow the phone to a machine that never made it.
  /// Sole writer: [noteServerCapabilities].
  ServerCapabilities get serverCapabilities => _serverCapabilities;
  ServerCapabilities _serverCapabilities = const ServerCapabilities.unknown();

  /// Card RC-1a (audit P1-2) - asked immediately before the ring replay: may
  /// this coordinator re-emit the buffered chunks, or does something else own
  /// them? Null (the default, and every build today) means 「as before」.
  ///
  /// WIRED BY: `PttSession`'s constructor. See audio/replay_ownership.dart for
  /// the two states it refuses in and why neither is a delete criterion.
  final ReplayRefusal? Function()? replayGate;

  /// Sole writer for [serverCapabilities], called from the two ack legs.
  void noteServerCapabilities(Object? ack) {
    _serverCapabilities = parseServerCapabilities(ack);
  }

  /// card S2-01 — what the TARGET at the other end can receive, read off the
  /// same two acks and kept beside [serverCapabilities] for the same reason
  /// (this class's subject is 「what the connection that just answered said」).
  ///
  /// 🔴 A DIFFERENT QUESTION FROM [serverCapabilities], which is why it is a
  /// different field: that one is about the SERVER and is identical for every
  /// pairing on a node; this one is about the PC (or browser room) and is per
  /// pairing. They also fail in opposite directions — see target_caps.dart.
  ///
  /// A FRESH ack REPLACES it, never merges, exactly as above: the target may
  /// have been replaced between two acks, and a capability that survived the
  /// connection that declared it is a claim nobody present has made.
  ///
  /// ⚠️ STORED, NOT YET ACTED ON. The image UI that asks before sending is card
  /// S3-02; nothing in production reads this today, and it ships now so the
  /// phone can see the answer before it has to use it.
  TargetCaps get targetCaps => _targetCaps;
  TargetCaps _targetCaps = const TargetCaps.undeclared();

  /// Sole writer for [targetCaps], called from the same two ack legs.
  void noteTargetCaps(Object? ack) {
    _targetCaps = parseTargetCaps(ack);
  }

  /// Single writer for all three, called from the reconnect and pair ack legs.
  void noteAnsweringNode(String? id, {String? endpoint, String? homeNode}) {
    final String t = (id ?? '').trim();
    node.value = t.isEmpty ? null : t;
    final String h = (homeNode ?? '').trim();
    pcHomeNode.value = h.isEmpty ? null : h;
    if (t.isNotEmpty && endpoint != null && endpoint.isNotEmpty) {
      unawaited(nodeLabels.ensureLoaded(endpoint));
    }
  }

  /// D2LAN-B3 — `replacePin` is the same 「null 是一个答案」("null is itself an
  /// answer") discipline `replaceToken` already carries, and it is load-bearing
  /// in the UNPINNED direction: a session that pairs a LAN PC (pinned) and then
  /// a relay instance (never pinned) must LOSE the pin, or the ladder would
  /// re-dial the relay holding the previous PC's key — the exact
  /// 「上一台机器的钥匙拿来对这一台」("using the previous machine's key against
  /// this one") failure `clearConnectedInstance` clears `_lanPin` to avoid.
  void configure({
    String? url,
    String? token,
    bool replaceToken = false,
    String? pinFingerprint,
    bool replacePin = false,
  }) {
    if (url != null) _url = url;
    if (replaceToken || token != null) _token = token;
    if (replacePin || pinFingerprint != null) _pin = pinFingerprint;
  }

  /// owner 2026-09-17 — drop the address, token and pin of a session that is
  /// OVER and must leave nothing behind (the ephemeral site-demo session,
  /// design §5). Refused while running: a running ladder re-dials [url] on the
  /// next rung, and a null there would be a silent stop dressed as a cleanup —
  /// stop it first (`stop()`), which is the order `_dropLink` already keeps.
  ///
  /// ⚠️ Not called by any persistent-pairing path on purpose: those hand the
  /// next pair/resume a `replaceToken: true` configure, and a remembered PC's
  /// credentials outliving one visit is the design (the instance list re-dials
  /// them). The one production caller is `clearConnectedInstanceRouted`
  /// (ptt/ptt_resume.dart), under `ephemeralSession`.
  void forgetCredentials() {
    if (_running) {
      throw StateError('forgetCredentials() while the ladder is running');
    }
    _url = null;
    _token = null;
    _pin = null;
  }

  /// B1 (2026-08-18) — 「手机的网络回来了」 as a reason to stop waiting.
  ///
  /// Attached once at the composition root (`main.dart`), not passed to the
  /// constructor, because [PttSession] builds this object and both that file and
  /// main.dart are at their line caps. The subscription's lifetime follows
  /// [start] / [stop] like [_sub] does: a phone resting on the instance list has
  /// no room to dial into, so a kick there would be a dial with nowhere to go.
  NetworkWatch? _networkWatch;
  StreamSubscription<void>? _netSub;

  void attachNetworkWatch(NetworkWatch watch) {
    _networkWatch = watch;
    if (_running) _listenNetwork();
  }

  void _listenNetwork() {
    _netSub ??= _networkWatch?.returned.listen(
      (_) => kickNow(reason: 'network-returned'),
    );
  }

  /// 🔴 Dial NOW instead of waiting out the rung this ladder is currently
  /// serving — the one thing it could never be told.
  ///
  /// The ladder is a pure timer: it computes 1→2→4→8→16→30 s from how many
  /// attempts have failed, and **nothing could ever tell it that the world
  /// changed underneath**. So a phone that came out of a lift, or moved off a
  /// dead Wi-Fi, sat there for up to 30 s more — on top of socket.io's own
  /// drop detection (`pingInterval` 10 s + `pingTimeout` 20 s). Backing out to
  /// the instance list and tapping the row dials immediately, which is precisely
  /// why owner's recovery ritual became 「退出再进来」 ("back out and come in
  /// again").
  ///
  /// 🔴 EVERY GUARD HERE IS A REFUSAL TO PAPER OVER SOMETHING ELSE:
  ///   · not running ⇒ the ladder was stopped ON PURPOSE (a dead token; that
  ///     path belongs to the explicit re-pair flow). Dialling here would be a
  ///     button that cannot succeed;
  ///   · already connected ⇒ nothing to do, and re-dialling a live socket is the
  ///     F-5 capsule-flicker defect on purpose;
  ///   · a dial already in flight ⇒ `SocketCore.connect` supersedes the live
  ///     adapter, so kicking now would make the ladder chase its own tail (the
  ///     comment atop `SocketCore.connect` records what that cost).
  ///
  /// ⚠️ `_attempt = 0` is not optimism, it is arithmetic: the pending delay was
  /// computed for a world that no longer exists. If THIS dial fails, the ladder
  /// resumes from rung 1 — a failed kick cannot storm.
  ///
  /// [reason] only reaches the forensic line; it is never a criterion.
  void kickNow({required String reason}) {
    final SocketStatus status = transport.currentStatus;
    final bool act = _running &&
        _shouldReconnect() &&
        status != SocketStatus.connected &&
        status != SocketStatus.connecting &&
        status != SocketStatus.reconnecting;
    diag('reconnect.kick', <String, Object?>{
      'reason': reason,
      'acted': act,
      'running': _running,
      'status': status.name,
      'attempt_was': _attempt,
    });
    if (!act) return;
    _timer?.cancel();
    _timer = null;
    _attempt = 0;
    _scheduleReconnect(delayOverride: Duration.zero);
  }

  void start() {
    if (_running) return;
    _running = true;
    _attempt = 0;
    _droppedSinceConnect = false;
    _listenNetwork();
    // Seed from the transport instead of `null`: we very often attach to a link
    // that is ALREADY up. `PttSession.resumePairing` connects first and starts
    // the coordinator second, so a `null` seed makes the first edge we observe
    // unreadable — and the one that matters most (connected → connecting, i.e.
    // 「我们的 socket 被换掉了」("our socket got swapped out")) would be mistaken
    // for an ordinary cold dial,
    // leaving the new socket connected-but-room-less. Asking the transport what
    // it is doing right now costs nothing and is never a guess.
    _lastSeen = transport.currentStatus;
    _sub = transport.status.listen(_onStatus);
  }

  Future<void> stop() async {
    _running = false;
    _timer?.cancel();
    _timer = null;
    _stableTimer?.cancel();
    _stableTimer = null;
    reconnecting.value = false;
    // The network subscription follows this lifetime, not the process's: a phone
    // resting on the instance list has no room to dial into, so a kick there
    // would be a dial with nowhere to go. [attachNetworkWatch] keeps the watch
    // itself, so the next [start] re-listens without re-attaching.
    //
    // 🔴 NULLED **BEFORE** THE AWAIT, exactly as `_sub` is three lines below,
    // and it is not a style choice. Written the other way round — `await
    // cancel()` first — the field is still non-null for one microtask, and
    // `_listenNetwork`'s `??=` reads that as 「已经在听了」("already listening")
    // ⇒ a `stop(); start();` pair inside a single turn silently ends with NO
    // network subscription at all. Measured: the watch's own stream still
    // delivered (a probe listener saw the event) while the ladder heard nothing,
    // which is the worst shape of all — the wiring looks alive from outside.
    final StreamSubscription<void>? net = _netSub;
    _netSub = null;
    await net?.cancel();
    final StreamSubscription<SocketStatus>? subscription = _sub;
    _sub = null;
    await subscription?.cancel();
  }

  /// Fire the rejoin callback at most once per in-flight span, THEN replay the
  /// ring buffer. If a rapid flap re-enters before the prior re-join future
  /// resolves, skip — otherwise stacked callbacks emit `mobile:reconnect`
  /// repeatedly while a single ack is still pending.
  ///
  /// GA-04M — the ORDER is the whole point. The server only (re)establishes this
  /// socket's auth + roomUuid inside its `mobile:reconnect` handler, so buffered
  /// chunks emitted before that ack land on a room-less socket and are dropped
  /// server-side without a trace. The rejoin future completes when the ack has
  /// round-tripped (mobile_reconnect_flow awaits it with a 5 s timeout), so
  /// replaying in its continuation is the earliest moment a chunk has a host.
  /// A rejected rejoin does not throw — it completes false — so the ladder's
  /// next rung retries; the ring buffer holds 30 s and nothing is discarded.
  void _fireRejoin() {
    final RejoinCallback? rejoin = _onReconnected;
    if (rejoin == null) {
      // No rejoin configured (the socket never left a room, or a unit harness):
      // there is no ack to wait for, so the ordering constraint is vacuous.
      _replayBuffered();
      return;
    }
    if (_rejoinInFlight) return;
    _rejoinInFlight = true;
    unawaited(
      rejoin()
          .then((_) => _replayBuffered())
          .catchError((Object _) {})
          .whenComplete(() => _rejoinInFlight = false),
    );
  }

  void _onStatus(SocketStatus s) {
    if (!_running) return;
    final SocketStatus? prev = _lastSeen;
    _lastSeen = s;
    if (s == SocketStatus.connecting || s == SocketStatus.reconnecting) {
      // 🔴 2026-08-03 (F-5, capsule flicker / 胶囊闪动) — 「有人正在把链路拉
      // 起来」("someone is in the process of bringing the link back up"), this
      // is NOT a disconnect.
      // Two facts follow from a connected → connecting edge, and only one of them
      // used to be acted on correctly:
      //   · the old socket is gone, so the NEXT connected edge lands on a
      //     room-less socket and must re-join (the server only (re)sets roomUuid
      //     inside its mobile:reconnect handler) ⇒ arm _droppedSinceConnect;
      //   · a dial is ALREADY in flight ⇒ scheduling a rung here would make the
      //     ladder chase its own tail. That is precisely what it did: see the
      //     comment atop SocketCore.connect().
      if (prev == SocketStatus.connected) {
        _droppedSinceConnect = true;
        _stableTimer?.cancel();
        _stableTimer = null;
      }
      return;
    }
    if (s == SocketStatus.connected) {
      // Do NOT reset the backoff counter on the raw `connected` edge — a
      // flapping link that connects then instantly re-drops would otherwise
      // keep snapping back to the 1 s rung and storm reconnects. Defer the
      // reset behind a stability window.
      _stableTimer?.cancel();
      _stableTimer = null;
      if (_attempt > 0) {
        _stableTimer = Timer(stableThreshold, () {
          _stableTimer = null;
          _attempt = 0;
        });
      }
      reconnecting.value = false;
      // The server only (re)sets roomUuid inside its mobile:reconnect/pair
      // handlers — never in the handshake middleware. So on a reconnect rising
      // edge (one that follows a drop, not the cold connect) we must re-join
      // the room or the socket is connected-but-dead. Fire once per span; the
      // ring-buffer replay runs INSIDE that callback, after the ack (GA-04M).
      // A cold connect replays nothing: there is no server session to resume,
      // and re-pushing a stale buffer into a brand-new pairing would be a lie.
      if (_droppedSinceConnect) {
        _droppedSinceConnect = false;
        _fireRejoin();
      }
      return;
    }
    if (s == SocketStatus.disconnected || s == SocketStatus.error) {
      _stableTimer?.cancel();
      _stableTimer = null;
      _droppedSinceConnect = true;
      // A dead-token handshake reject (AUTH_TOKEN_INVALID) must NOT trigger
      // auto-reconnect — that path is owned by the explicit re-pair flow.
      if (!_shouldReconnect()) {
        _running = false;
        reconnecting.value = false;
        return;
      }
      _scheduleReconnect();
    }
  }

  /// The rung delay for a 1-based [attempt]: 1→2→4→8→16→30 s by default, then
  /// 30 s forever.
  ///
  /// 🔴 THE BOUND IS APPLIED BEFORE THE NEXT DOUBLING, NOT AFTER IT (2026-09-07,
  /// real-device durability round five). The old form was
  /// `initialBackoff.inMilliseconds * (1 << (attempt - 1))` capped afterwards
  /// with `>`. `1 << 54` × 1000 overflows int64, and a `>` comparison waves a
  /// NEGATIVE product straight through — so the cap that existed to make the
  /// ladder patient is exactly what let it fire instantly and then stop. The
  /// device diag, verbatim:
  ///   att=54 delay=30000
  ///   att=55 delay=-8070450532247928   ← fired immediately
  ///   att=56 delay=2305843009213693    ← ~73,000 years; no attempt 57 ever came
  /// A phone offline for ~25 minutes therefore lost its ladder while a long
  /// recording was still running.
  ///
  /// ⚠️ CLAMPING THE EXPONENT AT SOME ROUND NUMBER (`min(attempt - 1, 30)`)
  /// would fix THIS ladder and leave the shape in place: whether `base << 30`
  /// overflows depends on [initialBackoff], which is a constructor argument.
  /// Doubling only while the value is still under [maxBackoff] cannot overflow
  /// for any base, because every value that gets doubled is smaller than a
  /// duration in milliseconds.
  Duration _backoffFor(int attempt) {
    final int baseMs = initialBackoff.inMilliseconds;
    final int maxMs = maxBackoff.inMilliseconds;
    if (baseMs <= 0 || maxMs <= 0) return _nonPositiveBackoff(attempt, baseMs);
    if (baseMs >= maxMs) return maxBackoff;
    int ms = baseMs;
    for (int rung = 1; rung < attempt; rung++) {
      // Bounded by log2(maxMs / baseMs) iterations, not by `attempt`.
      if (ms >= maxMs) return maxBackoff;
      ms <<= 1;
    }
    if (ms <= 0) return _nonPositiveBackoff(attempt, baseMs);
    return ms >= maxMs ? maxBackoff : Duration(milliseconds: ms);
  }

  /// A rung delay that is not positive is a bug, never a schedule. Waiting the
  /// full [maxBackoff] is the safe direction: the wrong one dials in a tight
  /// loop, and the caller that got here cannot be trusted to stop it.
  Duration _nonPositiveBackoff(int attempt, int baseMs) {
    if (!_loggedNonPositiveBackoff) {
      _loggedNonPositiveBackoff = true;
      diag('reconnect.backoff_non_positive', <String, Object?>{
        'attempt': attempt,
        'initial_ms': baseMs,
        'max_ms': maxBackoff.inMilliseconds,
      });
    }
    return maxBackoff;
  }

  /// [delayOverride] is [kickNow]'s only privilege: it decides WHEN this rung
  /// fires, and nothing else. Routing the manual/network kick through this one
  /// function rather than calling `_dial` directly is deliberate — `_dial` is
  /// reached through [_resolveThenDial], which is what keeps B4-15's 「这个地址
  /// 还是最好的那个吗」 ("is this still the best address") true on every rung.
  /// A second dialling path would give 「拨哪个地址」 ("which address to dial")
  /// a second author, and that address is a machine identity (绝不许串号).
  void _scheduleReconnect({Duration? delayOverride}) {
    if (_timer != null) return; // already pending
    if (_url == null) return; // nothing to reconnect to
    if (maxAttempts != 0 && _attempt >= maxAttempts) {
      _running = false;
      return;
    }
    _attempt += 1;
    scheduledAttempt.value = _attempt; // NR-96-E2
    reconnecting.value = true;
    final delay = delayOverride ?? _backoffFor(_attempt);
    debugPrint(
      '[flowmic.reconnect] schedule attempt=$_attempt delay=${delay.inMilliseconds}ms url=$_url',
    );
    _timer = Timer(delay, () {
      _timer = null;
      if (!_running) return;
      if (!_shouldReconnect()) {
        _running = false;
        reconnecting.value = false;
        return;
      }
      // B4-15: re-read `_url` rather than closing over it — `configure` may have
      // moved it while the backoff timer was pending.
      final String? target = _url;
      if (target == null || target.isEmpty) return;
      final DialUrlResolver? resolve = dialUrlResolver;
      // 🔴 NO RESOLVER ⇒ NOT ONE MICROTASK OF DIFFERENCE. Every existing harness
      // constructs this class without one and several assert on `connectCalls`
      // immediately after elapsing the backoff; putting an `await` in front of
      // the dial for them would be a timing change dressed as a feature.
      if (resolve == null) {
        _dial(target);
        return;
      }
      unawaited(_resolveThenDial(resolve, target));
    });
  }

  void _dial(String url) {
    final String? pin = _pin;
    // D2LAN-B3 — a pinned pairing dials under the key it pinned, on every rung,
    // exactly as `pair()` / `resumePairing()` do for their one dial.
    //
    // 🔴 THE UPGRADE IS A BELT, NOT A DECISION. Every address that can reach this
    // line on a pinned pairing is already `wss://`: `pairDialCandidates(pinned:
    // true)` upgrades the head and `expandCandidates` makes every alternate
    // inherit the scheme, and `resolveLadderUrl` may only ever return a member of
    // that same list. It is applied anyway because the failure direction without
    // it is the worst one available: `SocketCore.connect` REFUSES a pin on a
    // plain URL (correctly — 「a pin on a plain URL can never be checked」), the
    // refusal is thrown before any status is published, and `catchError` below
    // would swallow it — leaving the ladder armed, running, and never dialling
    // again. A wedged ladder is silent; a wrong scheme here is not.
    // `secureDialUrl` is a pass-through for an already-secure url, so on every
    // path that exists today this is byte-for-byte the old dial.
    final String target = pin == null ? url : secureDialUrl(url);
    unawaited(
      transport
          .connect(url: target, token: _token, pinFingerprint: pin)
          .catchError((Object _) {
            // connect() publishes SocketStatus.error which re-enters _onStatus
            // and schedules the next rung of the ladder.
          }),
    );
  }

  /// Ask [resolve] which address this rung should use, ADOPT the answer as the
  /// ladder's url (so the next rung — and everyone reading [url], e.g. the
  /// channel probe on the reconnected edge — is talking about the address
  /// actually dialled), then dial.
  Future<void> _resolveThenDial(DialUrlResolver resolve, String current) async {
    String dial = current;
    try {
      final String? next = await resolve(current);
      if (next != null && next.isNotEmpty && next != current) {
        _url = next;
        dial = next;
        debugPrint('[flowmic.reconnect] dial url moved $current → $next');
      }
    } on Object {
      // A resolver that throws must not stop the ladder: falling back to the
      // address we already had is exactly the pre-B4-15 behaviour.
    }
    if (!_running) return; // the resolver awaited; a stop() may have landed
    if (!_shouldReconnect()) {
      _running = false;
      reconnecting.value = false;
      return;
    }
    _dial(dial);
  }

  /// Re-emit the 30 s ring buffer as `audio:chunk` frames. GA-04M: no
  /// `audio:start` is re-sent — the server session survived the drop inside its
  /// grace window (06 §2 resumeFromGrace), so a second start would dispose the
  /// very session these chunks belong to and lose everything said before the
  /// drop. seq stays monotonic, so the server's SeqTracker de-dupes.
  void _replayBuffered() {
    // 🔴 CARD RC-1a / AUDIT P1-2 - SOMEBODY ELSE MAY ALREADY BE SENDING THESE
    // SAMPLES, or there may be no session left to send them to. The gate is
    // supplied by `ptt_session.dart` and answers null (allowed) on every build
    // where the journal storage face is off, which is all of them today - so
    // this line is inert until card RC-1 turns that flag on.
    // 🔴 REFUSING IS NOT DELETING AND NOT SETTLING: the bytes stay in the ring
    // and in the journal, and the recovery leg is the party that sends them
    // under a proper attempt id.
    final ReplayRefusal? refusal = replayGate?.call();
    if (refusal != null) {
      debugPrint('[flowmic.reconnect] ring replay skipped: ${refusal.name}');
      return;
    }
    final chunks = bufferedChunksProvider();
    for (final c in chunks) {
      try {
        AudioEmitter.emitReplayChunk(transport, c);
        replayed.add(c);
      } catch (_) {
        // Wire dropped mid-replay: leave the rest for the next reconnect — the
        // ring buffer holds 30 s.
        return;
      }
    }
  }
}
