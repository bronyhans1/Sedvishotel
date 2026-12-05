import { resolveEffectiveCheckOutDate } from "@/lib/reservations/effective-checkout-date";
import { addDaysToDateString, getCalendarDateString } from "@/lib/dates/today";
import { parseDateString } from "@/lib/utils";
import type { ReservationStatus } from "@/types/reservation";

/** Default calendar visibility — active occupancy + historical completed stays. */
export const DEFAULT_CALENDAR_STATUSES: ReservationStatus[] = [
  "pending",
  "confirmed",
  "checked_in",
  "checked_out",
  "checked_out_early",
];

/** Hidden by default so cancelled / no-show are not mistaken for occupied rooms. */
export const INACTIVE_CALENDAR_STATUSES: ReservationStatus[] = [
  "cancelled",
  "no_show",
];

export type CalendarReservationInput = {
  id: string;
  status: ReservationStatus;
  checkInDate: string;
  checkOutDate: string;
  actualCheckOutDate?: string | null;
};

export type CalendarMonthBounds = {
  year: number;
  /** 1–12 */
  month: number;
  monthStart: string;
  monthEndExclusive: string;
  label: string;
};

export type CalendarMonthSummary = {
  reservations: number;
  expectedArrivals: number;
  expectedDepartures: number;
  roomNights: number;
};

export function resolveCalendarStatuses(includeInactive: boolean): ReservationStatus[] {
  if (!includeInactive) return [...DEFAULT_CALENDAR_STATUSES];
  return [...DEFAULT_CALENDAR_STATUSES, ...INACTIVE_CALENDAR_STATUSES];
}

/** Month bounds from calendar year + 1-based month. */
export function getCalendarMonthBounds(
  year: number,
  month: number
): CalendarMonthBounds {
  const safeMonth = Math.min(12, Math.max(1, Math.floor(month)));
  const safeYear = Math.floor(year);
  const monthStart = `${safeYear}-${String(safeMonth).padStart(2, "0")}-01`;
  const nextYear = safeMonth === 12 ? safeYear + 1 : safeYear;
  const nextMonth = safeMonth === 12 ? 1 : safeMonth + 1;
  const monthEndExclusive = `${nextYear}-${String(nextMonth).padStart(2, "0")}-01`;
  const labelDate = parseDateString(monthStart);
  const label = new Intl.DateTimeFormat(undefined, {
    month: "long",
    year: "numeric",
  }).format(labelDate);

  return {
    year: safeYear,
    month: safeMonth,
    monthStart,
    monthEndExclusive,
    label,
  };
}

export function shiftCalendarMonth(
  year: number,
  month: number,
  deltaMonths: number
): { year: number; month: number } {
  const idx = year * 12 + (month - 1) + deltaMonths;
  const nextYear = Math.floor(idx / 12);
  const nextMonth = (idx % 12) + 1;
  return { year: nextYear, month: nextMonth };
}

export function getCurrentCalendarMonthBounds(
  today: Date = new Date()
): CalendarMonthBounds {
  const iso = getCalendarDateString(today);
  const [y, m] = iso.split("-").map(Number);
  return getCalendarMonthBounds(y, m);
}

/** Half-open occupied nights: [checkIn, effectiveCheckOut). */
export function listOccupiedNights(
  checkInDate: string,
  effectiveCheckOutDate: string
): string[] {
  if (!checkInDate || !effectiveCheckOutDate) return [];
  if (effectiveCheckOutDate <= checkInDate) return [];

  const nights: string[] = [];
  let cursor = checkInDate.slice(0, 10);
  const end = effectiveCheckOutDate.slice(0, 10);
  // Guard against pathological loops
  for (let i = 0; i < 370 && cursor < end; i += 1) {
    nights.push(cursor);
    cursor = addDaysToDateString(cursor, 1);
  }
  return nights;
}

export function effectiveCheckOutForCalendar(
  reservation: CalendarReservationInput
): string {
  return resolveEffectiveCheckOutDate({
    status: reservation.status,
    checkOutDate: reservation.checkOutDate,
    actualCheckOutDate: reservation.actualCheckOutDate ?? null,
  });
}

/** Nights intersecting [monthStart, monthEndExclusive). */
export function listOccupiedNightsInMonth(
  reservation: CalendarReservationInput,
  monthStart: string,
  monthEndExclusive: string
): string[] {
  const effectiveOut = effectiveCheckOutForCalendar(reservation);
  return listOccupiedNights(reservation.checkInDate, effectiveOut).filter(
    (night) => night >= monthStart && night < monthEndExclusive
  );
}

export function reservationOverlapsMonth(
  reservation: CalendarReservationInput,
  monthStart: string,
  monthEndExclusive: string
): boolean {
  const effectiveOut = effectiveCheckOutForCalendar(reservation);
  return (
    reservation.checkInDate < monthEndExclusive && effectiveOut > monthStart
  );
}

export function reservationCoversNight(
  reservation: CalendarReservationInput,
  night: string
): boolean {
  const effectiveOut = effectiveCheckOutForCalendar(reservation);
  return reservation.checkInDate <= night && night < effectiveOut;
}

/**
 * Clip a half-open stay to the visible month for bar rendering.
 * Returns null when the stay does not intersect the month.
 */
export function clipStayToMonth(
  checkInDate: string,
  effectiveCheckOutDate: string,
  monthStart: string,
  monthEndExclusive: string
): { start: string; endExclusive: string } | null {
  if (checkInDate >= monthEndExclusive || effectiveCheckOutDate <= monthStart) {
    return null;
  }
  const start = checkInDate > monthStart ? checkInDate : monthStart;
  const endExclusive =
    effectiveCheckOutDate < monthEndExclusive
      ? effectiveCheckOutDate
      : monthEndExclusive;
  if (start >= endExclusive) return null;
  return { start, endExclusive };
}

export function computeCalendarMonthSummary(
  reservations: CalendarReservationInput[],
  monthStart: string,
  monthEndExclusive: string
): CalendarMonthSummary {
  let expectedArrivals = 0;
  let expectedDepartures = 0;
  let roomNights = 0;

  for (const reservation of reservations) {
    if (!reservationOverlapsMonth(reservation, monthStart, monthEndExclusive)) {
      continue;
    }
    if (
      reservation.checkInDate >= monthStart &&
      reservation.checkInDate < monthEndExclusive
    ) {
      expectedArrivals += 1;
    }
    const effectiveOut = effectiveCheckOutForCalendar(reservation);
    if (effectiveOut >= monthStart && effectiveOut < monthEndExclusive) {
      expectedDepartures += 1;
    }
    roomNights += listOccupiedNightsInMonth(
      reservation,
      monthStart,
      monthEndExclusive
    ).length;
  }

  return {
    reservations: reservations.filter((r) =>
      reservationOverlapsMonth(r, monthStart, monthEndExclusive)
    ).length,
    expectedArrivals,
    expectedDepartures,
    roomNights,
  };
}

/** Build the Sunday-start month grid cells (null = padding outside month). */
export function buildMonthGridDays(
  monthStart: string,
  monthEndExclusive: string
): (string | null)[] {
  const start = parseDateString(monthStart);
  const startWeekday = start.getDay(); // 0 = Sunday
  const days: (string | null)[] = [];
  for (let i = 0; i < startWeekday; i += 1) days.push(null);

  let cursor = monthStart;
  while (cursor < monthEndExclusive) {
    days.push(cursor);
    cursor = addDaysToDateString(cursor, 1);
  }
  while (days.length % 7 !== 0) days.push(null);
  return days;
}
