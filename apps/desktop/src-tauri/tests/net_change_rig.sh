#!/usr/bin/env bash
# DN-1 rig (Linux, root): a real server-core and the real desktop session in two
# network namespaces joined by two veth links, then one network change.
#
#   bash net_change_rig.sh <test-binary> <case> <outdir> [server-core-dir]
#   case: replace | linkdown | drop | dropall | calm | startdown | vpn | refuse-late | blackhole
#
# <test-binary> is the built tests/net_change_rejoin.rs (cargo test --test
# net_change_rejoin --no-run prints its path). Every stamp is wall-clock ms, so
# client.log and rig.log share one clock.
set -u
BIN=$1 CASE=$2 OUT=$3
SERVER_DIR=${4:-$(cd "$(dirname "$0")/../../../server-core" && pwd)}
# RIGP: name prefix, so two runs can share the machine (RIGP=dn2 ...).
P=${RIGP:-dn1}
S=${P}s C=${P}c PORT=41879 SRV=10.71.9.1
OBSERVE=${OBSERVE:-90}
[ "$CASE" = calm ] && OBSERVE=${OBSERVE_CALM:-200}
# refuse-late: the refusal starts LATE s after registration (past the 15 min
# after which rust_socketio's own backoff stops sleeping).
LATE=${LATE:-930}
[ "$CASE" = refuse-late ] && OBSERVE=$((LATE + 60))
# blackhole (DN-3): every packet to and from the relay dropped for BH s, then it
# answers again. client.log carries the dial starts, connects_running and the
# main thread's longest gap.
BH=${BH:-100}
[ "$CASE" = blackhole ] && OBSERVE=$((BH + 90))
mkdir -p "$OUT"
LOG=$OUT/rig.log
: >"$LOG"
ms() { date +%s%3N; }
say() { echo "T=$(ms) $*" | tee -a "$LOG"; }

SERVER_PID= CLIENT_PID=
cleanup() {
  [ -n "$CLIENT_PID" ] && kill -TERM -- "-$CLIENT_PID" 2>/dev/null
  [ -n "$SERVER_PID" ] && kill -TERM -- "-$SERVER_PID" 2>/dev/null
  sleep 0.5
  [ -n "$CLIENT_PID" ] && kill -KILL -- "-$CLIENT_PID" 2>/dev/null
  [ -n "$SERVER_PID" ] && kill -KILL -- "-$SERVER_PID" 2>/dev/null
  ip netns del $C 2>/dev/null
  ip netns del $S 2>/dev/null
}
trap cleanup EXIT INT TERM

ip netns del $C 2>/dev/null; ip netns del $S 2>/dev/null
ip netns add $S && ip netns add $C || exit 1
for L in a b; do
  ip link add ${P}$L-s type veth peer name ${P}$L-c
  ip link set ${P}$L-s netns $S
  ip link set ${P}$L-c netns $C
done
ip -n $S link set lo up
ip -n $S addr add $SRV/32 dev lo
ip -n $S addr add 10.71.1.1/24 dev ${P}a-s && ip -n $S link set ${P}a-s up
ip -n $S addr add 10.71.2.1/24 dev ${P}b-s && ip -n $S link set ${P}b-s up
ip -n $C link set lo up
ip -n $C addr add 10.71.1.2/24 dev ${P}a-c && ip -n $C link set ${P}a-c up
ip -n $C link set ${P}b-c up
ip -n $C route add default via 10.71.1.1
# Counters only (no target): every packet of the session in each direction.
ip netns exec $C iptables -A OUTPUT -p tcp --dport $PORT
ip netns exec $C iptables -A INPUT -p tcp --sport $PORT

FLOWMIC_HOME=$OUT/home FLOWMIC_LAN_TLS=0 FLOWMIC_HOST=0.0.0.0 FLOWMIC_PORT=$PORT \
  setsid ip netns exec $S node "$SERVER_DIR/dist/index.js" >"$OUT/server.log" 2>&1 &
SERVER_PID=$!
for _ in $(seq 100); do
  ip netns exec $S bash -c "exec 3<>/dev/tcp/127.0.0.1/$PORT" 2>/dev/null && break
  sleep 0.1
done
say "server up"

if [ "$CASE" = startdown ]; then
  ip -n $C link set ${P}a-c down
  say "CHANGE startdown: the client starts with no route"
fi
FLOWMIC_NETCHANGE_URL=http://$SRV:$PORT FLOWMIC_NETCHANGE_SECS=$OBSERVE FLOWMIC_NETCHANGE_DIR=$OUT/client \
  setsid ip netns exec $C "$BIN" --ignored --exact observe_session_across_network_changes --nocapture \
  >"$OUT/client.log" 2>&1 &
CLIENT_PID=$!
if [ "$CASE" = startdown ]; then
  sleep 15
  ip -n $C link set ${P}a-c up
  ip -n $C route replace default via 10.71.1.1
  say "NETWORK WORKS (link up)"
