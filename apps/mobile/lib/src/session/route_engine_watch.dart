// KL-3 — WHICH SPEECH ENGINE ANSWERS ON WHICH ROUTE.
//
// SPEC-REF:
//   docs/rebuild/15-DELIVERY-CHANNELS-STATES-AND-FAILURES.md §2.7, the KL-3
//     correction of the D-MKT-22 addition
//   session/recording_route.dart (`kConfigSnapshotRouteEngine`)
//
// Fed by every `stt:engine-status` frame (ptt/ptt_inbound.dart). The relay
// names the engine on `loading` and `ready` (server-core
// `stt/orchestrator-spawn.ts` `status: 'loading'`, `stt/orchestrator-core.ts`
// `status: 'ready'`); a `failed` frame may carry `'unknown'`, which names
// nothing.

import 'dart:async';

/// One engine-status frame, as the recovery leg's wait reads it.
class RouteEngineFrame {
  const RouteEngineFrame({required this.provider, required this.failed});

  /// The engine's own name; null when the frame named none.
  final String? provider;

  /// The relay said the engine did not open.
  final bool failed;
}

class RouteEngineWatch {
  ({String? channel, String? pc, String provider})? _last;
  final StreamController<RouteEngineFrame> _frames =
      StreamController<RouteEngineFrame>.broadcast(sync: true);

  /// Every frame, for a waiter that subscribed before its `audio:start`.
  Stream<RouteEngineFrame> get frames => _frames.stream;

  /// The name an engine-status frame gives its engine, or null.
  static String? providerOf(Map<String, Object?> data) {
    final Object? p = data['provider'];
    final Object? status = data['status'];
    if (p is! String || p.isEmpty || p == 'unknown') return null;
    return status == 'ready' || status == 'loading' ? p : null;
  }

  /// [channel] is the on-disk channel word (`routeChannelWire`), [pc] the
  /// paired computer, both as of this frame.
  void observe(Map<String, Object?> data,
      {required String? channel, required String? pc}) {
    final String? provider = providerOf(data);
    if (provider != null) _last = (channel: channel, pc: pc, provider: provider);
    _frames.add(RouteEngineFrame(
        provider: provider, failed: data['status'] == 'failed'));
  }

  /// The engine this route last answered with, or null when this app has not
  /// heard one on exactly this channel and computer.
  String? providerNow({required String? channel, required String? pc}) {
    final ({String? channel, String? pc, String provider})? l = _last;
    if (l == null || channel == null || l.channel != channel || l.pc != pc) {
      return null;
    }
    return l.provider;
  }
}
