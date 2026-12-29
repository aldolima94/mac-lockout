#!/bin/bash
# simulate-mac.sh — runs the real maclockoutd.sh against the local server, with
# the macOS-only commands (stat /dev/console, launchctl, pkill, id) faked.
# Not a substitute for the real Mac test; it checks the daemon's logic.
#   bash server/test/simulate-mac.sh      (from the repo root, on Linux or macOS)
#   PART=2 PORT=8810 bash …               only one part (1 to 6). They're independent, so they can
#                                         run side by side on ports at least 2 apart.
set -u
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
W=$(mktemp -d); FAKE=$W/fake; BIN=$W/bin; BASE=$W/maclockout
mkdir -p "$FAKE" "$BIN" "$BASE"
PORT=${PORT:-8799}; URL=http://127.0.0.1:$PORT
echo root > "$FAKE/console"
# Blocked sites go to stand-ins for /etc/hosts and Chrome's managed policy.
export MACLOCKOUT_HOSTS=$W/hosts MACLOCKOUT_CHROME_POLICY="$W/Managed Preferences/com.google.Chrome.plist"
export MACLOCKOUT_PROFILE="$W/Mac Lockout Chrome.mobileconfig"
printf '127.0.0.1\tlocalhost\n::1             localhost\n' > "$MACLOCKOUT_HOSTS"

cat > "$BIN/stat" <<EOF
#!/bin/bash
[ "\$*" = "-f %Su /dev/console" ] && { cat "$FAKE/console"; exit 0; }
exec /usr/bin/stat "\$@"
EOF
cat > "$BIN/id" <<'EOF'
#!/bin/bash
[ "$1" = -u ] && [ -n "${2:-}" ] && { echo 501; exit 0; }
exec /usr/bin/id "$@"
EOF
cat > "$BIN/launchctl" <<EOF
#!/bin/bash
echo "launchctl \$*" >> "$FAKE/calls"
case "\$*" in
  *aevtrlgo*) [ -f "$FAKE/polite_works" ] && echo root > "$FAKE/console" ;;
  "bootout gui/"*) echo root > "$FAKE/console" ;;
