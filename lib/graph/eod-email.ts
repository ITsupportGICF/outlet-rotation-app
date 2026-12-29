/**
 * lib/graph/eod-email.ts
 *
 * Admin Center → EOD Emails: send a test email, and resend the End-of-Day
 * emails for past days. Both send straight through lib/graph/mail.ts with the
 * mailbox set in Admin Center → Notifications. Neither touches End Day, the
 * NotificationSettings list or any rotation data, so they can't interfere
 * with the normal End-of-Day email.
 */
import "server-only";

import { GraphApiError } from "@/lib/graph/client";
import { sendAppMail } from "@/lib/graph/mail";
import { listOutlets } from "@/lib/graph/outlets";
import { listOperatingDaysForOutlet, type OperatingDay } from "@/lib/graph/operating-days";
import {
  buildEndOfDayEmail,
  buildTestEmailHtml,
  getEndOfDaySummary,
  type EndOfDaySummary,
} from "@/lib/graph/day-summary";
import { etDateString, formatDateTimeFriendly } from "@/lib/time";

/** Most days one resend may cover. */
export const RESEND_MAX_DAYS = 7;

/** Status, code and message of a failure — never recipients or content. */
export function describeSendError(err: unknown): string {
  if (err instanceof GraphApiError) {
    return `${err.status}${err.code ? ` ${err.code}` : ""}: ${err.message}`.slice(0, 400);
  }
  return err instanceof Error ? err.message.slice(0, 400) : "unknown error";
}

/** "YYYY-MM-DD" plus n days. */
export function addDays(date: string, n: number): string {
  const [y, m, d] = date.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return t.toISOString().slice(0, 10);
}

/** The ET calendar date an operating day belongs to. */
function dayDate(d: OperatingDay): string {
  return etDateString(new Date(d.operatingDate ?? d.startedAt ?? 0));
}

export async function sendTestEmail(input: {
  fromMailbox: string;
  to: string;
  sentBy: string;
}): Promise<void> {
  await sendAppMail({
    from: input.fromMailbox,
    to: [input.to],
    subject: "Outlet Rotation App — Test email",
    html: buildTestEmailHtml({
      fromMailbox: input.fromMailbox,
      sentBy: input.sentBy,
      sentAt: formatDateTimeFriendly(new Date().toISOString()),
    }),
  });
}

export type ResendResult = {
  /** Closed days found in the range. */
  found: number;
  sent: { outlet: string; date: string }[];
  failed: { outlet: string; date: string; reason: string }[];
};

/**
 * Rebuild and send the End-of-Day email of every ENDED day in the range,
 * for the chosen store(s), to the chosen recipients. One email per ended day,
 * exactly as End Day sends it, with "(resent)" on the subject.
 */
export async function resendEndOfDayEmails(input: {
  fromMailbox: string;
  to: string[];
  outletIds: string[] | "all";
  fromDate: string;
  toDate: string;
}): Promise<ResendResult> {
  const outlets = await listOutlets();
  const chosen =
    input.outletIds === "all"
      ? outlets
      : outlets.filter((o) => (input.outletIds as string[]).includes(o.id));

  // Read each summary once, even when a later day's week-to-date email
  // includes it again.
  const cache = new Map<string, Promise<EndOfDaySummary>>();
  const getSummary = (dayId: string) => {
    let p = cache.get(dayId);
    if (!p) {
      p = getEndOfDaySummary(dayId);
      cache.set(dayId, p);
    }
    return p;
  };

  const result: ResendResult = { found: 0, sent: [], failed: [] };

  for (const outlet of chosen) {
    const days = (await listOperatingDaysForOutlet(outlet.id)).filter((d) => {
      if (d.status !== "Closed") return false;
      const date = dayDate(d);
      return date >= input.fromDate && date <= input.toDate;
    });

    for (const day of days) {
      result.found += 1;
      const date = dayDate(day);
      try {
        const summary = await getSummary(day.id);
        if (!summary.found) throw new Error("That day's records couldn't be read.");
        const email = await buildEndOfDayEmail(outlet.id, day.id, summary, getSummary);
        await sendAppMail({
          from: input.fromMailbox,
          to: input.to,
          subject: `${email.subject} (resent)`,
          html: email.html,
        });
        result.sent.push({ outlet: outlet.name, date });
      } catch (err) {
        result.failed.push({ outlet: outlet.name, date, reason: describeSendError(err) });
      }
    }
  }

  return result;
}
