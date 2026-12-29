#!/bin/bash
# maclockoutd.sh — the Mac enforcer. Runs as root under launchd
# (com.randy.maclockout), from boot, forever.
#
# It does not decide anything about workouts or bedtime. It asks the server
# "may Randy use this Mac right now?" and acts on the answer:
#   allowed  → nothing.
#   denied   → whoever is logged in at the screen gets logged out, and logged
#              out again every time they log back in, until the answer changes.
#
# Fail closed: an ALLOW is only good for the lease the server attached to it
# (≤ 15 min). No fresh ALLOW → denied, reason "no_recent_allow".
# The lease keeps running while the Mac sleeps. When it ran out during a sleep,
# the Mac wakes with no answer and Wi-Fi still joining (up to a minute on a new
# network or a phone hotspot). Then the daemon asks every tick and waits up to
# 90 s of awake time for an answer before it starts the logout countdown. Once
# per lost lease: waking it again doesn't buy more time, only a fresh answer does.
#
# Nobody is logged out while the screen is off (lid closed, or asleep but for macOS's
# few-second wakes): macOS can't finish a logout then. On Dec 23-24 2026 all 29 tries of
# one night failed, each ending in a killed loginwindow. The logout waits for the screen.
#
# Mode (file $BASE/mode): "dryrun" only reports "YOU WOULD BE LOCKED OUT";
# "enforce" logs you out. Missing/unknown → dryrun.
#
# Blocked sites: the server also sends a list of sites that are blocked at all
# times, in both modes (blocked_sites=…). They're blocked two ways, and both are
# put back within one tick if edited or deleted:
#   Chrome      a managed policy (URLBlocklist): the domain and all its
#               subdomains, in every window, incognito included.
#   hosts file  the domain and its www point nowhere, for Safari and any other browser.
# Adult sites (adult_filter=true): the same Chrome policy file turns on Chrome's
# adult-site filter (SafeSitesFilterBehavior), forces Google SafeSearch, and sends
# all of Chrome's DNS through Cloudflare's family resolver, which refuses adult
# domains (DnsOverHttpsMode "secure": no fallback to the normal DNS).
# Notices: a heads-up from the server (notice=…, up to an hour before a check, like 20:00, when the
# check isn't met yet) is shown once in a dialog.
# And every other browser is quit on sight: any running app that registers for
# http/https links, or is a known browser, unless the server lists its bundle ID
# (allowed_browsers=…). That covers browsers installed later, Tor and VPN browsers.

set -u
BASE=${MACLOCKOUT_BASE:-/usr/local/maclockout}
CONF=$BASE/config          # root-only: URL, KEY, HC_URL
MODEF=$BASE/mode           # dryrun | enforce
STATE=$BASE/state          # last server answer (world-readable, no secrets)
LOG=$BASE/maclockout.log
SITES=$BASE/blocked_sites  # last list of blocked sites from the server
BROWSERS=$BASE/allowed_browsers  # last list of allowed browsers (bundle IDs) from the server
ADULT=$BASE/adult_filter   # "true" while the server asks for the adult-site filter
PROFILE_STATE=$BASE/chrome_profile  # current | outdated | missing | not_needed (for maclockout status)
PROFILE_FILE=${MACLOCKOUT_PROFILE:-"/Users/Shared/Mac Lockout Chrome.mobileconfig"}
PROFILE_ID=com.randy.maclockout.chrome
FAMILY_DOH="https://family.cloudflare-dns.com/dns-query"
HOSTS=${MACLOCKOUT_HOSTS:-/etc/hosts}
CHROME_POLICY=${MACLOCKOUT_CHROME_POLICY:-"/Library/Managed Preferences/com.google.Chrome.plist"}

TICK=${MACLOCKOUT_TICK:-5}             # seconds between checks of the screen
POLL_SECONDS=${MACLOCKOUT_POLL:-60}    # ask the server this often
DENY_POLL_SECONDS=10                   # …and this often while a logout is pending
GRACE_SECONDS=${MACLOCKOUT_GRACE:-60}  # allowed → denied while you're using it: time to save
RELOGIN_GRACE_SECONDS=${MACLOCKOUT_RELOGIN_GRACE:-10}  # logged in while denied: time to read why
REPORT_EVERY=300                       # dry run: repeat the report this often
WAKE_GAP_SECONDS=30                    # this long between two ticks = the Mac was asleep
WAKE_SETTLE_SECONDS=30                 # just woke: ask every tick, don't log failures
WAKE_WAIT_SECONDS=${MACLOCKOUT_WAKE_WAIT:-90}  # lease ran out asleep: awake time to wait for an answer

