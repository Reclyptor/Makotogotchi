// The calendar of dated holidays (SPEC §22.11). Like venues, a holiday is
// presentation: it is read off the pet's calendar day, which every client and
// the server already hold, and nothing about it enters `PetState` or the
// event log.

import { civilFromDays, type PetClock } from "./clock";

export type HolidayId = "halloween" | "thanksgiving" | "christmas" | "newYear" | "valentines";

/**
 * The same date every year, lasting `days` days from it (one if unset). A span
 * may cross the year end: New Year's starts on Dec 31 and runs into Jan 1.
 */
type FixedDate = { month: number; day: number; days?: number };
/** The nth weekday of a month: `weekday` 0 is Sunday, so the 4th Thursday of November is 11, 4, 4. */
type NthWeekday = { month: number; weekday: number; nth: number };

type Holiday = { id: HolidayId; rule: FixedDate | NthWeekday };

const DAYS_PER_WEEK = 7;
/** The Unix epoch, 1970-01-01, was a Thursday. */
const EPOCH_WEEKDAY = 4;

export const HOLIDAYS: readonly Holiday[] = [
  { id: "valentines", rule: { month: 2, day: 14 } },
  { id: "halloween", rule: { month: 10, day: 31 } },
  { id: "thanksgiving", rule: { month: 11, weekday: 4, nth: 4 } },
  { id: "christmas", rule: { month: 12, day: 24, days: 2 } },
  { id: "newYear", rule: { month: 12, day: 31, days: 2 } },
];

export const isHolidayId = (value: unknown): value is HolidayId =>
  HOLIDAYS.some((holiday) => holiday.id === value);

const startsOn = (rule: FixedDate, dayIndex: number): boolean => {
  const { month, day } = civilFromDays(dayIndex);
  return rule.month === month && rule.day === day;
};

const matches = (rule: Holiday["rule"], dayIndex: number): boolean => {
  // A fixed date matches if it started on this day or within the days before
  // it that the holiday still covers, so a span over the year end is no
  // special case.
  if ("day" in rule) {
    const days = rule.days ?? 1;
    return Array.from({ length: days }, (_, back) => dayIndex - back).some((start) => startsOn(rule, start));
  }
  const { month, day } = civilFromDays(dayIndex);
  if (rule.month !== month) return false;
  const weekday = (((dayIndex + EPOCH_WEEKDAY) % DAYS_PER_WEEK) + DAYS_PER_WEEK) % DAYS_PER_WEEK;
  return rule.weekday === weekday && Math.ceil(day / DAYS_PER_WEEK) === rule.nth;
};

/** Every holiday whose rule covers a pet-day. The calendar keeps this to one at most. */
export const holidaysOn = (dayIndex: number): HolidayId[] =>
  HOLIDAYS.filter((holiday) => matches(holiday.rule, dayIndex)).map((holiday) => holiday.id);

/**
 * The holiday on a pet-day, or null. `dayIndex` is `petClock`'s — epoch days
 * on the pet's calendar — so a holiday starts and ends at the pet's midnight
 * wherever the player is, and returns every year without a code change.
 */
export const holidayOn = (dayIndex: number): HolidayId | null => holidaysOn(dayIndex)[0] ?? null;

/** The hour New Year's Eve's fireworks begin, and the hour after midnight they end. */
const FIREWORKS_FROM_HOUR = 23;
const FIREWORKS_UNTIL_HOUR = 1;

/**
 * Whether the sky over the window is lit with fireworks: from 23:00 on Dec 31
 * until 01:00 on Jan 1, pet time. A presentation moment inside New Year's,
 * which dresses the room for both days.
 */
export const fireworksAt = (clock: Pick<PetClock, "hour" | "dayIndex">): boolean => {
  const { month, day } = civilFromDays(clock.dayIndex);
  if (month === 12 && day === 31) return clock.hour >= FIREWORKS_FROM_HOUR;
  return month === 1 && day === 1 && clock.hour < FIREWORKS_UNTIL_HOUR;
};