esac
EOF
for c in dscacheutil killall; do printf '#!/bin/bash\necho "%s $*" >> "%s/calls"\n' "$c" "$FAKE" > "$BIN/$c"; done
# pmset: a screen that's on, unless the test made $FAKE/screen_off.
cat > "$BIN/pmset" <<EOF
#!/bin/bash
echo "Assertion status system-wide:"
[ -f "$FAKE/screen_off" ] || echo "   pid 1(powerd): PreventUserIdleSystemSleep named: \"Powerd - Prevent sleep while display is on\""
EOF
# profiles: prints whatever the test put in $FAKE/profiles (the installed profiles).
cat > "$BIN/profiles" <<EOF
#!/bin/bash
cat "$FAKE/profiles" 2>/dev/null; exit 0
EOF
cat > "$BIN/pkill" <<EOF
#!/bin/bash
echo "pkill \$*" >> "$FAKE/calls"; echo root > "$FAKE/console"
EOF
# ps: the real one, without the test apps of another part running at the same time.
cat > "$BIN/ps" <<EOF
#!/bin/bash
/bin/ps "\$@" | awk -v w="$W/" '!/\/apps\/(Fake Browser|Plain Tool|Tor Browser)\.app\// || index(\$0, w)'
EOF
chmod +x "$BIN"/*

pass=0; fail=0
ok()   { echo "  PASS  $1"; pass=$((pass+1)); }
bad()  { echo "  FAIL  $1"; fail=$((fail+1)); }
waitlog() { # pattern timeout
  local i; for i in $(seq 1 "$2"); do grep -q -- "$1" "$BASE/maclockout.log" 2>/dev/null && return 0; sleep 1; done; return 1; }
expect() { if waitlog "$1" "${3:-15}"; then ok "$2"; else bad "$2 (wanted: $1)"; fi; }
console() { echo "$1" > "$FAKE/console"; }
newlog() { : > "$BASE/maclockout.log"; }

# ── server ──
( cd "$ROOT/server" && PORT=$PORT MAC_KEY=m PHONE_KEY=p USER_KEY=u ADMIN_KEY=a CRON_KEY=c DEV_RECOVERY=on PARTNER_EMAIL=friend@example.com PARTNER_NAME=Zé exec node test/local-server.js > "$W/server.log" 2>&1 ) &
SPID=$!; sleep 1.5
server_clock() {  # moves the server's clock, so the results don't depend on when this runs
  local now mins
  now=$(curl -s "$URL/api/permission?key=a&format=text" | sed -n 's/^server_time=//p')
  mins=$(node -e "console.log(Math.floor((Date.parse('$1') - Date.parse('$now')) / 60000))")
  curl -s "$URL/__test/advance?minutes=$mins" > /dev/null
}
at() { node -e "console.log(Date.parse('$1') / 1000)"; }
# A Monday evening after the 20:00 check: brushed twice, no workout yet.
server_clock 2026-12-14T20:30:00-03:00
curl -s -X POST "$URL/api/brush" -H "Authorization: Bearer p" -H "Content-Type: application/json" \
  -d '{"brushes_csv":"2026-12-14T07:00:00-03:00,2026-12-14T07:02:10-03:00,Oral-B\n2026-12-14T19:00:00-03:00,2026-12-14T19:02:10-03:00,Oral-B"}' > /dev/null

printf 'URL="%s"\nKEY="m"\n' "$URL" > "$BASE/config"
echo dryrun > "$BASE/mode"
console randy

PATH="$BIN:$PATH" MACLOCKOUT_BASE=$BASE MACLOCKOUT_TICK=1 MACLOCKOUT_POLL=3 MACLOCKOUT_GRACE=4 MACLOCKOUT_RELOGIN_GRACE=2 \
  bash "$ROOT/mac/maclockoutd.sh" &
DPID=$!
trap 'kill $DPID $SPID 2>/dev/null; rm -rf "$W"' EXIT

NIGHT=$(curl -s "$URL/api/permission?key=a&format=text" | sed -n 's/^night_active=//p')
# Whatever locks the Mac first right now (the night, the morning brush, a workout…).
REASON=$(curl -s "$URL/api/permission?key=a&format=text" | sed -n 's/^reason=//p')
echo "(server says night_active=$NIGHT → expected reason $REASON)"

part() { [ -z "${PART:-}" ] || [ "$PART" = "$1" ]; }

if part 1; then
echo "Step 2 — dry run, noncompliant"
expect "YOU WOULD BE LOCKED OUT: $REASON" "dry run reports the lockout"
[ "$(cat "$FAKE/console")" = randy ] && ok "still logged in" || bad "was logged out in dry run"
grep -q 'aevtrlgo\|bootout gui' "$FAKE/calls" 2>/dev/null && bad "logout attempted in dry run" || ok "no logout attempted"
PATH="$BIN:$PATH" MACLOCKOUT_BASE=$BASE bash "$ROOT/mac/maclockout" status | grep -q "YOU WOULD BE LOCKED OUT" \
  && ok "maclockout status shows it" || bad "maclockout status"

echo "Blocked sites — hosts file and Chrome policy"
expect "Chrome policy: blocking x.com twitter.com ifood.com.br" "Chrome policy written"
grep -q '^0.0.0.0 www.ifood.com.br$' "$MACLOCKOUT_HOSTS" && grep -q '^:: x.com$' "$MACLOCKOUT_HOSTS" \
  && ok "hosts file blocks the sites and their www" || { bad "hosts file"; cat "$MACLOCKOUT_HOSTS"; }
grep -q '^127.0.0.1.localhost$' "$MACLOCKOUT_HOSTS" && ok "hosts file keeps its own lines" || bad "hosts file lost localhost"
[ "$(plutil -extract URLBlocklist.0 raw -o - "$MACLOCKOUT_CHROME_POLICY")" = x.com ] && ok "Chrome URLBlocklist starts with x.com" || bad "Chrome URLBlocklist"
[ "$(stat -f %Lp "$MACLOCKOUT_CHROME_POLICY")" = 644 ] && ok "Chrome can read the policy (644)" || bad "policy mode"
[ "$(plutil -extract SafeSitesFilterBehavior raw -o - "$MACLOCKOUT_CHROME_POLICY")" = 1 ] && ok "Chrome adult-site filter on" || bad "SafeSitesFilterBehavior"
[ "$(plutil -extract DnsOverHttpsMode raw -o - "$MACLOCKOUT_CHROME_POLICY")" = secure ] &&
  [ "$(plutil -extract DnsOverHttpsTemplates raw -o - "$MACLOCKOUT_CHROME_POLICY")" = https://family.cloudflare-dns.com/dns-query ] \
  && ok "Chrome DNS forced through the family resolver" || bad "Chrome secure DNS"
[ "$(plutil -extract ForceGoogleSafeSearch raw -o - "$MACLOCKOUT_CHROME_POLICY")" = true ] && ok "SafeSearch forced" || bad "ForceGoogleSafeSearch"
grep -q 'killall -HUP mDNSResponder' "$FAKE/calls" && ok "DNS cache flushed" || bad "DNS cache not flushed"
grep -q '^killall cfprefsd$' "$FAKE/calls" && ok "preferences cache refreshed after the Chrome policy changed" || bad "cfprefsd not restarted"
grep -q "preferences cache refreshed" "$BASE/maclockout.log" && ok "refresh logged" || bad "refresh not logged"
newlog
sed -i '' '/x.com/d' "$MACLOCKOUT_HOSTS"; rm -f "$MACLOCKOUT_CHROME_POLICY"
expect "hosts file: blocking x.com" "hosts edit undone"
expect "Chrome policy: blocking x.com" "deleted Chrome policy put back"
sleep 3; [ "$(grep -c 'blocking' "$BASE/maclockout.log")" = 2 ] && ok "no rewrites once in place" || { bad "keeps rewriting"; cat "$BASE/maclockout.log"; }
[ "$(grep -c 'preferences cache refreshed' "$BASE/maclockout.log")" = 1 ] && ok "cache refreshed once per change, not every tick" || bad "cache refreshed too often"
[ "$(grep -c '^# >>> maclockout' "$MACLOCKOUT_HOSTS")" = 1 ] && ok "one block in the hosts file" || bad "duplicate hosts block"
PATH="$BIN:$PATH" MACLOCKOUT_BASE=$BASE bash "$ROOT/mac/maclockout" status | grep -q "^Blocked sites:    x.com twitter.com" \
  && ok "maclockout status lists the blocked sites" || bad "maclockout status blocked sites"
PATH="$BIN:$PATH" MACLOCKOUT_BASE=$BASE bash "$ROOT/mac/maclockout" status | grep -q "^Adult sites:      blocked in Chrome" \
  && ok "maclockout status shows the adult filter" || bad "maclockout status adult filter"

fi

if part 2; then
echo "Chrome profile — written, asked for, and in charge once installed"
P="$MACLOCKOUT_PROFILE"
for i in $(seq 1 15); do grep -q "Install the Mac Lockout Chrome profile" "$FAKE/calls" 2>/dev/null && break; sleep 1; done
plutil -lint "$P" >/dev/null 2>&1 && ok "profile file is a valid plist" || bad "profile file missing or invalid"
[ "$(plutil -extract PayloadContent.0.PayloadType raw -o - "$P" 2>/dev/null)" = com.google.Chrome ] &&
  [ "$(plutil -extract PayloadContent.0.URLBlocklist.0 raw -o - "$P" 2>/dev/null)" = x.com ] &&
  [ "$(plutil -extract PayloadContent.0.SafeSitesFilterBehavior raw -o - "$P" 2>/dev/null)" = 1 ] &&
  [ "$(plutil -extract PayloadScope raw -o - "$P" 2>/dev/null)" = System ] \
  && ok "profile holds the Chrome blocks, for the whole Mac" || bad "profile content"
VER=$(sed -n 's/.*Version \([0-9a-f]\{8\}\)\..*/\1/p' "$P" | head -n 1)
grep -q "Install the Mac Lockout Chrome profile" "$FAKE/calls" \
  && ok "asks for the profile in a dialog" || bad "no profile dialog"