log() { printf '%s %s\n' "$(date '+%F %T')" "$*" >> "$LOG"; }
isnum() { case "$1" in ''|*[!0-9]*) return 1 ;; esac; }

URL=""; KEY=""
load_conf() {
  [ -f "$CONF" ] && . "$CONF"
  MODE=$(cat "$MODEF" 2>/dev/null | tr -d '[:space:]')
  [ "$MODE" = enforce ] || MODE=dryrun
}

console_user() {
  local u
  u=$(stat -f %Su /dev/console 2>/dev/null)
  case "$u" in ''|root|_*|loginwindow) return 1 ;; esac
  echo "$u"
}

# Is a screen on (built-in or external)? powerd holds this assertion exactly
# while a display is on. The few-second "dark wakes" macOS does with the lid
# closed have every screen off. If pmset can't be read, say on.
screen_on() {
  local a
  a=$(pmset -g assertions 2>/dev/null)
  case "$a" in *"Assertion status"*) ;; *) return 0 ;; esac
  case "$a" in *"Prevent sleep while display is on"*) return 0 ;; esac
  return 1
}

# Seconds since the last keyboard/trackpad input, so the minutes a screen stays
# lit after you walk away aren't counted as use. 0 while something is keeping
# the screen on (a video), and 0 if it can't be read.
idle_seconds() {
  local ns
  pmset -g assertions 2>/dev/null | grep -qE '^ *PreventUserIdleDisplaySleep +[1-9]' && { echo 0; return; }
  ns=$(ioreg -c IOHIDSystem -d 4 2>/dev/null | awk '/HIDIdleTime/ {print $NF; exit}')
  if isnum "$ns"; then echo $((ns / 1000000000)); else echo 0; fi
}

# ---- server ------------------------------------------------------------------
last_fetch=0; last_http=""; last_code=""; fetch_ok=0
woke_at=0; hold=0; held_for=0   # see "After a wake" in the main loop
fetch() {
  local tmp code present=0 idle=0
  # "At the Mac" = logged in at the console with a screen on.
  if [ -n "${1:-}" ] && screen_on; then present=1; idle=$(idle_seconds); fi
  tmp=$(mktemp "$BASE/.resp.XXXXXX") || return 1
  # profile=…: whether the installed Chrome profile has the current block list (your partner hears if it stays behind).
  code=$(curl -s -m 10 -H "Authorization: Bearer $KEY" -o "$tmp" -w '%{http_code}' \
    "$URL/api/permission?format=text&user_present=$present&idle_seconds=$idle&mode=$MODE&profile=$(tr -cd 'a-z_' < "$PROFILE_STATE" 2>/dev/null)")
  last_fetch=$(date +%s); last_code=${code:-none}; fetch_ok=0
  if [ "$code" = 200 ] && grep -qE '^allowed=(true|false)$' "$tmp"; then
    fetch_ok=1
    { grep -E '^[a-z_]+=' "$tmp"; echo "received_at=$last_fetch"; } > "$STATE.tmp"
    chmod 644 "$STATE.tmp"; mv -f "$STATE.tmp" "$STATE"
    # Older servers don't send the list: keep the last one.
    if grep -q '^blocked_sites=' "$tmp"; then
      sed -n 's/^blocked_sites=//p' "$tmp" | head -n 1 > "$SITES.tmp"; chmod 644 "$SITES.tmp"; mv -f "$SITES.tmp" "$SITES"
    fi
    if grep -q '^adult_filter=' "$tmp"; then
      sed -n 's/^adult_filter=//p' "$tmp" | head -n 1 > "$ADULT.tmp"; chmod 644 "$ADULT.tmp"; mv -f "$ADULT.tmp" "$ADULT"
    fi
    if grep -q '^allowed_browsers=' "$tmp"; then
      sed -n 's/^allowed_browsers=//p' "$tmp" | head -n 1 > "$BROWSERS.tmp"; chmod 644 "$BROWSERS.tmp"; mv -f "$BROWSERS.tmp" "$BROWSERS"
    fi
    [ "$last_http" != 200 ] && log "server reachable (http 200)"
    last_http=200
  elif [ "$hold" = 1 ] || [ $((last_fetch - woke_at)) -lt "$WAKE_SETTLE_SECONDS" ]; then
    :   # just woke: Wi-Fi is usually still joining. Not worth a line (the next tick asks again).
  else
    [ "$last_http" != "$last_code" ] && log "server problem: http $last_code — keeping last answer until its lease runs out"
    last_http=$last_code
  fi
  rm -f "$tmp"
}
field() { sed -n "s/^$1=//p" "$STATE" 2>/dev/null | head -n 1; }

