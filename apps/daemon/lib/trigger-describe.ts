import type { TriggerEventSource, TriggerSchedule } from "@alfred/protocol";

const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

function list(words: readonly string[]): string {
  if (words.length <= 1) return words.join("");
  return `${words.slice(0, -1).join(", ")} and ${words.at(-1) ?? ""}`;
}

/** A schedule in plain words, such as "Every Monday at 08:00 (host time zone)". */
export function describeSchedule(schedule: TriggerSchedule): string {
  if (schedule.kind === "hourly") {
    return schedule.every === 1 ? "Every hour" : `Every ${String(schedule.every)} hours`;
  }
  const at = `${schedule.time} (host time zone)`;
  switch (schedule.kind) {
    case "daily":
      return `Every day at ${at}`;
    case "weekdays":
      return `Every ${list(
        [...schedule.days].sort((a, b) => a - b).map((day) => WEEKDAYS[day - 1] ?? String(day)),
      )} at ${at}`;
    case "monthly":
      return `On ${schedule.day === "last" ? "the last day" : `day ${String(schedule.day)}`} of ${list(
        [...schedule.months]
          .sort((a, b) => a - b)
          .map((month) => MONTHS[month - 1] ?? String(month)),
      )} at ${at}`;
    case "yearly":
      return `Every year on ${String(schedule.day)} ${MONTHS[schedule.month - 1] ?? String(schedule.month)} at ${at}`;
    case "once":
      return `Once, on ${schedule.date} at ${at}`;
  }
}

/** A Connector event source in plain words, as far as the request alone says. */
export function describeEventSource(event: TriggerEventSource): string {
  const minutes = event.minutes === undefined ? "" : `, ${String(event.minutes)} minutes`;
  return `Connector event "${event.key}" of ${event.connectorId}${minutes}, checked every ${String(event.intervalMinutes)} minutes`;
}
