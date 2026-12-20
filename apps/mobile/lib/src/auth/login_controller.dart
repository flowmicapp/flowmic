// SPEC-REF:
//   docs/archive/strategy/R4-PRIVATE-TASK-CARDS.md WP-R4-2 ① (real mobile:login ack:
//     persist JWT + public user in flutter_secure_storage, password NEVER
//     stored; account area shows email/plan; logout clears state; auth:expired /
//     AUTH_TOKEN_EXPIRED / AUTH_TOKEN_INVALID → clear JWT + fail-loud re-login;
//     REGISTER_RATE_LIMITED → distinct honest copy)
//   docs/archive/strategy/R4-PRIVATE-TASK-CARDS.md frozen wire contract (login SUCCESS =
//     {ok:true, token:<JWT>, user:{id,email,display_name,plan}, mode:'saas'};
//     FAILURE = {error:'AUTH_LOGIN_FAILED'} | {error:'REGISTER_RATE_LIMITED',
//     retryable:true}; standalone = {ok:true, mode:'standalone'} no token)
//   packages/protocol/src/protocol-schemas-auth.ts (MobileLoginSchema =
//     {email,password}; MobileLogoutSchema = {})
//   CLAUDE.md red line: no silent failures; the password never lands in phone
//     storage (only the JWT is stored)
//
// SaaS login/logout over the socket, now a REAL admission (WP-R4-1 server is
// live and its wire is frozen). login() dials the SaaS endpoint (unauthenticated
// handshake), emits mobile:login and AWAITS the ack; ONLY an explicit ok ack
// enters success — there is no optimistic/faked path. On a saas success the JWT
// + PUBLIC user (id/email/display_name/plan) are persisted to the secure account
// store; the PASSWORD is a transient emit argument, never stored or logged. The
// error surface is a stable CODE (mapped to bilingual copy by AppStrings), so a
// wrong credential, a per-IP throttle, and an expired token each read distinctly.

import 'dart:async';

import 'package:flutter/foundation.dart';

import '../../generated/flowmic_events.g.dart';
import '../signaling/socket_core.dart';
import 'account_store.dart';
import 'browser_login_controller.dart';
import 'deep_link_source.dart';
import 'jwt_expiry.dart';
import 'saas_endpoint.dart';

enum LoginPhase { idle, submitting, error, success }

/// Stable fail-loud codes surfaced to the UI (localized by AppStrings.loginError
/// so the copy follows the EXPLICIT app locale, never the OS locale).
class LoginErrorCodes {
  LoginErrorCodes._();
  static const String invalidEmail = 'INVALID_EMAIL';
  static const String emptyPassword = 'EMPTY_PASSWORD';
  static const String notConnected = 'NOT_CONNECTED';
  static const String timeout = 'LOGIN_TIMEOUT';
  static const String authLoginFailed = 'AUTH_LOGIN_FAILED';
  static const String rateLimited = 'REGISTER_RATE_LIMITED';
  static const String tokenExpired = 'AUTH_TOKEN_EXPIRED';
  static const String tokenInvalid = 'AUTH_TOKEN_INVALID';
  static const String failed = 'LOGIN_FAILED';
}

/// The second half of the logout truth (owner ruling A5-4 / E4). These are NOT
/// errors — the user IS signed out on this device in every branch, and no
/// branch may claim the cloud session was revoked (nothing revokes it: the JWT
/// is stateless and lives until its exp — which, since owner ruling 2026-08-27
/// §R1, is ~100 years out; real revocation is still W4-4). They only say WHICH
/// honest sentence to add. Localized copy:
/// AppStrings.logoutNotice.
class LogoutNoticeCodes {
  LogoutNoticeCodes._();

  /// Local state is cleared, but no account server confirmed it heard us — the
  /// link was down, the ack timed out, or the ack came from a standalone box
  /// that has no account authority at all.
  static const String serverUnconfirmed = 'LOGOUT_SERVER_UNCONFIRMED';

  /// The secure store REFUSED to delete the credential. The screen says signed
  /// out, the disk may disagree — the one branch the user must act on.
  static const String localClearFailed = 'LOGOUT_LOCAL_CLEAR_FAILED';
}