# Sets ALLOWED (1/0) and REASON from the last server answer and its lease.
evaluate() {
  local allowed received lease now
  now=$(date +%s)
  allowed=$(field allowed); received=$(field received_at); lease=$(field lease_seconds)
  isnum "$received" || received=0
  isnum "$lease" || lease=0
  if [ "$allowed" = true ] && [ "$now" -ge "$received" ] && [ "$now" -lt $((received + lease)) ]; then
    ALLOWED=1; REASON=""
  elif [ "$allowed" = false ]; then
    ALLOWED=0; REASON=$(field reason)
  else
    ALLOWED=0; REASON=no_recent_allow
  fi
  case "$REASON" in *[!a-z_]*) REASON=unknown ;; esac
  [ "$ALLOWED" = 0 ] && [ -z "$REASON" ] && REASON=unknown
  return 0
}

# ---- blocked sites -----------------------------------------------------------
H_BEGIN="# >>> maclockout blocked sites (the daemon rewrites this; edits are undone)"
H_END="# <<< maclockout blocked sites"

# The last list from the server, space-separated; anything that isn't a plain
# lowercase domain is dropped.
blocked_sites() {
  tr -s ' ' '\n' 2>/dev/null < "$SITES" |
    grep -E '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$' |
    awk '!seen[$0]++' | tr '\n' ' ' | sed 's/ $//'
}

hosts_block() {   # $1 domains
  local d h
  [ -n "$1" ] || return 0
  echo "$H_BEGIN"
  for d in $1; do for h in "$d" "www.$d"; do printf '0.0.0.0 %s\n:: %s\n' "$h" "$h"; done; done
  echo "$H_END"
}

# Returns 0 if it changed the hosts file.
apply_hosts() {   # $1 domains
  local want have tmp
  want=$(hosts_block "$1")
  have=$(sed -n '/^# >>> maclockout blocked sites/,/^# <<< maclockout blocked sites/p' "$HOSTS" 2>/dev/null)
  [ "$want" = "$have" ] && return 1
  tmp="$HOSTS.maclockout.tmp"
  { sed '/^# >>> maclockout blocked sites/,/^# <<< maclockout blocked sites/d' "$HOSTS"
    [ -n "$want" ] && printf '%s\n' "$want"; } > "$tmp" || { rm -f "$tmp"; return 1; }
  cat "$tmp" > "$HOSTS"; rm -f "$tmp"      # cat keeps the file's owner and mode
  dscacheutil -flushcache 2>/dev/null; killall -HUP mDNSResponder 2>/dev/null
  return 0
}

# Chrome's policy keys, as plist XML (inside a <dict>).
chrome_keys() {   # $1 domains, $2 adult filter (true or anything else)
  local d
  if [ -n "$1" ]; then
    echo '<key>URLBlocklist</key><array>'
    for d in $1; do echo "<string>$d</string>"; done
    echo '</array>'
  fi
  if [ "$2" = true ]; then
    echo '<key>SafeSitesFilterBehavior</key><integer>1</integer>'
    echo '<key>ForceGoogleSafeSearch</key><true/>'
    echo '<key>DnsOverHttpsMode</key><string>secure</string>'
    echo "<key>DnsOverHttpsTemplates</key><string>$FAMILY_DOH</string>"
  fi
}
PLIST_HEAD='<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">'

# Returns 0 if it changed Chrome's policy file.
apply_chrome() {  # $1 domains, $2 adult filter (true or anything else)
  local tmp
  if [ -z "$1" ] && [ "$2" != true ]; then
    [ -e "$CHROME_POLICY" ] || return 1
    rm -f "$CHROME_POLICY"; return 0
  fi
  mkdir -p "$(dirname "$CHROME_POLICY")"
  tmp="$CHROME_POLICY.maclockout.tmp"
  { echo "$PLIST_HEAD"; echo '<plist version="1.0"><dict>'; chrome_keys "$1" "$2"; echo '</dict></plist>'; } > "$tmp"
  if cmp -s "$tmp" "$CHROME_POLICY"; then rm -f "$tmp"; return 1; fi
  chmod 644 "$tmp"; mv -f "$tmp" "$CHROME_POLICY"
  return 0
}

