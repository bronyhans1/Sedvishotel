"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTransition } from "react";
import { Bell, CheckCheck } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  deleteNotificationAction,
  markAllNotificationsReadAction,
  openNotificationAction,
} from "@/features/notifications/actions";
import { resolveNotificationHref } from "@/lib/notifications/operational-notifications";
import type { Notification } from "@/types/notification";

type NotificationBellProps = {
  preview: Notification[];
  unreadCount: number;
};

function formatTime(iso: string) {
  const d = new Date(iso);
  return d.toLocaleString("en-GB", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function NotificationBell({ preview, unreadCount }: NotificationBellProps) {
  const router = useRouter();
  const [, startTransition] = useTransition();

  const refresh = () => {
    startTransition(() => router.refresh());
  };

  const handleOpen = (notification: Notification) => {
    startTransition(async () => {
      await openNotificationAction(notification.id);
      const href = resolveNotificationHref(notification);
      if (href) {
        router.push(href);
      } else {
        router.push("/dashboard/notifications");
      }
      refresh();
    });
  };

  const handleMarkAllRead = () => {
    startTransition(async () => {
      await markAllNotificationsReadAction();
      refresh();
    });
  };

  const handleDelete = (id: string) => {
    startTransition(async () => {
      await deleteNotificationAction(id);
      refresh();
    });
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" className="relative" aria-label="Notifications">
          <Bell className="h-4 w-4" />
          {unreadCount > 0 ? (
            <span className="absolute -right-0.5 -top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-brand-gold px-1 text-[10px] font-bold text-brand-navy">
              {unreadCount > 99 ? "99+" : unreadCount}
            </span>
          ) : null}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        sideOffset={8}
        collisionPadding={12}
        className="flex w-[min(24rem,calc(100vw-1.5rem))] max-h-[min(28rem,calc(100dvh-4.5rem))] flex-col overflow-hidden p-0"
      >
        <div className="shrink-0 border-b px-1 py-1">
          <DropdownMenuLabel className="flex items-center justify-between gap-2">
            <span>Notifications</span>
            {unreadCount > 0 ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-auto px-2 py-1 text-xs"
                onClick={handleMarkAllRead}
              >
                <CheckCheck className="h-3.5 w-3.5" />
                Mark all read
              </Button>
            ) : null}
          </DropdownMenuLabel>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-1 py-1">
          {preview.length === 0 ? (
            <div className="px-3 py-6 text-center text-sm text-muted-foreground">
              No notifications yet
            </div>
          ) : (
            preview.map((notification) => (
              <DropdownMenuItem
                key={notification.id}
                className="flex cursor-pointer flex-col items-start gap-1 p-3"
                onSelect={(event) => {
                  event.preventDefault();
                  handleOpen(notification);
                }}
              >
                <div className="flex w-full items-start justify-between gap-2">
                  <p className="font-medium leading-snug">{notification.title}</p>
                  {!notification.read ? (
                    <span className="mt-1 h-2 w-2 shrink-0 rounded-full bg-primary" />
                  ) : null}
                </div>
                <p className="text-xs text-muted-foreground">{notification.message}</p>
                <div className="flex w-full items-center justify-between gap-2">
                  <span className="text-[11px] text-muted-foreground">
                    {formatTime(notification.createdAt)}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-auto px-2 py-0 text-[11px]"
                    onClick={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      handleDelete(notification.id);
                    }}
                  >
                    Delete
                  </Button>
                </div>
              </DropdownMenuItem>
            ))
          )}
        </div>

        <div className="shrink-0 border-t px-1 py-1">
          <DropdownMenuItem asChild>
            <Link
              href="/dashboard/notifications"
              className="w-full cursor-pointer justify-center font-medium"
            >
              View all notifications
            </Link>
          </DropdownMenuItem>
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
