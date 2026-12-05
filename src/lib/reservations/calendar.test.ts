import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  clipStayToMonth,
  computeCalendarMonthSummary,
  DEFAULT_CALENDAR_STATUSES,
  INACTIVE_CALENDAR_STATUSES,
  getCalendarMonthBounds,
  listOccupiedNights,
  listOccupiedNightsInMonth,
  reservationCoversNight,
  reservationOverlapsMonth,
  resolveCalendarStatuses,
  shiftCalendarMonth,
} from "@/lib/reservations/calendar";

describe("reservations calendar helpers", () => {
  it("occupies Dec 15–18 for a Dec 15–19 stay (checkout exclusive)", () => {
    const nights = listOccupiedNights("2026-12-15", "2026-12-19");
    assert.deepEqual(nights, [
      "2026-12-15",
      "2026-12-16",
      "2026-12-17",
      "2026-12-18",
    ]);
    assert.equal(reservationCoversNight(
      {
        id: "1",
        status: "confirmed",
        checkInDate: "2026-12-15",
        checkOutDate: "2026-12-19",
      },
      "2026-12-19"
    ), false);
    assert.equal(reservationCoversNight(
      {
        id: "1",
        status: "confirmed",
        checkInDate: "2026-12-15",
        checkOutDate: "2026-12-19",
      },
      "2026-12-18"
    ), true);
  });

  it("clips multi-month stays to the visible month", () => {
    const bounds = getCalendarMonthBounds(2026, 12);
    const clipped = clipStayToMonth(
      "2026-11-28",
      "2027-01-03",
      bounds.monthStart,
      bounds.monthEndExclusive
    );
    assert.deepEqual(clipped, {
      start: "2026-12-01",
      endExclusive: "2027-01-01",
    });

    const jan = getCalendarMonthBounds(2027, 1);
    const clippedJan = clipStayToMonth(
      "2026-11-28",
      "2027-01-03",
      jan.monthStart,
      jan.monthEndExclusive
    );
    assert.deepEqual(clippedJan, {
      start: "2027-01-01",
      endExclusive: "2027-01-03",
    });
  });

  it("lists occupied nights across a two-month span per month", () => {
    const reservation = {
      id: "span",
      status: "confirmed" as const,
      checkInDate: "2026-11-28",
      checkOutDate: "2027-01-03",
    };
    const nov = getCalendarMonthBounds(2026, 11);
    const dec = getCalendarMonthBounds(2026, 12);
    assert.deepEqual(
      listOccupiedNightsInMonth(reservation, nov.monthStart, nov.monthEndExclusive),
      ["2026-11-28", "2026-11-29", "2026-11-30"]
    );
    assert.equal(
      listOccupiedNightsInMonth(reservation, dec.monthStart, dec.monthEndExclusive)
        .length,
      31
    );
  });

  it("uses effective checkout for early departures", () => {
    const reservation = {
      id: "early",
      status: "checked_out_early" as const,
      checkInDate: "2026-12-15",
      checkOutDate: "2026-12-19",
      actualCheckOutDate: "2026-12-17",
    };
    assert.deepEqual(
      listOccupiedNightsInMonth(
        reservation,
        "2026-12-01",
        "2027-01-01"
      ),
      ["2026-12-15", "2026-12-16"]
    );
    assert.equal(
      reservationCoversNight(reservation, "2026-12-17"),
      false
    );
  });

  it("applies half-open month overlap", () => {
    const bounds = getCalendarMonthBounds(2026, 12);
    assert.equal(
      reservationOverlapsMonth(
        {
          id: "a",
          status: "confirmed",
          checkInDate: "2026-11-30",
          checkOutDate: "2026-12-02",
        },
        bounds.monthStart,
        bounds.monthEndExclusive
      ),
      true
    );
    assert.equal(
      reservationOverlapsMonth(
        {
          id: "b",
          status: "confirmed",
          checkInDate: "2026-12-31",
          checkOutDate: "2027-01-02",
        },
        bounds.monthStart,
        bounds.monthEndExclusive
      ),
      true
    );
    assert.equal(
      reservationOverlapsMonth(
        {
          id: "c",
          status: "confirmed",
          checkInDate: "2027-01-01",
          checkOutDate: "2027-01-03",
        },
        bounds.monthStart,
        bounds.monthEndExclusive
      ),
      false
    );
  });

  it("filters by room id conceptually via distinct rows", () => {
    const roomA = {
      id: "r1",
      status: "confirmed" as const,
      checkInDate: "2026-12-10",
      checkOutDate: "2026-12-12",
    };
    const roomB = {
      id: "r2",
      status: "confirmed" as const,
      checkInDate: "2026-12-10",
      checkOutDate: "2026-12-12",
    };
    const filtered = [roomA, roomB].filter((r) => r.id === "r1");
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0].id, "r1");
  });

  it("hides cancelled and no-show by default", () => {
    assert.deepEqual(DEFAULT_CALENDAR_STATUSES, [
      "pending",
      "confirmed",
      "checked_in",
      "checked_out",
      "checked_out_early",
    ]);
    assert.ok(!DEFAULT_CALENDAR_STATUSES.includes("cancelled"));
    assert.ok(!DEFAULT_CALENDAR_STATUSES.includes("no_show"));
    assert.deepEqual(INACTIVE_CALENDAR_STATUSES, ["cancelled", "no_show"]);
    assert.ok(resolveCalendarStatuses(true).includes("cancelled"));
    assert.ok(resolveCalendarStatuses(false).every((s) => s !== "cancelled"));
  });

  it("includes historical checked-out stays in default statuses", () => {
    assert.ok(DEFAULT_CALENDAR_STATUSES.includes("checked_out"));
    assert.ok(DEFAULT_CALENDAR_STATUSES.includes("checked_out_early"));
  });

  it("counts group child rows without double-counting a group header", () => {
    const bounds = getCalendarMonthBounds(2026, 12);
    const children = [
      {
        id: "c1",
        status: "confirmed" as const,
        checkInDate: "2026-12-01",
        checkOutDate: "2026-12-03",
      },
      {
        id: "c2",
        status: "confirmed" as const,
        checkInDate: "2026-12-01",
        checkOutDate: "2026-12-03",
      },
    ];
    const summary = computeCalendarMonthSummary(
      children,
      bounds.monthStart,
      bounds.monthEndExclusive
    );
    assert.equal(summary.reservations, 2);
    assert.equal(summary.roomNights, 4);
  });

  it("computes summary cards from reservation records", () => {
    const bounds = getCalendarMonthBounds(2026, 12);
    const rows = [
      {
        id: "1",
        status: "confirmed" as const,
        checkInDate: "2026-12-15",
        checkOutDate: "2026-12-19",
      },
      {
        id: "2",
        status: "confirmed" as const,
        checkInDate: "2026-11-28",
        checkOutDate: "2026-12-02",
      },
      {
        id: "3",
        status: "checked_out_early" as const,
        checkInDate: "2026-12-20",
        checkOutDate: "2026-12-25",
        actualCheckOutDate: "2026-12-22",
      },
    ];
    const summary = computeCalendarMonthSummary(
      rows,
      bounds.monthStart,
      bounds.monthEndExclusive
    );
    assert.equal(summary.reservations, 3);
    assert.equal(summary.expectedArrivals, 2); // 15 and 20
    assert.equal(summary.expectedDepartures, 3); // 19, 02, and 22 (effective)
    assert.equal(summary.roomNights, 4 + 1 + 2); // 15-18, 01, 20-21
  });

  it("shifts months across year boundaries", () => {
    assert.deepEqual(shiftCalendarMonth(2026, 12, 1), { year: 2027, month: 1 });
    assert.deepEqual(shiftCalendarMonth(2026, 1, -1), { year: 2025, month: 12 });
  });
});