fake_profile() {  # $1 version
  printf '_computerlevel[1] attribute: name: Mac Lockout: Chrome\n_computerlevel[1] attribute: configurationDescription: Blocked sites and the adult-site filter in Chrome, from Mac Lockout. Version %s.\n_computerlevel[1] attribute: profileIdentifier: com.randy.maclockout.chrome\n' "$1" > "$FAKE/profiles"
}
newlog; fake_profile "$VER"
expect "Chrome profile: current" "installed profile seen as current"
rm -f "$MACLOCKOUT_CHROME_POLICY"; sleep 3
[ -e "$MACLOCKOUT_CHROME_POLICY" ] && bad "daemon rewrote the policy file macOS owns" || ok "leaves Chrome's policy file to macOS"
PATH="$BIN:$PATH" MACLOCKOUT_BASE=$BASE bash "$ROOT/mac/maclockout" status | grep -q "Chrome profile  installed" \
  && ok "maclockout status shows the profile" || bad "maclockout status profile"
newlog; : > "$FAKE/calls"; fake_profile 00000000
expect "Chrome profile: outdated" "an old profile is seen as outdated"
expect "asked for the Chrome profile (outdated)" "asks for the new version"
for i in $(seq 1 10); do curl -s "$URL/__test/redis?key=ml:chromeProfile" | grep -q outdated && break; sleep 1; done
curl -s "$URL/__test/redis?key=ml:chromeProfile" | grep -q outdated && ok "the server hears that the profile is behind" || bad "profile state not reported"
[ -e "$MACLOCKOUT_CHROME_POLICY" ] && bad "wrote the policy file over an outdated profile" || ok "still leaves the policy file alone"
newlog; rm -f "$FAKE/profiles"
expect "Chrome profile: missing" "profile removed → missing"
expect "Chrome policy: blocking x.com" "…and the daemon writes the policy file again"

