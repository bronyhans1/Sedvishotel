import {
  applyStayVatExemption,
  resolveStayVatApplied,
} from "@/lib/payments/resolve-vat";
import { getCheckInAccess } from "@/lib/auth/check-in-access";
import { getCheckOutAccess } from "@/lib/auth/check-out-access";
import { getPaymentAccess } from "@/lib/auth/payment-access";
import { getReservationAccess } from "@/lib/auth/reservation-access";
import { getCurrentBusinessDate } from "@/lib/dates/business-date";
import { getTodayDateString } from "@/lib/dates/today";
import { combineDateAndTime, getCurrentTimeString } from "@/lib/dates/time";
import { roundCurrency, computeOutstandingBalance } from "@/lib/payments/currency";
import {
  buildProgrammaticPaymentIdempotencyKey,
  buildProgrammaticRefundIdempotencyKey,
} from "@/lib/payments/atomic-commit";
import { computeTransactionTotals, resolvePaymentStatusFromTotals } from "@/lib/payments/totals";
import { sessionHasPermission } from "@/lib/auth/permissions";
import { permissionCode } from "@/lib/database/rbac";
import { isGuestArchived } from "@/lib/guests/mapper";
import { mapDbReservationToReservation } from "@/lib/reservations/mapper";
import type { ReservationListFilters } from "@/lib/reservations/list-order";
import { OPERATIONAL_LIST_PAGE_SIZE } from "@/lib/pagination/constants";
import { getTotalPages, normalizePage } from "@/lib/pagination/pagination";
import { resolveEffectiveCheckOutDate } from "@/lib/reservations/effective-checkout-date";
import {
  buildReservationPricingSnapshot,
  mapDbPricingRules,
  parseRateOverrideHistory,
  serializeRateOverrideHistory,
} from "@/lib/reservations/rate-management";
import {
  computeStayPricing,
  resolvePricingRatesFromSnapshot,
} from "@/lib/reservations/pricing";
import type { IActivityLogRepository } from "@/repositories/activity-log.repository";
import {
  canEarlyCheckOut,
  computeEarlyCheckout,
} from "@/lib/reservations/early-checkout";
import {
  canExtendStay,
  computeStayExtension,
} from "@/lib/reservations/extend-stay";
import {
  canMoveRoom,
  computeRoomMovePriceDifference,
} from "@/lib/reservations/room-move";
import { canLateCheckOut } from "@/lib/reservations/late-checkout";
import { lateCheckoutPolicyLabel } from "@/lib/reservations/late-checkout-fee";
import {
  buildLateCheckoutActivityMetadata,
  LateCheckoutWaiverForbidden,
  resolveLateCheckoutWaiver,
} from "@/lib/reservations/late-checkout-waiver";
import { buildActiveStaysFromReservations } from "@/lib/stays/mapper";
import { computeStayStats } from "@/lib/stays/stats";
import { normalizeRoomNumber } from "@/lib/rooms/floor-layout";
import { resolveFloorLabel } from "@/lib/rooms/mapper";
import type { IRoomTypePricingRuleRepository } from "@/repositories/room-type-pricing-rule.repository";
import type { IGuestRepository } from "@/repositories/guest.repository";
import type { INotificationRepository } from "@/repositories/notification.repository";
import type {
  AvailabilityQuery,
  CalendarListQuery,
  CalendarReservationRow,
  ExtendStayAvailabilityResult,
  IReservationRepository,
} from "@/repositories/reservation.repository";
import type { IRoomRepository } from "@/repositories/room.repository";
import type { TaxAndChargeSettings } from "@/repositories/settings.repository";
import type { IPaymentRepository } from "@/repositories/payment.repository";
import type { IPaymentService } from "@/services/payment.service";
import type { AuthSession } from "@/services/auth.service";
import { ServiceError } from "@/services/types";
import type { ServiceContext } from "@/services/types";
import { ActivityActionCodes } from "@/types/database/enums";
import type {
  DbPermissionModule,
  DbReservation,
  DbReservationStatus,
  DbReservationWithRelations,
  DbRoomStatus,
} from "@/types/database";
import type { EarlyCheckOutInput, EarlyCheckOutPreview } from "@/types/early-checkout";
import type {
  CheckoutPolicy,
  LateCheckOutInput,
  LateCheckOutPreview,
} from "@/types/late-checkout";
import type { ExtendStayInput, ExtendStayPreview } from "@/types/extend-stay";
import type { RoomMoveInput, RoomMovePreview } from "@/types/room-move";
import type { PaymentFormValues, TransactionPaymentMethod } from "@/types/payment";
import type { Reservation, ReservationFormValues, ReservationStats } from "@/types/reservation";

export type ReservationListPage = {
  reservations: Reservation[];
  total: number;
  page: number;
  pageSize: number;
};
import type { ActiveStay, StayStats } from "@/types/stay";
import { notifyHousekeepingAlert } from "@/lib/notifications/operational-notifications";

const EARLY_CHECKOUT_RUNTIME_MARKER = "[early-checkout-runtime]";
const EARLY_CHECKOUT_RUNTIME_STATE_MARKER = "[early-checkout-runtime][state]";

type EarlyCheckoutOperationalSnapshot = {
  phase: string;
  reservation_id: string;
  "reservation.status": string | null;
  "guest.status": string | null;
  "room.status": string | null;
  "folio.id": string | null;
  "folio.status": string | null;
  "payment.status": string | null;
  "payment.balance": number | null;
};

function logEarlyCheckoutOperationalSnapshot(
  snapshot: EarlyCheckoutOperationalSnapshot
): void {
  console.info(EARLY_CHECKOUT_RUNTIME_STATE_MARKER, snapshot);
}

function serializeEarlyCheckoutError(err: unknown) {
  if (err instanceof Error) {
    return {
      name: err.name,
      message: err.message,
      stack: err.stack,
      cause: err.cause,
    };
  }
  return { value: err };
}

function logEarlyCheckoutPhase(
  phase: string,
  reservationId: string,
  metadata?: Record<string, unknown>
): void {
  console.info(EARLY_CHECKOUT_RUNTIME_MARKER, phase, {
    reservationId,
    ...metadata,
  });
}

function logEarlyCheckoutPhaseError(
  phase: string,
  reservationId: string,
  err: unknown,
  metadata?: Record<string, unknown>
): void {
  console.error(EARLY_CHECKOUT_RUNTIME_MARKER, `${phase} ERROR`, {
    reservationId,
    ...metadata,
    error: serializeEarlyCheckoutError(err),
  });
}

async function runEarlyCheckoutPhase<T>(
  phase: string,
  reservationId: string,
  work: () => Promise<T>,
  metadata?: Record<string, unknown>,
  afterSuccess?: () => void | Promise<void>
): Promise<T> {
  logEarlyCheckoutPhase(phase, reservationId, metadata);
  try {
    const result = await work();
    logEarlyCheckoutPhase(`${phase} OK`, reservationId, metadata);
    if (afterSuccess) {
      await afterSuccess();
    }
    return result;
  } catch (err) {
    logEarlyCheckoutPhaseError(phase, reservationId, err, metadata);
    throw err;
  }
}

export type AvailableRoom = {
  id: string;
  roomNumber: string;
  status: DbRoomStatus;
  floorLabel: string;
  roomTypeName: string;
  roomTypeId: string;
  /** room_types.id. Used to match a group's preferred room type. */
  roomTypeUuid: string;
  nightlyRate: number;
};

export type CheckInPageStats = {
  todayArrivals: number;
  pendingCheckIns: number;
  completedCheckInsToday: number;
  walkInsToday: number;
};

export type CheckOutPageStats = {
  departuresToday: number;
  pendingCheckOuts: number;
  completedCheckOutsToday: number;
  roomsAwaitingCleaning: number;
};

export interface IReservationService {
  listReservations(ctx: ServiceContext, session: AuthSession): Promise<Reservation[]>;
  listReservationPage(
    ctx: ServiceContext,
    session: AuthSession,
    input: { page: number; businessDate: string; filters: ReservationListFilters }
  ): Promise<ReservationListPage>;
  getReservationListStats(ctx: ServiceContext, session: AuthSession): Promise<ReservationStats>;
  listReservationRoomTypeOptions(
    ctx: ServiceContext,
    session: AuthSession
  ): Promise<{ id: string; name: string }[]>;
  listReservationsForCalendar(
    ctx: ServiceContext,
    session: AuthSession,
    query: CalendarListQuery
  ): Promise<CalendarReservationRow[]>;
  getReservationById(
    ctx: ServiceContext,
    session: AuthSession,
    id: string
  ): Promise<Reservation | null>;
  createReservation(
    ctx: ServiceContext,
    session: AuthSession,
    values: ReservationFormValues
  ): Promise<Reservation>;
  updateReservation(
    ctx: ServiceContext,
    session: AuthSession,
    id: string,
    values: ReservationFormValues
  ): Promise<Reservation>;
  cancelReservation(
    ctx: ServiceContext,
    session: AuthSession,
    id: string,
    reason?: string
  ): Promise<Reservation>;
  checkAvailability(
    ctx: ServiceContext,
    session: AuthSession,
    query: AvailabilityQuery
  ): Promise<AvailableRoom[]>;
  listPendingCheckIns(
    ctx: ServiceContext,
    session: AuthSession,
    asOfDate?: string
  ): Promise<Reservation[]>;
  listCheckedInReservations(
    ctx: ServiceContext,
    session: AuthSession
  ): Promise<Reservation[]>;
  getCheckInPageStats(
    ctx: ServiceContext,
    session: AuthSession,
    asOfDate?: string
  ): Promise<CheckInPageStats>;
  getCheckOutPageStats(
    ctx: ServiceContext,
    session: AuthSession,
    asOfDate?: string
  ): Promise<CheckOutPageStats>;
  listReservationsByGuestId(
    ctx: ServiceContext,
    session: AuthSession,
    guestId: string
  ): Promise<Reservation[]>;
  getTodayStayEventCounts(
    ctx: ServiceContext,
    session: AuthSession
  ): Promise<{ checkInsToday: number; checkOutsToday: number }>;
  completeCheckIn(
    ctx: ServiceContext,
    session: AuthSession,
    reservationId: string
  ): Promise<Reservation>;
  completeCheckOut(
    ctx: ServiceContext,
    session: AuthSession,
    reservationId: string
  ): Promise<Reservation>;
  completeCheckOutWithSettlement(
    ctx: ServiceContext,
    session: AuthSession,
    reservationId: string,
    paymentService: IPaymentService,
    payment?: PaymentFormValues
  ): Promise<Reservation>;
  previewEarlyCheckOut(
    ctx: ServiceContext,
    session: AuthSession,
    reservationId: string,
    actualCheckOutDate?: string
  ): Promise<EarlyCheckOutPreview>;
  completeEarlyCheckOut(
    ctx: ServiceContext,
    session: AuthSession,
    reservationId: string,
    input: EarlyCheckOutInput,
    paymentService: IPaymentService,
    payments: IPaymentRepository
  ): Promise<Reservation>;
  previewLateCheckOut(
    ctx: ServiceContext,
    session: AuthSession,
    reservationId: string,
    policy: CheckoutPolicy,
    actualCheckoutTime?: string,
    complimentary?: boolean
  ): Promise<LateCheckOutPreview>;
  completeLateCheckOut(
    ctx: ServiceContext,
    session: AuthSession,
    reservationId: string,
    input: LateCheckOutInput,
    policy: CheckoutPolicy,
    paymentService: IPaymentService,
    payments: IPaymentRepository
  ): Promise<Reservation>;
  previewExtendStay(
    ctx: ServiceContext,
    session: AuthSession,
    reservationId: string,
    newCheckOutDate: string
  ): Promise<ExtendStayPreview>;
  completeExtendStay(
    ctx: ServiceContext,
    session: AuthSession,
    reservationId: string,
    input: ExtendStayInput,
    paymentService: IPaymentService,
    payments: IPaymentRepository
  ): Promise<Reservation>;
  previewRoomMove(
    ctx: ServiceContext,
    session: AuthSession,
    reservationId: string,
    newRoomNumber?: string
  ): Promise<RoomMovePreview>;
  completeRoomMove(
    ctx: ServiceContext,
    session: AuthSession,
    reservationId: string,
    input: RoomMoveInput,
    paymentService: IPaymentService,
    payments: IPaymentRepository
  ): Promise<Reservation>;
  listActiveStays(
    ctx: ServiceContext,
    session: AuthSession
  ): Promise<ActiveStay[]>;
  getStayPageStats(
    ctx: ServiceContext,
    session: AuthSession,
    asOfDate?: string
  ): Promise<StayStats>;
}

