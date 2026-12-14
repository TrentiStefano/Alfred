import { describe, expect, it } from "vitest";
import { TriggerScheduleSchema, type TriggerSchedule } from "@alfred/protocol";
import { latestDue, nextDue } from "../index.ts";

const iso = (ms: number | undefined) => (ms === undefined ? undefined : new Date(ms).toISOString());
const after = (schedule: TriggerSchedule, from: string, zone = "UTC") =>
  iso(nextDue(schedule, Date.parse(from), zone));

describe("schedule kinds", () => {
  it("runs on chosen weekdays only", () => {
    const schedule: TriggerSchedule = { kind: "weekdays", days: [1, 3], time: "07:30" };
    // 2026-03-02 is a Monday.
    expect(after(schedule, "2026-03-02T06:00:00Z")).toBe("2026-03-02T07:30:00.000Z");
    expect(after(schedule, "2026-03-02T07:30:00Z")).toBe("2026-03-04T07:30:00.000Z");
    expect(after(schedule, "2026-03-04T08:00:00Z")).toBe("2026-03-09T07:30:00.000Z");
    expect(after({ kind: "weekdays", days: [7], time: "10:00" }, "2026-03-02T06:00:00Z")).toBe(
      "2026-03-08T10:00:00.000Z",
    );
  });

  it("runs monthly on a day in chosen months, and a missing day runs on the last day", () => {
    const the31st: TriggerSchedule = {
      kind: "monthly",
      months: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
      day: 31,
      time: "09:00",
    };
    expect(after(the31st, "2026-04-01T00:00:00Z")).toBe("2026-04-30T09:00:00.000Z");
    expect(after(the31st, "2026-02-01T00:00:00Z")).toBe("2026-02-28T09:00:00.000Z");
    expect(after(the31st, "2028-02-01T00:00:00Z")).toBe("2028-02-29T09:00:00.000Z");
    expect(after(the31st, "2026-04-30T09:00:00Z")).toBe("2026-05-31T09:00:00.000Z");

    const quarterly: TriggerSchedule = { kind: "monthly", months: [3, 9], day: 15, time: "09:00" };
    expect(after(quarterly, "2026-03-16T00:00:00Z")).toBe("2026-09-15T09:00:00.000Z");
    expect(after(quarterly, "2026-09-16T00:00:00Z")).toBe("2027-03-15T09:00:00.000Z");

    const last: TriggerSchedule = { kind: "monthly", months: [2, 4], day: "last", time: "09:00" };
    expect(after(last, "2026-01-01T00:00:00Z")).toBe("2026-02-28T09:00:00.000Z");
    expect(after(last, "2026-03-01T00:00:00Z")).toBe("2026-04-30T09:00:00.000Z");
  });

  it("runs yearly on a date, 29 February on the last day of February in other years", () => {
    const birthday: TriggerSchedule = { kind: "yearly", month: 7, day: 4, time: "08:00" };
    expect(after(birthday, "2026-07-04T08:00:00Z")).toBe("2027-07-04T08:00:00.000Z");
    const leap: TriggerSchedule = { kind: "yearly", month: 2, day: 29, time: "08:00" };
    expect(after(leap, "2026-01-01T00:00:00Z")).toBe("2026-02-28T08:00:00.000Z");
    expect(after(leap, "2027-03-01T00:00:00Z")).toBe("2028-02-29T08:00:00.000Z");
  });

  it("runs once, then has no next run", () => {
    const once: TriggerSchedule = { kind: "once", date: "2026-05-01", time: "18:00" };
    expect(after(once, "2026-03-01T00:00:00Z")).toBe("2026-05-01T18:00:00.000Z");
    expect(after(once, "2026-05-01T18:00:00Z")).toBeUndefined();
    expect(
      latestDue(
        once,
        Date.parse("2026-03-01T00:00:00Z"),
        Date.parse("2026-06-01T00:00:00Z"),
        "UTC",
      ),
    ).toBe(Date.parse("2026-05-01T18:00:00Z"));
  });

  it("follows daylight-saving changes in the host's zone", () => {
    const daily: TriggerSchedule = { kind: "daily", time: "07:30" };
    const rome = "Europe/Rome";
    // Clocks go forward on 2026-03-29 and back on 2026-10-25.
    expect(after(daily, "2026-03-28T05:00:00Z", rome)).toBe("2026-03-28T06:30:00.000Z");
    expect(after(daily, "2026-03-28T06:30:00Z", rome)).toBe("2026-03-29T05:30:00.000Z");
    expect(after(daily, "2026-10-24T05:30:00Z", rome)).toBe("2026-10-25T06:30:00.000Z");

    // A time the clocks skip runs just after the change; one they repeat runs once, the first time.
    const skipped: TriggerSchedule = { kind: "daily", time: "02:30" };
    expect(after(skipped, "2026-03-28T23:00:00Z", rome)).toBe("2026-03-29T01:30:00.000Z");
    expect(after(skipped, "2026-03-29T01:30:00Z", rome)).toBe("2026-03-30T00:30:00.000Z");
    expect(after(skipped, "2026-10-24T23:00:00Z", rome)).toBe("2026-10-25T00:30:00.000Z");
    expect(after(skipped, "2026-10-25T00:30:00Z", rome)).toBe("2026-10-26T01:30:00.000Z");

    const weekly: TriggerSchedule = { kind: "weekdays", days: [7], time: "07:30" };
    expect(after(weekly, "2026-03-22T07:00:00Z", rome)).toBe("2026-03-29T05:30:00.000Z");
    const once: TriggerSchedule = { kind: "once", date: "2026-10-25", time: "07:30" };
    expect(after(once, "2026-10-01T00:00:00Z", rome)).toBe("2026-10-25T06:30:00.000Z");
  });

  it("runs every N hours on the hour, counted from local midnight", () => {
    const every4: TriggerSchedule = { kind: "hourly", every: 4 };
    expect(after(every4, "2026-03-02T05:10:00Z")).toBe("2026-03-02T08:00:00.000Z");
    expect(after(every4, "2026-03-02T08:00:00Z")).toBe("2026-03-02T12:00:00.000Z");
    expect(after(every4, "2026-03-02T21:00:00Z")).toBe("2026-03-03T00:00:00.000Z");
    expect(after({ kind: "hourly", every: 1 }, "2026-03-02T05:00:00Z")).toBe(
      "2026-03-02T06:00:00.000Z",
    );
    // The host's zone decides the hours; a half-hour zone still runs on its own hour.
    expect(after(every4, "2026-03-02T05:10:00Z", "Asia/Kolkata")).toBe("2026-03-02T06:30:00.000Z");
    expect(
      latestDue(
        every4,
        Date.parse("2026-03-02T01:00:00Z"),
        Date.parse("2026-03-02T09:30:00Z"),
        "UTC",
      ),
    ).toBe(Date.parse("2026-03-02T08:00:00Z"));
    // Clocks going forward in Rome skip 02:00 local; the next multiple of 4 is still 04:00.
    expect(after(every4, "2026-03-29T00:30:00Z", "Europe/Rome")).toBe("2026-03-29T02:00:00.000Z");
  });

  it("rejects schedules the protocol does not allow", () => {
    for (const bad of [
      { kind: "weekdays", days: [], time: "07:30" },
      { kind: "weekdays", days: [1, 1], time: "07:30" },
      { kind: "weekdays", days: [8], time: "07:30" },
      { kind: "monthly", months: [13], day: 1, time: "07:30" },
      { kind: "monthly", months: [1], day: 32, time: "07:30" },
      { kind: "yearly", month: 1, day: 0, time: "07:30" },
      { kind: "once", date: "2026-13-01", time: "07:30" },
      { kind: "once", date: "tomorrow", time: "07:30" },
      { kind: "hourly", every: 0 },
      { kind: "hourly", every: 13 },
      { kind: "hourly", every: 1.5 },
    ]) {
      expect(TriggerScheduleSchema.safeParse(bad).success).toBe(false);
    }
    expect(
      TriggerScheduleSchema.safeParse({ kind: "monthly", months: [1], day: "last", time: "07:30" })
        .success,
    ).toBe(true);
  });
});