# macOS caches preference files (cfprefsd), and a policy file written straight
# to disk isn't always seen: on Nov 30 2026 a restarted Chrome still showed the
# new keys as "Not set" until Reload policies. So after every change, restart
# cfprefsd (launchd starts it again on demand), then touch the file so Chrome's
# watcher reloads its policies from the fresh copy.
refresh_prefs() {
  killall cfprefsd 2>/dev/null
  sleep 1
  touch "$CHROME_POLICY" 2>/dev/null
  log "preferences cache refreshed (Chrome reloads its policies)"
}

# ---- the Chrome profile --------------------------------------------------------
# macOS deletes hand-written files in /Library/Managed Preferences at every login
# and logout (its own managed settings, Screen Time's, are rewritten then), and
# Chrome can start in that gap with no policies at all. A configuration profile
# is managed by macOS itself: it writes the profile's settings back at every
# login, so Chrome always starts with them. Installing one needs Randy's approval
# in System Settings, so the daemon only writes the profile file to
# /Users/Shared and asks him (a dialog) to install it.
#   profile installed and current → the daemon leaves Chrome's policy file to macOS
#   installed but outdated (the list changed) → same, and asks for the new one
#   not installed (or removed) → the daemon writes the policy file itself, as before
PROFILE_SAID=""; PROFILE_SAID_AT=0; PROFILE_SAID_TO=""

profile_version() {   # $1 domains, $2 adult filter → 8 hex characters
  printf '%s|%s' "$1" "$2" | shasum | cut -c1-8
}
uuid_of() {           # $1 text → a stable UUID-shaped string
  local h; h=$(printf '%s' "$1" | shasum | tr 'a-f' 'A-F')
  echo "${h:0:8}-${h:8:4}-${h:12:4}-${h:16:4}-${h:20:12}"
}

# Writes the profile file when its version differs. Returns 0 if it wrote it.
write_profile() {     # $1 domains, $2 adult filter, $3 version
  local tmp
  grep -q "Version $3\." "$PROFILE_FILE" 2>/dev/null && return 1
  tmp="$PROFILE_FILE.tmp"
  {
    echo "$PLIST_HEAD"
    echo '<plist version="1.0"><dict>'
    echo '<key>PayloadContent</key><array><dict>'
    echo '<key>PayloadType</key><string>com.google.Chrome</string>'
    echo "<key>PayloadIdentifier</key><string>$PROFILE_ID.policy</string>"
    echo "<key>PayloadUUID</key><string>$(uuid_of "$PROFILE_ID.policy $3")</string>"
    echo '<key>PayloadVersion</key><integer>1</integer>'
    echo '<key>PayloadDisplayName</key><string>Google Chrome</string>'
    chrome_keys "$1" "$2"
    echo '</dict></array>'
    echo '<key>PayloadDisplayName</key><string>Mac Lockout: Chrome</string>'
    echo "<key>PayloadDescription</key><string>Blocked sites and the adult-site filter in Chrome, from Mac Lockout. Version $3.</string>"
    echo "<key>PayloadIdentifier</key><string>$PROFILE_ID</string>"
    echo '<key>PayloadScope</key><string>System</string>'
    echo '<key>PayloadType</key><string>Configuration</string>'
    echo "<key>PayloadUUID</key><string>$(uuid_of "$PROFILE_ID $3")</string>"
    echo '<key>PayloadVersion</key><integer>1</integer>'
    echo '</dict></plist>'
  } > "$tmp" || { rm -f "$tmp"; return 1; }
  chmod 644 "$tmp"; mv -f "$tmp" "$PROFILE_FILE"
  return 0
}

# current | outdated | missing, for the installed profile vs version $1.
profile_state() {
  local out pfx
  out=$(profiles show -type configuration 2>/dev/null)
  pfx=$(printf '%s\n' "$out" | grep -m1 "attribute: profileIdentifier: $PROFILE_ID\$" | sed 's/ attribute:.*//')
  [ -n "$pfx" ] || { echo missing; return 0; }
  printf '%s\n' "$out" | grep -F "$pfx attribute: configurationDescription:" | grep -q "Version $1\." && echo current || echo outdated
}