export class ReservationService implements IReservationService {
  private earlyCheckoutInstrumentation: {
    payments: IPaymentRepository;
  } | null = null;

  constructor(
    private readonly reservations: IReservationRepository,
    private readonly guests: IGuestRepository,
    private readonly rooms: IRoomRepository,
    private readonly activityLogs: IActivityLogRepository,
    private readonly folios?: import("@/services/guest-folio.service").IGuestFolioService,
    private readonly notifications?: INotificationRepository,
    private readonly pricingSettings: TaxAndChargeSettings = {
      currency: "GHS",
      taxRate: 0,
      serviceCharge: 0,
    },
    private readonly pricingRules?: IRoomTypePricingRuleRepository
  ) {}

  private require(
    session: AuthSession,
    action: "view" | "create" | "edit" | "delete" | "manage"
  ): void {
    if (!sessionHasPermission(session, "reservations", action)) {
      throw new ServiceError(
        `Forbidden: missing permission reservations.${action}`,
        "FORBIDDEN",
        403
      );
    }
  }

  /**
   * Phase 1 RBAC: operational READ allowlist.
   * Accepts reservations.view OR any alternate front-desk module.view.
   * Does not grant create/edit/delete/manage on reservations.
   */
  private requireOperationalView(
    session: AuthSession,
    alternateModules: readonly DbPermissionModule[]
  ): void {
    if (sessionHasPermission(session, "reservations", "view")) {
      return;
    }

    for (const alternate of alternateModules) {
      if (sessionHasPermission(session, alternate, "view")) {
        return;
      }
    }

    const allowed = [
      permissionCode("reservations", "view"),
      ...alternateModules.map((alternate) => permissionCode(alternate, "view")),
    ].join(" or ");

    throw new ServiceError(
      `Forbidden: missing permission ${allowed}`,
      "FORBIDDEN",
      403
    );
  }

  private requireStayOperations(session: AuthSession): void {
    const canOperate =
      getCheckOutAccess(session).canProcess ||
      getReservationAccess(session).canEdit;
    if (!canOperate) {
      throw new ServiceError(
        "Forbidden: check_out.edit or reservations.edit required.",
        "FORBIDDEN",
        403
      );
    }
  }

  private earlyCheckoutStateAfterPhase(phase: string, reservationId: string) {
    return () => this.logEarlyCheckoutOperationalStateSnapshot(phase, reservationId);
  }

  private async logEarlyCheckoutOperationalStateSnapshot(
    phase: string,
    reservationId: string
  ): Promise<void> {
    if (!this.earlyCheckoutInstrumentation) return;

    try {
      const row = await this.reservations.getById(reservationId);
      const payment = await this.earlyCheckoutInstrumentation.payments.getByReservationId(
        reservationId
      );
      const folio = this.folios
        ? await this.folios.getRuntimeFolioState(reservationId)
        : { id: null, status: null };

      logEarlyCheckoutOperationalSnapshot({
        phase,
        reservation_id: reservationId,
        "reservation.status": row?.status ?? null,
        "guest.status": row?.guest?.guest_status ?? null,
        "room.status": row?.room?.status ?? null,
        "folio.id": folio.id,
        "folio.status": folio.status,
        "payment.status": payment?.status ?? null,
        "payment.balance":
          payment != null ? roundCurrency(Number(payment.balance_after)) : null,
      });
    } catch (err) {
      console.error(EARLY_CHECKOUT_RUNTIME_STATE_MARKER, {
        phase,
        reservation_id: reservationId,
        snapshotError: serializeEarlyCheckoutError(err),
      });
    }
  }

  private async syncPaymentLedgerAfterTotalChange(
    reservationId: string,
    newTotal: number,
    payments: IPaymentRepository
  ): Promise<void> {
    const payment = await payments.getByReservationId(reservationId);
    if (!payment) return;

    const transactions = await payments.getTransactions(payment.id);
    const totals = computeTransactionTotals(transactions);
    const balance = computeOutstandingBalance(newTotal, totals.netPaid);
    await payments.update(payment.id, {
      total_due: newTotal,
      balance_after: balance,
      status: resolvePaymentStatusFromTotals(newTotal, totals),
    });

    await this.reservations.update(reservationId, {
      total_amount: newTotal,
      amount_paid: totals.netPaid,
      balance: roundCurrency(Math.max(0, balance)),
    });
  }

  private async finalizeCheckedInCheckout(
    ctx: ServiceContext,
    session: AuthSession,
    reservationId: string
  ): Promise<void> {
    if (!this.folios) return;
    await this.folios.assertCheckoutAllowed(ctx, session, reservationId);
    await this.folios.integrateOnCheckOut(ctx, session, reservationId);
  }

  private async resolveEarlyCheckoutFolioCredit(
    reservationId: string,
    actualTotal: number,
    fallbackAccommodationTotal: number
  ): Promise<number> {
    if (!this.folios) return 0;
    const settlement = await this.folios.getAuthoritativeSettlement(reservationId);
    const accommodationDebit = roundCurrency(
      settlement?.summary.accommodation ?? fallbackAccommodationTotal
    );
    return roundCurrency(Math.max(0, accommodationDebit - actualTotal));
  }

  private async resolveRow(id: string) {
    const row = await this.reservations.getById(id);
    if (!row) {
      throw new ServiceError("Reservation not found.", "NOT_FOUND", 404);
    }
    return row;
  }

  private async log(
    ctx: ServiceContext,
    session: AuthSession,
    input: {
      action: string;
      actionCode: string;
      entityId: string;
      metadata?: Record<string, unknown>;
    }
  ): Promise<void> {
    await this.activityLogs.create({
      userId: ctx.userId,
      userName: session.fullName,
      action: input.action,
      actionCode: input.actionCode,
      module: "reservations",
      entityType: "reservation",
      entityId: input.entityId,
      metadata: input.metadata,
    });
  }

  private resolveSnapshotRates(row: {
    subtotal: number | string;
    taxes: number | string;
    service_charge: number | string;
  }) {
    return resolvePricingRatesFromSnapshot(
      Number(row.subtotal),
      Number(row.taxes),
      Number(row.service_charge),
      this.pricingSettings
    );
  }

  private computeFinancials(
    roomRate: number,
    checkIn: string,
    checkOut: string,
    snapshot?: { subtotal: number; taxes: number; serviceCharge: number }
  ) {
    const rates = snapshot
      ? resolvePricingRatesFromSnapshot(
          snapshot.subtotal,
          snapshot.taxes,
          snapshot.serviceCharge,
          this.pricingSettings
        )
      : {
          taxRate: this.pricingSettings.taxRate,
          serviceChargeRate: this.pricingSettings.serviceCharge,
        };

    const result = computeStayPricing({
      roomRate,
      checkIn,
      checkOut,
      taxRate: rates.taxRate,
      serviceChargeRate: rates.serviceChargeRate,
    });

    return {
      numberOfNights: result.numberOfNights,
      subtotal: result.subtotal,
      taxes: result.taxes,
      serviceCharge: result.serviceCharge,
      totalAmount: result.totalAmount,
    };
  }

  private async resolvePricingSnapshot(
    input: {
      rackRate: number;
      roomTypeId: string;
      checkIn: string;
      checkOut: string;
      pricing?: ReservationFormValues["pricing"];
      userId: string;
      session: AuthSession;
      existing?: DbReservation;
    }
  ) {
    const rules = this.pricingRules
      ? mapDbPricingRules(
          await this.pricingRules.getByRoomTypeId(input.roomTypeId)
        )
      : [];

    const pricingInput =
      input.pricing ??
      (input.existing
        ? {
            pricingMode: input.existing.pricing_mode,
            chargedRate:
              input.existing.pricing_mode === "manual_override"
                ? Number(input.existing.room_rate)
                : undefined,
            overrideReason: input.existing.override_reason as
              | import("@/types/pricing").OverrideReason
              | undefined,
            overrideReasonDetail: input.existing.override_reason_detail ?? undefined,
            approvedById: input.existing.approved_by ?? undefined,
          }
        : undefined);

    const snapshot = buildReservationPricingSnapshot({
      rackRate: input.rackRate,
      checkIn: input.checkIn,
      checkOut: input.checkOut,
      pricingInput,
      pricingRules: rules,
      taxRate: this.pricingSettings.taxRate,
      serviceChargeRate: this.pricingSettings.serviceCharge,
      userId: input.userId,
      requireOverrideApproval: this.pricingSettings.requireRateOverrideApproval,
    });

    let vatApplied = true;
    if (input.pricing && input.pricing.vatApplied !== undefined) {
      vatApplied = resolveStayVatApplied(
        input.session,
        {
          vatApplied: input.pricing.vatApplied,
          vatExemptionReason: input.pricing.vatExemptionReason,
          vatExemptionNotes: input.pricing.vatExemptionNotes,
        },
        this.pricingSettings.taxRate
      ).vatApplied;
    } else if (
      input.existing &&
      this.pricingSettings.taxRate > 0 &&
      Number(input.existing.subtotal) > 0 &&
      Number(input.existing.taxes) === 0
    ) {
      // Preserve prior VAT-exempt snapshot without re-validating reason.
      vatApplied = false;
    }

    const financials = applyStayVatExemption(
      {
        subtotal: snapshot.subtotal,
        taxes: snapshot.taxes,
        serviceCharge: snapshot.serviceCharge,
        totalAmount: snapshot.totalAmount,
      },
      vatApplied
    );

    const adjustedSnapshot = {
      ...snapshot,
      taxes: financials.taxes,
      totalAmount: financials.totalAmount,
    };

    const pricingChanged =
      !input.existing ||
      adjustedSnapshot.chargedRate !== Number(input.existing.room_rate) ||
      adjustedSnapshot.pricingMode !== input.existing.pricing_mode ||
      adjustedSnapshot.rackRate !==
        Number(input.existing.rack_rate ?? input.existing.room_rate) ||
      adjustedSnapshot.taxes !== Number(input.existing.taxes);

    const history = input.existing
      ? parseRateOverrideHistory(input.existing.rate_override_history)
      : [];

    const finalHistory =
      pricingChanged && adjustedSnapshot.historyEntry
        ? [...history, adjustedSnapshot.historyEntry]
        : history;

    return { snapshot: adjustedSnapshot, history: finalHistory, pricingChanged };
  }

  private roomStatusForReservation(
    status: DbReservationStatus,
    options?: { checkInDate?: string; businessDate?: string }
  ): DbRoomStatus | null {
    switch (status) {
      case "confirmed": {
        const checkInDate = options?.checkInDate;
        const businessDate = options?.businessDate;
        // Arrival lifecycle: reserved only on/after check-in Business Date.
        if (!checkInDate || !businessDate) return null;
        return checkInDate <= businessDate ? "reserved" : "available";
      }
      case "checked_in":
        return "occupied";
      case "checked_out":
      case "checked_out_early":
        return "cleaning";
      case "cancelled":
        return "available";
      default:
        return null;
    }
  }

  /** Confirmed future stays must not demote occupied/cleaning/maintenance rooms. */
  private canApplyConfirmedRoomStatus(
    previous: DbRoomStatus,
    next: DbRoomStatus
  ): boolean {
    if (next === "reserved" || next === "available") {
      return previous === "available" || previous === "reserved";
    }
    return false;
  }

