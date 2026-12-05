"use server";

import { revalidatePath } from "next/cache";
import { unstable_rethrow } from "next/navigation";

import { toSafeActionError } from "@/lib/actions/safe-error";
import { revalidateDashboardWidgets } from "@/lib/cache/revalidate-operational-paths";
import { getServiceContext } from "@/lib/auth/service-context";
import { getPaymentService } from "@/lib/payments/get-payment-service";
import { getReservationService } from "@/lib/reservations/get-reservation-service";
import type { PaymentFormValues } from "@/types/payment";
import { loadCheckoutPolicy } from "@/lib/settings/checkout-policy";
import { getCheckOutAccess } from "@/lib/auth/check-out-access";
import { getCurrentBusinessDate } from "@/lib/dates/business-date";
import { SupabasePaymentRepository } from "@/repositories/supabase/payment.repository";
import { createAdminClient } from "@/lib/supabase/admin";
import { supabaseEnv } from "@/lib/supabase/config";
import { createServerClient } from "@/lib/supabase/server";
import type { EarlyCheckOutInput, EarlyCheckOutPreview } from "@/types/early-checkout";
import type { LateCheckOutInput, LateCheckOutPreview } from "@/types/late-checkout";

export type CheckOutActionResult =
  | { success: true }
  | { success: false; error: string };

export type EarlyCheckOutActionResult =
  | { success: true }
  | { success: false; error: string };

export type LateCheckOutActionResult =
  | { success: true }
  | { success: false; error: string };

function toEarlyCheckoutDevelopmentError(err: unknown): string {
  if (process.env.NODE_ENV === "production") {
    return toSafeActionError(err);
  }

  if (err instanceof Error) {
    return err.stack ?? `${err.name}: ${err.message}`;
  }

  try {
    return JSON.stringify(err, null, 2);
  } catch {
    return String(err);
  }
}

function revalidateCheckoutPaths(reservationId: string) {
  revalidatePath("/dashboard/check-out");
  revalidatePath("/dashboard/stays");
  revalidatePath("/dashboard/check-in");
  revalidatePath("/dashboard/reservations");
  revalidatePath("/dashboard/reservations/calendar");
  revalidatePath(`/dashboard/reservations/${reservationId}`);
  revalidatePath("/dashboard/rooms");
  revalidatePath("/dashboard/guests");
  revalidatePath("/dashboard/housekeeping");
  revalidatePath("/dashboard/payments");
  revalidateDashboardWidgets();
}

export async function completeCheckOutAction(
  reservationId: string,
  payment?: PaymentFormValues
): Promise<CheckOutActionResult> {
  try {
    const { session, ctx } = await getServiceContext();
    const access = getCheckOutAccess(session);
    const businessDate = await getCurrentBusinessDate();
    const { getOverstayCheckoutCoordinator } = await import(
      "@/lib/overstay/get-overstay-checkout-coordinator"
    );
    const coordinator = await getOverstayCheckoutCoordinator();
    const validation = await coordinator.validateForReservation(
      reservationId,
      businessDate,
      access.canManageOverstay
    );
    await coordinator.assertCheckoutAllowed(validation);

    const reservationService = await getReservationService();
    const paymentService = await getPaymentService();

    await reservationService.completeCheckOutWithSettlement(
      ctx,
      session,
      reservationId,
      paymentService,
      payment
    );
    revalidateCheckoutPaths(reservationId);
    return { success: true };
  } catch (err) {
    unstable_rethrow(err);
    return { success: false, error: toSafeActionError(err) };
  }
}

export async function previewEarlyCheckOutAction(
  reservationId: string,
  actualCheckOutDate?: string
): Promise<EarlyCheckOutPreview | null> {
  try {
    const { session, ctx } = await getServiceContext();
    const service = await getReservationService();
    return await service.previewEarlyCheckOut(
      ctx,
      session,
      reservationId,
      actualCheckOutDate
    );
  } catch (err) {
    unstable_rethrow(err);
    return null;
  }
}

export async function completeEarlyCheckOutAction(
  reservationId: string,
  input: EarlyCheckOutInput
): Promise<EarlyCheckOutActionResult> {
  try {
    const { session, ctx } = await getServiceContext();
    const client = supabaseEnv.serviceRoleKey
      ? createAdminClient()
      : await createServerClient();
    const service = await getReservationService();
    const paymentService = await getPaymentService();
    const payments = new SupabasePaymentRepository(client);

    await service.completeEarlyCheckOut(
      ctx,
      session,
      reservationId,
      input,
      paymentService,
      payments
    );
    revalidateCheckoutPaths(reservationId);
    return { success: true };
  } catch (err) {
    unstable_rethrow(err);
    console.error("[early-checkout-runtime]", "completeEarlyCheckOutAction ERROR", {
      reservationId,
      error:
        err instanceof Error
          ? { name: err.name, message: err.message, stack: err.stack, cause: err.cause }
          : { value: err },
    });
    return { success: false, error: toEarlyCheckoutDevelopmentError(err) };
  }
}

export async function previewLateCheckOutAction(
  reservationId: string,
  actualCheckoutTime?: string,
  complimentary?: boolean
): Promise<LateCheckOutPreview | null> {
  try {
    const { session, ctx } = await getServiceContext();
    const service = await getReservationService();
    const policy = await loadCheckoutPolicy();
    return await service.previewLateCheckOut(
      ctx,
      session,
      reservationId,
      policy,
      actualCheckoutTime,
      complimentary
    );
  } catch (err) {
    unstable_rethrow(err);
    return null;
  }
}