# Asks for the profile in a dialog: on a change, on a new login, and every hour.
ask_for_profile() {   # $1 state, $2 user
  local now msg
  now=$(date +%s)
  [ -n "$2" ] || return 0
  [ "$1" = "$PROFILE_SAID" ] && [ "$2" = "$PROFILE_SAID_TO" ] && [ $((now - PROFILE_SAID_AT)) -lt 3600 ] && return 0
  case "$1" in missing|outdated) screen_on || return 0 ;; esac   # nobody would see it: ask once the screen is on
  PROFILE_SAID=$1; PROFILE_SAID_TO=$2; PROFILE_SAID_AT=$now
  case "$1" in
    missing)  msg="Install the Mac Lockout Chrome profile, so Chrome keeps its blocks after every login: open /Users/Shared/Mac Lockout Chrome.mobileconfig, then approve it in System Settings, General, Device Management. Your partner gets an email if it takes more than a day." ;;
    outdated) msg="The Chrome block list changed: open /Users/Shared/Mac Lockout Chrome.mobileconfig and approve the new version in System Settings, General, Device Management. Your partner gets an email if it takes more than a day." ;;
    *) return 0 ;;
  esac
  log "asked for the Chrome profile ($1)"
  tell_user "$2" "$msg"
}

apply_blocks() {
  local sites adult version state
  sites=$(blocked_sites)
  adult=$(cat "$ADULT" 2>/dev/null | tr -d '[:space:]')
  apply_hosts "$sites" && log "hosts file: blocking ${sites:-nothing}"
  if [ -z "$sites" ] && [ "$adult" != true ]; then
    state=not_needed
  else
    version=$(profile_version "$sites" "$adult")
    write_profile "$sites" "$adult" "$version" && log "Chrome profile file written (version $version): $PROFILE_FILE"
    state=$(profile_state "$version")
  fi
  [ "$(cat "$PROFILE_STATE" 2>/dev/null)" = "$state" ] || { echo "$state" > "$PROFILE_STATE"; chmod 644 "$PROFILE_STATE"; log "Chrome profile: $state"; }
  # With the profile installed, macOS owns Chrome's policy file: leave it alone.
  if [ "$state" != current ] && [ "$state" != outdated ]; then
    if apply_chrome "$sites" "$adult"; then
      log "Chrome policy: blocking ${sites:-nothing}; adult filter ${adult:-off}"
      refresh_prefs
    fi
  fi
  ask_for_profile "$state" "${u:-}"
  return 0
}

# ---- notices -----------------------------------------------------------------
# The server's heads-up (notice=…), shown once per text. Only plain characters
# get through to the dialog.
LAST_NOTICE=""
show_notice() {   # $1 user
  local n
  n=$(field notice | tr -cd 'A-Za-z0-9 .,:;()+/-')
  if [ -z "$n" ]; then LAST_NOTICE=""; return 0; fi
  [ "$n" = "$LAST_NOTICE" ] && return 0
  [ -n "$1" ] && screen_on || return 0   # shown once, so wait until someone can see it
  LAST_NOTICE=$n
  log "notice: $n"
  tell_user "$1" "$n"
}

# ---- other browsers ----------------------------------------------------------
# Known browsers, in case one doesn't register for http links (bundle ID prefixes).
KNOWN_BROWSERS="org.torproject. org.mozilla. com.operasoftware. com.brave. com.microsoft.edgemac com.vivaldi. company.thebrowser. org.chromium. com.google.Chrome. com.duckduckgo."

is_browser() {    # $1 bundle path, $2 bundle ID
  local p
  plutil -extract CFBundleURLTypes json -o - "$1/Contents/Info.plist" 2>/dev/null | grep -qE '"https?"' && return 0
  for p in $KNOWN_BROWSERS; do case "$2" in "$p"*) return 0 ;; esac; done
  return 1
}

# Running app bundles (the outermost .app of each process), one per line.
running_apps() { ps -axo comm= | grep '\.app/' | sed 's|\(\.app\)/.*|\1|' | sort -u; }