echo "Other browsers — quit on sight"
if command -v cc >/dev/null && command -v plutil >/dev/null; then
  printf '#include <unistd.h>\nint main(void){sleep(120);return 0;}\n' > "$W/s.c"
  mkapp() {  # name bundle-id registers-for-http(yes/no)
    local a="$W/apps/$1.app"; mkdir -p "$a/Contents/MacOS"
    cc -o "$W/exe" "$W/s.c" && mv "$W/exe" "$a/Contents/MacOS/$1"
    { echo '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>'
      echo "<key>CFBundleIdentifier</key><string>$2</string>"
      [ "$3" = yes ] && echo '<key>CFBundleURLTypes</key><array><dict><key>CFBundleURLSchemes</key><array><string>http</string><string>https</string></array></dict></array>'
      echo '</dict></plist>'; } > "$a/Contents/Info.plist"
    "$a/Contents/MacOS/$1" & echo $! > "$W/$1.pid"
  }
  newlog
  mkapp "Fake Browser" test.fakebrowser yes
  mkapp "Plain Tool" test.plaintool no
  mkapp "Tor Browser" org.torproject.torbrowser no
  expect "closed Fake Browser (test.fakebrowser)" "a new browser is closed"
  expect "closed Tor Browser (org.torproject.torbrowser)" "a known browser is closed even without http links"
  sleep 2
  kill -0 "$(cat "$W/Fake Browser.pid")" 2>/dev/null && bad "fake browser still running" || ok "fake browser is gone"
  kill -0 "$(cat "$W/Plain Tool.pid")" 2>/dev/null && ok "an app that isn't a browser keeps running" || bad "plain app was closed"
  grep -q "Google Chrome\|Safari" "$BASE/maclockout.log" && bad "an allowed browser was closed" || ok "Chrome and Safari left alone"
  kill "$(cat "$W/Plain Tool.pid")" 2>/dev/null
else
  echo "  (no cc or plutil — skipped)"
fi

fi