  private async syncRoomStatus(
    ctx: ServiceContext,
    session: AuthSession,
    roomId: string,
    status: DbReservationStatus,
    reservationId: string,
    checkInDate?: string
  ): Promise<void> {
    logEarlyCheckoutPhase("room status update", reservationId, {
      roomId,
      reservationStatus: status,
      checkInDate: checkInDate ?? null,
      query: "rooms.select/update",
    });

    try {
      const businessDate =
        status === "confirmed" ? await getCurrentBusinessDate() : undefined;
      const next = this.roomStatusForReservation(status, {
        checkInDate,
        businessDate,
      });
      if (!next) {
        logEarlyCheckoutPhase("room status update OK", reservationId, {
          roomId,
          reservationStatus: status,
          skipped: "no mapped room status",
        });
        await this.logEarlyCheckoutOperationalStateSnapshot(
          "room status update",
          reservationId
        );
        return;
      }

      const room = await this.rooms.getById(roomId);
      if (!room) {
        logEarlyCheckoutPhase("room status update OK", reservationId, {
          roomId,
          reservationStatus: status,
          skipped: "room not found",
        });
        await this.logEarlyCheckoutOperationalStateSnapshot(
          "room status update",
          reservationId
        );
        return;
      }

      const previous = room.status;
      if (previous === next) {
        logEarlyCheckoutPhase("room status update OK", reservationId, {
          roomId,
          roomNumber: room.room_number,
          previousStatus: previous,
          nextStatus: next,
          skipped: "already in target status",
        });
        await this.logEarlyCheckoutOperationalStateSnapshot(
          "room status update",
          reservationId
        );
        return;
      }

      if (
        status === "confirmed" &&
        !this.canApplyConfirmedRoomStatus(previous, next)
      ) {
        logEarlyCheckoutPhase("room status update OK", reservationId, {
          roomId,
          roomNumber: room.room_number,
          previousStatus: previous,
          nextStatus: next,
          skipped: "unsafe confirmed transition",
        });
        await this.logEarlyCheckoutOperationalStateSnapshot(
          "room status update",
          reservationId
        );
        return;
      }

      await this.rooms.changeStatus(roomId, next);

      await this.activityLogs.create({
        userId: ctx.userId,
        userName: session.fullName,
        action: `Room ${room.room_number} status ${previous} → ${next} (reservation sync)`,
        actionCode: ActivityActionCodes.ROOM_STATUS_CHANGED,
        module: "rooms",
        entityType: "room",
        entityId: roomId,
        metadata: {
          reservation_id: reservationId,
          previous_status: previous,
          new_status: next,
          check_in_date: checkInDate ?? null,
          business_date: businessDate ?? null,
        },
      });

      if (this.notifications && next === "cleaning") {
        await runEarlyCheckoutPhase(
          "notifications",
          reservationId,
          async () => {
            await notifyHousekeepingAlert(this.notifications!, {
              roomId,
              roomNumber: room.room_number,
              title: "Room Needs Cleaning",
              message: `Room ${room.room_number} requires housekeeping after check-out.`,
              alertKind: "needs_cleaning",
            });
          },
          {
            roomId,
            roomNumber: room.room_number,
            query: "notifications.insert",
          },
          () =>
            this.logEarlyCheckoutOperationalStateSnapshot("notifications", reservationId)
        );
      }

      logEarlyCheckoutPhase("room status update OK", reservationId, {
        roomId,
        roomNumber: room.room_number,
        previousStatus: previous,
        nextStatus: next,
      });
      await this.logEarlyCheckoutOperationalStateSnapshot(
        "room status update",
        reservationId
      );
    } catch (err) {
      logEarlyCheckoutPhaseError("room status update", reservationId, err, {
        roomId,
        reservationStatus: status,
        query: "rooms.select/update or activity_logs.insert",
      });
      throw err;
    }
  }

  private validateFormDates(checkIn: string, checkOut: string): void {
    if (!checkIn || !checkOut) {
      throw new ServiceError("Check-in and check-out dates are required.", "VALIDATION", 400);
    }
    if (checkOut <= checkIn) {
      throw new ServiceError("Check-out must be after check-in.", "VALIDATION", 400);
    }
  }

  private async assertRoomAvailable(
    roomId: string,
    checkIn: string,
    checkOut: string,
    excludeReservationId?: string
  ): Promise<void> {
    const available = await this.reservations.checkAvailability({
      checkIn,
      checkOut,
      excludeReservationId,
    });
    if (!available.includes(roomId)) {
      throw new ServiceError(
        "Room is not available for the selected dates.",
        "CONFLICT",
        409
      );
    }
  }

  private extendStayConflictMessage(
    result: Extract<ExtendStayAvailabilityResult, { available: false }>
  ): string {
    switch (result.reason) {
      case "block":
        return "This room is already reserved for another guest during the requested extension.";
      case "invalid_dates":
        return "The requested extension dates are invalid.";
      case "reservation":
      default:
        return "This room cannot be extended because another reservation begins during the selected extension.";
    }
  }

  /**
   * Same-room extension validation — does not require rooms.status === available.
   */
  private async assertExtendStayAvailable(
    roomId: string,
    extensionFrom: string,
    extensionTo: string,
    excludeReservationId: string
  ): Promise<void> {
    const result = await this.reservations.checkExtendStayAvailability({
      roomId,
      checkIn: extensionFrom,
      checkOut: extensionTo,
      excludeReservationId,
    });
    if (!result.available) {
      throw new ServiceError(
        this.extendStayConflictMessage(result),
        "CONFLICT",
        409
      );
    }
  }

  private async resolveExtendStayAvailability(
    roomId: string,
    extensionFrom: string,
    extensionTo: string,
    excludeReservationId: string
  ): Promise<{ extensionAvailable: boolean; availabilityMessage: string | null }> {
    const result = await this.reservations.checkExtendStayAvailability({
      roomId,
      checkIn: extensionFrom,
      checkOut: extensionTo,
      excludeReservationId,
    });
    if (result.available) {
      return { extensionAvailable: true, availabilityMessage: null };
    }
    return {
      extensionAvailable: false,
      availabilityMessage: this.extendStayConflictMessage(result),
    };
  }

  private async resolveOrCreateGuest(
    values: ReservationFormValues
  ): Promise<string> {
    const linkedGuestId = values.guestId?.trim();
    if (linkedGuestId) {
      const linked = await this.guests.getById(linkedGuestId);
      if (!linked || isGuestArchived(linked)) {
        throw new ServiceError("Guest not found.", "NOT_FOUND", 404);
      }
      return linked.id;
    }

    if (!values.guestName.trim()) {
      throw new ServiceError("Guest name is required.", "VALIDATION", 400);
    }

    const email = values.guestEmail.trim();
    if (email) {
      const existing = await this.guests.findByEmail(email);
      if (existing) {
        await this.guests.update(existing.id, {
          full_name: values.guestName.trim(),
          phone: values.guestPhone.trim() || null,
        });
        return existing.id;
      }
    }

    const phone = values.guestPhone.trim();
    if (phone) {
      const existingByPhone = await this.guests.findByPhone(phone);
      if (existingByPhone) {
        await this.guests.update(existingByPhone.id, {
          full_name: values.guestName.trim(),
          phone,
          email: email || existingByPhone.email,
        });
        return existingByPhone.id;
      }
    }

    const created = await this.guests.create({
      full_name: values.guestName.trim(),
      phone: values.guestPhone.trim() || null,
      email: email || null,
      nationality: null,
      id_type: null,
      id_number: null,
      address: null,
      guest_status: "reserved",
      vip_status: false,
      notes: [],
      document_urls: [],
    });

    return created.id;
  }

  private async resolveRoom(roomNumber: string) {
    const room = await this.rooms.getByNumber(normalizeRoomNumber(roomNumber));
    if (!room) {
      throw new ServiceError("Room not found.", "NOT_FOUND", 404);
    }
    return room;
  }

  private statusTimestamps(
    status: DbReservationStatus,
    previous: DbReservationStatus
  ): Partial<{
    checked_in_at: string;
    checked_out_at: string;
    cancelled_at: string;
  }> {
    const now = new Date().toISOString();
    const patch: Partial<{
      checked_in_at: string;
      checked_out_at: string;
      cancelled_at: string;
    }> = {};

    if (status === "checked_in" && previous !== "checked_in") {
      patch.checked_in_at = now;
    }
    if (
      (status === "checked_out" || status === "checked_out_early") &&
      previous !== "checked_out" &&
      previous !== "checked_out_early"
    ) {
      patch.checked_out_at = now;
    }
    if (status === "cancelled" && previous !== "cancelled") {
      patch.cancelled_at = now;
    }

    return patch;
  }

  private assertEditableStatusTransition(
    previous: DbReservationStatus,
    next: DbReservationStatus
  ): void {
    if (previous === next) return;

    const blocked: Partial<Record<DbReservationStatus, DbReservationStatus[]>> = {
      confirmed: ["checked_in", "checked_out"],
      pending: ["checked_in", "checked_out"],
      checked_in: ["confirmed", "pending", "cancelled", "checked_out", "checked_out_early"],
      checked_out: ["confirmed", "pending", "checked_in", "cancelled", "checked_out_early"],
      checked_out_early: ["confirmed", "pending", "checked_in", "cancelled", "checked_out"],
    };

    const disallowed = blocked[previous];
    if (disallowed?.includes(next)) {
      throw new ServiceError(
        `Use the dedicated check-in, check-out, or cancel flow — cannot change reservation from ${previous} to ${next}.`,
        "VALIDATION",
        400
      );
    }
  }

  private async applyStatusTransition(
    ctx: ServiceContext,
    session: AuthSession,
    row: DbReservationWithRelations,
    previousStatus: DbReservationStatus,
    updated: DbReservation,
    roomId: string
  ): Promise<void> {
    const newStatus = updated.status;
    if (previousStatus === newStatus) return;

    if (newStatus === "checked_in") {
      await this.log(ctx, session, {
        action: `Checked in ${updated.reservation_number}`,
        actionCode: ActivityActionCodes.RESERVATION_CHECKED_IN,
        entityId: updated.id,
      });
      await this.guests.update(row.guest_id, { guest_status: "in_house" });
    } else if (newStatus === "checked_out" || newStatus === "checked_out_early") {
      await this.log(ctx, session, {
        action: `Checked out ${updated.reservation_number}`,
        actionCode: ActivityActionCodes.RESERVATION_CHECKED_OUT,
        entityId: updated.id,
      });
      await this.guests.update(row.guest_id, { guest_status: "checked_out" });
    } else if (newStatus === "cancelled") {
      await this.log(ctx, session, {
        action: `Cancelled reservation ${updated.reservation_number}`,
        actionCode: ActivityActionCodes.RESERVATION_CANCELLED,
        entityId: updated.id,
      });
      if (previousStatus === "confirmed" || previousStatus === "pending") {
        await this.guests.update(row.guest_id, { guest_status: "reserved" });
      }
    } else {
      await this.log(ctx, session, {
        action: `Updated reservation ${updated.reservation_number}`,
        actionCode: ActivityActionCodes.RESERVATION_UPDATED,
        entityId: updated.id,
        metadata: { status: newStatus },
      });
    }

    await this.syncRoomStatus(
      ctx,
      session,
      roomId,
      newStatus,
      updated.id,
      updated.check_in_date
    );
  }

  private async recordGuestCompletedStayIfNeeded(
    previousStatus: DbReservationStatus,
    guestId: string,
    accommodationSpend: number
  ): Promise<void> {
    if (previousStatus !== "checked_in") return;
    await this.guests.incrementVisitStats(
      guestId,
      roundCurrency(Math.max(0, accommodationSpend))
    );
  }

