import { z } from "zod";

const Base64UrlSchema = z.string().regex(/^[A-Za-z0-9_-]+$/);

/** The page origin the app runs on; a notification opens the Approval there. */
export const AppOriginSchema = z
  .string()
  .max(255)
  .regex(/^https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?$/, "must be an origin, such as https://host");

/** A device's push subscription (`PushSubscription.toJSON()`) and where its app runs. */
export const PushRegistrationSchema = z.strictObject({
  endpoint: z.url({ protocol: /^https?$/ }).max(2048),
  keys: z.strictObject({
    p256dh: Base64UrlSchema.length(87),
    auth: Base64UrlSchema.length(22),
  }),
  appOrigin: AppOriginSchema,
});
export type PushRegistration = z.infer<typeof PushRegistrationSchema>;

/** Whether this device's session receives notifications, and the key to subscribe with. */
export const PushStatusSchema = z.strictObject({
  publicKey: Base64UrlSchema.length(87),
  enabled: z.boolean(),
});
export type PushStatus = z.infer<typeof PushStatusSchema>;

/** A Declarative Web Push message (iOS/iPadOS 18.4+): shown by the system, opens `navigate`. */
export const DeclarativePushSchema = z.strictObject({
  web_push: z.literal(8030),
  notification: z.strictObject({
    title: z.string().min(1).max(120),
    body: z.string().max(240),
    navigate: z.url({ protocol: /^https?$/ }),
    lang: z.string().min(2),
    dir: z.enum(["ltr", "rtl", "auto"]),
  }),
  /**
   * The number on the app icon: how many Approvals wait. "0" clears it. WebKit reads it from the
   * top level only; inside `notification` it is ignored. An invalid value rejects the whole message.
   */
  app_badge: z
    .string()
    .regex(/^\d{1,6}$/)
    .exactOptional(),
});
export type DeclarativePush = z.infer<typeof DeclarativePushSchema>;