if part 3; then
echo "Passes show up in maclockout status"
R=$(curl -s "$URL/api/pass?key=u&action=day&reason=testing&format=text")
echo "$R" | grep -q "The pass will unlock in about 1 hour" && ok "day pass requested from the phone endpoint" || bad "day pass request: $R"
for i in $(seq 1 15); do grep -q '^day_pass=requested$' "$BASE/state" 2>/dev/null && break; sleep 1; done   # the daemon's next answer
PATH="$BIN:$PATH" MACLOCKOUT_BASE=$BASE bash "$ROOT/mac/maclockout" status > "$W/status.txt"
grep -q "Day passes:       3 of 4 left this month; requested: confirm from the email before" "$W/status.txt" \
  && ok "maclockout status shows the pending day pass" || { bad "maclockout status passes"; cat "$W/status.txt"; }
curl -s "$URL/api/pass?key=u&action=cancel-day" > /dev/null

echo "A skip — asked, approved by the partner, then refused"
ST() { PATH="$BIN:$PATH" MACLOCKOUT_BASE=$BASE bash "$ROOT/mac/maclockout" status; }
stwait() { local i; for i in $(seq 1 15); do ST | grep -q "$1" && return 0; sleep 1; done; return 1; }
curl -s "$URL/api/pass?key=u&action=skip&reason=flu" > /dev/null
stwait "^Asked partner:    waiting for an answer (skip)" && ok "maclockout status shows the request" || { bad "pending skip"; ST; }
T=$(curl -s "$URL/__test/emails" | grep -o 'confirm?t=[A-Za-z0-9_-]*' | tail -n 1 | sed 's/.*=//')
newlog; curl -s -X POST "$URL/api/confirm" -d "t=$T&do=approve-today" > /dev/null
expect "ALLOWED" "approved → ALLOWED"
stwait "^Skip:             approved until" && ok "maclockout status shows the skip" || { bad "approved skip"; ST; }
newlog; curl -s -X POST "$URL/api/confirm" -d "t=$T&do=refuse" > /dev/null
expect "DENIED: $REASON" "refused afterwards → DENIED again"

echo "Recovery check — dev override flips to ALLOWED, clearing it flips back"
curl -s "$URL/api/admin?key=a&action=override&minutes=5" > /dev/null; newlog
expect "ALLOWED" "override → ALLOWED"
curl -s "$URL/api/admin?key=a&action=clear-override" > /dev/null; newlog
expect "DENIED: $REASON" "cleared → DENIED again"

fi

if part 4; then
echo "Step 3 — enforce"
newlog; : > "$FAKE/calls"; echo enforce > "$BASE/mode"
expect "logging out in" "logout scheduled"
expect "logged out randy" "randy logged out" 40
grep -q 'bootout gui/501' "$FAKE/calls" && ok "polite logout refused → bootout used" || bad "bootout not used"
newlog; console randy
expect "logged out randy" "logging back in → logged out again" 40

echo "Lid closed — nobody is logged out until the screen is on"
touch "$FAKE/screen_off"; newlog; : > "$FAKE/calls"; console randy
expect "the screen is off, so randy is logged out when it comes on" "screen off → the logout waits"
sleep 6
[ "$(cat "$FAKE/console")" = randy ] && ! grep -q "aevtrlgo\|bootout gui\|loginwindow" "$FAKE/calls" && ok "no logout attempted while it's off" || { bad "logout attempted with the screen off"; cat "$FAKE/calls"; }
[ "$(grep -c 'the screen is off' "$BASE/maclockout.log")" = 1 ] && ok "logged once" || bad "logged more than once"
rm -f "$FAKE/screen_off"
expect "logging out in 2s" "screen on → the short countdown (nobody was here while it was allowed)"
touch "$FAKE/screen_off"; sleep 4
grep -q "LOGGING OUT" "$BASE/maclockout.log" && bad "logged out although the lid was closed again" || ok "lid closed during the countdown → waits again"
newlog; rm -f "$FAKE/screen_off"
expect "logging out in 2s" "opened again → the short countdown again"
expect "LOGGING OUT randy" "then the logout starts"
touch "$FAKE/screen_off"
expect "the screen went off before the logout finished" "lid closed mid-logout → no force, try again later" 25
grep -q "bootout gui\|loginwindow$" "$FAKE/calls" && bad "forced a logout with the screen off" || ok "nothing force-quit"
newlog; rm -f "$FAKE/screen_off"
expect "logged out randy" "screen on → logged out" 40

