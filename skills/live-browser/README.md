# Live browser Skill

`skill-live-browser` is the agent's interactive browser: Camoufox (Firefox)
running headful on a private Xvfb display, streamed live to Seal Chat, with
an always-available **Take control** for the user. It is built on the shared
runtime in [`skills/_lib/live-browser`](../_lib/live-browser/README.md).
For reading, searching and comparing pages use the Lightpanda browser Skill
(`skill-browser`).

## Actions

| Action | Risk | Notes |
| --- | --- | --- |
| `live-browser-start {url?, intent?}` | read | Registers a Cortex browser session and returns `sessionId`. Declares `host:browser:session` and `host:browser:audio`: the session's registration origin carries the audio permission for its lifetime. Same run: reused. New run in the same conversation (for example the turn after the user replied with a one-time code): reattaches to the open browser and its page; the extra registration is revoked. A reattach never navigates, whatever `url` says: it returns the current page with `reattached: true` and a `message` (naming the pending bank code page when a payment waits for it); `live-browser-navigate` goes elsewhere. Another conversation's browser open: closed when idle (no action, person in control, handoff, call or bank code page), otherwise waited for (up to two minutes). |
| `live-browser-navigate {sessionId, url, tab?, newTab?, intent?}` | read | In the tab in front, an open `tab`, or a new tab (`newTab: true`, at most 6 open). |
| `live-browser-snapshot {sessionId, tab?, includeScreenshot?, intent?}` | read | Text plus elements with generation-scoped refs `sN:eM` (same shape as the old `camoufox-snapshot`). On a checkout, the final pay / place-order buttons ("Place your order", "Pay with …", "Pay ₹X", "Confirm and pay", ...; never links, "Continue" or "Use this payment method") carry `finalPay: true`. While a payment of this session (`live-browser-pay`, last 15 minutes) waits for the bank, every frame is checked: a bank one-time code field (in the issuer's frame or on its own page) adds `paymentChallenge: "otp_required"`, bank-app approval wording `paymentChallenge: "approve_in_app"`, each with `message`, the same instruction `live-browser-pay` gives (ask in chat "Might have gotten an OTP, please provide", then `live-browser-submit-payment-code`). Text-only captcha/security-check wording on such a page does not hand off. `cardFields` is true when the page (top document, same-site frames, known processor frames) has a card number field, i.e. asks for new card details. |
| `live-browser-click {sessionId, target \| generation+x+y, intent}` | write | Refuses a final pay / place-order / buy-now button (also by coordinates, including inside frames) on a checkout or after a card was filled: that is `live-browser-pay`. |
| `live-browser-fill {sessionId, target, value, intent}` | write | Works on inputs, textareas and contenteditable rich-text editors (click to focus, then type). Password, one-time code, payment and identity fields are never filled by the model. |
| `live-browser-sign-in {sessionId, credential?, oneTimeCode?, intent?}` | write | Signs in with a saved website login (see Credentials). Returns `submitted`, `otp_required`, `choose_login` (`logins`: names) or `no_matching_login`. |
| `live-browser-fill-payment-card {sessionId, amount, currency, intent?}` | write | `amount` (> 0) is the card charge: the page's order total after any balance, wallet or gift card; the spend cap is checked against it and the page must not charge more. Fills the saved card into the checkout's card fields; never submits. First checks the page has card-entry fields: a page that only lists the site's saved cards or other payment methods (Amazon's "Use this payment method", wallets, UPI) returns `not_actionable` ("This page has no card fields"; select the saved method with `live-browser-click`, then `live-browser-pay`) before any card is looked at. Returns `card_filled` (`filled`: field kinds), `amount_mismatch`, `spend_cap_exceeded` or `no_payment_card` (only on a page with card fields). |
| `live-browser-pay {sessionId, amount, currency, merchant, paidWith?, target?, intent}` | write | Declares `review: always`: the host asks the user to approve every call in chat, in every approval mode including Skip; the approval names the amount, merchant, `paidWith` (e.g. 312.00 INR from Amazon Pay balance) and the released card. `amount` is the whole order cost across payment methods: the page's order total plus the balances, wallets and gift cards applied before it (an order paid fully from a balance costs its full price; `0` only for a page showing a zero-cost order). Inputs are checked before the approval: amount/currency/merchant formats, and `target` must be an element marked `finalPay` in the latest snapshot (`x-openseal-observationRef`). Clicks that button (or, without `target`, the page's one final pay button; identical top and bottom copies count once) after re-checking the top-level origin (against `merchant` and the site where the card was filled) and the order cost. Also finds the pay button inside a known processor's checkout frame (Razorpay, Stripe, Adyen, Braintree, PayU, Cashfree, ...), which wins over the page's own; such a frame may charge at most `amount`. After the click it watches the page for up to 45 s (polling every frame each second, through "Processing your request" pages and redirects) and returns as soon as the outcome is clear: `confirmed` (`orderReference`, `summary` of the confirmation page, untrusted text, `payments` as the page showed them), `otp_required` (a bank code field on the page or in any frame: the agent asks in chat), `approve_in_app` (the agent asks the user in chat to approve in their bank app), `payment_failed` (the page says the payment failed or was declined); after 45 s `payment_verification` (other bank wording without a code field) or `clicked` (message says whether the page is still processing or did not change). Confirmation or failure wording that was already on the checkout before the click does not count. `merchant_mismatch` or `amount_mismatch` before any click. |
| `live-browser-submit-payment-code {sessionId, oneTimeCode, intent?}` | write | No extra review: the payment was approved. Within 15 minutes of `live-browser-pay`, while the top-level origin is the checkout or the page the payment led to, types the code into the code field of any frame of the page (bank 3-D Secure frames have any origin; one box per character when the bank splits it), re-checking the origin and frame before every keystroke batch, submits, watches the result like `live-browser-pay` and returns the same statuses (`otp_required` with `retry` when a fresh code field comes back). A top-level page the payment led to (the issuer's own page) counts as the payment's unless the agent navigated since `live-browser-pay`. |
| `live-browser-upload {sessionId, target, file, intent}` | write | Attaches one chat file to a file field. `file` is `type: file`: the model passes the file's path in its chat; Sentinel looks it up in the chat the Run works in (up to 100 MB) and the browser pool puts its bytes in the call, since a slot cannot reach the file's link. The runtime writes it to the browser's upload folder (removed when the browser closes) and sets it on the target: an `<input type=file>` directly, or any other control (an "Attach" button, a drop zone) by clicking it and answering the file picker it opens, which is never shown. Never submits. `live-browser-fill` refuses file fields and points here. |
| `live-browser-select {sessionId, target, value, intent}` | write | |
| `live-browser-scroll {sessionId, tab?, dx?, dy?}` | read | |
| `live-browser-screenshot {sessionId, tab?, fullPage?}` | read | Refused (and snapshot screenshots withheld) while a filled card is on the page. |
| `live-browser-request-handoff {sessionId, reason, summary}` | read | `reason`: payment, submit, login, personal_data, destructive, captcha, other. Returns `requiresHuman: true` with `challenges: ["manual_confirmation"]`. |
| `live-browser-close-tab {sessionId, tab}` | read | Closes one tab (never the last) and returns `openTabs`. |
| `live-browser-close {sessionId}` | read | Closes Camoufox (the profile is flushed, then saved by the browser pool), frees the browser for the next task and revokes the session. |
| `live-browser-listen {sessionId, state: on\|off, displayName?}` | write | Joins the page's audio as a call in the server call engine (a meeting is a call): page audio goes up, the agent's spoken replies come down into the page's microphone, and Google Meet's active speaker is sent as speaker hints. The engine posts every turn to the chat with its speaker and handles barge-in; voice profile and settings are the HelloSeal call's, never the agent's. `displayName` keeps the agent's own tile out of the speakers. Returns `{listening, callSessionId}`. |
| `live-browser-speak {sessionId, text}` | write | An announcement in the joined call, spoken by the engine with the call's voice; `delivery` is `played`, or `stopped` when someone talked over it. Fails when no call is joined. |

## Tabs

The agent works in several tabs at once, for example one per date when
comparing flights. Every result names its `tab` (`t1` is the first). Each tab
has its own lane in `BrowserControl`, so the run loop's concurrent reads of
one step (navigate, snapshot, screenshot, scroll) run in parallel across tabs,
while actions in one tab stay in order. Start, sign-in, payment and closing a
tab are exclusive: they wait for every lane. Snapshot generations are counted
per browser, so a reference `sN:eM` (and click coordinates with `generation`)
names its tab and click, fill and select need no `tab`. The tab in front is
the one last navigated or interacted in: the user watches and takes control
of it, and sign-in and payment act on it. Reads never change it. Background
tabs keep foreground timer speed (Firefox prefs in `camoufox-browser.mjs`).

While a human holds control, model actions wait (bounded) and return
`status: paused_by_user` without acting; if the user is still in control the
result has `requiresHuman: true` so the run waits for hand-back. CAPTCHA and
bot-check pages trigger an automatic handoff. One-time code pages do not:
snapshots report `challenges: ["mfa"]` and the agent either signs in with
`live-browser-sign-in` (code asked for in chat) or hands off, as its
instructions say. A bank's payment code after `live-browser-pay` is reported
explicitly instead (`otp_required` from pay, or `paymentChallenge` on a
snapshot) and is never handed off: the agent asks in chat and calls
`live-browser-submit-payment-code`.

## Lifetime

There is no model-chosen duration. A browser closes after 30 minutes without
actions; every action slides the window. While it waits for the user (a
handoff in `awaiting_user`, a human in control, an action in flight, or up to
an hour after `otp_required`) it is kept open instead, and the Cortex session
is extended (`POST sessions/{id}/extend {durationMinutes}` with the session
grant, reply `{expiresAt, grant?}`) on entering `awaiting_user`, while
waiting, and ahead of each expiry. A session closes at 8 hours, or when Cortex
will not extend it before it expires.

## Credentials

Credential values reach the runtime only through gRPC `bindings`, never
through model input, and are never logged, returned, put in errors or
snapshots. Optional manifest slots:

- `website-login-1` ... `website-login-8` (`http_basic_auth`): each binding
  value is a JSON object `{username, password, website, totpSecret?, name?}`.
  `website` lists origins (`https://www.amazon.in, https://amazon.in`). A
  login is used when the page's top-level URL has the same scheme and
  registrable domain (eTLD+1 from the public suffix list, private suffixes
  included, as password managers match) as one of them: a login for
  `https://amazon.in` fills on `https://www.amazon.in`, never on
  `http://amazon.in` or another registrable domain. A missing login is
  requested for that site (`https://amazon.in`). The page's exact origin is
  re-checked immediately before every keystroke batch and click, so a
  redirect mid sign-in stops it. `totpSecret` (base32 or an `otpauth://totp`
  URI) answers authenticator-code pages (RFC 6238, computed locally); SMS or
  email codes return `otp_required` and the agent asks for the code in chat.
  Username, password and code go only into fields of the top-level document.
- `payment-card` (`payment_card`): `{cardholderName, number, expiryMonth,
  expiryYear, cvc, billingPostalCode?}`, or, when the host refuses to release
  the card for the declared `amount`/`currency` (spend cap),
  `{error: "spend_cap_exceeded", remaining, cap, currency}` with no card
  values. The host releases (and charges the spend cap for) a card only when
  this browser's latest action was a snapshot with `cardFields: true`;
  otherwise it sends `{status: "no_card_fields"}` and nothing is deducted. Card values go only into recognized card fields (autocomplete
  `cc-*`, card-specific labels) of the top document, same-site frames and
  known processor frames (Stripe, Razorpay, Adyen, Braintree, ...); a postal
  code only next to card fields. If the page's order total is higher than
  `amount`, nothing is filled (`amount_mismatch`).

`no_matching_login`, `no_payment_card`, `spend_cap_exceeded` and a sign-in
that may have used a wrong login carry a `connectionRequest` with the exact
arguments for `openseal.skills.request_connection`: `app.service` with a
`name` (`amazon-in-login`, `payment-card`), `title`, `kind` `other` and
`signIn` `website-login` (plus the page's `website` origin) or
`payment-card`, and a `reason`. The kernel fills the fields of both kinds.
The agent calls it so the user adds the login or card, or raises the cap,
through an in-chat card, and the work resumes when they save it. The live
browser is built in, so these are never Skill setup (`request_setup`) and
never a handoff.

An element the model cannot use (hidden or collapsed, covered by an overlay,
stale reference, not editable, option missing, timed out waiting for it)
returns a successful result `{status: "not_actionable", reason, hint, url,
title, browserStatus}` and changes nothing, so the agent can expand, scroll or
re-snapshot instead of failing the run. Browser faults (closed page or
context, crash) and session or permission failures remain errors.

Joining a video call is an ordinary task described in the Skill instructions
(navigate, type the display name, Ask to join, wait for admission, listen);
the audio then runs as a call in the server call engine (see the
[PROTOCOL](../_lib/live-browser/README.md#protocol-edge--call-engine-v1)).
there is no site-specific code.

## Host interface

Version 2.0.0 runs only in Cortex's shared browser pool: pods of the image
run Cortex's slot server (`chat-sandbox`) as root under `tini`, each pod has
three slots, and each slot holds the browser of one owner (a person, or the
Agent or Team when no person acts) of any tenant. The pool restores the
owner's profile into the slot, then starts `entrypoint.sh` there as the
slot's user, with `HOME=/tmp/home` and `XDG_RUNTIME_DIR=/tmp/run`. It is no
longer deployed as a per-tenant runtime.

- gRPC `axiom.skill.v1.SkillService` and `axiom.browser.v1.BrowserControlService`
  (Control, Video, Desktop, Events) on `SKILL_PORT` (50051), on the slot's loopback
  (the pool reaches it through a slot tunnel).
- `CORTEX_BROWSER_API_URL` (default
  `http://sentinel.axiomcd.svc.cluster.local/orchestrator/agent/browser/v1/`)
  for session registration, human-command authorization, handoff notices,
  status posts and profile-command authorization. `AXIOM_CALL_ENGINE_URL`
  (default `http://axiomcloud.axiomcd.svc.cluster.local/rest/v1/openseal/call`):
  the call engine's WebSocket that a joined meeting's audio uses; in a slot
  both go through the slot's relay at `127.0.0.1:8082`. `CORTEX_TENANT_ID`: the tenant of the slot's owner (set
  by the pool); profile commands for any other tenant are refused.
- `LIVE_BROWSER_SLOT_PROXY` (`http://127.0.0.1:3128` in a slot): when set,
  every launch uses exactly this proxy, never probes, and ignores the
  `proxies` config. The slot's proxy admits public addresses only and chains
  to the tenant's upstream proxy, which the pool picks per lease.
- Operator config `proxies` (secret, global with tenant overrides; set on the
  Skill's page in HelloSeal operator settings): the upstream proxies for page
  traffic, comma- or newline-separated, each a proxy URL
  (`http://user:pass@host:port`) or a provider list line
  (`host:port:user:pass`). It arrives in `ExecutionContext.config` with
  `live-browser-start`. In the pool the runtime does not receive it: the pool
  picks the tenant's entry the same way and chains the slot proxy to it.
  Without a slot proxy it is used when the browser launches. Each tenant
  always prefers the same entry (rendezvous hash of the tenant id), so sites
  see one stable IP; changing the list only moves the tenants of the entries
  that were removed or added. When that proxy does not open a tunnel within 5s
  the browser uses the tenant's next entry. Empty: the browser connects
  directly. The list is not passed on to the browser process. Health reports
  the config schema (no config check).
- `BrowserControlService.Control` also takes two session-less profile
  commands, `{"type":"profileStatus"}` (returns `{state, origins, updatedAt,
  sizeBytes}`) and `{"type":"forgetProfile"}` (stops the open browser cleanly,
  deletes the profile and returns `{deleted}`), each with a single-command
  proof that Cortex verifies at `profile/authorize`.
- `BrowserControlService.Events` takes the same renewed proofs as a watch
  video, for the command `{"type":"events"}`, and streams JSON frames
  `{step, url, title, point}` of the tab in front, at most one per 100 ms.
  `point` (`{kind: click|type|scroll, x, y, at}`) is where the agent's last
  action acted, as fractions of the whole 1280x800 screen the video captures
  (toolbars included); it is left out when the action has no point. Nothing
  of it is stored.

## Browser profile

The runtime keeps its owner's one real Camoufox profile in the slot at
`/tmp/profile` (`LIVE_BROWSER_PROFILE_ROOT`). The browser pool restores it
there before the runtime starts and saves it, encrypted, to Cortex's object
store after a sign-in, on checkpoints and when the browser closes (without
`cache2`, `startupCache`, crash dumps or lock files). The browser is
launched with Playwright's persistent context on `<root>/camoufox`, so
everything a normal browser keeps survives between sessions: first- and
third-party cookies, localStorage, IndexedDB (including non-extractable
CryptoKeys, as WhatsApp Web uses), Cache Storage, service workers, history,
permissions, site settings and saved logins. The disk cache is capped at
256 MiB.

- Isolation: Firefox site isolation is on (`fission.webContentIsolationStrategy`
  1, which Camoufox ships off). Page traffic to `localhost` also goes to the
  slot proxy, which refuses it, so pages never reach the runtime's ports.
  WebRTC gathers loopback candidates and relays over TURN-over-TLS through
  the proxy. Downloads stay off.

- One browser per profile. Firefox opens a profile only once, and a live
  browser owns its display (live view and take control) and its page audio,
  so sessions are queued: one live browser at a time, and a start from
  another conversation waits in FIFO order (up to two minutes) for it to
  close. A new start in the same conversation reattaches to its browser.
- Durability: closing a browser closes Camoufox, which flushes its SQLite
  files; the profile is released only after Firefox has exited. On SIGTERM
  the runtime closes every browser before exiting (bounded to 45 s); the
  pool stops the runtime with a 15 s grace before it saves the profile.
- A refused TURN-over-TLS channel makes playwright-core throw on a request
  that finished without a response; that one error is logged as
  `live_browser_playwright_null_response` and the runtime keeps running.
- Stale `lock`/`.parentlock` files left by a crash or another pod are removed
  before launch (the runtime holds the profile exclusively).
- The Camoufox fingerprint generated on first launch is kept in
  `identity.json` and reused, so sites see the same device every time, until
  the Camoufox build changes.
- Saved sign-ins: status reports `profile: {state, origins}`, where origins
  are the top-level sites (eTLD+1) the browser has visited, kept in
  `sites.json`. Third-party sites whose cookies the browser keeps are not
  listed. Forget sign-ins (`forgetProfile`) deletes `camoufox/`, `sites.json`
  and `identity.json`.

Never log page content, typed values, cookies, storage, tokens or audio.

## Development

The library is installed with `install-links=true` (a copy, so its own
dependencies resolve here). After editing `skills/_lib/live-browser`, run
`npm install` again in this directory.

```bash
npm --prefix skills/_lib/live-browser ci && npm --prefix skills/_lib/live-browser test
npm --prefix skills/live-browser ci && npm --prefix skills/live-browser test
docker build -f skills/live-browser/Dockerfile --build-arg SKILL_NAME=live-browser -t axiomstudio/skill-live-browser:2.6.3 .
skills/scripts/publish-k3d.sh axiomstudio/skill-live-browser:2.6.3   # local k3d only
```
