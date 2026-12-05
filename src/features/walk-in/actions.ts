"use server";

import { revalidatePath } from "next/cache";
import { unstable_rethrow } from "next/navigation";

import { toSafeActionError } from "@/lib/actions/safe-error";
import { revalidateDashboardWidgets } from "@/lib/cache/revalidate-operational-paths";
import { getServiceContext } from "@/lib/auth/service-context";
import { getReservationService } from "@/lib/reservations/get-reservation-service";
import { mapAvailableRoomsToWalkInOptions } from "@/lib/rooms/available-room-options";
import { getWalkInService } from "@/lib/walk-in/get-walk-in-service";
import type { WalkInFormValues, WalkInRoomOption } from "@/types/walk-in";

export type WalkInActionResult =
  | { success: true; guestId: string; reservationId: string; paymentId?: string }
  | { success: false; error: string };

export async function getWalkInAvailableRoomsAction(
  checkIn: string,
  checkOut: string
): Promise<WalkInRoomOption[]> {
  try {
    const { session, ctx } = await getServiceContext();
    const reservationService = await getReservationService();
    const rooms = await reservationService.checkAvailability(ctx, session, {
      checkIn,
      checkOut,
    });
    return mapAvailableRoomsToWalkInOptions(rooms);
  } catch (err) {
    unstable_rethrow(err);
    return [];
  }
}

export async function completeWalkInAction(
  values: WalkInFormValues
): Promise<WalkInActionResult> {
  try {
    const { session, ctx } = await getServiceContext();
    const service = await getWalkInService();
    const result = await service.completeWalkIn(ctx, session, values);
    revalidatePath("/dashboard/walk-in");
    revalidatePath("/dashboard/guests");
    revalidatePath(`/dashboard/guests/${result.guestId}`);
    revalidatePath("/dashboard/reservations");
    revalidatePath("/dashboard/reservations/calendar");
    revalidatePath(`/dashboard/reservations/${result.reservationId}`);
    revalidatePath("/dashboard/payments");
    revalidatePath("/dashboard/rooms");
    revalidatePath("/dashboard/housekeeping");
    revalidatePath("/dashboard/stays");
    revalidatePath("/dashboard/check-in");
    revalidateDashboardWidgets();
    return { success: true, ...result };
  } catch (err) {
    unstable_rethrow(err);
    const message = err instanceof Error ? err.message : "unknown";
    const constraint =
      message.match(/unique constraint "([^"]+)"/i)?.[1] ?? null;
    console.error("[walk-in] completeWalkIn failed", {
      name: err instanceof Error ? err.name : "unknown",
      constraint,
      message,
    });
    return { success: false, error: toSafeActionError(err) };
  }
}