echo "Step 4/5 — workout"
newlog
export END=$(at 2026-12-14T20:25:00-03:00)
R=$(bash "$ROOT/tools/send-test-workout.sh" "$URL" p weak)
echo "$R" | grep -q '"pass": false' && ok "weak workout doesn't qualify" || bad "weak workout: $R"
R=$(bash "$ROOT/tools/send-test-workout.sh" "$URL" p)
echo "$R" | grep -q '"pass": true' && ok "good workout qualifies" || bad "good workout: $R"
# Re-sending today's morning brush: the same one.
S=2026-12-14T07:00:00-03:00; E=2026-12-14T07:02:10-03:00
R=$(curl -s -X POST "$URL/api/brush" -H "Authorization: Bearer p" -H "Content-Type: application/json" -d "{\"brushes_csv\":\"$S,$E,Oral-B\"}")
echo "$R" | grep -q '"longEnough": 1' && ok "today's brush recorded" || bad "brush: $R"
if [ "$NIGHT" = true ]; then
  echo "  (night in New York — skipping the ALLOW checks)"
else
  console randy; : > "$FAKE/calls"
  expect "ALLOWED" "server ALLOW reaches the Mac"
  sleep 6
  [ "$(cat "$FAKE/console")" = randy ] && ok "stays logged in after workout" || bad "logged out despite ALLOW"

  echo "Allowed → denied while in use gets the long grace"
  newlog; curl -s "$URL/api/admin?key=a&action=reset-workouts" > /dev/null
  expect "logging out in 4s" "long grace used"
  expect "logged out randy" "logged out after grace" 40

  echo "Allowed, then denied with the lid closed: opening it still gets the long grace, once"
  curl -s "$URL/api/admin?key=a&action=override&minutes=60" > /dev/null; newlog; console randy
  expect "ALLOWED" "allowed again"
  sleep 2; touch "$FAKE/screen_off"; newlog
  curl -s "$URL/api/admin?key=a&action=clear-override" > /dev/null
  expect "the screen is off, so randy" "denied with the lid closed → waits"
  rm -f "$FAKE/screen_off"
  expect "logging out in 4s" "opened → time to save"
  touch "$FAKE/screen_off"; sleep 3; newlog; rm -f "$FAKE/screen_off"
  expect "logging out in 2s" "closing and opening it again doesn't buy more"
fi

fi

if part 5; then
echo "Daily checks — the 19:00 heads-up (server clock moved to Tue Dec 8 19:30 São Paulo)"
echo dryrun > "$BASE/mode"
waitlog "DENIED: .* (mode dryrun)" 30   # let the last step's logout finish
server_clock 2026-12-08T19:30:00-03:00
# Monday's cardio (35 min at 130 bpm, ending Mon 10:00) and Tuesday's morning brush.
BODY=$(node -e "const e=Date.parse('2026-12-07T10:00:00-03:00'),o=[];for(let t=e-35*60000;t<=e;t+=30000)o.push(new Date(t).toISOString()+',130,Randy\u2019s Apple Watch');console.log(JSON.stringify({samples_csv:o.join('\\n')}))")
curl -s -X POST "$URL/api/workout" -H "Authorization: Bearer p" -H "Content-Type: application/json" -d "$BODY" | grep -q '"cardio": true' && ok "Monday's cardio recorded" || bad "workout post"
curl -s -X POST "$URL/api/brush" -H "Authorization: Bearer p" -H "Content-Type: application/json" \
  -d '{"brushes":[{"start":"2026-12-08T08:00:00-03:00","end":"2026-12-08T08:02:30-03:00","source":"Oral-B"}]}' > /dev/null