class LoginController extends ChangeNotifier {
  BrowserLoginController? _browserLogin;

  /// The account session owns link delivery, beyond any individual panel.
  BrowserLoginController browserLogin({BrowserLoginController? controller}) {
    if (controller != null && _browserLogin != null &&
        !identical(controller, _browserLogin)) {
      throw StateError('browser login controller already belongs to this session');
    }
    return _browserLogin ??= controller ?? BrowserLoginController(
      login: this,
      links: AppLinksBrowserLoginLinks(),
      store: PrefsBrowserLoginStateStore(),
      opener: launchSignInInBrowser,
    );
  }

  LoginController({
    required SocketTransport transport,
    // RV-20 / Book 13 §7 F1 ②: required — no InMemoryAccountStore default.
    // Forgetting SecureAccountStore would otherwise still construct, log in,
    // and lose the JWT on every relaunch. Compile-time required bites a
    // forgotten arg earlier than a runtime throw. Production:
    // SecureAccountStore(); tests: newTestLogin() / InMemoryAccountStore().
    required AccountStore accountStore,
    String? saasEndpoint,
    // AUD-D P2-5/F9: fires the instant this device stops being signed in as
    // ANY particular account — logout's step 1 and the auth-expired watchdog
    // both call it BEFORE any await, same discipline as clearing `_account`
    // itself. main.dart wires it to the blind-store cloud leg's
    // `detachForAccountChange()`, so a residual key or cloud-sync cursor from
    // the outgoing account can never be used for whatever comes next. Null in
    // tests that do not exercise the blind-store leg.
    VoidCallback? onSignedOut,
    // Card RC-S follow-up (MAIN, 2026-09-24): fires FIRST — before `_account`
    // changes and before any await — whenever the account this phone is signed
    // in as is about to go away or be replaced: logout, the auth-expired
    // watchdog, and a sign-in started while an account is still signed in.
    // main.dart wires it to `ChatController.stopRecordingForAccountChange`, so a
    // recording in progress is stopped through the user's own stop path while
    // its account is still the signed-in one, and neither its live audio nor a
    // reconnect ring replay can continue into the next account's session.
    //
    // Card RC6 (device rerun 5, criterion 3) — it returns the acknowledgement
    // of whatever it had to send (a recovery attempt's discard stop), and
    // sign-out and sign-in WAIT for it, bounded by [kAccountChangeAckWait],
    // before the account is cleared or the socket is dialled again. Measured:
    // a recovery left to end on the socket's teardown was written as a failure
    // with a backoff. Its synchronous part (the stop leaving, the FSM leaving
    // RECORDING) still runs before this call returns, as before.
    Future<void>? Function()? onBeforeAccountChange,
  }) : _transport = transport,
       _accountStore = accountStore,
       _saasEndpoint = saasEndpoint ?? resolveSaasEndpoint(),
       _onSignedOut = onSignedOut,
       _onBeforeAccountChange = onBeforeAccountChange;

  final SocketTransport _transport;
  final AccountStore _accountStore;
  final String _saasEndpoint;
  final VoidCallback? _onSignedOut;
  final Future<void>? Function()? _onBeforeAccountChange;

  /// Card RC6 — how long an account change waits for the hook's
  /// acknowledgement. A bound, not a promise: a relay that never answers must
  /// not keep the old account signed in.
  static const Duration kAccountChangeAckWait = Duration(seconds: 2);

  /// See `onBeforeAccountChange`. Only while an account is signed in: a
  /// sign-in from signed-out replaces nobody (a recording made signed out is
  /// 「unknown」 to the recovery gate, recording_account.dart).
  ///
  /// The hook is CALLED synchronously (whatever it sends leaves before this
  /// returns); the returned future is its acknowledgement, bounded by
  /// [kAccountChangeAckWait] and never an error — or null when it sent
  /// nothing, so a caller has nothing to wait for and stays synchronous.
  Future<void>? _beforeAccountChange() {
    if (_account == null) return null;
    final Future<void>? ack = _onBeforeAccountChange?.call();
    if (ack == null) return null;
    return ack
        .timeout(kAccountChangeAckWait)
        .then<void>((_) {}, onError: (Object _) {});
  }

