import type { Metadata } from "next";
import { Suspense } from "react";

import { ReservationsCalendarContent } from "@/features/reservations/components/ReservationsCalendarContent";
import { loadReservationsCalendarPageData } from "@/features/reservations/load-reservations-calendar-page";
import { siteConfig } from "@/config/site";

export const metadata: Metadata = {
  title: "Reservations Calendar",
  description: `Reservations calendar for ${siteConfig.name}`,
};

type Props = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

function CalendarSkeleton() {
  return (
    <div className="flex flex-1 flex-col gap-6" aria-busy="true" aria-label="Loading calendar">
      <div className="h-10 w-64 animate-pulse rounded bg-muted" />
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {Array.from({ length: 4 }).map((_, i) => (
          <div key={i} className="h-28 animate-pulse rounded-xl border bg-muted/40" />
        ))}
      </div>
      <div className="h-[28rem] animate-pulse rounded-xl border bg-muted/30" />
    </div>
  );
}

async function ReservationsCalendarLoader({ searchParams }: Props) {
  const params = await searchParams;
  const data = await loadReservationsCalendarPageData(params);
  return <ReservationsCalendarContent {...data} />;
}

export default function ReservationsCalendarPage({ searchParams }: Props) {
  return (
    <Suspense fallback={<CalendarSkeleton />}>
      <ReservationsCalendarLoader searchParams={searchParams} />
    </Suspense>
  );
}