touch "$FAKE/screen_off"; newlog; : > "$FAKE/calls"; console randy; sleep 6
grep -q "notice:" "$BASE/maclockout.log" && bad "heads-up shown with the lid closed" || ok "heads-up waits for the screen"
rm -f "$FAKE/screen_off"
expect "notice: At 20:00 the Mac locks until you do a workout (30+ min) and brush your teeth (1 of 2 so far)." "heads-up shown on the Mac"
grep -q "At 20:00 the Mac locks" "$FAKE/calls" && ok "shown in a dialog" || bad "no dialog"
sleep 5; [ "$(grep -c 'notice:' "$BASE/maclockout.log")" = 1 ] && ok "shown once" || bad "notice repeated"
PATH="$BIN:$PATH" MACLOCKOUT_BASE=$BASE bash "$ROOT/mac/maclockout" status > "$W/status.txt"
grep -q "^Today's workout:  not yet (any workout, 30+ min)" "$W/status.txt" && grep -q "^Brushes today:    1 of 2 by 20:00" "$W/status.txt" && grep -q "^Your data:        PROBLEM: Hevy: not connected" "$W/status.txt" \
  && ok "maclockout status shows today's checks" || { bad "maclockout status checks"; cat "$W/status.txt"; }
curl -s "$URL/__test/advance?minutes=31" > /dev/null
expect "LOCKED OUT: workout_due" "20:00 → locked: workout due"

echo "From Jan 4 2027 — the 11:00 check (server clock moved to Tue Jan 5 10:30 São Paulo)"
server_clock 2027-01-05T10:30:00-03:00
curl -s -X POST "$URL/api/brush" -H "Authorization: Bearer p" -H "Content-Type: application/json" \
  -d '{"brushes_csv":"2027-01-05T07:00:00-03:00,2027-01-05T07:02:10-03:00,Oral-B"}' > /dev/null
newlog; console randy
expect "LOCKED OUT: reading_short" "nothing read yet → locked"
curl -s -X POST "$URL/api/read" -H "Authorization: Bearer p" -d "event=open" > /dev/null
curl -s "$URL/__test/advance?minutes=31" > /dev/null
curl -s -X POST "$URL/api/read" -H "Authorization: Bearer p" -d "event=close" > /dev/null
newlog
expect "LOCKED OUT: workout_due" "read 31 minutes, now past 11:00 → locked for the workout"
PATH="$BIN:$PATH" MACLOCKOUT_BASE=$BASE bash "$ROOT/mac/maclockout" status > "$W/status.txt"
grep -q "^This week:        0 of 5 workouts. Still needed: 5, including 2 cardio and 2 lifts" "$W/status.txt" &&
  grep -q "^Reading (week):   31m of 30m needed for today" "$W/status.txt" &&
  grep -q "^Weekend time:     16h for Saturday and Sunday together" "$W/status.txt" \
  && ok "maclockout status shows the week" || { bad "maclockout status week"; cat "$W/status.txt"; }

echo "Events on the server"
curl -s "$URL/api/events?key=a" | grep -o '"type": "[a-z-]*"' | sort | uniq -c | sed 's/^/    /'

fi

if part 6; then
echo "Fail closed — server gone"
kill $DPID 2>/dev/null; wait $DPID 2>/dev/null
cat > "$BASE/state" <<EOF
allowed=true
reason=
lease_seconds=4
received_at=$(date +%s)
EOF
echo dryrun > "$BASE/mode"; newlog; console randy
printf 'URL="http://127.0.0.1:1"\nKEY="m"\n' > "$BASE/config"
PATH="$BIN:$PATH" MACLOCKOUT_BASE=$BASE MACLOCKOUT_TICK=1 MACLOCKOUT_POLL=2 bash "$ROOT/mac/maclockoutd.sh" &
DPID=$!
expect "ALLOWED" "cached ALLOW honored while the lease lasts" 5
expect "YOU WOULD BE LOCKED OUT: no_recent_allow" "lease expired → denied" 15

echo "Stop signal — SIGTERM sends Healthchecks /start"
HCPORT=$((PORT + 1)); mkdir -p "$W/hc"
( cd "$W/hc" && exec python3 -m http.server "$HCPORT" > "$W/hc.log" 2>&1 ) & HCPID=$!
sleep 1
printf 'URL="http://127.0.0.1:1"\nKEY="m"\nHC_URL="http://127.0.0.1:%s/ping/abc"\n' "$HCPORT" > "$BASE/config"
sleep 2; kill -TERM $DPID; sleep 2
grep -q 'GET /ping/abc/start' "$W/hc.log" && ok "stop signal sent on SIGTERM" || bad "no stop signal"
kill -0 $DPID 2>/dev/null && bad "daemon still running after SIGTERM" || ok "daemon exited"
kill $HCPID 2>/dev/null