else
for _ in $(seq 300); do grep -q 'registered=true' "$OUT/client.log" 2>/dev/null && break; sleep 0.1; done
say "client registered"
sleep 8
fi
counters() { ip netns exec $C iptables -L -v -n -x | awk '/dpt:'$PORT'|spt:'$PORT'/ && $3!="DROP" {print $1}' | paste -sd' '; }
say "counters before: $(counters)"

case $CASE in
  replace)
    say "CHANGE replace: 10.71.1.2 removed, 10.71.2.2 on the other link, default route moved"
    ip -n $C addr del 10.71.1.2/24 dev ${P}a-c
    ip -n $C addr add 10.71.2.2/24 dev ${P}b-c
    ip -n $C route replace default via 10.71.2.1
    say "NETWORK WORKS"
    ;;
  linkdown)
    say "CHANGE linkdown: link down for 20 s"
    ip -n $C link set ${P}a-c down
    sleep 20
    ip -n $C addr flush dev ${P}a-c
    ip -n $C addr add 10.71.1.3/24 dev ${P}a-c
    ip -n $C link set ${P}a-c up
    ip -n $C route replace default via 10.71.1.1
    say "NETWORK WORKS (link up again, 10.71.1.3)"
    ;;
  drop)
    SP=$(ip netns exec $C ss -Htn state established "( dport = :$PORT )" | awk '{print $3}' | sed 's/.*://' | head -1)
    say "CHANGE drop: packets of the live connection (client port $SP) dropped both ways, address unchanged"
    ip netns exec $C iptables -I OUTPUT -p tcp --sport "$SP" --dport $PORT -j DROP
    ip netns exec $C iptables -I INPUT -p tcp --dport "$SP" --sport $PORT -j DROP
    say "NETWORK WORKS (new connections pass)"
    ;;
  vpn)
    say "CHANGE vpn: route moves to the other link, the old address stays but its traffic is dropped"
    ip -n $C addr add 10.71.2.2/24 dev ${P}b-c
    ip -n $C route replace default via 10.71.2.1
    ip netns exec $C iptables -I OUTPUT -s 10.71.1.2 -p tcp --dport $PORT -j DROP
    say "NETWORK WORKS (through the other link)"
    ;;
  dropall)
    say "CHANGE dropall: every packet to the server dropped for 20 s"
    ip netns exec $C iptables -I OUTPUT -p tcp --dport $PORT -j DROP
    ip netns exec $C iptables -I INPUT -p tcp --sport $PORT -j DROP
    sleep 20
    ip netns exec $C iptables -D OUTPUT -p tcp --dport $PORT -j DROP
    ip netns exec $C iptables -D INPUT -p tcp --sport $PORT -j DROP
    say "NETWORK WORKS (drop lifted)"
    ;;
  calm)
    say "CHANGE none (calm)"
    ;;
  refuse-late)
    sleep $((LATE - 8))
    ip netns exec $C iptables -I OUTPUT -p tcp --syn --dport $PORT -m comment --comment rigsyn
    # The server answers every packet with a reset: the live connection breaks on
    # its next send and every new dial is refused at once.
    ip netns exec $S iptables -I INPUT -p tcp --dport $PORT -j REJECT --reject-with tcp-reset
    say "CHANGE refuse-late: the server refuses every connection for 20 s, ${LATE} s after registration"
    sleep 20
    ip netns exec $S iptables -D INPUT -p tcp --dport $PORT -j REJECT --reject-with tcp-reset
    say "NETWORK WORKS (refusal lifted); dial attempts (SYN) during it: $(ip netns exec $C iptables -L OUTPUT -v -n -x | awk '/rigsyn/ {print $1}')"
    ;;
  blackhole)
    ip netns exec $C iptables -I OUTPUT -p tcp --dport $PORT -j DROP
    ip netns exec $C iptables -I INPUT -p tcp --sport $PORT -j DROP
    # Inserted last so it sits before the DROP and counts what the DROP swallows.
    ip netns exec $C iptables -I OUTPUT -p tcp --syn --dport $PORT -m comment --comment rigsyn
    say "CHANGE blackhole: every packet to and from the relay dropped for ${BH} s"
    sleep "$BH"
    ip netns exec $C iptables -D OUTPUT -p tcp --dport $PORT -j DROP
    ip netns exec $C iptables -D INPUT -p tcp --sport $PORT -j DROP
    say "NETWORK WORKS (blackhole lifted); dial attempts (SYN) during it: $(ip netns exec $C iptables -L OUTPUT -v -n -x | awk '/rigsyn/ {print $1}')"
    ;;
  startdown) ;;
esac
wait $CLIENT_PID
CLIENT_PID=
say "counters after: $(counters)"
say "client exited"
