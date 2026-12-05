import { redirect } from "next/navigation";

import { ACCESS_DENIED_PATH } from "@/lib/auth/route-guard";
import { getGroupReservationAccess } from "@/lib/auth/group-reservation-access";
import { getReservationAccess } from "@/lib/auth/reservation-access";
import { getServiceContextForPage } from "@/lib/auth/service-context";
import { getCalendarDateString } from "@/lib/dates/today";
import {
  getCalendarMonthBounds,
  getCurrentCalendarMonthBounds,
  resolveCalendarStatuses,
  computeCalendarMonthSummary,
} from "@/lib/reservations/calendar";
import { getReservationService } from "@/lib/reservations/get-reservation-service";
import { getRoomService } from "@/lib/rooms/get-room-service";
import { isSupabaseConfigured } from "@/lib/supabase/config";
import type { CalendarReservationRow } from "@/repositories/reservation.repository";

export type CalendarRoomOption = {
  id: string;
  roomNumber: string;
  label: string;
};

function firstParam(
  value: string | string[] | undefined
): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

export async function loadReservationsCalendarPageData(
  params: Record<string, string | string[] | undefined> = {}
) {
  if (!isSupabaseConfigured()) {
    redirect("/login");
  }

  const { session, ctx } = await getServiceContextForPage();
  const access = getReservationAccess(session);
  if (!access.canView) {
    redirect(ACCESS_DENIED_PATH);
  }

  const groupAccess = getGroupReservationAccess(session);
  const current = getCurrentCalendarMonthBounds();

  const yearParam = Number(firstParam(params.year));
  const monthParam = Number(firstParam(params.month));
  const year =
    Number.isFinite(yearParam) && yearParam >= 2000 && yearParam <= 2100
      ? yearParam
      : current.year;
  const month =
    Number.isFinite(monthParam) && monthParam >= 1 && monthParam <= 12
      ? monthParam
      : current.month;

  const bounds = getCalendarMonthBounds(year, month);
  const roomId = firstParam(params.roomId)?.trim() || null;
  const includeInactive = firstParam(params.includeInactive) === "1";
  const statuses = resolveCalendarStatuses(includeInactive);

  const reservationService = await getReservationService();

  let rooms: CalendarRoomOption[] = [];
  try {
    const roomService = await getRoomService();
    const listed = await roomService.list(ctx, session);
    rooms = listed
      .map((room) => ({
        id: room.id,
        roomNumber: room.roomNumber,
        label: `${room.roomNumber}${room.roomType ? ` · ${room.roomType}` : ""}`,
      }))
      .sort((a, b) =>
        a.roomNumber.localeCompare(b.roomNumber, undefined, { numeric: true })
      );
  } catch {
    rooms = [];
  }

  let reservations: CalendarReservationRow[] = [];
  let loadError: string | null = null;
  try {
    reservations = await reservationService.listReservationsForCalendar(
      ctx,
      session,
      {
        monthStart: bounds.monthStart,
        monthEndExclusive: bounds.monthEndExclusive,
        roomId,
        statuses,
      }
    );
  } catch (err) {
    loadError =
      err instanceof Error ? err.message : "Failed to load calendar reservations.";
    reservations = [];
  }

  if (rooms.length === 0 && reservations.length > 0) {
    const byId = new Map<string, CalendarRoomOption>();
    for (const row of reservations) {
      if (!byId.has(row.roomId)) {
        byId.set(row.roomId, {
          id: row.roomId,
          roomNumber: row.roomNumber,
          label: row.roomNumber,
        });
      }
    }
    rooms = [...byId.values()].sort((a, b) =>
      a.roomNumber.localeCompare(b.roomNumber, undefined, { numeric: true })
    );
  }

  const summary = computeCalendarMonthSummary(
    reservations,
    bounds.monthStart,
    bounds.monthEndExclusive
  );

  return {
    bounds,
    reservations,
    rooms,
    summary,
    selectedRoomId: roomId,
    includeInactive,
    canViewGroups: groupAccess.canView,
    loadError,
    todayDate: getCalendarDateString(),
  };
}

export type ReservationsCalendarPageData = Awaited<
  ReturnType<typeof loadReservationsCalendarPageData>
>;
