// verify/golden/g9-cloud-admission.mjs
//
// G9 — saas cloud-instance admission (REST + JWT handshake + idempotent pair).
//
// WHY IT LIVES IN ITS OWN FILE (card VERIFY-1, 2026-08-11). Its verification-
// gate step (2b) pushed run-golden.mjs past the 800-line lint cap — the exact
// pressure that moved G11 out (card M1) and the harness out before that. The
// repo's standing answer to that cap is a STRUCTURAL split, never deleting the
// reasoning (0.2.52 §5 precedent); the body below is VERBATIM from the runner —
// only the wrapper changed, the same sentence g11-console-surface.mjs opens with.

import {
  SERVER_DIST,
  connect, ack, once, startSaasServer, verifyRegisteredEmail, mailFileDir, mailFileEnv, PASS, FAIL,
} from './harness.mjs';

export const G9 = {
    id: 'G9',
    name: 'cloud admission (saas cloud-instance admission — REST + JWT handshake + idempotent pair)',
    requires: [SERVER_DIST],
    async fn() {
      // Starts its OWN saas instance (G1–G8 share the standalone one, untouched).
      // VERIFY-1 (2026-08-11): step 5 reads /api/cloud/summary, a console
      // feature route behind the verification gate. 2026-09-02 — the code is
      // read from the file-mail fixture (harness.mjs `mailFileEnv`/
      // `readLatestMail`), not an echoed wire flag (deleted — owner's
      // 2026-09-02 ruling, see harness.mjs for the full account); the gate's
      // own proof = G11 §1b + test/email-verification.test.ts.
      const mailDir = mailFileDir();
      let saas = null;
      try {
        saas = await startSaasServer(mailFileEnv(mailDir));
      } catch (e) {
        return FAIL(`saas server failed to start: ${e.message}`);
      }
      const url = `http://127.0.0.1:${saas.port}`;
      const jsonPost = (p, body) => fetch(`${url}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      try {
        // 1. REST register → 201 {token,user} (user never carries password_hash).
        const regRes = await jsonPost('/api/register', { email: 'g9@flowmic.test', password: 'longenough1', display_name: 'G9' });
        if (regRes.status !== 201) return FAIL(`/api/register status ${regRes.status}`);
        const reg = await regRes.json();
        if (typeof reg.token !== 'string' || !reg.user?.id) return FAIL('register missing token/user');
        if ('password_hash' in reg.user) return FAIL('register leaked password_hash');
        // 2. REST login → 200 {token,user}; use the login JWT for the handshake.
        const loginRes = await jsonPost('/api/login', { email: 'g9@flowmic.test', password: 'longenough1' });
        if (loginRes.status !== 200) return FAIL(`/api/login status ${loginRes.status}`);
        const jwt = (await loginRes.json()).token;
        // 2b. VERIFY-1 — pass the console gate before step 5's summary read.
        // Deliberately BETWEEN login and pairing: the phone-side admission in
        // steps 3–4 is exempt (owner's "console" wording) and following the
        // confirm proves the gate does not block a cloud pair either.
        await verifyRegisteredEmail(url, jwt, mailDir, 'g9@flowmic.test');
        // 3. socket connect with the handshake JWT → cloud-instance pair.
        const c1 = await connect(url, { jwt });
        const p1 = await ack(c1, 'mobile:pair', { cloud_instance: true });
        if (p1.pc_instance_id !== 'flowmic-cloud-instance' || p1.pc_name !== 'FlowMic Cloud' || p1.pc_online !== false || p1.role !== 'active') {
          c1.disconnect();
          return FAIL(`cloud ack shape wrong: ${JSON.stringify(p1)}`);
        }
        if (!/^fm_[0-9a-f]{64}$/.test(p1.mobile_token || '')) {
          c1.disconnect();
          return FAIL('cloud pair token malformed');
        }
        // 4. Second admission is idempotent (same pc_id + pairing_id — DB virtual-PC
        //    semantics: re-admission never duplicates the virtual PC / pairing rows).
        const c2 = await connect(url, { jwt });
        const p2 = await ack(c2, 'mobile:pair', { cloud_instance: true });
        c1.disconnect();
        c2.disconnect();
        if (p2.pc_id !== p1.pc_id || p2.pairing_id !== p1.pairing_id) {
          return FAIL(`re-admission not idempotent: ${JSON.stringify([p1.pc_id, p1.pairing_id, p2.pc_id, p2.pairing_id])}`);
        }
        // 4b. card SOLO-SEAT — the seat is the DEVICE (its `device_uid`), not the
        //     account. Steps 3-4 above send no uid and stay exactly as they were
        //     (legacy clients: row [0]). Here two devices of the SAME account
        //     must get two pairing ids and BOTH stay connected; before this card
        //     the second admission closed the first device's socket.
        //     Liveness is read with a round trip on each socket AFTER the other's
        //     admission was acked: a socket the server closed during that
        //     admission can never answer, so this is an ordering barrier, not a
        //     race window.
        const uidA = `mb-${'a'.repeat(16)}`;
        const uidB = `mb-${'b'.repeat(16)}`;
        const dA = await connect(url, { jwt });
        const pA = await ack(dA, 'mobile:pair', { cloud_instance: true, device_uid: uidA });
        const dB = await connect(url, { jwt });
        const pB = await ack(dB, 'mobile:pair', { cloud_instance: true, device_uid: uidB });
        const aliveA = await ack(dA, 'settings:list', {}).then(() => dA.connected, () => false);
        const aliveB = await ack(dB, 'settings:list', {}).then(() => dB.connected, () => false);
        // Same device again (same uid, new socket) → same seat, and ITS old socket is the one closed.
        // `once` waits up to the harness liveness CEILING, and is armed before the admission that closes it.
        const aClosed = once(dA, 'disconnect').then(() => true, () => false);
        const dA2 = await connect(url, { jwt });
        const pA2 = await ack(dA2, 'mobile:pair', { cloud_instance: true, device_uid: uidA });
        const oldAClosed = await aClosed;
        const aliveB2 = dB.connected;
        dA.disconnect(); dA2.disconnect(); dB.disconnect();
        // Liveness first: it is the user-visible harm (a recording device going dead).
        if (!aliveA || !aliveB) return FAIL(`SOLO-SEAT: a device was disconnected by the other's admission (A alive=${aliveA}, B alive=${aliveB})`);
        if (pA.pc_id !== p1.pc_id || pB.pc_id !== p1.pc_id) return FAIL(`SOLO-SEAT: devices landed on different cloud PCs: ${JSON.stringify([p1.pc_id, pA.pc_id, pB.pc_id])}`);
        if (pA.pairing_id === pB.pairing_id) return FAIL(`SOLO-SEAT: two device uids share one seat (${pA.pairing_id}) — one device evicts the other`);
        if (pA.pairing_id === p1.pairing_id || pB.pairing_id === p1.pairing_id) return FAIL('SOLO-SEAT: a uid-bearing device claimed the NULL-uid legacy row');
        if (pA2.pairing_id !== pA.pairing_id || pA2.mobile_token !== pA.mobile_token) return FAIL('SOLO-SEAT: the same device uid did not get its same seat and token back');
        if (oldAClosed !== true || !aliveB2) return FAIL(`SOLO-SEAT: same-device swap wrong (old A closed=${oldAClosed}, B alive=${aliveB2})`);
        // 5. Quota face finite AS THIS ACCOUNT. Until 2026-07-31 (R4 ④ / owner A3)
        //    this line carried no Authorization header at all and still got a 200,
        //    because the saas server resolved every http caller to the constant
        //    user 'default': the assertion was reading SOMEBODY ELSE'S quota and
        //    could not have told the difference. The Bearer is not decoration here
        //    — it is what makes "this account's quota" a meaningful sentence.
        //
        // 🔴 card M5 (0.3.0) —— **this step changed routes, and the route change itself is this card's evidence.**
        //    It originally asked `/api/billing/quota`, which is a path on the **mock billing gateway**
        //    (`http/router.ts` GATE 3 `!config.mockBilling` ⇒ 404). M5 makes saas
        //    **hard-refuse mock billing at mount time** ⇒ **that path structurally cannot exist on saas**.
        //    ⇒ Keep asking it and you only prove "a development convenience surface is still there", while production saas never mounts it.
        //    The production route that actually answers "what is this account's quota" is `/api/cloud/summary`
        //    (the web console reads it; G11 §2 is the same source), so moving the assertion there is **closer to the real chain**,
        //    not a bypass. ⚠️ The assertion is still two sentences: first prove the **number** is finite, then prove **anonymous** is refused by name.
        const sumRes = await fetch(`${url}/api/cloud/summary`, { headers: { authorization: `Bearer ${jwt}` } });
        if (sumRes.status !== 200) return FAIL(`/api/cloud/summary status ${sumRes.status}`);
        const quota = (await sumRes.json())?.quota;
        const limit = quota?.stt?.limit_min;
        if (typeof limit !== 'number' || !Number.isFinite(limit)) return FAIL(`quota face not finite: ${JSON.stringify(quota)}`);
        // 5b. 🔴 card M5's positive assertion: the mock billing gateway **does not exist** on saas, and the non-existence is **named**
        //     (404 + PLAN_UPGRADE_REQUIRED), not a silent 404. This request goes out with a valid
        //     Bearer — so it tests GATE 3, not a false negative blocked by the two earlier gates.
        //     Without this one, someone putting the mock gateway back on saas would have no machine speaking up.
        const mockRes = await fetch(`${url}/api/billing/quota`, { headers: { authorization: `Bearer ${jwt}` } });
        if (mockRes.status !== 404) return FAIL(`M5: saas must NOT serve the mock billing gateway, got ${mockRes.status} on /api/billing/quota`);
        const mockBody = await mockRes.text();
        if (!mockBody.includes('mock billing gateway disabled')) return FAIL(`M5 refusal is not named: ${mockBody}`);
        // 6. The reverse, which is the half that proves a gate exists: the same
        //    request WITHOUT the token is refused by name, and the refusal names
        //    no user (a body carrying 'default' would mean it answered as one).
        const anonRes = await fetch(`${url}/api/cloud/summary`);
        if (anonRes.status !== 401) return FAIL(`anonymous /api/cloud/summary should be 401, got ${anonRes.status}`);
        const anonBody = await anonRes.text();
        if (!anonBody.includes('AUTH_ACCOUNT_REQUIRED')) return FAIL(`anonymous refusal is not named: ${anonBody}`);
        if (anonBody.includes('default')) return FAIL(`anonymous refusal leaked a user id: ${anonBody}`);
        return PASS(`REST register+login → JWT handshake cloud pair (FlowMic Cloud, pc_online:false, role:active); re-admission idempotent (same pc/pairing); SOLO-SEAT: two device uids → two seats, both stay connected, same uid → same seat and only its own old socket closed; quota finite as THIS account via the PRODUCTION route /api/cloud/summary (stt limit ${limit}min); 🔴 M5: the mock billing gateway is NOT served on saas (404 naming it, under a valid Bearer — GATE 3, not a false negative); anonymous summary 401 AUTH_ACCOUNT_REQUIRED naming no user`);
      } catch (e) {
        return FAIL(`threw: ${e.message}`);
      } finally {
        if (saas) saas.child.kill();
      }
    },
  };