  async listReservations(
    _ctx: ServiceContext,
    session: AuthSession
  ): Promise<Reservation[]> {
    this.require(session, "view");
    const rows = await this.reservations.getAll();
    return rows.map(mapDbReservationToReservation);
  }

  async listReservationPage(
    _ctx: ServiceContext,
    session: AuthSession,
    input: { page: number; businessDate: string; filters: ReservationListFilters }
  ): Promise<ReservationListPage> {
    this.require(session, "view");
    const pageSize = OPERATIONAL_LIST_PAGE_SIZE;
    const result = await this.reservations.listPage({
      page: input.page,
      pageSize,
      businessDate: input.businessDate,
      filters: input.filters,
    });
    const page = normalizePage(input.page, getTotalPages(result.total, pageSize));
    return {
      reservations:
        page === input.page
          ? result.data.map(mapDbReservationToReservation)
          : [],
      total: result.total,
      page,
      pageSize,
    };
  }

  async getReservationListStats(
    _ctx: ServiceContext,
    session: AuthSession
  ): Promise<ReservationStats> {
    this.require(session, "view");
    return this.reservations.countListStats();
  }

  async listReservationRoomTypeOptions(
    _ctx: ServiceContext,
    session: AuthSession
  ): Promise<{ id: string; name: string }[]> {
    this.require(session, "view");
    return this.reservations.listVisibleRoomTypeOptions();
  }

  async listReservationsForCalendar(
    _ctx: ServiceContext,
    session: AuthSession,
    query: CalendarListQuery
  ): Promise<CalendarReservationRow[]> {
    this.require(session, "view");
    return this.reservations.listForCalendar(query);
  }

  async getReservationById(
    _ctx: ServiceContext,
    session: AuthSession,
    id: string
  ): Promise<Reservation | null> {
    this.require(session, "view");
    const row = await this.reservations.getById(id);
    return row ? mapDbReservationToReservation(row) : null;
  }

  async listReservationsByGuestId(
    _ctx: ServiceContext,
    session: AuthSession,
    guestId: string
  ): Promise<Reservation[]> {
    this.requireOperationalView(session, ["guests"]);
    const rows = await this.reservations.getByGuestId(guestId);
    return rows.map(mapDbReservationToReservation);
  }

  async getTodayStayEventCounts(
    _ctx: ServiceContext,
    session: AuthSession
  ): Promise<{ checkInsToday: number; checkOutsToday: number }> {
    this.requireOperationalView(session, ["guests"]);
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const end = new Date();
    end.setHours(23, 59, 59, 999);

    const [checkInsToday, checkOutsToday] = await Promise.all([
      this.reservations.countCheckInsToday(start.toISOString(), end.toISOString()),
      this.reservations.countCheckOutsToday(start.toISOString(), end.toISOString()),
    ]);

    return { checkInsToday, checkOutsToday };
  }

  async checkAvailability(
    _ctx: ServiceContext,
    session: AuthSession,
    query: AvailabilityQuery
  ): Promise<AvailableRoom[]> {
    this.require(session, "view");

    // Lazy process-level heal so Walk-In never waits on Night Audit after deploy.
    const { ensureArrivalLifecycleReconciled } = await import(
      "@/lib/reservations/ensure-arrival-lifecycle"
    );
    await ensureArrivalLifecycleReconciled();

    const roomIds = await this.reservations.checkAvailability(query);
    const allRooms = await this.rooms.getAll(false);
    const { resolveFloorLabel } = await import("@/lib/rooms/mapper");

    return allRooms
      .filter((room) => roomIds.includes(room.id))
      .map((room) => ({
        id: room.id,
        roomNumber: room.room_number,
        status: room.status,
        floorLabel: resolveFloorLabel(room),
        roomTypeName: room.room_type.name,
        roomTypeId: room.room_type.slug,
        roomTypeUuid: room.room_type_id,
        nightlyRate: Number(room.room_type.default_price),
      }));
  }

  async createReservation(
    ctx: ServiceContext,
    session: AuthSession,
    values: ReservationFormValues
  ): Promise<Reservation> {
    this.require(session, "create");
    this.validateFormDates(values.checkInDate, values.checkOutDate);

    const guestId = await this.resolveOrCreateGuest(values);
    const room = await this.resolveRoom(values.roomNumber);
    await this.assertRoomAvailable(
      room.id,
      values.checkInDate,
      values.checkOutDate
    );

    const rackRate = Number(room.room_type.default_price);
    const { snapshot, history, pricingChanged } = await this.resolvePricingSnapshot({
      rackRate,
      roomTypeId: room.room_type_id,
      checkIn: values.checkInDate,
      checkOut: values.checkOutDate,
      pricing: values.pricing,
      userId: ctx.userId,
      session,
    });

    if (
      this.pricingSettings.requireRateOverrideApproval &&
      snapshot.discountAmount > 0 &&
      !snapshot.approvedById
    ) {
      throw new ServiceError(
        "Manager approval is required before applying this rate override.",
        "VALIDATION",
        400
      );
    }

    const row = await this.reservations.create({
      guest_id: guestId,
      room_id: room.id,
      room_type_id: room.room_type_id,
      check_in_date: values.checkInDate,
      check_out_date: values.checkOutDate,
      adults: values.adults,
      children: values.children,
      status: values.status,
      booking_source: values.bookingSource,
      rack_rate: snapshot.rackRate,
      room_rate: snapshot.chargedRate,
      discount_amount: snapshot.discountAmount,
      discount_percent: snapshot.discountPercent,
      pricing_mode: snapshot.pricingMode,
      pricing_source: snapshot.pricingSource,
      pricing_rule_id: snapshot.pricingRuleId,
      override_reason: snapshot.overrideReason,
      override_reason_detail: snapshot.overrideReasonDetail,
      overridden_by: snapshot.overriddenById,
      approved_by: snapshot.approvedById,
      override_at: snapshot.overrideAt,
      rate_override_history: serializeRateOverrideHistory(history),
      number_of_nights: snapshot.numberOfNights,
      subtotal: snapshot.subtotal,
      taxes: snapshot.taxes,
      service_charge: snapshot.serviceCharge,
      total_amount: snapshot.totalAmount,
      amount_paid: 0,
      balance: snapshot.totalAmount,
      special_requests: null,
      internal_notes: null,
      created_by: ctx.userId,
      cancelled_at: null,
      checked_in_at: null,
      checked_out_at: null,
      original_check_out_date: null,
      actual_check_out_date: null,
      early_checkout_reason: null,
      early_checkout_notes: null,
      early_checkout_refund_amount: null,
      late_checkout_fee: null,
      late_checkout_reason: null,
      late_checkout_notes: null,
      late_checkout_at: null,
      late_checkout_complimentary: false,
      late_checkout_hours_late: null,
      late_checkout_policy_type: null,
      stay_extension_history: [],
      room_move_history: [],
    });

    await this.reservations.linkGuest(row.id, guestId, "primary");

    await this.log(ctx, session, {
      action: `Created reservation ${row.reservation_number}`,
      actionCode: ActivityActionCodes.RESERVATION_CREATED,
      entityId: row.id,
      metadata: {
        reservation_number: row.reservation_number,
        rack_rate: snapshot.rackRate,
        charged_rate: snapshot.chargedRate,
        pricing_mode: snapshot.pricingMode,
      },
    });

    if (pricingChanged && snapshot.historyEntry) {
      await this.log(ctx, session, {
        action: `Rate override applied on ${row.reservation_number}`,
        actionCode: ActivityActionCodes.RESERVATION_RATE_OVERRIDE,
        entityId: row.id,
        metadata: {
          rack_rate: snapshot.rackRate,
          charged_rate: snapshot.chargedRate,
          discount_amount: snapshot.discountAmount,
          pricing_mode: snapshot.pricingMode,
          override_reason: snapshot.overrideReason,
        },
      });
    }

    await this.syncRoomStatus(
      ctx,
      session,
      room.id,
      values.status,
      row.id,
      values.checkInDate
    );

    await this.reconcileArrivalLifecycle(ctx, session, {
      trigger: "reservation_create",
    });

    const detail = await this.reservations.getById(row.id);
    if (!detail) {
      throw new ServiceError("Failed to load created reservation.", "INTERNAL", 500);
    }
    return mapDbReservationToReservation(detail);
  }

  async updateReservation(
    ctx: ServiceContext,
    session: AuthSession,
    id: string,
    values: ReservationFormValues
  ): Promise<Reservation> {
    if (!getReservationAccess(session).canEdit) {
      throw new ServiceError(
        "Forbidden: reservations.edit required.",
        "FORBIDDEN",
        403
      );
    }

    this.validateFormDates(values.checkInDate, values.checkOutDate);
    const existing = await this.resolveRow(id);
    const guestId = existing.guest_id;
    const room = await this.resolveRoom(values.roomNumber);

    const datesOrRoomChanged =
      values.checkInDate !== existing.check_in_date ||
      values.checkOutDate !== existing.check_out_date ||
      room.id !== existing.room_id;

    if (datesOrRoomChanged) {
      await this.assertRoomAvailable(
        room.id,
        values.checkInDate,
        values.checkOutDate,
        existing.id
      );
    }

    await this.guests.update(guestId, {
      full_name: values.guestName.trim(),
      phone: values.guestPhone.trim() || null,
      email: values.guestEmail.trim() || null,
    });

    const roomChanged = room.id !== existing.room_id;
    const rackRate = roomChanged
      ? Number(room.room_type.default_price)
      : Number(existing.rack_rate ?? existing.room_rate);

    const datesChanged =
      values.checkInDate !== existing.check_in_date ||
      values.checkOutDate !== existing.check_out_date;

    const pricingInputsChanged =
      datesOrRoomChanged || Boolean(values.pricing);

    const { snapshot, history, pricingChanged } = pricingInputsChanged
      ? await this.resolvePricingSnapshot({
          rackRate,
          roomTypeId: room.room_type_id,
          checkIn: values.checkInDate,
          checkOut: values.checkOutDate,
          pricing: values.pricing,
          userId: ctx.userId,
          session,
          existing,
        })
      : {
          snapshot: null,
          history: parseRateOverrideHistory(existing.rate_override_history),
          pricingChanged: false,
        };

    if (
      pricingInputsChanged &&
      this.pricingSettings.requireRateOverrideApproval &&
      snapshot &&
      snapshot.discountAmount > 0 &&
      !snapshot.approvedById
    ) {
      throw new ServiceError(
        "Manager approval is required before applying this rate override.",
        "VALIDATION",
        400
      );
    }

    const financials = pricingInputsChanged && snapshot
      ? {
          numberOfNights: snapshot.numberOfNights,
          subtotal: snapshot.subtotal,
          taxes: snapshot.taxes,
          serviceCharge: snapshot.serviceCharge,
          totalAmount: snapshot.totalAmount,
        }
      : datesChanged
        ? this.computeFinancials(
            Number(existing.room_rate),
            values.checkInDate,
            values.checkOutDate,
            {
              subtotal: Number(existing.subtotal),
              taxes: Number(existing.taxes),
              serviceCharge: Number(existing.service_charge),
            }
          )
        : {
            numberOfNights: existing.number_of_nights,
            subtotal: Number(existing.subtotal),
            taxes: Number(existing.taxes),
            serviceCharge: Number(existing.service_charge),
            totalAmount: Number(existing.total_amount),
          };

    const balance = roundCurrency(financials.totalAmount - Number(existing.amount_paid));
    const previousStatus = existing.status;
    const newStatus = values.status as DbReservationStatus;

    const updated = await this.reservations.update(existing.id, {
      room_id: room.id,
      room_type_id: room.room_type_id,
      check_in_date: values.checkInDate,
      check_out_date: values.checkOutDate,
      adults: values.adults,
      children: values.children,
      status: newStatus,
      booking_source: values.bookingSource,
      ...(pricingInputsChanged && snapshot
        ? {
            rack_rate: snapshot.rackRate,
            room_rate: snapshot.chargedRate,
            discount_amount: snapshot.discountAmount,
            discount_percent: snapshot.discountPercent,
            pricing_mode: snapshot.pricingMode,
            pricing_source: snapshot.pricingSource,
            pricing_rule_id: snapshot.pricingRuleId,
            override_reason: snapshot.overrideReason,
            override_reason_detail: snapshot.overrideReasonDetail,
            overridden_by: snapshot.overriddenById,
            approved_by: snapshot.approvedById,
            override_at: snapshot.overrideAt,
            rate_override_history: serializeRateOverrideHistory(history),
          }
        : {}),
      number_of_nights: financials.numberOfNights,
      subtotal: financials.subtotal,
      taxes: financials.taxes,
      service_charge: financials.serviceCharge,
      total_amount: financials.totalAmount,
      balance,
      ...this.statusTimestamps(newStatus, previousStatus),
    });

    this.assertEditableStatusTransition(previousStatus, newStatus);

    if (pricingChanged && snapshot?.historyEntry) {
      await this.log(ctx, session, {
        action: `Rate override applied on ${updated.reservation_number}`,
        actionCode: ActivityActionCodes.RESERVATION_RATE_OVERRIDE,
        entityId: updated.id,
        metadata: {
          rack_rate: snapshot.rackRate,
          charged_rate: snapshot.chargedRate,
          discount_amount: snapshot.discountAmount,
          pricing_mode: snapshot.pricingMode,
          override_reason: snapshot.overrideReason,
        },
      });
    }

    if (previousStatus !== newStatus) {
      await this.applyStatusTransition(
        ctx,
        session,
        existing,
        previousStatus,
        updated,
        room.id
      );
      if (roomChanged) {
        await this.rooms.changeStatus(existing.room_id, "available");
      }
    } else if (roomChanged || datesChanged) {
      if (roomChanged) {
        await this.rooms.changeStatus(existing.room_id, "available");
      }
      await this.syncRoomStatus(
        ctx,
        session,
        room.id,
        newStatus,
        updated.id,
        values.checkInDate
      );
      await this.log(ctx, session, {
        action: `Updated reservation ${updated.reservation_number}`,
        actionCode: ActivityActionCodes.RESERVATION_UPDATED,
        entityId: updated.id,
        metadata: {
          room_changed: roomChanged,
          dates_changed: datesChanged,
        },
      });
    } else {
      await this.log(ctx, session, {
        action: `Updated reservation ${updated.reservation_number}`,
        actionCode: ActivityActionCodes.RESERVATION_UPDATED,
        entityId: updated.id,
      });
    }

    await this.reconcileArrivalLifecycle(ctx, session, {
      trigger: "reservation_update",
    });

    const detail = await this.reservations.getById(updated.id);
    if (!detail) {
      throw new ServiceError("Failed to load updated reservation.", "INTERNAL", 500);
    }
    return mapDbReservationToReservation(detail);
  }

