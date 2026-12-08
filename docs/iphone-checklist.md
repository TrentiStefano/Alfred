# Real-iPhone Approval Checklist

Slice 4 (Approvals and iPhone notifications) is done only when every box below
is ticked on a real iPhone. The automated tests stand in for Apple's push
service, so they cannot prove what a device actually shows.

Do this on the dev PC with fake data only. Keep the tailnet address, device
names and screenshots out of commits and issues.

## Before you start

- [ ] The iPhone runs iOS 18.4 or later and has the Tailscale app signed in to
      your tailnet.
- [ ] The dev PC's Tailscale name is neutral (for example `alfred-dev`) and
      HTTPS certificates are on. See "Option A on iPhone" in
      [dev-smoke-check.md](dev-smoke-check.md).
- [ ] `.env` sets `ALFRED_VAPID_SUBJECT` to a `mailto:` address you control.
      Apple may reject the placeholder.
- [ ] The web client is built (`cd apps/client && flutter build web`), the
      daemon is running, and `tailscale serve --bg 4040` publishes it.

## 1. Install and enable notifications

- [ ] In Safari, open the `https://…ts.net` address and sign in.
- [ ] **Settings** shows the "Add to Home Screen" steps and no
      **Enable notifications** button.
- [ ] Share → **Add to Home Screen** → **Add**, then open Alfred from the Home
      Screen icon.
- [ ] **Settings** now shows **Enable notifications** and no install steps.
- [ ] Tap **Enable notifications** and allow them when iOS asks. Settings says
      "Notifications are on for this device."

## 2. Receive a notification off the tailnet

- [ ] Close Alfred on the iPhone and turn Tailscale **off** on the iPhone.
- [ ] From the desktop app (or a browser on the PC), ask Alfred to save a note,
      such as "Save a note to buy stamps". The desktop shows a waiting card.
- [ ] The iPhone receives a notification within a minute, even though it is off
      the tailnet.
- [ ] With the iPhone locked, the notification reads only
      "Alfred needs your Approval" and "Alfred wants to: Save a note". It does
      **not** show the note's text or any other argument.

## 3. Tap through, reconnect and approve

- [ ] Tap the notification. Alfred opens and shows **Not connected**, asking
      you to turn on Tailscale.
- [ ] Turn Tailscale **on**. Within a few seconds, and without tapping
      anything, Alfred opens that Approval and shows the note's exact text.
- [ ] Tap **Approve**. The card disappears on the iPhone and the desktop, and
      the Agent replies that the note was saved.

For a destructive call, ask Alfred to delete that note:

- [ ] **Approve** asks for your password. A wrong password keeps the Approval
      waiting and says so. The right one deletes the note.

## 4. Badge

- [ ] With Alfred closed, create two Approvals from the PC. The Home Screen icon
      shows **2** once the second notification arrives.
- [ ] Open Alfred and answer one. The icon shows **1** while the app is open.
- [ ] Answer the other. The icon's badge clears.

If no badge appears, check **Settings → Notifications → Alfred → Badges** on
the iPhone. iOS cannot update the badge silently, so after you answer on the PC
the iPhone icon keeps its old number until the next notification or until you
open Alfred.

## 5. Sign out

- [ ] Sign out (or switch Profile) on the iPhone, then create an Approval from
      the PC. The iPhone receives no notification.

## Not covered here

The 24-hour reminder and the 7-day expiry take days to happen, so automated
daemon tests cover them instead (`apps/daemon/tests/push.test.ts` and
`apps/daemon/tests/approvals.test.ts`).
