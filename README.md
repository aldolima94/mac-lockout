# mac-lockout

One question: **is Randy permitted to use the MacBook right now?**

```
workouts, brushing, weight, reading (iPhone Shortcuts), lifts (Hevy) → server decides → root daemon on the Mac enforces
```

The server answers `GET /api/permission`. From **Mon Jan 4, 2027** (São Paulo; the [weekly rules](#the-weekly-rules-from-jan-4-2027)), it says no, with the first reason that applies:

1. 23:30–06:00 São Paulo → `nightly_lockout`
2. no brush yet today → `not_brushed_today`. See [Brushing](#brushing).
3. a Friday, and no weight from today yet → `weight_not_logged`
4. a weekday, and the week's reading is behind → `reading_short`
5. a weekday, 11:00 or later, and no workout for today → `workout_due`
6. a Saturday or Sunday, and a workout is owed → `weekend_workout_due`, or `weekend_cardio_due` when it has to be cardio
7. 20:00 or later, and fewer than 2 brushes today → `evening_brush_missing`
8. a Saturday or Sunday, and the weekend's MacBook time is used up → `weekend_time_used`
9. otherwise → `{"allowed": true, "reason": null}`

A [skip](#skips-and-workout-credits) your partner approved turns off 2–8 until it ends. The night always applies.

Until Jan 3 the [daily checks](#the-daily-checks-dec-7-2026-to-jan-3-2027) run: a workout by 20:00, cardio every other weekday (`cardio_due`), and 1 h of reading before the weekend. The code for the rules before Dec 7 (48 h, `workout_noncompliance`) and for the daily checks can be deleted once Jan 4 has passed, except the helpers `lib/week.js` imports.

The Mac daemon asks the server every 60 s. While the answer is no, whoever is logged in gets logged out, and logged out again after every new login. Nothing shuts the Mac down. An ALLOW is only good for its lease (≤15 min, and never past the moment the answer flips, like 20:00). If the daemon can't get a fresh ALLOW, it denies with `no_recent_allow`. The lease keeps running while the Mac sleeps, so after a sleep longer than the lease the Mac wakes with no ALLOW and Wi-Fi still joining (up to a minute on a new network or a phone hotspot). Then the daemon waits up to 90 s of awake time for the server before it starts the logout countdown, once per lost lease: closing and opening the lid again doesn't buy more time.

**Lid closed.** Nobody is logged out while the screen is off, because macOS can't finish a logout then. The logout waits, and the countdown starts when the screen comes on: 60 s to save if you were logged in when the Mac locked, 10 s after that. If the Mac is allowed again by the time you open it, you're still logged in with your apps open.

**Heads-ups.** In the hour before 11:00 (no workout yet) and before 20:00 (second brush missing), the Mac shows a dialog once (when the screen is on), e.g. "At 11:00 the Mac locks until you do a workout (30+ min)."

**Email safeguard.** If the Mac keeps reporting someone logged in while the answer is no, for more than 5 minutes, the server emails you, and again every 30 minutes while it continues.

**Blocked sites.** Some sites are blocked on the Mac all the time, whatever the answer and in both modes, and adult sites are blocked in Chrome: see [Blocked sites](#blocked-sites).

**Stop alarm.** When the daemon is stopped (unloaded, or the Mac shuts down), it sends Healthchecks a "start" signal. The next time the daemon checks in, the server sends "success". If no success arrives within the check's grace time, Healthchecks alerts you. Sleep and a closed lid don't stop the daemon, so they never trigger it. A normal restart comes back in minutes. A shutdown that stays off longer than the grace time does trigger it.

## The weekly rules (from Jan 4, 2027)

All in `lib/week.js`, São Paulo time. What counts as a workout, as cardio and as a lift is unchanged: see [the daily checks](#the-daily-checks-dec-7-2026-to-jan-3-2027).

**Weekdays: one workout by 11:00.** Without one, the Mac locks until you do any 30-minute workout, or a day pass activates.

- **Two workouts a day count.** The first is today's, the second is tomorrow's. If yesterday's second already covered today, today's first is tomorrow's. You're never more than one day ahead.
- **Sunday can cover Monday**, with a workout the weekend didn't need.
- An evening workout is today's if today had none. So it unlocks tonight, but not tomorrow.
- **A missed day is dropped at midnight.** You never owe two on one day. It does count against the week.

**Reading: a running total.** The week's Apple Books minutes open the Mac each weekday. They count from **Friday 18:00** the week before.

| to open the Mac on | Mon | Tue | Wed | Thu | Fri |
|---|---|---|---|---|---|
| read in total | 15 min | 30 min | 45 min | 60 min | 60 min |

Read 17 minutes on Monday and Tuesday needs 13 more. Read an hour on Monday and the week is done. Reading after 18:00 on a Friday counts for both weeks.

**The week: 5 workouts, at least 2 cardio and at least 2 lifts.** The fifth can be anything.

- A lift from Hevy is a lift, whatever your heart rate was. Cardio next to it needs 30 minutes of its own.
- A day pass or a skipped day fills whichever kind you need.
- A second workout on any weekday counts, so you can make up a miss during the week.

**The weekend.** You owe one workout for each one the week is short, plus a **cardio** unless Friday's weight is at or under 85 kg or lower than last Friday's.

| you owe | Saturday | Sunday |
|---|---|---|
| nothing | open | open |
| one | locked until you do it | open once it's done, on either day |
| two or more | one workout opens it | one more opens it; a second one on Saturday does too |

- Anything beyond two is forgiven.
- Any workout will do. When the weight asks for a cardio, one of them has to be cardio.
- There's no reading gate on the weekend, and the time is a flat [16 h](#weekend-time).

**Unchanged:** the morning brush, two brushes by 20:00, Friday's weight, the 23:30 lockout, 4 day passes a month.

**Skipped days** (approved by your partner) count as worked out and read: each one also takes 15 minutes off that week's reading. A skipped Friday with no weight logged doesn't cost you a weekend cardio.

## The daily checks (Dec 7, 2026 to Jan 3, 2027)

All in `lib/checks.js`, São Paulo time.

**Workouts** come from the Watch's heart rate (the Report Workout Shortcut) and from Hevy. Only readings whose source is `Randy's Apple Watch` count: see [What counts as real data](#what-counts-as-real-data).

- A **workout** is one session of **30+ minutes**, of any kind.
- A **cardio** workout also has **10+ of those minutes above 120 bpm**.
- A **lift** logged in **Hevy** is a workout if it lasted 30+ minutes and has at least one working set with a weight and reps. It needs no heart rate. The scheduler fetches lifts every 5 minutes, so finish the workout in Hevy and wait up to 5 minutes. A Hevy timer left running counts as 3 h at most.
- A lift you also wear the Watch for is **one** workout, and it counts as cardio too if its heart rate says so. Cardio straight before or after it is a second workout only with 30 minutes of its own (`lib/lifts.js`).

**Weekdays: one workout each day, by 20:00.**

- A workout counts for a weekday if it ends after 20:00 the day before (Monday: after Sunday 20:00).
- At 20:00, if today has no workout yet, the Mac locks until you do one. Work out in the morning or during the day and it never locks.
- **One workout counts for one weekday.** A workout after 20:00 first pays for that night if you missed it; if you didn't, it counts toward tomorrow. So training only at night means the Mac is locked every evening from 20:00 until the workout.
- **A missed night is dropped at midnight.** Until then a workout pays it and unlocks the Mac. After that the evening's lockout was its cost: the next morning is unlocked, and you never owe two workouts on one day.
- **Cardio every other weekday:** a weekday whose previous weekday (for Monday: Friday) had no cardio needs a cardio workout. Run Mon/Wed/Fri and lift Tue/Thu and it never locks. Weekend cardio never counts as Monday's cardio. A workout after Sunday 20:00 is Monday's workout, though.

| example | what happens |
|---|---|
| Tuesday, run at 07:00 | Tuesday's workout: no lock at 20:00 |
| Tuesday, nothing by 20:00 | locked at 20:00; a 21:00 lift is Tuesday's workout and unlocks |
| Tuesday skipped entirely | locked from 20:00 to midnight; Wednesday morning is open, and Wednesday needs its own workout by 20:00 |
| Tuesday, 07:00 and 21:00 | the 21:00 one is Wednesday's: no lock Wednesday at 20:00 |

**Friday weigh-in.** On Fridays the Mac stays locked until a weight from that day reaches the server ([4d](#4d-weight-shortcut)).

**Weekends.**

- A **cardio workout started Saturday 00:00 or later** unlocks Saturday and Sunday, **unless** Friday's weight is **at or under 85 kg** (`weightGoalKg`), or **lower than last Friday's**. Only the first reading of each Friday counts; the same weight isn't a loss.
- A missed Friday doesn't carry into Saturday. The weekend only asks for its own cardio.
- **Reading gate:** the Mac stays locked until your Apple Books reading since Monday 00:00 adds up to **1 h**. Reading during the week covers it; otherwise read an hour on Saturday morning. Weekend reading counts, and it also earns weekend time.

**Brushing, every day:** the morning brush unlocks the Mac (as before), and from 20:00 the Mac needs **2 brushes today**.

**Day passes** cover one workout (see [Passes](#passes)). Only a [skip](#skips-and-workout-credits) from your partner covers brushing, the weigh-in or the reading gate. Nothing covers the night.

## Weekend time

**From the weekend of Jan 9–10, 2027:** a flat **16 h** for Saturday and Sunday together. Nothing to earn, and what's left on Sunday night is gone. Only use counts, and you can spend it all on Saturday.

**Until Jan 3:** Saturday and Sunday (São Paulo) share **one pool**, earned that week (Monday–Sunday). There's no base: you start each weekend at 0, at most **16 h** across both days.

| you do | weekend time |
|---|---|
| not using the Mac, Monday–Friday 10:00–23:30 | +1 min for every minute |
| read in Apple Books (iPhone) | +1 min for every minute, any day |

- Reading on a weekday counts on top of being off the Mac. Nothing else earns.
- **Reading on the weekend adds to the weekend you're in.** Out of time on Saturday? Read for 20 minutes and the Mac is yours for 20 more (within a minute of closing Books). The 16 h cap still applies: reading can't take the total past it.
- **Reading** comes from two Shortcuts, one when Books opens and one when it closes ([4c](#4c-books-shortcuts)). A finished session counts. A session open longer than **3 h** is dropped, as is one that never got its close (`READ_MAX_SESSION_MINUTES` in `lib/weekend.js`).
- Only use counts, Saturday and Sunday together. You can spend it all on Saturday. When it runs out you're logged out (60 s to save) with reason `weekend_time_used`. What's left is gone when the week ends.
- The phone status (`/api/pass?format=text`), the Brushing, Books and Weight Shortcuts and `maclockout` show it, e.g. `Weekend time banked for the weekend of Sat, Dec 12: 6h 30m (at most 16h)`, and where it came from.
- **Using the Mac** means logged in with a screen on, and you touched the keyboard or trackpad in the last 2 minutes, or a video is keeping the screen on. Asleep, lid closed, shut down, logged out, or a screen still lit after you walked away: not using it. The Mac checks in once a minute; a minute between two check-ins that both say "using" is a minute of use (`lib/usage.js`).
- Until the week of Nov 30 (the weekend of Dec 5–6), the window ended at 22:00, and workout streaks (1 h a day in a row) and brushing (30 min a brush) also earned.

## Brushing

The Mac stays locked each day until you've brushed that day (`lib/brushing.js`, since Nov 16), and from Dec 7 also from 20:00 until you've brushed twice that day.

- A brush of 2+ minutes counts for the São Paulo calendar day it **started** in. Last night's brush doesn't unlock the morning; a brush after midnight does count for that day.
- It counts once the Brushing Shortcut ([4b](#4b-brushing-shortcut)) has sent it. The Mac asks every 60 s, so it unlocks within a minute of the server having it.
- Only Oral-B's sessions count, not ones typed into the Health app.
- **Backup:** Oral-B sometimes fails to sync to Health, so having the Oral-B app open for 2 to 30 minutes counts as a brush too. When the real session arrives, it replaces the backup. More than **2 unreplaced backups a week** and your partner gets an email (`BACKUP` in `lib/brushing.js`; a backup has 12 h to be replaced).
- Passes don't cover it. The nightly lockout still comes first.

## What counts as real data

Apple Health names the app or device behind every sample, and the Shortcuts send that name along (`lib/sources.js`).

- **Heart rate** counts only from `Randy's Apple Watch` (`WATCH_SOURCE`). If you rename or replace the Watch, change it there.
- **Brushing** counts only from Oral-B, or the backup above.
- Anything else is ignored. If it would have made a workout or a brush, **you and your partner both get an email**, once.
- Shortcuts that don't send a source yet keep working until the first post that has one, and never from **Mon Jan 4, 2027** (`SOURCES_REQUIRED_FROM`).
- **"Your data"** in the phone status and in `maclockout` says when the Watch, Oral-B and Hevy last worked, problems first (`lib/health.js`). A Shortcut that sends no source also says so in its answer, and you get an email about it once a day while it keeps doing that. If Hevy can't be read for an hour, you get one email.
- The Watch didn't record a real workout? Ask for a credit (next section).

## Skips and workout credits

Two things only your partner can grant. You ask from the phone ([4](#4-passes-from-the-iphone-shortcuts)) with a reason, your partner gets an email with a link, and the page behind it has the buttons (`lib/skips.js`).

- **Skip:** approved for **today** or **until Sunday**. Everything except the nightly lockout is off until then, and the weekdays it covers count as done, cardio included.
- **Workout credit:** "my workout didn't register". It counts as one workout (cardio, lift, or any) at the time you asked. If the real workout turns up later the same day, it replaces the credit.
- **Refusing always wins.** The same link can refuse after an approval. It takes effect at once (the Mac locks at its next check) and that request can't be approved again.
- **You both get an email on every approval and refusal.** The link needs no key, and the emails go out from your Gmail, so your partner's approval email says how to refuse one your partner didn't give.
- No answer in 24 h → the request lapses. One open request of each kind at a time.
- An approval cancels a day pass that's still in progress, unspent.

## Blocked sites

Blocked all the time: **x.com, twitter.com, ifood.com.br, ifood.com, rappi.com.br, rappi.com, uber.com, ubereats.com, 99app.com, food.99app.com, 99food.com, 99food.com.br, keeta-global.com, aiqfome.com, aiqfome.com.br, ze.delivery, zedelivery.com.br, reddit.com, redd.it, old.reddit.com** (`BLOCKED_SITES` in `lib/sites.js`). Uber is on the list because iFood orders work inside it, and 99 because 99Food's menus are at 99app.com/99food.

- **Chrome:** a managed Chrome policy (in `/Library/Managed Preferences/com.google.Chrome.plist`) blocks each domain and all its subdomains (`URLBlocklist`), in normal and incognito windows. Chrome shows its own "blocked" page. `chrome://policy` lists it.
- **Adult sites, Chrome:** the same policy turns on Chrome's adult-site filter (`SafeSitesFilterBehavior`), forces Google SafeSearch, and sends all of Chrome's DNS through Cloudflare's family resolver (`DnsOverHttpsMode` = `secure`, `DnsOverHttpsTemplates` = `https://family.cloudflare-dns.com/dns-query`), which refuses adult domains. Incognito included. Secure mode has no fallback, so a hotel or airport Wi-Fi login page won't open in Chrome: use Safari for those. Sent as `adult_filter=true` (`ADULT_FILTER` in `lib/sites.js`).
- **The Chrome profile.** macOS deletes hand-written files in `/Library/Managed Preferences` at every login and logout, and Chrome can start in that gap with no policies at all. So the daemon also writes the same settings as a configuration profile, `/Users/Shared/Mac Lockout Chrome.mobileconfig`, and asks you (a dialog, at each login and every hour) to install it: open the file, then approve it in **System Settings → General → Device Management**. Once it's installed, macOS itself puts Chrome's settings back at every login, and the daemon leaves Chrome's policy file alone. If the list changes, the daemon writes a new version of the file and asks again; the old version keeps blocking until then, but **the new sites stay open in Chrome until you approve it**. Not approved (or not installed) 24 hours after the Mac first asked, with at least an hour at the Mac meanwhile → you and your partner get an email, again every 3 days until it's done (`PROFILE` in `lib/health.js`). If the profile is removed, the daemon goes back to writing the policy file itself (and clearing macOS's preferences cache so Chrome reloads it). `maclockout` shows `Chrome profile installed`, `OUTDATED` or `NOT installed`.
- **Adult sites, Safari:** Screen Time → Content & Privacy Restrictions → Store, Web, Siri & Game Center Content → Web Content → **Limit Adult Websites**, set by your partner (he holds the Screen Time passcode).
- **Safari, the list:** the hosts file points the domain and its `www.` nowhere. It has no wildcards, so a subdomain that works on its own needs its own entry (`old.reddit.com`, `food.99app.com`). Reddit's language addresses (`pt.reddit.com`, …) aren't listed: to close those in Safari, your partner adds reddit.com to Screen Time's never-allowed websites. Safari private windows are already off through Screen Time.
- **Every other browser is closed on sight.** Every 5 s the daemon looks at the running apps. Any app that registers for web links (http/https), or is a known browser (Firefox, Tor, Opera, Brave, Edge, Vivaldi, Arc, Chromium, Chrome Canary/Beta/Dev, DuckDuckGo), gets quit, and force-quit 5 s later if it's still open, with a dialog saying why. Allowed: Chrome, Safari, the ChatGPT app (it registers for web links) and Claude (it doesn't today; listed in case it ever does). That list is `ALLOWED_BROWSERS` in `lib/sites.js`, sent as `allowed_browsers=…`, so allowing another browser also needs a merge. Until the Mac has heard the list from the server, it closes nothing.
- The server sends the list to the Mac with every answer (`blocked_sites=…`). The daemon keeps the last list it got and puts the policy and the hosts lines back within 5 s if they're edited or deleted. Stopping the daemon doesn't lift them.
- **Taking a site off** means changing `lib/sites.js` and your partner merging it. Adding one is the same change. There's no setting for it.
- `maclockout` shows the list, the Chrome profile's state, and says so if the policy or the hosts lines are missing.
- After the list changes without the profile, `chrome://policy` may need **Reload policies** once.

## Passes

Passes cover **workouts only**. For anything else there's only a [skip](#skips-and-workout-credits), which your partner has to approve. There are no vacation passes: the rules apply on vacation too.

**Day pass:** 4 per calendar month (New York time). From Dec 7 each one counts as **one workout, cardio or lift**, at the moment it activates: one weekday's workout, or one the weekend owes. It never covers two. (Until then it covers the 48 h rule for 24 h.)

1. You request it from your phone, with a short reason. This only works while the Mac is **locked for a workout**. The answer says "the pass will unlock in about 1 hour".
2. 30 minutes later you get an email: "are you sure?" The link in it opens a page with **Yes, I'm sure** / **No, cancel it**. It stays valid for 2 hours.
3. The pass activates 30 minutes after you confirm.

- Not confirmed in time → it lapses. It's never used and not spent.
- Cancel any time before it activates (phone or the email page) → not spent.
- A workout arrives before it activates → cancelled automatically, not spent.
- A pending request already counts against the month. If it lapses or is cancelled, you get it back.
- No pass can follow another pass unless you've done a real workout after the previous pass started.

You get an email when a day pass activates, lapses or is cancelled.

## Accountability partner

Your partner holds the **admin key**: rule changes and admin actions. You hold the **user key**: status, events and passes. (The handover plan is below.)

**Escalation.** When you're out of workout compliance (a workout due and not done, no pass covering it; the weekend's cardio counts too):

1. A **warning to you only**, at the first scheduler run after it started. It waits 10 h (`WARN_AFTER_HOURS_DAILY`): a missed 11:00 with no workout since is a warning at 21:00. A missed day stops locking the Mac at midnight, but it still counts here until you work out.
2. **24 h later:** an email to both of you. Yours is in English. His is in Portuguese, in his time zone. This repeats **every 24 h** until you're back.
3. Back in compliance, by a workout or a pass that activates → he's told, if he was ever emailed.

The clock runs from when it started and never resets. The **first** day-pass request in a stretch holds the emails while it's pending. If it lapses or is cancelled, whatever is overdue goes out at the next run. Later requests in the same stretch hold nothing, so request → lapse → request can't stall it. He's never emailed sooner than 1 h after your warning.

**"Mac in use while denied" emails:** the first one in an episode goes to you only, later ones to both of you.

## Layout

```
server/            Vercel project (root directory = server)
  lib/rules.js       the rules and ALL baselines. Pure functions; decide() is the whole decision.
  lib/history.js     your workout history, for the Google Sheet (pure)
  lib/week.js        the weekly rules from Jan 4 2027: 11:00, the week's 5 workouts, reading, the weekend (pure)
  lib/checks.js      the daily checks until Jan 3 2027, and what a workout, a cardio and a weigh-in are (pure)
  lib/lifts.js       Hevy lifts, and one list of all workouts (pure)
  lib/hevy.js        fetches the lifts from Hevy
  lib/sources.js     which data sources count, and what gets flagged (pure)
  lib/health.js      is your data getting through, and is the Chrome profile up to date (pure)
  lib/skips.js       skips and workout credits from your partner (pure)
  lib/skip-page.js   your partner's page for them (served by api/confirm)
  lib/page.js        the HTML shell of the email-link pages
  lib/passes.js      day passes (pure)
  lib/usage.js       time at the Mac: what counts as use, recorded per day (pure)
  lib/weekend.js     the weekend pool: what you earned, what you've used, reading sessions (pure)
  lib/escalation.js  partner escalation (pure, timings at the top)
  lib/brushing.js    the morning brush before the Mac unlocks (pure)
  lib/sites.js       the sites blocked on the Mac all the time, the adult filter, and the allowed browsers
  lib/status.js      the phone's plain-text status
  lib/time.js        New York and São Paulo time helpers
  lib/messages.js    email texts (yours in English, your partner's in Portuguese)
  lib/store.js       Redis keys, auth, event log, email
  api/permission     the Mac asks here (MAC_KEY); you can look too (USER_KEY / ADMIN_KEY)
  api/workout        the iPhone Shortcut posts heart-rate readings here (PHONE_KEY)
  api/brush          the iPhone Shortcut posts toothbrushing sessions here (PHONE_KEY)
  api/read           the Books Shortcuts post "open" and "close" here (PHONE_KEY)
  api/weight         the Log Weight Shortcut posts your weight here (PHONE_KEY)
  api/pass           your passes, from the phone (USER_KEY)
  api/confirm        the links in the emails: your "are you sure?" and your partner's skips (the link's token is the key)
  api/tick           the scheduler, every 5 min (CRON_KEY)
  api/policy         view (USER_KEY) / change (ADMIN_KEY) restrictions
  api/admin          dev recovery override, reset workouts, test email (ADMIN_KEY)
  api/events         what happened and why; ?view=history: workouts and weights for the Sheet (USER_KEY / ADMIN_KEY)
  test/              unit tests, end-to-end API tests, a simulated Mac run
                     (npm test; bash test/simulate-mac.sh, or its six parts side by side with PART and PORT)
mac/
  maclockoutd.sh   the root daemon (launchd: com.randy.maclockout)
  maclockout       terminal status / mode CLI
  install.sh       sudo ./install.sh URL MAC_KEY
  dev-remove.sh    development only
sheet/workout-history.gs     the script inside your workout history Google Sheet
tools/send-test-workout.sh   fake readings through the real /api/workout path
existing-work/     the old Mac Lockout + Workout Gate code, for reference
```

## Restrictions: baseline vs active

These live in `lib/rules.js`. Only the admin key can change them: `/api/policy?key=ADMIN_KEY&set=<name>&value=<n>`. Anyone with your user key can view them at `/api/policy?key=USER_KEY`.

| setting | baseline | stricter is |
|---|---|---|
| `nightStartMinuteSP` (minutes after midnight, São Paulo) | 1410 (23:30) | earlier |
| `nightEndHourSP` (São Paulo) | 6 | later |
| `weightGoalKg` (no weekend workout at or under it) | 85 | lower |
| `dayPassesMonthly` | 4 | lower (0 = off) |
| `dayPassAskMinutes` (request → "are you sure?") | 30 | higher |
| `dayPassActivateMinutes` (confirm → active) | 30 | higher |
| `workoutWindowHours`, `nightStartHourSP`, `dayPassHours` | 48, 22, 24 | until Dec 7, 2026 only |

- Stricter takes effect immediately.
- Looser, back toward the baseline, takes effect after 72 h.
- Past the baseline is refused.
- Fixed (not settings): 30-minute workouts, 10 minutes above 120 bpm for cardio, 2 brushes by 20:00 (top of `lib/checks.js`); the 11:00 deadline, 5 workouts with 2 cardio and 2 lifts, and 15 minutes of reading a day (top of `lib/week.js`); the confirm link lasts 2 h (`CONFIRM_WINDOW_MIN` in `lib/passes.js`); the escalation timings 0 h / 24 h / every 24 h / 1 h lead (top of `lib/escalation.js`).

---

## Setup (once, ~30 min)

### 1. Server

1. Push this repo to GitHub.
2. In Vercel, use **Add New → Project**, import the repo and set **Root Directory = `server`**.
3. Storage: create a free Upstash Redis database (Vercel → Storage, or console.upstash.com) and connect it to the project. All keys are prefixed `ml:`, so sharing Workout Gate's database also works.
4. Run `openssl rand -hex 24` once per key and add the results as **Environment Variables**:

| Name | Value |
|---|---|
| `MAC_KEY` | new key (the Mac daemon) |
| `PHONE_KEY` | new key (or reuse Workout Gate's, so only the Shortcut URL changes) |
| `USER_KEY` | new key: **yours**, for status and passes. Keep it in Notes on your phone. |
| `ADMIN_KEY` | new key: rule changes and admin actions. Yours during development; after the handover only your partner knows it. |
| `CRON_KEY` | new key, for the scheduler |
| `DEV_RECOVERY` | `on` (remove after development) |
| `GMAIL_USER`, `GMAIL_APP_PASSWORD` | same as Workout Gate |
| `ALERT_EMAIL` | optional; defaults to `GMAIL_USER` |
| `PARTNER_EMAIL` | your partner's Gmail address. Leave it empty until he's agreed; until then everything goes to you only. |
| `PARTNER_NAME` | his first name, as used in his emails ("Oi …") |
| `PARTNER_TIMEZONE` | optional; defaults to `America/Sao_Paulo` (the times in his emails) |
| `MAC_HEALTHCHECK_URL` | ping URL of a new Healthchecks.io check (see below) |
| `CRON_HEALTHCHECK_URL` | ping URL of a second Healthchecks.io check, for the scheduler (see step 2) |

5. Deploy. Then check it in a browser: `https://APP.vercel.app/api/permission?key=USER_KEY` should say `"allowed": false, "reason": "workout_noncompliance"`. That's correct: a fresh database has no workouts.
6. `https://APP.vercel.app/api/admin?key=ADMIN_KEY&action=test-email` should send you an email. If `PARTNER_EMAIL` is set, he gets a short test in Portuguese.

**Healthchecks.io:** add a new check (separate from Workout Gate's). Under **Change Schedule**, set:

- **Period: 30 days.** Plain silence (lid closed) only alarms after a month.
- **Grace time: 1 hour.** That's how long the daemon may be stopped before you're alerted.

Put its ping URL in `MAC_HEALTHCHECK_URL` in Vercel and redeploy. The same URL goes to the Mac installer.

### 2. Scheduler (free, every 5 minutes)

The day-pass emails and the escalation need something that calls `/api/tick` every 5 minutes. Vercel's free cron only runs once a day, so use **cron-job.org** (free, no paid tier needed). Upstash QStash also works, see below.

1. **Healthchecks first:** add a second check named "Mac Lockout scheduler". Under **Change Schedule**, set **Period 5 minutes** and **Grace 15 minutes**. Copy its ping URL into Vercel as `CRON_HEALTHCHECK_URL`, then redeploy.
2. **cron-job.org:** sign up, then **Create cronjob**:
   - URL: `https://APP.vercel.app/api/tick`
   - Schedule: every 5 minutes
   - **Advanced → Headers:** add `Authorization` = `Bearer CRON_KEY`
   - Under notifications, turn on "notify me when the job fails" (optional; Healthchecks already covers it).
3. Click **Test run**. The response should be `{"ok":true,...}`, and the scheduler check in Healthchecks should turn green.

Each run pings the scheduler check. It sends `/fail` if anything went wrong, including any email that failed to send since the last run (for example, a revoked Gmail app password). If the runs stop, the check goes down after 15 min. The endpoint always answers 200 so cron-job.org never auto-disables the job; problems are reported through Healthchecks.

*Alternative, Upstash QStash (free tier: 1,000 messages/day; this uses 288).* In the Upstash console go to **QStash → Schedules → Create**. Set the destination to `https://APP.vercel.app/api/tick`, the cron to `*/5 * * * *`, and add the header `Upstash-Forward-Authorization: Bearer CRON_KEY`.

### 3. iPhone Shortcut

In **Report Workout → Get Contents of URL**, change the URL to `https://APP.vercel.app/api/workout`. If you made a new `PHONE_KEY`, also set the `Authorization` header to `Bearer PHONE_KEY`.

**Send the source.** In the **Text** action that builds each line (date, comma, value), add a comma and then the sample's source: insert the variable **Repeat Item**, tap it, and pick **Source**. Each line then looks like `2026-12-23T07:00:05-03:00,131,Randy's Apple Watch`. Run it once: the answer should have no `ignored` line.

**Name the cardio (optional, for the [workout history](#4f-workout-history-in-a-google-sheet)).** At the very end of the Shortcut, after the notification, add:

1. **Choose from List**, with a list like Run, Bike, Walk, Swim, Elliptical.
2. **Get Contents of URL**: the same URL, **POST** and `Authorization` header, Request Body **JSON** `kind` = *Chosen Item*.

It names your latest cardio of the last 24 hours. The readings are already sent by then, so skipping the question changes nothing about what counts.

> Workout Gate's server stops receiving workouts once the Shortcut points here. If you still want it to get them, add a second **Get Contents of URL** action to the Shortcut.

### 4. Passes from the iPhone (Shortcuts)

All pass actions go to `https://APP.vercel.app/api/pass` with your **USER_KEY**. `format=text` gives a short plain answer, followed by your status.

**Quickest:** save this as a Safari bookmark or Home Screen icon:
`https://APP.vercel.app/api/pass?key=USER_KEY&format=text`. It shows today's checks, passes left and what's pending.

**Shortcut "Day pass":**

1. **Ask for Input** (Text), prompt "Reason?"
2. **Get Contents of URL**:
   - URL `https://APP.vercel.app/api/pass`, Method **POST**
   - Headers: `Authorization` = `Bearer USER_KEY`
   - Request Body **JSON**: `action` = `day`, `reason` = *Provided Input*, `format` = `text`
3. **Show Result** (*Contents of URL*).

**Other actions** (same URL and header, `format=text`):

| `action` | what |
|---|---|
| *(none)* | status |
| `cancel-day` | cancel the day pass in progress (before it activates) |
| `skip` | ask your partner for a skip; needs `reason` |
| `credit` | ask your partner to count a workout that didn't register; needs `reason` and `type` = `cardio`, `lift` or `any` |
| `hevy-key` | connect Hevy ([4e](#4e-hevy)); **POST** only |

**Shortcut "Ask for a skip":** duplicate **Day pass** and change `action` to `skip`.

**Shortcut "Workout didn't register":** duplicate **Day pass**, add **Choose from List** (`cardio`, `lift`, `any`) at the top, change `action` to `credit`, and add `type` = *Chosen Item*.

`maclockout status` on the Mac shows the same passes section.

The status (no `action`) shows today's checks and ends with your weekend time, e.g.:

```
Today's workout: NOT yet: any workout (30+ min) by Wed 11:00
This week: 2 of 5 workouts (1 cardio, 1 lift). Still needed: 3, including 1 cardio and 1 lift
Reading this week: 48m of 45m for today: done
Brushing today: 1 of 2 by 20:00
Morning brush: done (Wed, Dec 9, 6:02 AM NY)
Day passes: 4 of 4 left this month
Weekend time: 16h for Sat, Jan 16 and Sunday together
```

### 4b. Brushing Shortcut

Brushing reaches the server from Apple Health. Only sessions logged by Oral-B count; the app-open backup is below.

**Shortcut "Brushing":**

1. **Find Health Samples** where **Type** is **Toothbrushing** and **Start Date** is in the last **3 days**.
2. **Repeat with Each** (the Health samples):
   - **Format Date** *Start Date* → **ISO 8601**, *Include ISO 8601 Time* on
   - **Format Date** *End Date* → **ISO 8601**, *Include ISO 8601 Time* on
   - **Text**: *Formatted Date (start)*`,`*Formatted Date (end)*`,`*Repeat Item → Source* (insert **Repeat Item**, tap it, pick **Source**)
3. **Combine Text** (*Repeat Results*) with **New Lines**.
4. **Get Contents of URL**:
   - URL `https://APP.vercel.app/api/brush`, Method **POST**
   - Headers: `Authorization` = `Bearer PHONE_KEY`
   - Request Body **JSON**: `brushes_csv` = *Combined Text*, `format` = `text`
5. **Show Result**.

It answers e.g. `Got 2 brushing sessions (2 of 2+ min).` followed by your status. Re-sending the same days is harmless. Make it run by itself. The Mac waits for each day's first brush, and from Dec 7 for the second one from 20:00, so it should run soon after you brush:

- **Automation → App → Oral-B → Is Closed**, **Run Immediately**. This is the one that matters: the evening brush only counts once it has been sent. Two steps:
  1. **Get Contents of URL**: `https://APP.vercel.app/api/brush`, **POST**, header `Authorization` = `Bearer PHONE_KEY`, Request Body **JSON** `event` = `close` (the backup).
  2. **Run Shortcut**: Brushing.
- **Automation → App → Oral-B → Is Opened**, **Run Immediately**: the same **Get Contents of URL** with `event` = `open`.
- **Automation → Time of Day**, **Run Immediately**, one automation per time: every 30 minutes through your usual morning (e.g. 06:30, 07:00, 07:30, 08:00, 08:30, 09:00, 09:30, 10:00), plus 19:30 and 20:05 for the evening brush.
- Or tap the Shortcut. The Mac picks the brush up within a minute either way.

Test without a toothbrush: `curl -X POST "https://APP.vercel.app/api/brush?format=text" -H "Authorization: Bearer PHONE_KEY" -H "Content-Type: application/json" -d '{"brushes_csv":"2026-10-19T08:00:00-03:00,2026-10-19T08:02:10-03:00,Oral-B"}'`

### 4c. Books Shortcuts

Reading time reaches the server from two personal automations, one when Apple Books opens and one when it closes. The server's clock times the session.

**Shortcuts → Automation → + → App:** choose **Books**, tick **Is Opened** only, **Run Immediately**, then **New Blank Automation**:

1. **Get Contents of URL**:
   - URL `https://APP.vercel.app/api/read`, Method **POST**
   - Headers: `Authorization` = `Bearer PHONE_KEY`
   - Request Body **JSON**: `event` = `open`

Make a second one the same way with **Is Closed** only and `event` = `close`. Turn off **Notify When Run** on both if you don't want a banner. Two automations, not one with both boxes ticked: the server has to know which it is.

Test: `curl -X POST "https://APP.vercel.app/api/read?format=text" -H "Authorization: Bearer PHONE_KEY" -H "Content-Type: application/json" -d '{"event":"open"}'`, then the same with `close`. It answers e.g. `Reading: counted 25m.` followed by your weekend time.

### 4d. Weight Shortcut

Your existing **Log Weight** Shortcut (one tap, logs to Apple Health) gets one more step at the end:

1. **Get Contents of URL**:
   - URL `https://APP.vercel.app/api/weight`, Method **POST**
   - Headers: `Authorization` = `Bearer PHONE_KEY`
   - Request Body **JSON**: `kg` = *the number you just logged* (kilograms, one decimal like 95.2), `format` = `text`
2. **Show Result** (optional).

It answers e.g. `Logged 95.2 kg (Fri, Dec 11). Down from 95.6 kg last Friday: no weekend workout needed.` followed by your status.

- On Fridays the Mac stays locked until a weight from that day arrives, and the first reading of each Friday is the one compared with last Friday's. Other days' readings are stored but don't matter.
- A reading more than 5 kg away from the last one is refused as a likely typo ("Check the number, or send force=1 if it's right"). Add `force` = `1` to the JSON to store it anyway.
- A reading sent late can carry its time: `at` = `2026-12-04T07:00:00-03:00`.

Test: `curl -X POST "https://APP.vercel.app/api/weight?format=text" -H "Authorization: Bearer PHONE_KEY" -H "Content-Type: application/json" -d '{"kg":95.2}'`

### 4e. Hevy

Needs Hevy Pro. Once:

1. hevy.com → **Settings → Developer** → generate an API key.
2. Make a Shortcut "Connect Hevy": **Ask for Input** (Text, "Hevy key?"), then **Get Contents of URL** like **Day pass** but with `action` = `hevy-key`, `hevy_key` = *Provided Input*, `format` = `text`, then **Show Result**.
3. Run it and paste the key. It answers e.g. `Hevy connected. Lifts on record: 6. The last one: Push, …`.

The server tries the key with Hevy first and only keeps one that works. The key is stored in the database, never in the event log. To change it, run the Shortcut again. After a move to a fresh database, send it again.

### 4f. Workout history in a Google Sheet

`sheet/workout-history.gs` is a script that lives in a Google Sheet of yours and fills it every hour: lifts with every set from Hevy, cardio and body weight from this server. Nothing in it affects the Mac.

1. In your **personal** Google account, make a blank Sheet ([sheets.new](https://sheets.new)).
2. **Extensions → Apps Script**. Delete what's there, paste all of `sheet/workout-history.gs`, and save.
3. Reload the Sheet. A **Workouts** menu appears after a few seconds. Choose **Workouts → Set up**.
4. Google asks for permission. It's your own script, so it warns that the app isn't verified: **Advanced → Go to … (unsafe) → Allow**. Then choose **Workouts → Set up** again.
5. Paste your Hevy API key, then your status link (`https://APP.vercel.app/api/pass?key=USER_KEY`).

| tab | one row per |
|---|---|
| Dashboard | (charts) this week against its goals, the last 12 weeks, body weight, and the exercise you pick in the gray cell |
| Summary | week, and next to it one per exercise with your best weight |
| Workouts | workout: times, type, total kg, minutes above 120 bpm. "Counted" = long enough to be a workout for the Mac |
| Sets | set, warm-ups included |
| Body weight | reading |

- **Add your own columns** (notes, how it felt) to the right of a table; they move with their row. Don't move the script's columns: it stops and says so. Summary is rewritten every time.
- The server only keeps cardio for 90 days and weights for 120. What's in the Sheet stays. A workout you edit or delete in Hevy changes in the Sheet too.
- **Colors, widths and charts** are set once. Change them and they stay; **Workouts → Reset colors and charts** brings the originals back. The charts read a hidden tab, "Chart data".
- **A new version of the script:** paste it over the old one in Apps Script, save, reload the Sheet, then **Workouts → Update now**. The keys and the hourly update stay.
- Cardio next to a lift has no top heart rate, and neither does the lift.
- If an update fails, Google emails you. **Workouts → Update now** shows what's wrong.
- The keys are in your own script properties, not in the Sheet. Don't give anyone edit access: an editor could change the script.

### 5. Mac

```
cd mac-lockout/mac
chmod +x install.sh maclockout maclockoutd.sh dev-remove.sh
sudo ./install.sh https://APP.vercel.app MAC_KEY HEALTHCHECK_PING_URL
```

It always installs in **dryrun** mode.

```
maclockout                  # status: allowed?, reason, today's checks, passes, weekend time, blocked sites
maclockout log              # what the daemon did
sudo maclockout check       # ask the server right now, full answer
sudo maclockout mode enforce|dryrun
```

---

## Recovery (development only). Set up and verify BEFORE enforcing

**Layer 1: server override (from your phone).** Open:

```
https://APP.vercel.app/api/admin?key=ADMIN_KEY&action=override&minutes=60
```

The server answers ALLOW for that long, whatever the rules say, including at night. At the login window the Mac picks it up within 60 s. While you're logged in and denied, it picks it up within 10 s. End it with `&action=clear-override`. The override only works while `DEV_RECOVERY=on`. Delete that variable after development and the override no longer exists.

This covers: you can't get a workout in, the Shortcut fails, or there's a rule bug on the server.

**Layer 2: macOS Recovery.** This doesn't depend on any of this code, for when the Mac can't reach the server or the daemon misbehaves.

1. Shut down. On Apple silicon, hold the power button until "Loading startup options", then choose Options → Continue. On Intel, hold ⌘R at startup.
2. Pick your admin user and enter its password.
3. Open **Utilities → Terminal** and run:

   ```
   ls /Volumes/
   ```

   You're looking for "Macintosh HD - Data". If it's missing: Disk Utility → select it → Mount → password.
4. Run:

   ```
   mv "/Volumes/Macintosh HD - Data/Library/LaunchDaemons/com.randy.maclockout.plist" "/Volumes/Macintosh HD - Data/Users/Shared/"
   reboot
   ```

**Verify both before step 3 of the test:**

- **Layer 1:** run it during dry-run. `maclockout status` flips to ALLOWED with `DEV OVERRIDE: on`, then back after clear-override.
- **Layer 2:** boot into Recovery, open Terminal, run the `ls` and confirm the plist is listed. Don't move it. Reboot normally.

---

## The first install test (Oct 2026, under the 48 h rule)

**1. Build.** Deploy the server, set up the scheduler, update the Shortcut, install on the Mac. (Setup above.) Leave `PARTNER_EMAIL` empty while testing, so a test lockout doesn't email him.

**2. Test mode.** Mode is `dryrun` and there are no workouts on record.

- `maclockout` should show `DENIED: workout_noncompliance` and `YOU WOULD BE LOCKED OUT (dry run)`.
- A dialog appears: "YOU WOULD BE LOCKED OUT: workout_noncompliance". `maclockout log` has the same line.
- The browser at `/api/permission?key=USER_KEY` shows the same reason. `/api/events?key=USER_KEY` shows the `decision` event.
- Within 5 minutes the scheduler sends you the "you're out of workout compliance" warning.
- After 5 minutes of use you should get the "in use while denied" email. That verifies the safeguard.
- Verify recovery layers 1 and 2 now.

**3. Real enforcement.** Save your work, then run `sudo maclockout mode enforce`.

- Within ~10 s a dialog says "This Mac is locked: workout_noncompliance. Logging out in 10 seconds." Then you're logged out.
- Log back in. You get logged out again ~10–30 s later. Repeat once to be sure.
- From your phone, `/api/events?key=USER_KEY` shows the decisions.

**4. Exercise.** Do a qualifying workout (≥25 min, ≥5 min above 120 bpm) and run **Report Workout** on the iPhone.

- The Shortcut's response shows `"pass": true` and `"allowed": true`.
- `/api/permission?key=USER_KEY` shows `"allowed": true` and `compliance.until` 48 h out.

If the Shortcut misbehaves, `tools/send-test-workout.sh URL PHONE_KEY` sends a synthetic qualifying workout through the same endpoint.

**5. Verify access.** Log in. The Mac stays usable (it rechecks within 10 s, sees ALLOW, cancels the logout).

- `maclockout` shows `ALLOWED`, `compliant until …` and `last workout …`.
- `maclockout log` and `/api/events` show the sequence: `DENIED: workout_noncompliance` → `workout-post (compliantAfter: true)` → `ALLOWED`.

To run it again: `/api/admin?key=ADMIN_KEY&action=reset-workouts`.

**6. Passes, without spending one.** First `/api/admin?key=ADMIN_KEY&action=reset-workouts`, so you're out of compliance.

- Run the **Day pass** Shortcut with reason "test". It answers "The pass will unlock in about 1 hour", and `maclockout` shows `requested: confirm from the email before …`.
- ~30 min later the "are you sure?" email arrives. Open the link and tap **Yes, I'm sure**. `maclockout` shows `confirmed: activates …`.
- Before it activates, open the same link again and tap **Cancel it**. Status shows `4 of 4 left this month`, and `/api/events` shows `pass-day` → `pass-confirm` → `pass-cancel`.
- Do a workout to get back in compliance.

## Shipping more blocked sites and the data check (Dec 2026)

No new environment variables. Merge before **Mon Jan 4, 2027**, so the warning about missing sources comes in time.

1. **Merge** into `main` (your partner, on GitHub). Within a few minutes the Mac has the new list and Safari blocks the new sites.
2. **Install** on the Mac: from the `mac` folder, `sudo ./install.sh`. The lid-closed fix, the partner's email about the profile and "Your data" in `maclockout` need it.
3. **Approve the new Chrome profile:** open `/Users/Shared/Mac Lockout Chrome.mobileconfig`, then approve it in **System Settings → General → Device Management**. Until then the new sites still open in Chrome. Check: `maclockout` says `Chrome profile  installed`, and reddit.com shows Chrome's "blocked" page.
4. **Phone:** run Report Workout and Brushing once, then look at the status. `Your data` should show a time for the Watch and for Oral-B, with no `PROBLEM`.
5. **Reddit in Safari:** your partner adds reddit.com to Screen Time's never-allowed websites. That also covers Safari on the iPhone.

## Shipping the weekly rules (rules v5, phase 2)

No new environment variables or Shortcuts. Nothing changes until **Mon Jan 4, 2027, 00:00 São Paulo**.

1. **Connect Hevy** ([4e](#4e-hevy)) if you haven't: from Jan 4 the week needs 2 lifts.
2. **Check the date** before merging: `V5_FROM_DAY` in `lib/week.js` must be a Monday after the merge. Merging after Sun Jan 3 → move it to the next Monday.
3. **Read on the weekend before:** reading from Fri Jan 1, 18:00 counts toward Monday's 15 minutes, and a workout on Sun Jan 3 covers Monday.
4. **Mac:** `sudo ./install.sh` from the `mac` folder, so `maclockout` shows the week and what the weekend owes. The lock itself doesn't need it.
5. On Jan 4, `/api/pass?key=USER_KEY&format=text` shows `This week: 0 of 5 workouts …` (or 1, with Sunday's).

## Shipping lifts, sources and skips (rules v5, phase 1; merged Dec 22, 2026)

The rules change as soon as it's merged; there's no start date to check. The 20:00 check and cardio every other weekday stay as they are.

1. **Merge** into `main` (your partner, on GitHub). Vercel deploys in about a minute. No new environment variables.
2. **Hevy:** connect your account from the phone ([4e](#4e-hevy)).
3. **Lifts:** within 5 minutes the scheduler's run answers `ok: true`. If Hevy fails for an hour, the scheduler check in Healthchecks goes red with the reason, and you get an email.
4. **Phone:** add the source to Report Workout ([3](#3-iphone-shortcut)) and Brushing ([4b](#4b-brushing-shortcut)), add the two Oral-B automations, and make the skip and credit Shortcuts ([4](#4-passes-from-the-iphone-shortcuts)). Do it before **Mon Jan 4**: from then on, data without a source doesn't count.
5. **Mac** (optional): `sudo ./install.sh` from the `mac` folder, so `maclockout` also shows skips and lifts. The lock itself doesn't need it.
6. **Try the skip once:** ask for one, have your partner approve it, then refuse it. The Mac should unlock, then lock again within about two minutes.

## Shipping the daily checks (rules from Dec 7, 2026)

No new environment variables. The server side does nothing new until Mon Dec 7 00:00 São Paulo, except: 4 day passes a month, vacation passes gone, and the adult-site filter.

1. **Check the date** before merging: `V4_FROM_DAY` in `lib/checks.js` must be a Monday after the merge. Merging after Sun Dec 6 → move it to the next Monday.
2. **Merge** into `main` (your partner, on GitHub). Vercel deploys in about a minute.
3. **Install** on the Mac: from the `mac` folder, `sudo ./install.sh`. It keeps the URL, keys and mode. The new daemon writes the adult-filter keys into Chrome's policy and shows the 19:00 heads-up. Then **quit Chrome fully (⌘Q) and reopen it**: Chrome only reads a changed policy after a restart. `chrome://policy` should list `SafeSitesFilterBehavior`, `ForceGoogleSafeSearch`, `DnsOverHttpsMode` and `DnsOverHttpsTemplates` with status OK, next to `URLBlocklist`. If one shows an error instead, Chrome wants that policy from an MDM-managed Mac; the others still apply.
4. **Safari:** your partner turns on Screen Time → Limit Adult Websites.
5. **Phone:** add the step to Log Weight ([4d](#4d-weight-shortcut)) and the evening brushing automations ([4b](#4b-brushing-shortcut)). Log your weight on **Fri Dec 4** so the weekend of Dec 12–13 can be excused by a lower weight.
6. **Policy values on the server:** the new settings have new names (`nightStartMinuteSP`, `dayPassesMonthly`, `weightGoalKg`), so values saved under the old names don't hold them back. Check with `/api/policy?key=USER_KEY`: `effective` should show `nightStartMinuteSP: 1410`, `dayPassesMonthly: 4`, `weightGoalKg: 85`.
7. From Dec 7: `maclockout` shows `Today's workout: …` and `Brushes today: …`; `/api/pass?key=USER_KEY&format=text` shows the same lines.

After Dec 7, a small cleanup PR can delete the code marked "until Dec 7" (the 48 h rule, `workoutWindowHours`, `nightStartHourSP`, `dayPassHours`, streaks and brushing in the weekend pool).

## Shipping the daily brushing rule and the Nov 16 weekend rules (done)

Ships in the same merge as the site blocks. No new environment variables.

1. **Check the dates** before merging: `BRUSH_DAILY_FROM` (`lib/brushing.js`) and `NEW_RULES_FROM` (`lib/usage.js`) must be after the merge, and `NEW_RULES_FROM` a Monday. Merging later than Sun Nov 15 → move both. The weekend of Nov 14–15 keeps its own numbers either way.
2. From that day, check from the phone: `/api/pass?key=USER_KEY&format=text` shows `Brushing today: NOT yet …` until a brush reaches the server, then `done`.
3. The brushing line in `maclockout` comes with the Mac install below.

## Shipping the site blocks

Nothing is blocked until both halves are in. No new environment variables.

1. **Merge** into `main` (your partner, on GitHub). Vercel deploys in about a minute, and from then on the server's answer ends with `blocked_sites=x.com twitter.com …`.
2. **Install** on the Mac: from the `mac` folder, `sudo ./install.sh`. It keeps the URL, keys and mode. Within a minute `maclockout log` shows `hosts file: blocking …` and `Chrome policy: blocking …`.
3. **Check** in Chrome: `chrome://policy` lists `URLBlocklist`; x.com shows Chrome's "blocked" page in a normal window and in an incognito one. In Safari, x.com doesn't load. Any other browser you open closes within 5 s (`maclockout log`: `closed …`).
4. The daemon installed first and the merge later works too: until the server sends the list, nothing is blocked.

**Undo:** remove the sites from `lib/sites.js` and merge. The Mac then deletes the policy and the hosts lines. An empty list removes both.

## Notes

- Time zones: the nightly lockout, the daily checks and the weekend pool run on São Paulo time, which has no daylight saving time, so 20:00 is always 20:00 in Campinas. Passes, months and your emails still use New York time (`TIMEZONE` in `lib/time.js`).
- Offline for more than 15 min logs you out (fail closed). Tune with `LEASE_MAX_SECONDS`. Right after a wake from a long sleep, it waits up to 90 s for the network first (`MACLOCKOUT_WAKE_WAIT` in the daemon).
- Upstash budget: about 2 Redis commands per Mac check (once a minute; 3 while a Chrome profile waits for approval), plus about 4 per scheduler run (every 5 min), plus one per minute of use (10:00–23:30 and weekends). That's at most ~170k a month against the free tier's 500k.
- Vercel Hobby allows 12 functions per deployment. This uses 11 (one per file in `api/`).
- Everything is free: Vercel Hobby, Upstash free, cron-job.org, Healthchecks Hobbyist (2 of 20 checks), and Gmail.
- HealthKit on the Mac: macOS still has no Health app or Health data store. A native Mac HealthKit reader would also need a paid developer account. The iPhone Shortcut stays the workout pathway.

---

## Handing the keys to your partner

The goal: he owns everything that could switch the system off or change the rules, and you keep only what you need day to day. It takes about an hour, together, on a laptop.

**Do it early**, before you've used any passes. The move starts a fresh database: your pass history and event log start over, and a workout right after the move puts you back in compliance.

**What you keep:** `USER_KEY` (status and passes), `PHONE_KEY` (the workout Shortcut), `MAC_KEY` (it's on your Mac), the Gmail app password that sends the emails, and the cron-job.org job.
**What only he has:** the GitHub, Vercel, Upstash and Healthchecks logins, plus `ADMIN_KEY`.

1. **His accounts.** He creates (or already has) a GitHub account, then signs up at vercel.com with **Continue with GitHub**, and at healthchecks.io with his Gmail. He picks the passwords himself, saves them in his phone's password manager, and turns on two-step verification with his phone. You don't look.

2. **Code (GitHub).** In your repo go to **Settings → Danger Zone → Transfer**, type his username, and confirm. He accepts from the email within a day. GitHub adds you back as a collaborator, so he removes you: **Settings → Collaborators → Remove**.
   - Optional: he makes the repo **public** (it holds no keys), so you can still read it and propose changes as pull requests.
   - Every code change is a rule change. He only clicks Merge on something you've explained in plain words, and he can always say no.

3. **Server (Vercel + Upstash).** Vercel's free plan can't hand a project to another person, so he sets up a fresh copy under his account:
   - In Vercel: **Add New → Project**, import the repo, **Root Directory = `server`**.
   - **Storage → Create → Upstash Redis (free)**, connected to the project.
   - **Environment variables:**
     - You type `MAC_KEY`, `PHONE_KEY`, `USER_KEY`, `CRON_KEY` (new values you generate), `GMAIL_USER`, `GMAIL_APP_PASSWORD`, `ALERT_EMAIL` (optional), `MAC_HEALTHCHECK_URL` and `CRON_HEALTHCHECK_URL`.
     - He types `PARTNER_EMAIL` (his Gmail) and `PARTNER_NAME`.
     - He types `ADMIN_KEY` himself, with you looking away. It's a long random password he makes up (e.g. five random words plus a number), saved in his phone's password manager.
     - Leave out `DEV_RECOVERY` unless you're still in development.
   - Deploy. He opens `https://NEW-APP.vercel.app/api/admin?key=ADMIN_KEY&action=test-email`, and you both get a test email.

4. **Alarms (Healthchecks).** In your Healthchecks project:
   - **Settings → Team Access**: invite his email. He accepts.
   - **Settings → Transfer Project…**: pick him. He confirms from the email. The checks and their ping URLs stay the same.
   - He then makes sure the email notifications go to **him** (and to you if he likes), and removes you from the team, or sets you to read-only if offered.

5. **Point everything at the new server.**
   - In cron-job.org, change the job URL to `https://NEW-APP.vercel.app/api/tick` and the header to the new `CRON_KEY`. The job can stay in your account: if you pause it, his scheduler check goes down and he's told.
   - On the Mac: `cd mac-lockout/mac && sudo ./install.sh https://NEW-APP.vercel.app NEW_MAC_KEY HEALTHCHECK_PING_URL`. It keeps the current mode. Run `sudo maclockout mode enforce` if it's not already enforcing.
   - On the iPhone, change the URLs in **Report Workout**, **Brushing**, the Oral-B and Books automations, **Log Weight**, **Day pass** and the skip and credit Shortcuts, and the key headers.
   - Do a workout and run **Report Workout**. `maclockout` should say ALLOWED.

6. **Close the old copy.** Delete your old Vercel project and its Upstash database, so nothing old answers on another URL.

**What he does from then on:** nothing, unless an email asks him to. He'll get:

- emails in Portuguese when you're out of compliance (from 24 h, then daily), when the Mac is used while it should be locked, and when you're back on track;
- Healthchecks alerts if the Mac's daemon stays off, if the scheduler stops, or if emails fail to send.

To change a rule, he opens `https://NEW-APP.vercel.app/api/policy?key=ADMIN_KEY&set=NAME&value=N`. Stricter takes effect now, looser after 72 h, and nothing can go past the baseline.

**Keep in mind.** Gmail revokes app passwords whenever you change your Google password. That breaks the emails, and the scheduler check reports it to him. So if you change your password, make a new app password and send it to him to update in Vercel.

## Making the partner a real incentive (ideas, not built)

1. **Money on the line.** Leave a deposit with him (e.g. R$ 300). Every partner email costs you R$ 50, which he keeps, or gives to a cause you'd hate to support. You refill when it runs low. Probably the strongest lever.
2. **He sees your passes.** A one-line copy to him whenever a day pass activates, with your reason. Passes stay legitimate, but they stop being invisible.
3. **Weekly digest.** Sunday email to both of you: workouts this week, passes used, minutes the Mac was used while denied. Something to talk about when you see each other.
4. **Streak reward.** 4 clean weeks (no partner emails) → he picks a lunch or dinner and you pay. A miss resets the streak. Positive, and something he looks forward to.
5. **Work out together.** A standing weekly session with him (gym, run, football) that counts as one of your workouts. Skipping it then means standing someone up.
6. **Only he can add passes.** An admin action that grants a one-off extra day pass. Anything beyond your monthly allowance becomes a message to him explaining why.

## Known limits

- You have root on the Mac. So you hold `MAC_KEY`, `PHONE_KEY` and the Mac's Healthchecks ping URL, and could fake check-ins, or post made-up data with the right source name. The source check stops data typed into the Health app, not that. Anything else you switch off (the scheduler, the emails, the daemon) is reported to him.
- Hevy workouts are logged by hand, so a lift trusts you to log what you did.
- The links in your partner's emails are in your Gmail's Sent folder. Approving one yourself sends your partner an email, and a refusal undoes it.
- Weights are typed in by hand, so the weekend exemption trusts you to type the real number.
- The confirm link is the only key a confirmation needs, so don't forward that email.