  async cancelReservation(
    ctx: ServiceContext,
    session: AuthSession,
    id: string,
    reason?: string
  ): Promise<Reservation> {
    if (!getReservationAccess(session).canCancel) {
      throw new ServiceError(
        "Forbidden: cannot cancel reservations.",
        "FORBIDDEN",
        403
      );
    }

    const existing = await this.resolveRow(id);

    if (existing.status === "checked_in") {
      throw new ServiceError(
        "Checked-in reservations must be checked out before cancellation.",
        "CONFLICT",
        409
      );
    }

    const cancelled = await this.reservations.cancel(existing.id, reason);

    await this.log(ctx, session, {
      action: `Cancelled reservation ${cancelled.reservation_number}`,
      actionCode: ActivityActionCodes.RESERVATION_CANCELLED,
      entityId: cancelled.id,
      metadata: { reason: reason ?? null },
    });

    await this.syncRoomStatus(
      ctx,
      session,
      existing.room_id,
      "cancelled",
      cancelled.id
    );

    await this.reconcileArrivalLifecycle(ctx, session, {
      trigger: "reservation_cancel",
    });

    if (
      existing.status === "confirmed" ||
      existing.status === "pending"
    ) {
      await this.guests.update(existing.guest_id, { guest_status: "reserved" });
    }

    const detail = await this.reservations.getById(cancelled.id);
    if (!detail) {
      throw new ServiceError("Failed to load cancelled reservation.", "INTERNAL", 500);
    }
    return mapDbReservationToReservation(detail);
  }

  /**
   * Single authoritative arrival lifecycle reconcile against Business Date.
   * Idempotent: only updates rooms whose physical status diverges from
   * roomStatusForReservation() for confirmed stays.
   */
  async syncArrivalRoomStatusesForBusinessDate(
    ctx: ServiceContext,
    session: AuthSession,
    businessDate: string,
    trigger: string = "business_date_arrival"
  ): Promise<{ reserved: number; released: number }> {
    const rows = await this.reservations.getAll();
    const confirmed = rows.filter((r) => r.status === "confirmed");

    let reserved = 0;
    let released = 0;

    for (const row of confirmed) {
      const target = this.roomStatusForReservation("confirmed", {
        checkInDate: row.check_in_date,
        businessDate,
      });
      if (!target) continue;

      const room = await this.rooms.getById(row.room_id);
      if (!room) continue;
      if (room.status === target) continue;
      if (!this.canApplyConfirmedRoomStatus(room.status, target)) continue;

      await this.rooms.changeStatus(row.room_id, target);
      await this.activityLogs.create({
        userId: ctx.userId || undefined,
        userName: session.fullName,
        action: `Room ${room.room_number} status ${room.status} → ${target} (arrival lifecycle reconcile)`,
        actionCode: ActivityActionCodes.ROOM_STATUS_CHANGED,
        module: "rooms",
        entityType: "room",
        entityId: row.room_id,
        metadata: {
          reservation_id: row.id,
          previous_status: room.status,
          new_status: target,
          check_in_date: row.check_in_date,
          business_date: businessDate,
          trigger,
          note: "Reservation Arrival Lifecycle — physical inventory only",
        },
      });

      if (target === "reserved") reserved += 1;
      else released += 1;
    }

    return { reserved, released };
  }

  /**
   * Reconcile all confirmed reservations for the current (or given) Business Date.
   * Shared entry point for create/update/cancel/confirm/check-in/Night Audit.
   */
  async reconcileArrivalLifecycle(
    ctx: ServiceContext,
    session: AuthSession,
    options?: { businessDate?: string; trigger?: string }
  ): Promise<{ reserved: number; released: number; businessDate: string }> {
    const businessDate =
      options?.businessDate ?? (await getCurrentBusinessDate());
    const result = await this.syncArrivalRoomStatusesForBusinessDate(
      ctx,
      session,
      businessDate,
      options?.trigger ?? "reconcile"
    );
    return { ...result, businessDate };
  }

  async listPendingCheckIns(
    _ctx: ServiceContext,
    session: AuthSession,
    asOfDate?: string
  ): Promise<Reservation[]> {
    this.requireOperationalView(session, ["check_in"]);
    const date = asOfDate ?? (await getCurrentBusinessDate());
    const rows = await this.reservations.findPendingCheckIns(date);
    return rows.map(mapDbReservationToReservation);
  }

  async listCheckedInReservations(
    _ctx: ServiceContext,
    session: AuthSession
  ): Promise<Reservation[]> {
    this.requireOperationalView(session, ["check_out"]);
    const rows = await this.reservations.findCheckedIn();
    return rows.map(mapDbReservationToReservation);
  }

  async getCheckInPageStats(
    ctx: ServiceContext,
    session: AuthSession,
    asOfDate?: string
  ): Promise<CheckInPageStats> {
    this.requireOperationalView(session, ["check_in"]);
    const date = asOfDate ?? (await getCurrentBusinessDate());
    const all = await this.reservations.getAll();
    const reservations = all.map(mapDbReservationToReservation);
    const pending = await this.listPendingCheckIns(ctx, session, date);

    return {
      todayArrivals: reservations.filter(
        (r) =>
          r.checkInDate === date &&
          r.status !== "cancelled" &&
          r.status !== "no_show"
      ).length,
      pendingCheckIns: pending.length,
      completedCheckInsToday: reservations.filter(
        (r) => r.checkInDate === date && r.status === "checked_in"
      ).length,
      walkInsToday: reservations.filter(
        (r) =>
          r.bookingSource === "walk_in" &&
          r.checkInDate === date &&
          r.status === "checked_in"
      ).length,
    };
  }

  async getCheckOutPageStats(
    _ctx: ServiceContext,
    session: AuthSession,
    asOfDate?: string
  ): Promise<CheckOutPageStats> {
    void _ctx;
    this.requireOperationalView(session, ["check_out"]);
    const date = asOfDate ?? (await getCurrentBusinessDate());
    const all = await this.reservations.getAll();
    const reservations = all.map(mapDbReservationToReservation);
    const checkedIn = reservations.filter((r) => r.status === "checked_in");
    const departuresToday = checkedIn.filter((r) => r.checkOutDate === date);

    const rooms = await this.rooms.getAll(false);
    const roomsAwaitingCleaning = rooms.filter(
      (r) => r.status === "cleaning"
    ).length;

    return {
      departuresToday: departuresToday.length,
      pendingCheckOuts: departuresToday.length,
      completedCheckOutsToday: reservations.filter(
        (r) =>
          (r.status === "checked_out" || r.status === "checked_out_early") &&
          resolveEffectiveCheckOutDate(r) === date
      ).length,
      roomsAwaitingCleaning,
    };
  }

  async completeCheckIn(
    ctx: ServiceContext,
    session: AuthSession,
    reservationId: string
  ): Promise<Reservation> {
    if (!getCheckInAccess(session).canProcess) {
      throw new ServiceError(
        "Forbidden: check_in.edit required to complete check-in.",
        "FORBIDDEN",
        403
      );
    }

    const row = await this.resolveRow(reservationId);
    if (row.status !== "confirmed") {
      throw new ServiceError(
        "Only confirmed reservations can be checked in.",
        "VALIDATION",
        400
      );
    }

    const previousStatus = row.status;
    const updated = await this.reservations.update(row.id, {
      status: "checked_in",
      ...this.statusTimestamps("checked_in", previousStatus),
    });

    await this.applyStatusTransition(
      ctx,
      session,
      row,
      previousStatus,
      updated,
      row.room_id
    );

    await this.reconcileArrivalLifecycle(ctx, session, {
      trigger: "reservation_check_in",
    });

    const detail = await this.reservations.getById(updated.id);
    if (!detail) {
      throw new ServiceError("Failed to load checked-in reservation.", "INTERNAL", 500);
    }

    if (this.folios) {
      await this.folios.integrateOnCheckIn(ctx, session, detail);
    }

    return mapDbReservationToReservation(detail);
  }

  async listActiveStays(
    _ctx: ServiceContext,
    session: AuthSession
  ): Promise<ActiveStay[]> {
    this.requireOperationalView(session, ["active_stays"]);
    const rows = await this.reservations.findCheckedIn();
    return buildActiveStaysFromReservations(rows);
  }

  async getStayPageStats(
    _ctx: ServiceContext,
    session: AuthSession,
    asOfDate?: string
  ): Promise<StayStats> {
    void _ctx;
    this.requireOperationalView(session, ["active_stays"]);
    const date = asOfDate ?? (await getCurrentBusinessDate());
    // Use repository reads directly so active_stays.view does not need
    // listReservations() → reservations.view (management browse).
    const checkedInRows = await this.reservations.findCheckedIn();
    const stays = buildActiveStaysFromReservations(checkedInRows);
    const reservations = (await this.reservations.getAll()).map(
      mapDbReservationToReservation
    );
    return computeStayStats(stays, reservations, date);
  }

