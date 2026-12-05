"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useState, useTransition } from "react";
import {
  BedDouble,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  LogIn,
  LogOut,
  Users,
} from "lucide-react";

import { ReservationStatusBadge } from "@/components/reservations/ReservationStatusBadge";
import { PageContainer } from "@/components/shared/PageContainer";
import { StatCard } from "@/components/shared/StatCard";
import { Button } from "@/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import {
  buildMonthGridDays,
  clipStayToMonth,
  effectiveCheckOutForCalendar,
  reservationCoversNight,
  shiftCalendarMonth,
} from "@/lib/reservations/calendar";
import { cn } from "@/lib/utils";
import type { CalendarReservationRow } from "@/repositories/reservation.repository";
import type { ReservationStatus } from "@/types/reservation";
import type { ReservationsCalendarPageData } from "@/features/reservations/load-reservations-calendar-page";

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

const barTone: Record<ReservationStatus, string> = {
  pending:
    "bg-amber-500/15 text-amber-900 ring-amber-600/30 dark:text-amber-100",
  confirmed:
    "bg-blue-500/15 text-blue-900 ring-blue-600/30 dark:text-blue-100",
  checked_in:
    "bg-emerald-500/15 text-emerald-900 ring-emerald-600/30 dark:text-emerald-100",
  checked_out:
    "bg-slate-500/15 text-slate-800 ring-slate-500/30 dark:text-slate-100",
  checked_out_early:
    "bg-orange-500/15 text-orange-900 ring-orange-600/30 dark:text-orange-100",
  cancelled: "bg-red-500/15 text-red-900 ring-red-600/30 dark:text-red-100",
  no_show: "bg-rose-500/15 text-rose-900 ring-rose-600/30 dark:text-rose-100",
};

function formatShortDate(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  return new Intl.DateTimeFormat(undefined, {
    day: "numeric",
    month: "short",
    year: "numeric",
  }).format(new Date(y, m - 1, d));
}

function guestShortName(name: string): string {
  const parts = name.trim().split(/\s+/);
  if (parts.length === 0) return "Guest";
  if (parts.length === 1) return parts[0];
  return `${parts[0]} ${parts[parts.length - 1].charAt(0)}.`;
}

function buildCalendarHref(input: {
  year: number;
  month: number;
  roomId: string | null;
  includeInactive: boolean;
}): string {
  const params = new URLSearchParams();
  params.set("year", String(input.year));
  params.set("month", String(input.month));
  if (input.roomId) params.set("roomId", input.roomId);
  if (input.includeInactive) params.set("includeInactive", "1");
  const qs = params.toString();
  return qs
    ? `/dashboard/reservations/calendar?${qs}`
    : "/dashboard/reservations/calendar";
}