echo "Waking after the lease ran out — wait for the server, once"
# A fake date: "date +%s" adds the seconds in $FAKE/offset, so raising it looks like a sleep.
echo 0 > "$FAKE/offset"
cat > "$BIN/date" <<EOF
#!/bin/bash
[ "\$*" = "+%s" ] && { echo \$(( \$(/bin/date +%s) + \$(cat "$FAKE/offset") )); exit 0; }
exec /bin/date "\$@"
EOF
chmod +x "$BIN/date"
sleep_mac() { echo $(( $(cat "$FAKE/offset") + $1 )) > "$FAKE/offset"; }
start_awake_daemon() {  # $1 server URL; an ALLOW with a 60 s lease, received just now
  printf 'allowed=true\nreason=\nlease_seconds=60\nreceived_at=%s\n' "$(PATH="$BIN:$PATH" date +%s)" > "$BASE/state"
  printf 'URL="%s"\nKEY="m"\n' "$1" > "$BASE/config"
  echo enforce > "$BASE/mode"; newlog; : > "$FAKE/calls"; console randy
  PATH="$BIN:$PATH" MACLOCKOUT_BASE=$BASE MACLOCKOUT_TICK=1 MACLOCKOUT_POLL=600 MACLOCKOUT_GRACE=4 \
    MACLOCKOUT_RELOGIN_GRACE=2 MACLOCKOUT_WAKE_WAIT=6 bash "$ROOT/mac/maclockoutd.sh" &
  DPID=$!
}
# 1. No network after the wake: wait 6 s (awake), then the long grace, then logout.
start_awake_daemon "http://127.0.0.1:1"
expect "ALLOWED" "awake with a fresh ALLOW" 5
newlog; sleep_mac 3600
expect "woke up after the lease ran out" "wake after the lease ran out → waiting" 5
sleep 3
grep -q "logging out in" "$BASE/maclockout.log" && bad "countdown started while waiting" || ok "no countdown while waiting"
grep -q "server problem" "$BASE/maclockout.log" && bad "failures logged while waiting" || ok "failures right after the wake not logged"
expect "no answer from the server .*s after waking (http 000)" "gives up after the wait" 10
expect "logging out in 4s" "then the long grace (time to save)" 5
expect "logged out randy" "then logged out" 40
# 2. Sleeping and waking again doesn't start a new wait.
newlog; console randy; sleep_mac 3600
expect "logging out in" "next wake: countdown right away" 10
grep -q "woke up after the lease ran out" "$BASE/maclockout.log" && bad "a second wake started a new wait" || ok "no second wait"
kill $DPID 2>/dev/null; wait $DPID 2>/dev/null
# 3. The server answers during the wait: act on that answer.
curl -s "$URL/api/admin?key=a&action=override&minutes=5" > /dev/null
start_awake_daemon "http://127.0.0.1:1"
expect "ALLOWED" "awake with a fresh ALLOW (2)" 5
sleep_mac 3600
expect "woke up after the lease ran out" "wake → waiting (2)" 5
printf 'URL="%s"\nKEY="m"\n' "$URL" > "$BASE/config"   # Wi-Fi is back
expect "server reachable (http 200)" "the server answers during the wait" 10
sleep 8
[ "$(cat "$FAKE/console")" = randy ] && ! grep -q "logging out in" "$BASE/maclockout.log" \
  && ok "fresh ALLOW → nobody logged out" || { bad "logged out despite the ALLOW"; cat "$BASE/maclockout.log"; }
curl -s "$URL/api/admin?key=a&action=clear-override" > /dev/null
# 4. A short nap with the lease still good: no wait, nothing logged.
newlog; sleep_mac 20; sleep 3
grep -q "woke up\|server problem" "$BASE/maclockout.log" && bad "short nap logged something" || ok "short nap: nothing to wait for"
kill $DPID 2>/dev/null; wait $DPID 2>/dev/null
rm -f "$BIN/date"
fi

echo; echo "$pass passed, $fail failed"
[ "$fail" = 0 ]