  async completeCheckOutWithSettlement(
    ctx: ServiceContext,
    session: AuthSession,
    reservationId: string,
    paymentService: IPaymentService,
    payment?: PaymentFormValues
  ): Promise<Reservation> {
    if (!getCheckOutAccess(session).canProcess) {
      throw new ServiceError(
        "Forbidden: check_out.edit required to complete check-out.",
        "FORBIDDEN",
        403
      );
    }

    const row = await this.resolveRow(reservationId);

    if (row.status === "checked_out") {
      return this.completeCheckOut(ctx, session, reservationId);
    }

    if (row.status !== "checked_in") {
      throw new ServiceError(
        "Only checked-in reservations can be checked out.",
        "VALIDATION",
        400
      );
    }

    if (this.folios) {
      await this.folios.assertCheckoutAllowed(ctx, session, reservationId);
    }

    const paymentAmount = payment ? roundCurrency(payment.amount) : 0;
    if (paymentAmount > 0) {
      if (!payment) {
        throw new ServiceError(
          "Payment details are required to settle the outstanding balance.",
          "VALIDATION",
          400
        );
      }
      const idempotencyKey =
        payment.idempotencyKey?.trim() ||
        buildProgrammaticPaymentIdempotencyKey("checkout", reservationId);

      await paymentService.create(ctx, session, {
        ...payment,
        guestId: payment.guestId || row.guest_id,
        reservationId: row.id,
        amount: paymentAmount,
        idempotencyKey,
      });
    }

    return this.completeCheckOut(ctx, session, reservationId);
  }

  async completeCheckOut(
    ctx: ServiceContext,
    session: AuthSession,
    reservationId: string
  ): Promise<Reservation> {
    if (!getCheckOutAccess(session).canProcess) {
      throw new ServiceError(
        "Forbidden: check_out.edit required to complete check-out.",
        "FORBIDDEN",
        403
      );
    }

    const row = await this.resolveRow(reservationId);

    if (row.status === "checked_out") {
      if (this.folios) {
        await this.folios.integrateOnCheckOut(ctx, session, reservationId);
      }
      const detail = await this.reservations.getById(row.id);
      if (!detail) {
        throw new ServiceError("Failed to load checked-out reservation.", "INTERNAL", 500);
      }
      return mapDbReservationToReservation(detail);
    }

    if (row.status !== "checked_in") {
      throw new ServiceError(
        "Only checked-in reservations can be checked out.",
        "VALIDATION",
        400
      );
    }

    if (this.folios) {
      await this.folios.assertCheckoutAllowed(ctx, session, reservationId);
    }

    const previousStatus = row.status;
    const updated = await this.reservations.update(row.id, {
      status: "checked_out",
      ...this.statusTimestamps("checked_out", previousStatus),
    });

    await this.applyStatusTransition(
      ctx,
      session,
      row,
      previousStatus,
      updated,
      row.room_id
    );

    const detail = await this.reservations.getById(updated.id);
    if (!detail) {
      throw new ServiceError("Failed to load checked-out reservation.", "INTERNAL", 500);
    }

    await this.recordGuestCompletedStayIfNeeded(
      previousStatus,
      row.guest_id,
      Number(detail.amount_paid)
    );

    if (this.folios) {
      await this.folios.integrateOnCheckOut(ctx, session, reservationId);
    }

    return mapDbReservationToReservation(detail);
  }

  async previewEarlyCheckOut(
    _ctx: ServiceContext,
    session: AuthSession,
    reservationId: string,
    actualCheckOutDate: string = getTodayDateString()
  ): Promise<EarlyCheckOutPreview> {
    if (!getCheckOutAccess(session).canProcess) {
      throw new ServiceError(
        "Forbidden: check_out.edit required.",
        "FORBIDDEN",
        403
      );
    }

    const row = await this.resolveRow(reservationId);
    if (row.status !== "checked_in") {
      throw new ServiceError(
        "Only checked-in reservations can use early check-out.",
        "VALIDATION",
        400
      );
    }

    if (
      !canEarlyCheckOut(
        row.status,
        row.check_in_date,
        row.check_out_date,
        actualCheckOutDate
      )
    ) {
      throw new ServiceError(
        "Guest is not eligible for early check-out on this date.",
        "VALIDATION",
        400
      );
    }

    const rates = this.resolveSnapshotRates(row);

    const computation = computeEarlyCheckout({
      checkInDate: row.check_in_date,
      scheduledCheckOutDate: row.check_out_date,
      actualCheckOutDate,
      originalNights: row.number_of_nights,
      totalAmount: Number(row.total_amount),
      roomRate: Number(row.room_rate),
      amountPaid: Number(row.amount_paid),
      taxRate: rates.taxRate,
      serviceChargeRate: rates.serviceChargeRate,
    });

    const guest = row.guest;
    const room = row.room;

    return {
      reservationId: row.id,
      reservationNumber: row.reservation_number,
      guestName: guest.full_name,
      roomNumber: room.room_number,
      originalCheckOutDate: row.check_out_date,
      actualCheckOutDate,
      originalNights: computation.originalNights,
      actualNights: computation.actualNights,
      unusedNights: computation.unusedNights,
      refundAmount: computation.refundAmount,
      roomRate: Number(row.room_rate),
      totalAmount: Number(row.total_amount),
      amountPaid: Number(row.amount_paid),
    };
  }

  async completeEarlyCheckOut(
    ctx: ServiceContext,
    session: AuthSession,
    reservationId: string,
    input: EarlyCheckOutInput,
    paymentService: IPaymentService,
    payments: IPaymentRepository
  ): Promise<Reservation> {
    this.earlyCheckoutInstrumentation = { payments };

    try {
      logEarlyCheckoutPhase("ENTER early checkout", reservationId, {
        input,
        userId: ctx.userId,
        userName: session.fullName,
      });

      const authorizationResult = await runEarlyCheckoutPhase(
        "authorize",
        reservationId,
        async () => {
        // ── Phase 1: Authorize before any financial mutation ──────────────
        if (!getCheckOutAccess(session).canProcess) {
          throw new ServiceError(
            "Forbidden: check_out.edit required to complete early check-out.",
            "FORBIDDEN",
            403
          );
        }

        const trimmedReason = input.reason.trim();
        if (!trimmedReason) {
          throw new ServiceError("Early check-out reason is required.", "VALIDATION", 400);
        }

        const actualCheckOutDate =
          input.actualCheckOutDate?.trim() || getTodayDateString();
        const row = await this.resolveRow(reservationId);

        if (row.status === "checked_out_early") {
          const completed = await this.reservations.getById(row.id);
          if (!completed) {
            throw new ServiceError("Failed to load early check-out reservation.", "INTERNAL", 500);
          }
          return {
            completed: mapDbReservationToReservation(completed),
          };
        }

        if (row.status !== "checked_in") {
          throw new ServiceError(
            "Only checked-in reservations can use early check-out.",
            "VALIDATION",
            400
          );
        }

        if (
          !canEarlyCheckOut(
            row.status,
            row.check_in_date,
            row.check_out_date,
            actualCheckOutDate
          )
        ) {
          throw new ServiceError(
            "Guest is not eligible for early check-out on this date.",
            "VALIDATION",
            400
          );
        }

        const rates = this.resolveSnapshotRates(row);
        const computation = computeEarlyCheckout({
          checkInDate: row.check_in_date,
          scheduledCheckOutDate: row.check_out_date,
          actualCheckOutDate,
          originalNights: row.number_of_nights,
          totalAmount: Number(row.total_amount),
          roomRate: Number(row.room_rate),
          amountPaid: Number(row.amount_paid),
          taxRate: rates.taxRate,
          serviceChargeRate: rates.serviceChargeRate,
        });

        const refundAmount = computation.refundAmount;
        let paymentRecord: Awaited<
          ReturnType<IPaymentRepository["getByReservationId"]>
        > = null;

        if (refundAmount > 0) {
          const paymentAccess = getPaymentAccess(session);
          const checkoutAccess = getCheckOutAccess(session);
          if (!paymentAccess.canRefund && !checkoutAccess.canProcess) {
            throw new ServiceError(
              "Forbidden: payments.manage or check_out.edit required to process early check-out refund.",
              "FORBIDDEN",
              403
            );
          }

          paymentRecord = await payments.getByReservationId(row.id);
          if (!paymentRecord) {
            throw new ServiceError(
              "Payment record required to process early check-out refund.",
              "VALIDATION",
              400
            );
          }
        }

        const paymentTransactions =
          paymentRecord != null
            ? await payments.getTransactions(paymentRecord.id)
            : [];
        const progress = this.folios
          ? await this.folios.detectEarlyCheckoutFinancialProgress(
              row.id,
              paymentTransactions,
              paymentRecord?.id ?? null,
              refundAmount > 0
            )
          : {
              folioAdjustmentPosted: false,
              refundPosted: false,
              folioClosed: false,
              hasOpenFolio: false,
            };

        return {
          trimmedReason,
          actualCheckOutDate,
          row,
          computation,
          refundAmount,
          paymentRecord,
          progress,
          previousStatus: row.status,
          scheduledCheckOut: row.check_out_date,
          notes: input.notes?.trim() || null,
        };
      },
      {
        query: "reservations.select, payments.select, payment_transactions.select",
      },
      this.earlyCheckoutStateAfterPhase("authorize", reservationId)
    );

    if ("completed" in authorizationResult) {
      const completed = authorizationResult.completed;
      if (!completed) {
        throw new ServiceError("Failed to load early check-out reservation.", "INTERNAL", 500);
      }
      logEarlyCheckoutPhase("return success", reservationId, {
        path: "already checked_out_early",
      });
      await this.logEarlyCheckoutOperationalStateSnapshot("return success", reservationId);
      return completed;
    }

    const {
      trimmedReason,
      actualCheckOutDate,
      row,
      computation,
      refundAmount,
      paymentRecord,
      progress,
      previousStatus,
      scheduledCheckOut,
      notes,
    } = authorizationResult;

    // ── Phase 2: Folio accommodation revision (idempotent) ────────────────
    await runEarlyCheckoutPhase(
      "adjustment",
      row.id,
      async () => {
        if (this.folios && !progress.folioAdjustmentPosted) {
          const creditAmount = await this.resolveEarlyCheckoutFolioCredit(
            row.id,
            computation.actualTotal,
            roundCurrency(Number(row.total_amount))
          );
          if (creditAmount > 0) {
            await this.folios.integrateEarlyCheckoutAdjustment(
              ctx,
              session,
              row.id,
              creditAmount,
              row.reservation_number,
              trimmedReason
            );
          }
        }
      },
      {
        query: "guest_folios.select, folio_entries.insert",
        skipped: progress.folioAdjustmentPosted,
      },
      this.earlyCheckoutStateAfterPhase("adjustment", row.id)
    );

    // ── Phase 3: Cash refund when guest overpaid (idempotent key) ─────────
    await runEarlyCheckoutPhase(
      "refund",
      row.id,
      async () => {
        if (refundAmount > 0 && paymentRecord && !progress.refundPosted) {
          const refundReason = `Early Check-Out: ${trimmedReason}`;
          const refundMethod: TransactionPaymentMethod =
            paymentRecord.method === "mixed" ? "cash" : paymentRecord.method;
          await paymentService.refund(ctx, session, paymentRecord.id, {
            amount: refundAmount,
            method: refundMethod,
            reason: refundReason,
            notes: notes ?? "",
            idempotencyKey: buildProgrammaticRefundIdempotencyKey(
              "early_checkout",
              paymentRecord.id
            ),
            authorizedByCheckout: true,
          });
        }
      },
      {
        paymentId: paymentRecord?.id,
        refundAmount,
        query: "shms_commit_payment_refund, payment_transactions.insert",
        skipped: refundAmount <= 0 || !paymentRecord || progress.refundPosted,
      },
      this.earlyCheckoutStateAfterPhase("refund", row.id)
    );

    // ── Phase 4: Assert checkout allowed while folio remains open ─────────
    await runEarlyCheckoutPhase(
      "payment sync",
      row.id,
      async () => {
        if (this.folios) {
          await this.folios.assertCheckoutAllowed(ctx, session, row.id);
          await this.folios.syncReservationSettlement(row.id);
        }
      },
      {
        query: "guest_folios.select, reservations.update, payments.update",
      },
      this.earlyCheckoutStateAfterPhase("payment sync", row.id)
    );

    // ── Phase 5: Commit reservation checkout state (before folio close) ───
    const updated = await runEarlyCheckoutPhase(
      "reservation.update",
      row.id,
      async () =>
        this.reservations.update(row.id, {
          status: "checked_out_early",
          number_of_nights: computation.actualNights,
          subtotal: computation.actualSubtotal,
          taxes: computation.actualTaxes,
          service_charge: computation.actualServiceCharge,
          total_amount: computation.actualTotal,
          balance: computation.actualBalance,
          original_check_out_date: scheduledCheckOut,
          actual_check_out_date: actualCheckOutDate,
          early_checkout_reason: trimmedReason,
          early_checkout_notes: notes,
          early_checkout_refund_amount: refundAmount,
          ...this.statusTimestamps("checked_out_early", previousStatus),
        }),
      {
        query: "reservations.update",
        status: "checked_out_early",
        actualCheckOutDate,
      },
      this.earlyCheckoutStateAfterPhase("reservation.update", row.id)
    );

    await runEarlyCheckoutPhase(
      "applyStatusTransition",
      row.id,
      async () => {
        await this.applyStatusTransition(
          ctx,
          session,
          row,
          previousStatus,
          updated,
          row.room_id
        );
      },
      {
        previousStatus,
        nextStatus: updated.status,
        roomId: row.room_id,
      },
      this.earlyCheckoutStateAfterPhase("applyStatusTransition", row.id)
    );

    // ── Phase 6: Close folio only after reservation is checked out ───────
    await runEarlyCheckoutPhase(
      "integrateOnCheckOut",
      row.id,
      async () => {
        if (this.folios) {
          await this.folios.integrateOnCheckOut(ctx, session, row.id);
        }
      },
      {
        query: "guest_folios.select/update",
      },
      this.earlyCheckoutStateAfterPhase("integrateOnCheckOut", row.id)
    );

    // ── Phase 7: Align payment ledger with final shortened stay totals ────
    await runEarlyCheckoutPhase(
      "payment sync",
      row.id,
      async () => {
        await this.syncPaymentLedgerAfterTotalChange(
          row.id,
          computation.actualTotal,
          payments
        );
      },
      {
        query: "payments.select/update, payment_transactions.select, reservations.update",
        totalAmount: computation.actualTotal,
      },
      this.earlyCheckoutStateAfterPhase("payment sync", row.id)
    );

    await runEarlyCheckoutPhase(
      "activity log",
      row.id,
      async () => {
        await this.log(ctx, session, {
          action: `Early check-out ${updated.reservation_number}`,
          actionCode: ActivityActionCodes.RESERVATION_EARLY_CHECKOUT,
          entityId: updated.id,
          metadata: {
            reservation_number: updated.reservation_number,
            guest: row.guest.full_name,
            room: row.room.room_number,
            unused_nights: computation.unusedNights,
            refund_amount: refundAmount,
            reason: trimmedReason,
            original_check_out_date: scheduledCheckOut,
            actual_check_out_date: actualCheckOutDate,
            recovered: progress.folioAdjustmentPosted || progress.refundPosted,
          },
        });
      },
      {
        query: "activity_logs.insert",
        actionCode: ActivityActionCodes.RESERVATION_EARLY_CHECKOUT,
      },
      this.earlyCheckoutStateAfterPhase("activity log", row.id)
    );

    const detail = await runEarlyCheckoutPhase(
      "return success",
      row.id,
      async () => {
        const detail = await this.reservations.getById(updated.id);
        if (!detail) {
          throw new ServiceError("Failed to load early check-out reservation.", "INTERNAL", 500);
        }

        await this.recordGuestCompletedStayIfNeeded(
          previousStatus,
          row.guest_id,
          Number(detail.amount_paid)
        );

        return detail;
      },
      {
        query: "reservations.select, guests.update",
      },
      this.earlyCheckoutStateAfterPhase("return success", row.id)
    );

      return mapDbReservationToReservation(detail);
    } finally {
      this.earlyCheckoutInstrumentation = null;
    }
  }