  LoginPhase _phase = LoginPhase.idle;
  LoginPhase get phase => _phase;

  String? _errorCode;
  /// The stable fail-loud code (see [LoginErrorCodes]); null unless [phase] is
  /// error. The UI maps it to bilingual copy via AppStrings.loginError.
  String? get errorCode => _errorCode;

  String? _logoutNotice;
  /// What the LAST logout could honestly claim beyond「this device is signed out」, or null when
  /// there is nothing left to add (see [LogoutNoticeCodes]). Deliberately NOT
  /// folded into [errorCode]: a logout that the server never heard is not a
  /// failed logout — the local half really happened — so it must not put the
  /// controller into an error phase or offer a retry that would re-clear an
  /// already-empty store.
  String? get logoutNotice => _logoutNotice;

  CloudAccount? _account;

  /// The logged-in account email (null when logged out).
  String? get email => _account?.email;

  /// The account plan tier (empty when unknown / logged out).
  String get plan => _account?.plan ?? '';

  /// The SaaS bearer for a cloud-instance admission (null when logged out or on
  /// a tokenless standalone success — an empty jwt is normalized to null so a
  /// standalone session never presents a bogus '' bearer to cloud admission).
  String? get jwt {
    final String? j = _account?.jwt;
    return (j != null && j.isNotEmpty) ? j : null;
  }

  bool get isLoggedIn => _account != null && (_account!.jwt.isNotEmpty);
  bool get isBusy => _phase == LoginPhase.submitting;

  /// Rehydrate the logged-in resting state from secure storage on boot so the
  /// account area shows email/plan across launches (the JWT persists; the
  /// password never did).
  Future<void> hydrate() async {
    final CloudAccount? stored = await _accountStore.read();
    if (stored == null) return;
    _account = stored;
    // Card E-M (book 18 §2.6, P-1 ③) — a stored credential already past its
    // `exp` (plus the desktop's 300 s skew, `jwt_expiry.dart`) is signed out
    // HERE, at launch, through the same door as every other expiry: cleared
    // store, the existing 「sign-in expired」 sentence. Before this the phone
    // looked signed in until some cloud action failed.
    if (storedCredentialExpired(stored.jwt, DateTime.now())) {
      handleAuthExpired(code: LoginErrorCodes.tokenExpired);
      return;
    }
    _phase = LoginPhase.success;
    _errorCode = null;
    // Signed in again (across a relaunch) ⇒ the last sign-out has nothing left
    // to say. Note this is also the branch that would fire after a REFUSED
    // delete — the credential really did survive, and the resting state now
    // shows it honestly instead of a stale「signed out」.
    _logoutNotice = null;
    notifyListeners();
  }