export function ReservationsCalendarContent({
  bounds,
  reservations,
  rooms,
  summary,
  selectedRoomId,
  includeInactive,
  canViewGroups,
  loadError,
  todayDate,
}: ReservationsCalendarPageData) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [selectedDate, setSelectedDate] = useState<string | null>(null);

  const gridDays = useMemo(
    () => buildMonthGridDays(bounds.monthStart, bounds.monthEndExclusive),
    [bounds.monthStart, bounds.monthEndExclusive]
  );

  const byNight = useMemo(() => {
    const map = new Map<string, CalendarReservationRow[]>();
    for (const reservation of reservations) {
      for (const day of gridDays) {
        if (!day) continue;
        if (!reservationCoversNight(reservation, day)) continue;
        const list = map.get(day) ?? [];
        list.push(reservation);
        map.set(day, list);
      }
    }
    for (const list of map.values()) {
      list.sort((a, b) =>
        a.roomNumber.localeCompare(b.roomNumber, undefined, { numeric: true })
      );
    }
    return map;
  }, [reservations, gridDays]);

  const dayReservations = selectedDate
    ? (byNight.get(selectedDate) ?? []).slice().sort((a, b) =>
        a.roomNumber.localeCompare(b.roomNumber, undefined, { numeric: true })
      )
    : [];

  function navigateTo(next: {
    year: number;
    month: number;
    roomId?: string | null;
    includeInactive?: boolean;
  }) {
    const href = buildCalendarHref({
      year: next.year,
      month: next.month,
      roomId: next.roomId === undefined ? selectedRoomId : next.roomId,
      includeInactive:
        next.includeInactive === undefined
          ? includeInactive
          : next.includeInactive,
    });
    startTransition(() => {
      router.push(href);
    });
  }

  const prev = shiftCalendarMonth(bounds.year, bounds.month, -1);
  const next = shiftCalendarMonth(bounds.year, bounds.month, 1);
  const todayBoundsYear = Number(todayDate.slice(0, 4));
  const todayBoundsMonth = Number(todayDate.slice(5, 7));

  return (
    <PageContainer
      title="Reservations Calendar"
      description="Monthly view of room reservations by occupied nights. Checkout dates are exclusive."
      actions={
        <Button variant="outline" size="sm" asChild>
          <Link href="/dashboard/reservations">Individual Reservations</Link>
        </Button>
      }
    >
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <StatCard
          title="Reservations"
          value={summary.reservations}
          description="Room reservations overlapping this month"
          icon={CalendarDays}
        />
        <StatCard
          title="Expected Arrivals"
          value={summary.expectedArrivals}
          description="Check-in date falls in this month"
          icon={LogIn}
          iconClassName="bg-blue-500/10 text-blue-600 dark:text-blue-400"
        />
        <StatCard
          title="Expected Departures"
          value={summary.expectedDepartures}
          description="Effective checkout falls in this month"
          icon={LogOut}
          iconClassName="bg-slate-500/10 text-slate-600 dark:text-slate-400"
        />
        <StatCard
          title="Room-Nights"
          value={summary.roomNights}
          description="Occupied nights intersecting this month"
          icon={BedDouble}
          iconClassName="bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
        />
      </div>

      <div className="flex flex-col gap-3 rounded-xl border bg-card p-4 shadow-sm lg:flex-row lg:flex-wrap lg:items-center lg:justify-between">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="icon"
            aria-label="Previous month"
            disabled={isPending}
            onClick={() => navigateTo(prev)}
          >
            <ChevronLeft className="h-4 w-4" />
          </Button>
          <h2 className="min-w-[12rem] text-center font-serif text-xl font-semibold tracking-tight sm:text-2xl">
            {bounds.label}
          </h2>
          <Button
            type="button"
            variant="outline"
            size="icon"
            aria-label="Next month"
            disabled={isPending}
            onClick={() => navigateTo(next)}
          >
            <ChevronRight className="h-4 w-4" />
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={isPending}
            onClick={() =>
              navigateTo({ year: todayBoundsYear, month: todayBoundsMonth })
            }
          >
            Today
          </Button>
        </div>

        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <label className="flex items-center gap-2 text-sm">
            <span className="text-muted-foreground">Room</span>
            <select
              className="h-9 min-w-[10rem] rounded-md border border-input bg-background px-3 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              value={selectedRoomId ?? "all"}
              disabled={isPending}
              aria-label="Filter by room"
              onChange={(e) => {
                const value = e.target.value;
                navigateTo({
                  year: bounds.year,
                  month: bounds.month,
                  roomId: value === "all" ? null : value,
                });
              }}
            >
              <option value="all">All Rooms</option>
              {rooms.map((room) => (
                <option key={room.id} value={room.id}>
                  {room.label}
                </option>
              ))}
            </select>
          </label>

          <label className="flex cursor-pointer items-center gap-2 rounded-md border px-3 py-2 text-sm">
            <input
              type="checkbox"
              className="h-4 w-4 accent-primary"
              checked={includeInactive}
              disabled={isPending}
              onChange={(e) =>
                navigateTo({
                  year: bounds.year,
                  month: bounds.month,
                  includeInactive: e.target.checked,
                })
              }
            />
            <span>Show cancelled &amp; no-show</span>
          </label>
        </div>
      </div>

      {loadError ? (
        <div
          className="rounded-xl border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm text-destructive"
          role="alert"
        >
          {loadError}
        </div>
      ) : null}

      <div
        className={cn(
          "overflow-hidden rounded-xl border bg-card shadow-sm",
          isPending && "opacity-70"
        )}
        aria-busy={isPending}
      >
        <div className="grid grid-cols-7 border-b bg-muted/40 text-center text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          {WEEKDAYS.map((day) => (
            <div key={day} className="px-1 py-2 sm:px-2">
              {day}
            </div>
          ))}
        </div>

        <div className="grid grid-cols-7 auto-rows-fr">
          {gridDays.map((day, index) => {
            if (!day) {
              return (
                <div
                  key={`pad-${index}`}
                  className="min-h-[7rem] border-b border-r bg-muted/20 p-1 sm:min-h-[8.5rem]"
                />
              );
            }

            const items = byNight.get(day) ?? [];
            const isToday = day === todayDate;
            const dayNumber = Number(day.slice(8, 10));

            return (
              <button
                key={day}
                type="button"
                onClick={() => setSelectedDate(day)}
                className={cn(
                  "flex min-h-[7rem] flex-col gap-1 border-b border-r p-1 text-left transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:min-h-[8.5rem] sm:p-1.5",
                  isToday && "bg-brand-gold/5"
                )}
              >
                <span
                  className={cn(
                    "inline-flex h-6 w-6 items-center justify-center rounded-full text-xs font-semibold",
                    isToday
                      ? "bg-brand-navy text-white"
                      : "text-muted-foreground"
                  )}
                >
                  {dayNumber}
                </span>
                <div className="flex flex-1 flex-col gap-0.5 overflow-hidden">
                  {items.slice(0, 3).map((reservation) => {
                    const clipped = clipStayToMonth(
                      reservation.checkInDate,
                      effectiveCheckOutForCalendar(reservation),
                      bounds.monthStart,
                      bounds.monthEndExclusive
                    );
                    const isStart = clipped?.start === day;
                    return (
                      <span
                        key={`${reservation.id}-${day}`}
                        title={`${reservation.guestName} · Room ${reservation.roomNumber}`}
                        className={cn(
                          "block truncate rounded px-1 py-0.5 text-[10px] font-medium ring-1 sm:text-[11px]",
                          barTone[reservation.status],
                          isStart ? "rounded-l-md" : "rounded-none opacity-95"
                        )}
                      >
                        {reservation.roomNumber} ·{" "}
                        {guestShortName(reservation.guestName)}
                        {reservation.groupReservationId ? " · G" : ""}
                      </span>
                    );
                  })}
                  {items.length > 3 ? (
                    <span className="px-1 text-[10px] text-muted-foreground">
                      +{items.length - 3} more
                    </span>
                  ) : null}
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {!loadError && reservations.length === 0 ? (
        <p className="rounded-xl border border-dashed px-4 py-8 text-center text-sm text-muted-foreground">
          No reservations match this month for the selected filters.
        </p>
      ) : null}

      <Sheet
        open={selectedDate != null}
        onOpenChange={(open) => {
          if (!open) setSelectedDate(null);
        }}
      >
        <SheetContent side="right" className="w-full overflow-y-auto sm:max-w-md">
          <SheetHeader>
            <SheetTitle>
              {selectedDate ? formatShortDate(selectedDate) : "Day details"}
            </SheetTitle>
          </SheetHeader>
          <div className="mt-6 space-y-3">
            {dayReservations.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                No reservations occupy this night.
              </p>
            ) : (
              dayReservations.map((reservation) => {
                const effectiveOut = effectiveCheckOutForCalendar(reservation);
                return (
                  <div
                    key={reservation.id}
                    className="rounded-xl border bg-card p-4 shadow-sm"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div>
                        <p className="font-semibold">{reservation.guestName}</p>
                        <p className="mt-0.5 font-mono text-xs text-muted-foreground">
                          {reservation.reservationNumber}
                        </p>
                      </div>
                      <ReservationStatusBadge status={reservation.status} />
                    </div>
                    <dl className="mt-3 space-y-1.5 text-sm">
                      <div className="flex justify-between gap-3">
                        <dt className="text-muted-foreground">Room</dt>
                        <dd className="font-medium">{reservation.roomNumber}</dd>
                      </div>
                      <div className="flex justify-between gap-3">
                        <dt className="text-muted-foreground">Check-in</dt>
                        <dd>{formatShortDate(reservation.checkInDate)}</dd>
                      </div>
                      <div className="flex justify-between gap-3">
                        <dt className="text-muted-foreground">Check-out</dt>
                        <dd>{formatShortDate(reservation.checkOutDate)}</dd>
                      </div>
                      {reservation.status === "checked_out_early" &&
                      reservation.actualCheckOutDate ? (
                        <div className="flex justify-between gap-3">
                          <dt className="text-muted-foreground">
                            Effective departure
                          </dt>
                          <dd>{formatShortDate(effectiveOut)}</dd>
                        </div>
                      ) : null}
                    </dl>
                    <div className="mt-4 flex flex-wrap gap-2">
                      <Button size="sm" asChild>
                        <Link href={`/dashboard/reservations/${reservation.id}`}>
                          Open reservation
                        </Link>
                      </Button>
                      {reservation.groupReservationId && canViewGroups ? (
                        <Button size="sm" variant="outline" asChild>
                          <Link
                            href={`/dashboard/group-reservations/${reservation.groupReservationId}`}
                          >
                            <Users className="h-4 w-4" />
                            Group
                          </Link>
                        </Button>
                      ) : reservation.groupReservationId ? (
                        <span className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs text-muted-foreground">
                          <Users className="h-3.5 w-3.5" />
                          Group booking
                        </span>
                      ) : null}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </SheetContent>
      </Sheet>
    </PageContainer>
  );
}
