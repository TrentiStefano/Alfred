// Declarative Web Push for the installed iPhone app (iOS/iPadOS 18.4+).
// The system shows each notification from its payload, so no service worker is needed.
// Read by lib/push_bridge_web.dart.
(function () {
  "use strict";

  function manager() {
    return window.pushManager === undefined ? undefined : window.pushManager;
  }

  function keyBytes(base64url) {
    const padded = base64url.replace(/-/g, "+").replace(/_/g, "/");
    const raw = atob(padded + "===".slice((padded.length + 3) % 4));
    return Uint8Array.from(raw, (c) => c.charCodeAt(0));
  }

  function sameKey(subscription, publicKey) {
    const current = subscription.options && subscription.options.applicationServerKey;
    if (!current) return false;
    const wanted = keyBytes(publicKey);
    const have = new Uint8Array(current);
    return have.length === wanted.length && have.every((b, i) => b === wanted[i]);
  }

  window.alfredPush = {
    /** "unsupported", or the notification permission: "default", "granted" or "denied". */
    state() {
      if (manager() === undefined || typeof Notification === "undefined") return "unsupported";
      return Notification.permission;
    },

    /**
     * This device's subscription as JSON, or null. A subscription made with another key (the
     * daemon rotated its keys) is removed, so the next "Enable" makes a fresh one.
     */
    async current(publicKey) {
      const pushManager = manager();
      if (pushManager === undefined) return null;
      const subscription = await pushManager.getSubscription();
      if (subscription === null) return null;
      if (!sameKey(subscription, publicKey)) {
        await subscription.unsubscribe();
        return null;
      }
      return JSON.stringify(subscription.toJSON());
    },

    /** Must run straight from the tap that asked for it: iOS shows its permission prompt here. */
    async subscribe(publicKey) {
      const subscription = await manager().subscribe({
        userVisibleOnly: true,
        applicationServerKey: keyBytes(publicKey),
      });
      return JSON.stringify(subscription.toJSON());
    },

    async unsubscribe() {
      const pushManager = manager();
      if (pushManager === undefined) return;
      const subscription = await pushManager.getSubscription();
      if (subscription !== null) await subscription.unsubscribe();
    },

    /** The Home Screen icon badge: how many Approvals wait. Zero clears it. */
    async setBadge(count) {
      if (typeof navigator.setAppBadge !== "function") return;
      try {
        if (count > 0) await navigator.setAppBadge(count);
        else await navigator.clearAppBadge();
      } catch (_) {
        // The person turned badges off for Alfred; the inbox still shows the count.
      }
    },
  };
})();
