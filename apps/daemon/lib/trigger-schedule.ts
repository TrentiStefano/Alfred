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
 * The moment the wall clock in `timeZone` shows `local`. A time that happens twice (the clocks go
 * back) is its first occurrence; a time skipped by the clocks going forward runs an hour later,
 * just after the change.
 */
function epochOf(local: LocalTime, timeZone: string): number {
  const asUtc = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute);
  const day = 24 * 60 * 60 * 1000;
  const candidates = [
    ...new Set([offsetAt(asUtc - day, timeZone), offsetAt(asUtc + day, timeZone)]),
  ]
    .map((offset) => asUtc - offset)
    .sort((a, b) => a - b);
  const valid = candidates.filter((candidate) => {
    const shown = localTimeAt(candidate, timeZone);
    return (
      shown.year === local.year &&
      shown.month === local.month &&
      shown.day === local.day &&
      shown.hour === local.hour &&
      shown.minute === local.minute
    );
  });
  return valid[0] ?? (candidates.at(-1) as number);
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** Whether `schedule` runs on the calendar day `year`-`month`-`day`; a "once" is handled apart. */
function runsOn(schedule: TriggerSchedule, year: number, month: number, day: number): boolean {
  switch (schedule.kind) {
    case "daily":
      return true;
    case "weekdays": {
      const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay() || 7;
      return schedule.days.includes(weekday);
    }
    case "monthly": {
      if (!schedule.months.includes(month)) return false;
      const last = daysInMonth(year, month);
      return day === (schedule.day === "last" ? last : Math.min(schedule.day, last));
    }
    case "yearly":
      return month === schedule.month && day === Math.min(schedule.day, daysInMonth(year, month));
    case "once":
    case "hourly":
      return false;
  }
}

/** The first top of the local hour after `afterMs` whose hour of the day `every` divides. */
function nextHourly(every: number, afterMs: number, timeZone: string): number | undefined {
  const quarter = 15 * 60_000;
  // Quarter-hour steps find the hour even in zones offset by 30 or 45 minutes.
  let candidate = (Math.floor(afterMs / quarter) + 1) * quarter;
  for (let step = 0; step < 4 * 48; step += 1, candidate += quarter) {
    const shown = localTimeAt(candidate, timeZone);
    if (shown.minute === 0 && shown.hour % every === 0) return candidate;
  }
  return undefined;
}

/** The first due time of `schedule` strictly after `afterMs`, or `undefined` when none is left. */
export function nextDue(
  schedule: TriggerSchedule,
  afterMs: number,
  timeZone: string,
): number | undefined {
  if (schedule.kind === "hourly") return nextHourly(schedule.every, afterMs, timeZone);
  const [hour, minute] = schedule.time.split(":").map(Number) as [number, number];
  if (schedule.kind === "once") {
    const [year, month, day] = schedule.date.split("-").map(Number) as [number, number, number];
    const due = epochOf({ year, month, day, hour, minute }, timeZone);
    return due > afterMs ? due : undefined;
  }
  const today = localTimeAt(afterMs, timeZone);
  // Every kind comes round within a year; the extra days cover a leap year.
  for (let days = 0; days <= 367; days += 1) {
    // Date.UTC rolls the day over months and years.
    const date = new Date(Date.UTC(today.year, today.month - 1, today.day + days));
    const year = date.getUTCFullYear();
    const month = date.getUTCMonth() + 1;
    const day = date.getUTCDate();
    if (!runsOn(schedule, year, month, day)) continue;
    const due = epochOf({ year, month, day, hour, minute }, timeZone);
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
