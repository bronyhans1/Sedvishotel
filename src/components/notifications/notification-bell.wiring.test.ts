import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

function readSrc(relativePath: string): string {
  return readFileSync(path.join(process.cwd(), relativePath), "utf8");
}

describe("notification bell scroll layout wiring", () => {
  it("constrains dropdown height and scrolls only the notification list", () => {
    const source = readSrc("src/components/notifications/NotificationBell.tsx");
    assert.equal(source.includes("max-h-[min(28rem,calc(100dvh-4.5rem))]"), true);
    assert.equal(source.includes("flex-col"), true);
    assert.equal(source.includes("min-h-0 flex-1 overflow-y-auto"), true);
    assert.equal(source.includes("overscroll-contain"), true);
    assert.equal(source.includes("shrink-0 border-b"), true);
    assert.equal(source.includes("shrink-0 border-t"), true);
  });

  it("keeps View all notifications linked to the existing page", () => {
    const source = readSrc("src/components/notifications/NotificationBell.tsx");
    assert.equal(source.includes("View all notifications"), true);
    assert.equal(source.includes('href="/dashboard/notifications"'), true);

    const page = readSrc(
      "src/app/(dashboard)/dashboard/notifications/page.tsx"
    );
    assert.equal(page.includes("NotificationsPageContent"), true);
  });

  it("preserves open, mark-all-read, and delete actions", () => {
    const source = readSrc("src/components/notifications/NotificationBell.tsx");
    assert.equal(source.includes("openNotificationAction"), true);
    assert.equal(source.includes("markAllNotificationsReadAction"), true);
    assert.equal(source.includes("deleteNotificationAction"), true);
    assert.equal(source.includes("Delete"), true);
  });
});