  /// Attempt a login. Validates locally first (a bad email never leaves the
  /// device), then dials the SaaS endpoint and emits mobile:login, AWAITING the
  /// ack. Only an explicit ok ack enters success; every other outcome — error
  /// envelope, ack timeout, no connection — is surfaced loudly and distinctly.
  ///
  /// 🔴 NO PRODUCTION CALLER SINCE 2026-08-27 (card NR-2b). Owner ruled that
  /// neither client carries a username/password login any more
  /// (`docs/decisions/2026-08-27-owner-no-password-login-on-clients.md`): the
  /// phone signs in through the browser or by QR, both of which land in
  /// [loginWithQr]. `login_sheet.dart` was this method's only caller and its
  /// email/password form is gone. Measured at the time of writing:
  /// `grep -rn '\.login('` over `apps/mobile/lib` returns nothing.
  ///
  /// ⚠️ KEPT DELIBERATELY, AND NOT QUIETLY. The ruling says the server's
  /// `{email,password}` arm stays (removing a protocol arm is an owner gate)
  /// and registers the client side as a future cleanup item — so deleting the
  /// Dart half today would leave a live wire with nothing in this repo that
  /// still describes it. It is also what every fixture in `test/` uses to reach
  /// a signed-in state cheaply, and rewriting those onto a nonce would change
  /// what a dozen unrelated tests are actually exercising.
  /// ⇒ **Do not wire this back into any screen.** If it is ever to come back,
  /// that is a new owner ruling, not a convenience.
  Future<void> login({required String email, required String password}) async {
    if (_phase == LoginPhase.submitting) return;
    final String trimmed = email.trim();
    // Card RC6 — called here, as before; its acknowledgement is waited for
    // just before the socket is dialled below.
    final Future<void>? beforeChange =
        _looksLikeEmail(trimmed) && password.isNotEmpty
            ? _beforeAccountChange()
            : null;
    if (!_looksLikeEmail(trimmed)) {
      _fail(LoginErrorCodes.invalidEmail);
      return;
    }
    if (password.isEmpty) {
      _fail(LoginErrorCodes.emptyPassword);
      return;
    }

    _phase = LoginPhase.submitting;
    _errorCode = null;
    // A new sign-in attempt retires whatever the PREVIOUS sign-out could claim.
    _logoutNotice = null;
    notifyListeners();
    if (beforeChange != null) await beforeChange; // Card RC6

    try {
      // Unauthenticated handshake — we do not have a JWT yet; the credentials
      // are exchanged for one over mobile:login.
      await _transport.connect(url: _saasEndpoint);
    } on Object {
      _fail(LoginErrorCodes.notConnected);
      return;
    }

    try {
      final Object? ack = await _transport.emitWithAck<Object?>(
        FlowMicEvents.mobileLogin,
        <String, Object?>{'email': trimmed, 'password': password},
        timeout: const Duration(seconds: 8),
      );
      await _interpretAck(ack, trimmed);
    } on TimeoutException {
      _fail(LoginErrorCodes.timeout);
    } on StateError {
      _fail(LoginErrorCodes.notConnected);
    } on Object {
      _fail(LoginErrorCodes.failed);
    } finally {
      // Login is a stateless credential exchange; the persistent session is
      // established later by cloud admission (mobile:pair over a fresh
      // jwt-handshake socket). Drop the login socket so it never lingers.
      await _safeDisconnect();
    }
  }

  /// GA-31 QR-code sign-in — redeem a nonce scanned off the web console's QR.
  ///
  /// Deliberately the SAME wire event and the SAME ack interpretation as a typed
  /// password: `mobile:login` takes a union (04 §3.1), so success lands in the
  /// identical account-store write and every failure keeps its existing code. The
  /// nonce is a one-time credential — it is emitted and forgotten, never stored,
  /// exactly like the password it replaces.
  ///
  /// [endpoint] comes from the QR when the console is self-hosted; absent, the
  /// app's configured SaaS endpoint is used.
  Future<void> loginWithQr({required String nonce, String? endpoint}) async {
    if (_phase == LoginPhase.submitting) return;
    final String code = nonce.trim();
    if (code.isEmpty) {
      _fail(LoginErrorCodes.authLoginFailed);
      return;
    }
    final Future<void>? beforeChange = _beforeAccountChange();
    _phase = LoginPhase.submitting;
    _errorCode = null;
    _logoutNotice = null;
    notifyListeners();
    if (beforeChange != null) await beforeChange; // Card RC6

    final String url = (endpoint ?? '').trim().isEmpty ? _saasEndpoint : endpoint!.trim();
    try {
      await _transport.connect(url: url);
    } on Object {
      _fail(LoginErrorCodes.notConnected);
      return;
    }

    try {
      final Object? ack = await _transport.emitWithAck<Object?>(
        FlowMicEvents.mobileLogin,
        <String, Object?>{'qr_nonce': code},
        timeout: const Duration(seconds: 8),
      );
      // The email is not known to us here; the ack's own `user.email` is what the
      // account store keeps (fromLoginAck prefers the server's value).
      await _interpretAck(ack, '');
    } on TimeoutException {
      _fail(LoginErrorCodes.timeout);
    } on StateError {
      _fail(LoginErrorCodes.notConnected);
    } on Object {
      _fail(LoginErrorCodes.failed);
    } finally {
      await _safeDisconnect();
    }
  }