QUIT_SENT=""      # bundles sent a polite quit on the last tick
close_other_browsers() {
  local allowed app id name pids sent="" sig
  [ -s "$BROWSERS" ] || return 0      # no list from the server yet: leave browsers alone
  allowed=" $(tr -s ' \n' '  ' < "$BROWSERS") "
  while IFS= read -r app; do
    id=$(plutil -extract CFBundleIdentifier raw -o - "$app/Contents/Info.plist" 2>/dev/null) || continue
    case "$allowed" in *" $id "*) continue ;; esac
    is_browser "$app" "$id" || continue
    pids=$(ps -axo pid=,comm= | awk -v a="$app/" 'index(substr($0, index($0, $2)), a) == 1 {print $1}')
    [ -n "$pids" ] || continue
    name=$(basename "$app" .app | tr -cd 'A-Za-z0-9 ._-')
    case "$QUIT_SENT" in *"|$app|"*) sig=KILL ;; *) sig=TERM ;; esac
    kill -"$sig" $pids 2>/dev/null
    sent="$sent|$app|"
    if [ "$sig" = TERM ]; then
      log "closed $name ($id): only the allowed browsers may run"
      [ -n "${u:-}" ] && tell_user "$u" "Only Chrome and Safari are allowed on this Mac. $name was closed."
    else
      log "force-quit $name ($id)"
    fi
  done < <(running_apps)
  QUIT_SENT=$sent
}

# ---- talking to / removing the person at the screen --------------------------
tell_user() {   # $1 user, $2 message (our own text only — no quotes in it)
  local uid
  uid=$(id -u "$1" 2>/dev/null) || return 0
  launchctl asuser "$uid" sudo -u "$1" osascript -e \
    "display dialog \"$2\" with title \"Mac Lockout\" buttons {\"OK\"} default button 1 with icon stop giving up after 60" \
    >/dev/null 2>&1 &
}

log_out() {     # $1 user
  local u=$1 uid i
  uid=$(id -u "$u" 2>/dev/null) || return 0
  log "LOGGING OUT $u (reason: $REASON)"
  # 1. Ask nicely (apps get to quit; no "are you sure" box).
  launchctl asuser "$uid" sudo -u "$u" osascript -e 'tell application "loginwindow" to «event aevtrlgo»' >/dev/null 2>&1 &
  for i in $(seq 1 15); do sleep 1; [ "$(console_user)" = "$u" ] || { log "logged out $u"; return 0; }; done
  # The lid was closed meanwhile: macOS can't finish now. The main loop tries again once the screen is on.
  screen_on || { log "the screen went off before the logout finished — trying again when it's on"; return 0; }
  # 2. Insist.
  log "polite logout didn't finish — ending the session"
  launchctl bootout "gui/$uid" >/dev/null 2>&1 &
  for i in $(seq 1 10); do sleep 1; [ "$(console_user)" = "$u" ] || { log "logged out $u"; return 0; }; done
  # 3. Last resort.
  pkill -9 -u "$uid" loginwindow
  log "killed loginwindow for $u"
}

# ---- "I'm being stopped" -----------------------------------------------------
# launchd sends SIGTERM when the daemon is unloaded (and at shutdown/restart).
# Sleep and a closed lid do NOT stop it. We tell Healthchecks a "start" signal;
# the server's next ping (the first check-in after the daemon is running again)
# is the matching "success". No success within the check's grace time → alarm.
stopping() {
  log "STOPPING (SIGTERM) — sending stop signal"
  [ -n "${HC_URL:-}" ] && curl -s -m 5 -o /dev/null "$HC_URL/start"
  exit 0
}
trap stopping TERM INT

# ---- main loop ---------------------------------------------------------------
mkdir -p "$BASE"; touch "$LOG"; chmod 644 "$LOG"
load_conf
log "started (pid $$, mode $MODE)"
prev_key=""; logout_at=0; logout_user=""; last_report=0
save_for=""        # who was logged in while the Mac was allowed: gets the long grace, once
screen_wait=0      # 1 = a logout is waiting for the screen to come on
prev_tick=$(date +%s)