  async previewLateCheckOut(
    _ctx: ServiceContext,
    session: AuthSession,
    reservationId: string,
    policy: CheckoutPolicy,
    actualCheckoutTime: string = getCurrentTimeString(),
    complimentary = false
  ): Promise<LateCheckOutPreview> {
    if (!getCheckOutAccess(session).canProcess) {
      throw new ServiceError(
        "Forbidden: check_out.edit required.",
        "FORBIDDEN",
        403
      );
    }

    const row = await this.resolveRow(reservationId);
    const asOfDate = await getCurrentBusinessDate();

    if (row.status !== "checked_in") {
      throw new ServiceError(
        "Only checked-in reservations can use late check-out.",
        "VALIDATION",
        400
      );
    }

    if (
      !canLateCheckOut(
        row.status,
        row.check_out_date,
        asOfDate,
        actualCheckoutTime,
        policy.checkOutTime
      )
    ) {
      throw new ServiceError(
        "Guest is not eligible for late check-out at this time.",
        "VALIDATION",
        400
      );
    }

    const roomRate = Number(row.room_rate);
    const resolution = resolveLateCheckoutWaiver({
      policy,
      actualCheckoutTime,
      roomRate,
      requestedComplimentary: Boolean(complimentary),
      canWaive: sessionHasPermission(session, "check_out", "waive_late_checkout"),
      mode: "preview",
    });

    return {
      reservationId: row.id,
      reservationNumber: row.reservation_number,
      guestName: row.guest.full_name,
      guestId: row.guest_id,
      roomNumber: row.room.room_number,
      scheduledCheckOutDate: row.check_out_date,
      policyCheckOutTime: policy.checkOutTime,
      actualCheckoutTime,
      lateCheckoutFee: resolution.fee,
      hoursLate: resolution.hoursLate,
      policyType: resolution.policyType,
      policyLabel: lateCheckoutPolicyLabel(resolution.policyType),
      roomRate,
      balance: Number(row.balance),
      totalAmount: Number(row.total_amount),
      complimentary: resolution.complimentary,
    };
  }

  async completeLateCheckOut(
    ctx: ServiceContext,
    session: AuthSession,
    reservationId: string,
    input: LateCheckOutInput,
    policy: CheckoutPolicy,
    paymentService: IPaymentService,
    payments: IPaymentRepository
  ): Promise<Reservation> {
    if (!getCheckOutAccess(session).canProcess) {
      throw new ServiceError(
        "Forbidden: check_out.edit required to complete late check-out.",
        "FORBIDDEN",
        403
      );
    }

    const trimmedReason = input.reason.trim();
    if (!trimmedReason) {
      throw new ServiceError("Late check-out reason is required.", "VALIDATION", 400);
    }

    const actualCheckoutTime = input.actualCheckoutTime.trim() || getCurrentTimeString();
    const asOfDate = await getCurrentBusinessDate();
    const row = await this.resolveRow(reservationId);

    if (row.status !== "checked_in") {
      throw new ServiceError(
        "Only checked-in reservations can use late check-out.",
        "VALIDATION",
        400
      );
    }

    if (
      !canLateCheckOut(
        row.status,
        row.check_out_date,
        asOfDate,
        actualCheckoutTime,
        policy.checkOutTime
      )
    ) {
      throw new ServiceError(
        "Guest is not eligible for late check-out at this time.",
        "VALIDATION",
        400
      );
    }

    const roomRate = Number(row.room_rate);
    let resolution;
    try {
      resolution = resolveLateCheckoutWaiver({
        policy,
        actualCheckoutTime,
        roomRate,
        requestedComplimentary: Boolean(input.complimentary),
        canWaive: sessionHasPermission(session, "check_out", "waive_late_checkout"),
        mode: "complete",
      });
    } catch (error) {
      if (error instanceof LateCheckoutWaiverForbidden) {
        throw new ServiceError(error.message, "FORBIDDEN", 403);
      }
      throw error;
    }
    const complimentary = resolution.complimentary;
    const fee = resolution.fee;

    if (!complimentary && fee <= 0) {
      throw new ServiceError("Late check-out fee must be greater than zero.", "VALIDATION", 400);
    }

    const notes = input.notes?.trim() || null;
    const lateCheckoutAt = combineDateAndTime(asOfDate, actualCheckoutTime);
    const previousStatus = row.status;

    if (!complimentary && fee > 0) {
      if (this.folios) {
        await this.folios.integrateLateCheckoutFee(
          ctx,
          session,
          row.id,
          fee,
          trimmedReason
        );
      } else {
        const newTotal = roundCurrency(Number(row.total_amount) + fee);
        const newBalance = roundCurrency(Number(row.balance) + fee);
        await this.reservations.update(row.id, {
          total_amount: newTotal,
          balance: newBalance,
        });
        await this.syncPaymentLedgerAfterTotalChange(row.id, newTotal, payments);
      }

      await paymentService.create(ctx, session, {
        reservationId: row.id,
        guestId: row.guest_id,
        amount: fee,
        method: input.paymentMethod,
        referenceNumber: "",
        notes: `Late Check-Out: ${trimmedReason}${notes ? ` — ${notes}` : ""}`,
        idempotencyKey: buildProgrammaticPaymentIdempotencyKey(
          "late_checkout",
          row.id
        ),
      });
    }

    await this.finalizeCheckedInCheckout(ctx, session, row.id);

    const updated = await this.reservations.update(row.id, {
      status: "checked_out",
      late_checkout_fee: fee,
      late_checkout_reason: trimmedReason,
      late_checkout_notes: notes,
      late_checkout_at: lateCheckoutAt,
      late_checkout_complimentary: complimentary,
      late_checkout_hours_late: resolution.hoursLate,
      late_checkout_policy_type: resolution.policyType,
      ...this.statusTimestamps("checked_out", previousStatus),
    });

    await this.applyStatusTransition(
      ctx,
      session,
      row,
      previousStatus,
      updated,
      row.room_id
    );

    await this.log(ctx, session, {
      action: `Late check-out ${updated.reservation_number}`,
      actionCode: ActivityActionCodes.RESERVATION_LATE_CHECKOUT,
      entityId: updated.id,
      metadata: buildLateCheckoutActivityMetadata({
        reservationNumber: updated.reservation_number,
        guest: row.guest.full_name,
        room: row.room.room_number,
        resolution,
        reason: trimmedReason,
        actualCheckoutTime,
        lateCheckoutAt,
      }),
    });

    const detail = await this.reservations.getById(updated.id);
    if (!detail) {
      throw new ServiceError("Failed to load late check-out reservation.", "INTERNAL", 500);
    }

    await this.recordGuestCompletedStayIfNeeded(
      previousStatus,
      row.guest_id,
      Number(detail.amount_paid)
    );

    return mapDbReservationToReservation(detail);
  }