  Future<void> _interpretAck(Object? ack, String email) async {
    if (ack is Map && ack['ok'] == true) {
      final Object? token = ack['token'];
      if (token is String && token.isNotEmpty) {
        // saas success: persist JWT + PUBLIC user (never the password).
        final CloudAccount account = CloudAccount.fromLoginAck(
          jwt: token,
          typedEmail: email,
          user: ack['user'],
        );
        await _accountStore.write(account);
        _account = account;
      } else {
        // standalone success ({ok:true, mode:'standalone'} — no token): logged
        // in for display, but no JWT to persist and no cloud instance to enter.
        _account = CloudAccount(jwt: '', email: email);
      }
      _phase = LoginPhase.success;
      _errorCode = null;
      notifyListeners();
      return;
    }
    // Frozen wire: failure is a TOP-LEVEL string error code, e.g.
    // {error:'AUTH_LOGIN_FAILED'} / {error:'REGISTER_RATE_LIMITED'}.
    final Object? err = (ack is Map) ? ack['error'] : null;
    _fail(err is String && err.isNotEmpty ? err : LoginErrorCodes.failed);
  }

  /// Sign out. TWO SEPARATE TRUTHS, in this order, never traded against each
  /// other:
  ///  1. THIS DEVICE is signed out — first, and independent of any network.
  ///     The user pressed the button; an unreachable or slow server must never
  ///     be able to keep the credential on this phone.
  ///  2. WHETHER A SERVER HEARD IT — asked for explicitly and reported when the
  ///     answer does not arrive. This used to be a bare fire-and-forget emit
  ///     whose failure was swallowed, so「signed out」could not answer「how do
  ///     we know the other side received it」at all.
  ///
  /// What NEITHER half claims: that the cloud session was revoked. It is not —
  /// the JWT is stateless and stays valid until its own exp (server
  /// auth/jwt.ts DEFAULT_TTL_MS, ~100 years since owner ruling 2026-08-27 §R1 —
  /// this line used to bound it at「≤7 days」, which made the gap sound
  /// self-closing); a jti denylist is W4-4, no longer merely deferred but a hard
  /// prerequisite for the paid-launch / public-release gates. The copy says
  /// exactly that and nothing more.
  /// Runs the pre-account-change hook synchronously under the outgoing account
  /// (e.g. before tearing down the cloud room in `ConnectionsController.signOutCloud`).
  Future<void>? prepareAccountChange() => _beforeAccountChange();

  Future<void> logout({bool beforeHookAlreadyRan = false}) async {
    // ── 0. a recording in progress ends under THIS account (RC-S follow-up) ─
    // Card RC6 — and a recovery attempt's discard stop is acknowledged while
    // the account and its socket still exist. The ONE await allowed ahead of
    // step 1, bounded by [kAccountChangeAckWait] and unable to fail; a
    // sign-out without anything to acknowledge stays synchronous.
    if (!beforeHookAlreadyRan) {
      final Future<void>? ack = _beforeAccountChange();
      if (ack != null) await ack;
    }
    // ── 1. local, unconditional, and BEFORE any other await ────────────────
    // In-memory first so nothing — not a wedged secure store, not a dead
    // socket — can leave the session alive behind a pending future. `jwt` (the
    // bearer cloud admission would present) is null from this line on.
    _account = null;
    _phase = LoginPhase.idle;
    _errorCode = null;
    _logoutNotice = null;
    _onSignedOut?.call();
    notifyListeners();

    // ── 2. the credential on disk, then report a refusal ───────────────────
    final bool cleared = await _accountStore.clear();
    if (!cleared) {
      // Outranks an unheard server below: this is the only branch where the
      // phone itself may still hold the credential, i.e. the only one the user
      // has to act on.
      _logoutNotice = LogoutNoticeCodes.localClearFailed;
      _notifyIfAlive();
    }

    // ── 3. tell the server, then say whether it answered ───────────────────
    final bool confirmed = await _tellServerWeSignedOut();
    if (!confirmed && _logoutNotice == null) {
      _logoutNotice = LogoutNoticeCodes.serverUnconfirmed;
      _notifyIfAlive();
    }
  }