while true; do
  load_conf
  [ -f "$LOG" ] && [ "$(wc -l < "$LOG")" -gt 5000 ] && { tail -n 2000 "$LOG" > "$LOG.tmp"; mv -f "$LOG.tmp" "$LOG"; }
  now=$(date +%s)
  u=$(console_user) || u=""

  # After a wake. The daemon doesn't run while the Mac sleeps, so a long gap
  # since the last tick means it just woke. If the ALLOW's lease ran out during
  # that sleep (it was still good at the last tick), hold the logout countdown
  # until the server answers or WAKE_WAIT_SECONDS of awake time pass. Only time
  # awake counts, and a later wake doesn't start a new wait: the lease ran out
  # once. The lease itself is never extended.
  gap=$((now - prev_tick)); prev_tick=$now
  if [ "$gap" -ge "$WAKE_GAP_SECONDS" ]; then
    woke_at=$now; fetch_ok=0   # an answer from before the sleep doesn't count
    received=$(field received_at); lease=$(field lease_seconds)
    isnum "$received" || received=0
    isnum "$lease" || lease=0
    lease_end=$((received + lease))
    if [ "$(field allowed)" = true ] && [ "$lease_end" -gt $((now - gap)) ] && [ "$lease_end" -le "$now" ]; then
      hold=1; held_for=0
      log "woke up after the lease ran out — waiting up to ${WAKE_WAIT_SECONDS}s for the server before locking"
    fi
  elif [ "$hold" = 1 ] && [ "$gap" -gt 0 ]; then
    held_for=$((held_for + gap))
  fi
  evaluate

  # Ask the server on schedule — and right away before acting against someone at the screen,
  # and every tick right after a wake while there's no answer yet.
  if [ $((now - last_fetch)) -ge "$POLL_SECONDS" ] || [ "$now" -lt "$last_fetch" ] ||
     { [ "$ALLOWED" = 0 ] && [ -n "$u" ] && [ "$MODE" = enforce ] && [ $((now - last_fetch)) -ge "$DENY_POLL_SECONDS" ]; } ||
     { [ "$fetch_ok" = 0 ] && { [ "$hold" = 1 ] || [ $((now - woke_at)) -lt "$WAKE_SETTLE_SECONDS" ]; } && [ $((now - last_fetch)) -ge "$TICK" ]; }; then
    fetch "$u"; evaluate
  fi
  if [ "$hold" = 1 ]; then
    if [ "$fetch_ok" = 1 ]; then hold=0   # the server answered: act on that
    elif [ "$held_for" -ge "$WAKE_WAIT_SECONDS" ]; then
      hold=0
      log "no answer from the server ${held_for}s after waking (http $last_code) — locking as usual"
      last_http=$last_code
    fi
  fi
  apply_blocks
  close_other_browsers
  [ "$ALLOWED" = 1 ] && show_notice "$u"

  key="$ALLOWED:$REASON:$MODE"
  if [ "$key" != "$prev_key" ]; then
    if [ "$ALLOWED" = 1 ]; then log "ALLOWED (lease $(field lease_seconds)s, mode $MODE)"
    else log "DENIED: $REASON (mode $MODE)"; fi
  fi

  if [ "$ALLOWED" = 1 ]; then
    [ "$logout_at" -gt 0 ] && log "allowed again — pending logout cancelled"
    logout_at=0; screen_wait=0; save_for=$u
  elif [ "$hold" = 1 ] && [ "$REASON" = no_recent_allow ]; then
    logout_at=0   # just woke after the lease ran out: waiting for the server (see "After a wake")
  elif [ -n "$u" ]; then
    if [ "$MODE" = dryrun ]; then
      if [ "$key" != "$prev_key" ] || [ $((now - last_report)) -ge "$REPORT_EVERY" ]; then
        log "YOU WOULD BE LOCKED OUT: $REASON (dry run — $u stays logged in)"
        tell_user "$u" "YOU WOULD BE LOCKED OUT: $REASON. (Dry run - nothing will happen.)"
        last_report=$now
      fi
      logout_at=0
    elif ! screen_on; then
      # Screen off: don't log out now (see the top). A countdown that had started is
      # over: closing and opening the lid gets the short grace, not another long one.
      logout_at=0
      [ "$screen_wait" = 1 ] || log "DENIED: $REASON — the screen is off, so $u is logged out when it comes on"
      screen_wait=1
    elif [ "$logout_at" -eq 0 ] || [ "$logout_user" != "$u" ]; then
      if [ "$save_for" = "$u" ]; then g=$GRACE_SECONDS; else g=$RELOGIN_GRACE_SECONDS; fi
      logout_at=$((now + g)); logout_user=$u; save_for=""; screen_wait=0
      log "DENIED with $u at the screen: $REASON — logging out in ${g}s"
      tell_user "$u" "This Mac is locked: $REASON. Logging out in $g seconds."
    elif [ "$now" -ge "$logout_at" ]; then
      log_out "$u"
      logout_at=0
    fi
  else
    logout_at=0; screen_wait=0; save_for=""
  fi

  prev_key=$key
  sleep "$TICK" & wait $!     # (so SIGTERM is handled right away)
done
