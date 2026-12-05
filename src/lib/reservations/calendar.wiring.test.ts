import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

function readSrc(relativePath: string): string {
  return readFileSync(path.join(process.cwd(), relativePath), "utf8");
}

describe("reservations calendar wiring", () => {
  it("adds Reservations Calendar under reservations navigation", () => {
    const source = readSrc("src/config/navigation.ts");
    assert.equal(source.includes("Reservations Calendar"), true);
    assert.equal(
      source.includes('href: "/dashboard/reservations/calendar"'),
      true
    );
    assert.equal(source.includes('permission: "reservations"'), true);
  });

  it("exposes listForCalendar on the reservation repository and service", () => {
    const repo = readSrc("src/repositories/reservation.repository.ts");
    const impl = readSrc(
      "src/repositories/supabase/reservation.repository.ts"
    );
    const service = readSrc("src/services/reservation.service.ts");
    assert.equal(repo.includes("listForCalendar"), true);
    assert.equal(impl.includes("async listForCalendar"), true);
    assert.equal(service.includes("listReservationsForCalendar"), true);
    assert.equal(impl.includes(".lt(\"check_in_date\""), true);
    assert.equal(impl.includes(".gt(\"check_out_date\""), true);
  });

  it("calendar page requires reservation view access", () => {
    const loader = readSrc(
      "src/features/reservations/load-reservations-calendar-page.ts"
    );
    assert.equal(loader.includes("getReservationAccess"), true);
    assert.equal(loader.includes("canView"), true);
    assert.equal(loader.includes("ACCESS_DENIED_PATH"), true);
  });

  it("does not depend on Night Audit for calendar data", () => {
    const loader = readSrc(
      "src/features/reservations/load-reservations-calendar-page.ts"
    );
    const impl = readSrc(
      "src/repositories/supabase/reservation.repository.ts"
    );
    assert.equal(loader.includes("NightAudit"), false);
    assert.equal(loader.includes("getCurrentBusinessDate"), false);
    assert.equal(impl.includes("listForCalendar"), true);
    assert.equal(impl.includes("night_audit"), false);
  });

  it("revalidates the calendar after reservation mutations", () => {
    const actions = readSrc("src/features/reservations/actions.ts");
    assert.equal(
      actions.includes('revalidatePath("/dashboard/reservations/calendar")'),
      true
    );
  });

  it("omits reservation_blocks from the calendar query", () => {
    const impl = readSrc(
      "src/repositories/supabase/reservation.repository.ts"
    );
    const calendarFn = impl.slice(impl.indexOf("async listForCalendar"));
    const end = calendarFn.indexOf("async getNextReservationNumber");
    const body = calendarFn.slice(0, end);
    assert.equal(body.includes("reservation_blocks"), false);
  });

  it("replaces login attribution with HADRO Technologies", () => {
    const source = readSrc(
      "src/features/auth/components/LoginPageClient.tsx"
    );
    assert.equal(source.includes("Developer: Brony Hans"), false);
    assert.equal(
      source.includes("Powered by HADRO Technologies"),
      true
    );
    assert.equal(source.includes("siteConfig.version"), true);
    assert.equal(source.includes("siteConfig.edition"), true);
  });

  it("does not alter LoginForm authentication wiring", () => {
    const form = readSrc("src/features/auth/components/LoginForm.tsx");
    assert.equal(form.includes("HADRO"), false);
    assert.equal(form.includes("signInAction"), true);
  });
});