  /// Emit mobile:logout and AWAIT the ack. True only when an ACCOUNT server
  /// answered ok: a standalone LAN box acks the same event ({ok:true,
  /// mode:'standalone'}) while holding no account identity whatsoever, and
  /// reading its ok as「the cloud already knows」is precisely the「one value
  /// answering two questions」shape
  /// this repo keeps getting bitten by.
  Future<bool> _tellServerWeSignedOut() async {
    try {
      final Object? ack = await _transport.emitWithAck<Object?>(
        FlowMicEvents.mobileLogout,
        <String, Object?>{},
        timeout: const Duration(seconds: 5),
      );
      return ack is Map && ack['ok'] == true && ack['mode'] == 'saas';
    } on Object {
      // No socket at all, ack timeout, transport error — one answer for all of
      // them: we do not KNOW that anyone heard, so we must not say they did.
      return false;
    }
  }

  /// Auth authority is gone (auth:expired watchdog, or an AUTH_TOKEN_EXPIRED /
  /// AUTH_TOKEN_INVALID ack from a cloud op): clear the stored JWT and surface a
  /// fail-loud re-login prompt. NEVER a silent retry (red line).
  ///
  /// Card E-M (book 18 §2.6) — [refusedJwt] is the credential the refusal was
  /// about, when the caller knows it. Only when it IS the one stored does this
  /// sign anybody out: a refusal of an older credential (the user signed in
  /// again while that request or socket was in flight) says nothing about the
  /// account signed in now. Null ⇒ the caller cannot name it ⇒ treated as the
  /// stored one, which is what every caller meant before this parameter.
  void handleAuthExpired({
    String code = LoginErrorCodes.tokenExpired,
    String? refusedJwt,
  }) {
    if (refusedJwt != null && refusedJwt != jwt) return;
    // RC-S follow-up — see `onBeforeAccountChange`. Card RC6: this entry is
    // synchronous and the authority is already gone, so the acknowledgement
    // is not waited for; the stop still leaves before the account is cleared.
    final Future<void>? ack = _beforeAccountChange();
    if (ack != null) unawaited(ack);
    unawaited(
      _accountStore.clear().then((bool cleared) {
        // Same second-half truth as logout(): a refused delete leaves a dead
        // JWT on disk that hydrate() would resurrect into a signed-in-looking
        // session on the next launch. Never swallowed.
        if (cleared) return;
        _logoutNotice = LogoutNoticeCodes.localClearFailed;
        _notifyIfAlive();
      }),
    );
    _account = null;
    _phase = LoginPhase.error;
    _errorCode = code;
    _onSignedOut?.call();
    notifyListeners();
  }

  /// Clear a fail-loud error when the user edits a field / reopens the sheet.
  void clearError() {
    if (_phase != LoginPhase.error) return;
    _phase = _account != null ? LoginPhase.success : LoginPhase.idle;
    _errorCode = null;
    notifyListeners();
  }

  bool _disposed = false;

  @override
  void dispose() {
    _disposed = true;
    _browserLogin?.dispose();
    super.dispose();
  }

  /// notifyListeners for the LATE half of logout: that half lands up to 5 s
  /// after the tap, so the app may already be tearing down (notifying a
  /// disposed ChangeNotifier asserts in debug). Dropping the repaint costs
  /// nothing — the notice is a fact stored on the controller, and nothing was
  /// misreported in the meantime.
  void _notifyIfAlive() {
    if (_disposed) return;
    notifyListeners();
  }

  Future<void> _safeDisconnect() async {
    try {
      await _transport.disconnect();
    } on Object {
      /* no-op */
    }
  }

  void _fail(String code) {
    _phase = LoginPhase.error;
    _errorCode = code;
    notifyListeners();
  }

  static bool _looksLikeEmail(String s) =>
      RegExp(r'^[^@\s]+@[^@\s]+\.[^@\s]+$').hasMatch(s);
}