  async previewExtendStay(
    _ctx: ServiceContext,
    session: AuthSession,
    reservationId: string,
    newCheckOutDate: string
  ): Promise<ExtendStayPreview> {
    this.requireStayOperations(session);
    const row = await this.resolveRow(reservationId);

    if (!canExtendStay(row.status, row.check_out_date, newCheckOutDate)) {
      throw new ServiceError(
        "Only checked-in stays can be extended to a later checkout date.",
        "VALIDATION",
        400
      );
    }

    const rates = this.resolveSnapshotRates(row);

    const computation = computeStayExtension({
      checkInDate: row.check_in_date,
      currentCheckOutDate: row.check_out_date,
      newCheckOutDate,
      roomRate: Number(row.room_rate),
      currentTotalAmount: Number(row.total_amount),
      amountPaid: Number(row.amount_paid),
      taxRate: rates.taxRate,
      serviceChargeRate: rates.serviceChargeRate,
    });

    const availability = await this.resolveExtendStayAvailability(
      row.room_id,
      row.check_out_date,
      newCheckOutDate,
      row.id
    );

    return {
      reservationId: row.id,
      reservationNumber: row.reservation_number,
      guestName: row.guest.full_name,
      roomNumber: row.room.room_number,
      currentCheckOutDate: row.check_out_date,
      newCheckOutDate,
      currentNights: computation.currentNights,
      newNights: computation.newNights,
      extraNights: computation.extraNights,
      currentTotal: Number(row.total_amount),
      newTotal: computation.newTotal,
      extraAmount: computation.extraAmount,
      amountPaid: Number(row.amount_paid),
      paymentRequired: computation.paymentRequired,
      extensionAvailable: availability.extensionAvailable,
      availabilityMessage: availability.availabilityMessage,
    };
  }

  async completeExtendStay(
    ctx: ServiceContext,
    session: AuthSession,
    reservationId: string,
    input: ExtendStayInput,
    paymentService: IPaymentService,
    payments: IPaymentRepository
  ): Promise<Reservation> {
    this.requireStayOperations(session);

    const newCheckOutDate = input.newCheckOutDate.trim();
    const row = await this.resolveRow(reservationId);

    if (!canExtendStay(row.status, row.check_out_date, newCheckOutDate)) {
      throw new ServiceError(
        "Only checked-in stays can be extended to a later checkout date.",
        "VALIDATION",
        400
      );
    }

    await this.assertExtendStayAvailable(
      row.room_id,
      row.check_out_date,
      newCheckOutDate,
      row.id
    );

    const rates = this.resolveSnapshotRates(row);

    const computation = computeStayExtension({
      checkInDate: row.check_in_date,
      currentCheckOutDate: row.check_out_date,
      newCheckOutDate,
      roomRate: Number(row.room_rate),
      currentTotalAmount: Number(row.total_amount),
      amountPaid: Number(row.amount_paid),
      taxRate: rates.taxRate,
      serviceChargeRate: rates.serviceChargeRate,
    });

    const notes = input.notes?.trim() || null;
    const extendedAt = new Date().toISOString();
    const existingHistory = Array.isArray(row.stay_extension_history)
      ? [...row.stay_extension_history]
      : [];

    existingHistory.push({
      from_checkout: row.check_out_date,
      to_checkout: newCheckOutDate,
      extra_nights: computation.extraNights,
      extra_amount: computation.extraAmount,
      notes,
      extended_at: extendedAt,
    });

    if (this.folios) {
      if (computation.extraAmount > 0) {
        await this.folios.integrateStayExtensionCharge(
          ctx,
          session,
          row.id,
          computation.extraAmount,
          computation.extraNights,
          notes
        );
      } else {
        await this.folios.syncReservationSettlement(row.id);
      }
    }

    await this.reservations.update(row.id, {
      check_out_date: newCheckOutDate,
      number_of_nights: computation.newNights,
      subtotal: computation.newSubtotal,
      taxes: computation.newTaxes,
      service_charge: computation.newServiceCharge,
      ...(this.folios
        ? {}
        : {
            total_amount: computation.newTotal,
            balance: computation.newBalance,
          }),
      stay_extension_history: existingHistory,
    });

    if (!this.folios) {
      await this.syncPaymentLedgerAfterTotalChange(
        row.id,
        computation.newTotal,
        payments
      );
    }

    if (
      computation.extraAmount > 0 &&
      input.recordPayment !== false &&
      input.paymentMethod
    ) {
      await paymentService.create(ctx, session, {
        reservationId: row.id,
        guestId: row.guest_id,
        amount: computation.extraAmount,
        method: input.paymentMethod,
        referenceNumber: "",
        notes: `Stay extension${notes ? ` — ${notes}` : ""}`,
        idempotencyKey: buildProgrammaticPaymentIdempotencyKey(
          "extend_stay",
          row.id,
          newCheckOutDate
        ),
      });
    }

    await this.log(ctx, session, {
      action: `Extended stay ${row.reservation_number}`,
      actionCode: ActivityActionCodes.RESERVATION_EXTEND_STAY,
      entityId: row.id,
      metadata: {
        reservation_number: row.reservation_number,
        guest: row.guest.full_name,
        room: row.room.room_number,
        old_checkout: row.check_out_date,
        new_checkout: newCheckOutDate,
        extra_nights: computation.extraNights,
        extra_amount: computation.extraAmount,
      },
    });

    const detail = await this.reservations.getById(row.id);
    if (!detail) {
      throw new ServiceError("Failed to load extended reservation.", "INTERNAL", 500);
    }
    return mapDbReservationToReservation(detail);
  }

  async previewRoomMove(
    ctx: ServiceContext,
    session: AuthSession,
    reservationId: string,
    newRoomNumber?: string
  ): Promise<RoomMovePreview> {
    this.requireStayOperations(session);
    const row = await this.resolveRow(reservationId);

    if (!canMoveRoom(row.status)) {
      throw new ServiceError(
        "Only checked-in guests can be moved to another room.",
        "VALIDATION",
        400
      );
    }

    const available = await this.checkAvailability(ctx, session, {
      checkIn: row.check_in_date,
      checkOut: row.check_out_date,
      excludeReservationId: row.id,
    });

    const options = available
      .filter((room) => room.roomNumber !== row.room.room_number)
      .map((room) => ({
        roomNumber: room.roomNumber,
        roomTypeName: room.roomTypeName,
        floorLabel: room.floorLabel,
        nightlyRate: room.nightlyRate,
      }));

    const selected =
      newRoomNumber?.trim() ||
      options[0]?.roomNumber ||
      row.room.room_number;
    const newRoom = await this.resolveRoom(selected);
    const { totalAmount } = this.computeFinancials(
        Number(newRoom.room_type.default_price),
        row.check_in_date,
        row.check_out_date,
        {
          subtotal: Number(row.subtotal),
          taxes: Number(row.taxes),
          serviceCharge: Number(row.service_charge),
        }
      );
    const priceDifference = computeRoomMovePriceDifference(
      Number(row.total_amount),
      totalAmount
    );

    return {
      reservationId: row.id,
      reservationNumber: row.reservation_number,
      guestName: row.guest.full_name,
      currentRoomNumber: row.room.room_number,
      currentRoomTypeName: row.room_type.name,
      currentFloorLabel: resolveFloorLabel(row.room),
      newRoomNumber: newRoom.room_number,
      newRoomTypeName: newRoom.room_type.name,
      newFloorLabel: resolveFloorLabel(newRoom),
      newNightlyRate: Number(newRoom.room_type.default_price),
      priceDifference,
      availableRooms: options,
    };
  }

  async completeRoomMove(
    ctx: ServiceContext,
    session: AuthSession,
    reservationId: string,
    input: RoomMoveInput,
    paymentService: IPaymentService,
    payments: IPaymentRepository
  ): Promise<Reservation> {
    this.requireStayOperations(session);

    const trimmedReason = input.reason.trim();
    if (!trimmedReason) {
      throw new ServiceError("Room move reason is required.", "VALIDATION", 400);
    }

    const row = await this.resolveRow(reservationId);
    if (!canMoveRoom(row.status)) {
      throw new ServiceError(
        "Only checked-in guests can be moved to another room.",
        "VALIDATION",
        400
      );
    }

    const newRoom = await this.resolveRoom(input.newRoomNumber.trim());
    if (newRoom.id === row.room_id) {
      throw new ServiceError("Guest is already assigned to this room.", "VALIDATION", 400);
    }

    await this.assertRoomAvailable(
      newRoom.id,
      row.check_in_date,
      row.check_out_date,
      row.id
    );

    const oldRoomId = row.room_id;
    const oldRoomNumber = row.room.room_number;
    const newRate = Number(newRoom.room_type.default_price);
    const { numberOfNights, subtotal, taxes, serviceCharge, totalAmount } =
      this.computeFinancials(newRate, row.check_in_date, row.check_out_date, {
        subtotal: Number(row.subtotal),
        taxes: Number(row.taxes),
        serviceCharge: Number(row.service_charge),
      });
    const priceDifference = computeRoomMovePriceDifference(
      Number(row.total_amount),
      totalAmount
    );
    const newBalance = roundCurrency(totalAmount - Number(row.amount_paid));
    const notes = input.notes?.trim() || null;
    const movedAt = new Date().toISOString();
    const existingHistory = Array.isArray(row.room_move_history)
      ? [...row.room_move_history]
      : [];

    existingHistory.push({
      from_room: oldRoomNumber,
      to_room: newRoom.room_number,
      reason: trimmedReason,
      notes,
      price_difference: priceDifference,
      moved_at: movedAt,
    });

    if (this.folios) {
      if (priceDifference > 0) {
        await this.folios.integrateRoomMoveAdjustment(
          ctx,
          session,
          row.id,
          priceDifference,
          "debit",
          trimmedReason
        );
      } else if (priceDifference < 0) {
        await this.folios.integrateRoomMoveAdjustment(
          ctx,
          session,
          row.id,
          Math.abs(priceDifference),
          "credit",
          trimmedReason
        );
      } else {
        await this.folios.syncReservationSettlement(row.id);
      }
    }

    await this.reservations.update(row.id, {
      room_id: newRoom.id,
      room_type_id: newRoom.room_type_id,
      room_rate: newRate,
      number_of_nights: numberOfNights,
      subtotal,
      taxes,
      service_charge: serviceCharge,
      ...(this.folios
        ? {}
        : {
            total_amount: totalAmount,
            balance: newBalance,
          }),
      room_move_history: existingHistory,
    });

    if (!this.folios) {
      await this.syncPaymentLedgerAfterTotalChange(row.id, totalAmount, payments);
    }

    if (priceDifference > 0 && input.paymentMethod) {
      await paymentService.create(ctx, session, {
        reservationId: row.id,
        guestId: row.guest_id,
        amount: priceDifference,
        method: input.paymentMethod,
        referenceNumber: "",
        notes: `Room move upgrade: ${trimmedReason}${notes ? ` — ${notes}` : ""}`,
        idempotencyKey: buildProgrammaticPaymentIdempotencyKey(
          "room_move",
          row.id,
          newRoom.room_number
        ),
      });
    } else if (priceDifference < 0) {
      const payment = await payments.getByReservationId(row.id);
      if (!payment) {
        throw new ServiceError(
          "Payment record required to process room move refund.",
          "VALIDATION",
          400
        );
      }
      const refundMethod: TransactionPaymentMethod =
        payment.method === "mixed" ? "cash" : payment.method;
      await paymentService.refund(ctx, session, payment.id, {
        amount: Math.abs(priceDifference),
        method: refundMethod,
        reason: `Room Move: ${trimmedReason}`,
        notes: notes ?? "",
        idempotencyKey: buildProgrammaticRefundIdempotencyKey(
          "room_move",
          payment.id,
          `${newRoom.room_number}:${Math.abs(priceDifference)}`
        ),
      });
    }

    await this.rooms.changeStatus(oldRoomId, "cleaning");
    await this.rooms.changeStatus(newRoom.id, "occupied");

    await this.log(ctx, session, {
      action: `Moved guest ${row.reservation_number} ${oldRoomNumber} → ${newRoom.room_number}`,
      actionCode: ActivityActionCodes.RESERVATION_ROOM_MOVE,
      entityId: row.id,
      metadata: {
        reservation_number: row.reservation_number,
        guest: row.guest.full_name,
        old_room: oldRoomNumber,
        new_room: newRoom.room_number,
        reason: trimmedReason,
        price_difference: priceDifference,
      },
    });

    const detail = await this.reservations.getById(row.id);
    if (!detail) {
      throw new ServiceError("Failed to load moved reservation.", "INTERNAL", 500);
    }
    return mapDbReservationToReservation(detail);
  }
}
