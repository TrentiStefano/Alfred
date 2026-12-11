import type { TriggerSchedule } from "@alfred/protocol";

/** The host's time zone, which schedules follow unless the daemon is given another. */
export function hostTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

interface LocalTime {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

/** The wall-clock date and time at `epochMs` in `timeZone`. */
function localTimeAt(epochMs: number, timeZone: string): LocalTime {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
  }).formatToParts(new Date(epochMs));
  const part = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((candidate) => candidate.type === type)?.value);
  return {
    year: part("year"),
    month: part("month"),
    day: part("day"),
    hour: part("hour"),
    minute: part("minute"),
  };
}

/** How far `timeZone` is ahead of UTC at `epochMs`, in milliseconds. */
function offsetAt(epochMs: number, timeZone: string): number {
  const local = localTimeAt(epochMs, timeZone);
  const asUtc = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute);
  return asUtc - Math.floor(epochMs / 60_000) * 60_000;
}

/**
 * The moment the wall clock in `timeZone` shows `local`. A time skipped by a daylight-saving change
 * lands just after the change; a time that happens twice is its first occurrence.
 */
function epochOf(local: LocalTime, timeZone: string): number {
  const asUtc = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute);
  const first = asUtc - offsetAt(asUtc, timeZone);
  const second = asUtc - offsetAt(first, timeZone);
  return Math.min(first, second);
}

/** The first due time of `schedule` strictly after `afterMs`, or `undefined` when none is left. */
export function nextDue(
  schedule: TriggerSchedule,
  afterMs: number,
  timeZone: string,
): number | undefined {
  const [hour, minute] = schedule.time.split(":").map(Number) as [number, number];
  const today = localTimeAt(afterMs, timeZone);
  for (let days = 0; days <= 2; days += 1) {
    // Date.UTC rolls the day over months and years.
    const date = new Date(Date.UTC(today.year, today.month - 1, today.day + days));
    const due = epochOf(
      {
        year: date.getUTCFullYear(),
        month: date.getUTCMonth() + 1,
        day: date.getUTCDate(),
        hour,
        minute,
      },
      timeZone,
    );
    if (due > afterMs) return due;
  }
  return undefined;
}

/** The latest due time of `schedule` after `afterMs` and no later than `nowMs`, if any came due. */
export function latestDue(
  schedule: TriggerSchedule,
  afterMs: number,
  nowMs: number,
  timeZone: string,
): number | undefined {
  let latest: number | undefined;
  let next = nextDue(schedule, afterMs, timeZone);
  while (next !== undefined && next <= nowMs) {
    latest = next;
    next = nextDue(schedule, next, timeZone);
  }
  return latest;
}