export async function completeLateCheckOutAction(
  reservationId: string,
  input: LateCheckOutInput
): Promise<LateCheckOutActionResult> {
  try {
    const { session, ctx } = await getServiceContext();
    const client = supabaseEnv.serviceRoleKey
      ? createAdminClient()
      : await createServerClient();
    const service = await getReservationService();
    const paymentService = await getPaymentService();
    const payments = new SupabasePaymentRepository(client);
    const policy = await loadCheckoutPolicy();

    await service.completeLateCheckOut(
      ctx,
      session,
      reservationId,
      input,
      policy,
      paymentService,
      payments
    );
    revalidateCheckoutPaths(reservationId);
    revalidatePath("/dashboard/invoices");
    return { success: true };
  } catch (err) {
    unstable_rethrow(err);
    return { success: false, error: toSafeActionError(err) };
  }
}

export type OverstayChargeActionResult =
  | { success: true }
  | { success: false; error: string };

export type PrepareOverstayCheckoutResult =
  | {
      success: true;
      validation: import("@/types/overstay-checkout").OverstayCheckoutValidation;
    }
  | { success: false; error: string };

export type RecoverOverstayChargeResult =
  | {
      success: true;
      validation: import("@/types/overstay-checkout").OverstayCheckoutValidation;
      outcome: string;
    }
  | { success: false; error: string };

export async function prepareOverstayCheckoutAction(
  reservationId: string
): Promise<PrepareOverstayCheckoutResult> {
  try {
    const { session, ctx } = await getServiceContext();
    const access = getCheckOutAccess(session);
    if (!access.canProcess) {
      return { success: false, error: "Forbidden: check_out.edit required." };
    }
    const businessDate = await getCurrentBusinessDate();
    const { getOverstayCheckoutCoordinator } = await import(
      "@/lib/overstay/get-overstay-checkout-coordinator"
    );
    const coordinator = await getOverstayCheckoutCoordinator();
    const result = await coordinator.prepareCheckout(
      ctx,
      session,
      reservationId,
      businessDate,
      {
        canManageOverstay: access.canManageOverstay,
        canRecordPayment: true,
      }
    );
    return { success: true, validation: result.validation };
  } catch (err) {
    unstable_rethrow(err);
    return { success: false, error: toSafeActionError(err) };
  }
}

export async function recoverOverstayChargeAction(
  reservationId: string,
  businessDate: string
): Promise<RecoverOverstayChargeResult> {
  try {
    const { session, ctx } = await getServiceContext();
    const access = getCheckOutAccess(session);
    if (!access.canManageOverstay) {
      return {
        success: false,
        error: "Manager permission required (check_out.manage).",
      };
    }
    const { getOverstayCheckoutCoordinator } = await import(
      "@/lib/overstay/get-overstay-checkout-coordinator"
    );
    const coordinator = await getOverstayCheckoutCoordinator();
    const result = await coordinator.recoverMissingCharge(
      ctx,
      session,
      reservationId,
      businessDate,
      access.canManageOverstay
    );
    revalidatePath("/dashboard/check-out");
    revalidatePath("/dashboard/reports");
    revalidateDashboardWidgets();
    return {
      success: true,
      validation: result.validation,
      outcome: result.outcome,
    };
  } catch (err) {
    unstable_rethrow(err);
    return { success: false, error: toSafeActionError(err) };
  }
}

export async function approveOverstayChargeAction(
  chargeId: string,
  notes?: string
): Promise<OverstayChargeActionResult> {
  try {
    const { session, ctx } = await getServiceContext();
    const { getOverstayService } = await import(
      "@/lib/overstay/get-overstay-service"
    );
    const service = await getOverstayService();
    await service.approveCharge(ctx, session, chargeId, notes);
    revalidatePath("/dashboard/check-out");
    revalidatePath("/dashboard/reports");
    revalidateDashboardWidgets();
    return { success: true };
  } catch (err) {
    unstable_rethrow(err);
    return { success: false, error: toSafeActionError(err) };
  }
}

export async function rejectOverstayChargeAction(
  chargeId: string,
  reason: string
): Promise<OverstayChargeActionResult> {
  try {
    const { session, ctx } = await getServiceContext();
    const { getOverstayService } = await import(
      "@/lib/overstay/get-overstay-service"
    );
    const service = await getOverstayService();
    await service.rejectCharge(ctx, session, chargeId, reason);
    revalidatePath("/dashboard/check-out");
    revalidateDashboardWidgets();
    return { success: true };
  } catch (err) {
    unstable_rethrow(err);
    return { success: false, error: toSafeActionError(err) };
  }
}

export async function waiveOverstayChargeAction(
  chargeId: string,
  reason: string
): Promise<OverstayChargeActionResult> {
  try {
    const { session, ctx } = await getServiceContext();
    const { getOverstayService } = await import(
      "@/lib/overstay/get-overstay-service"
    );
    const service = await getOverstayService();
    await service.waiveCharge(ctx, session, chargeId, reason);
    revalidatePath("/dashboard/check-out");
    revalidateDashboardWidgets();
    return { success: true };
  } catch (err) {
    unstable_rethrow(err);
    return { success: false, error: toSafeActionError(err) };
  }
}
