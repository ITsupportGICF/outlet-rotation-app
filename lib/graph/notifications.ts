/**
 * lib/graph/notifications.ts
 *
 * Central place for the app's outbound notification emails. Reads recipients +
 * the "from" mailbox + per-type on/off switches from the **NotificationSettings**
 * SharePoint list (a single row, managed in Admin Center → Notifications), then
 * sends via lib/graph/mail.ts.
 *
 * `notify()` is best-effort and never throws: if notifications aren't configured
 * yet (no from mailbox / no recipients / a type turned off / the list not
 * created), it simply does nothing, so the underlying admin action always
 * succeeds. That keeps the app fully working before — and independent of — any
 * email setup.
 */
import "server-only";

import {
  type GraphListItem,
  GraphApiError,
  graphGetAll,
  graphPost,
  graphPatch,
} from "@/lib/graph/client";
import { listContext } from "@/lib/graph/lists";
import { sendAppMail } from "@/lib/graph/mail";
import { logEvent } from "@/lib/graph/event-log";

const KIND_LABEL: Record<NotificationKind, string> = {
  endOfDay: "End of Day",
  configChange: "Configuration change",
  override: "Override",
  undo: "Undo",
};

/** Status, code and message of a failure — never recipients or email content. */
function describeError(err: unknown): string {
  if (err instanceof GraphApiError) {
    return `${err.status}${err.code ? ` ${err.code}` : ""}: ${err.message}`.slice(0, 400);
  }
  return err instanceof Error ? err.message.slice(0, 400) : "unknown error";
}

export type NotificationKind = "endOfDay" | "configChange" | "override" | "undo";

export type NotificationSettings = {
  itemId: string | null;
  fromMailbox: string;
  /** Parsed, validated recipient addresses. */
  recipients: string[];
  /** The raw recipients string as typed, for editing in the form. */
  recipientsRaw: string;
  endOfDay: boolean;
  configChange: boolean;
  override: boolean;
};

type SettingsFields = {
  FromMailbox?: string;
  Recipients?: string;
  EnableEndOfDay?: boolean;
  EnableConfigChange?: boolean;
  EnableOverride?: boolean;
};

const DEFAULTS: NotificationSettings = {
  itemId: null,
  fromMailbox: "",
  recipients: [],
  recipientsRaw: "",
  endOfDay: true,
  configChange: true,
  override: true,
};

/** Split a "a@x.org; b@y.org, c@z.org" string into validated addresses. */
function parseRecipients(raw: string): string[] {
  return raw
    .split(/[;,\s]+/)
    .map((s) => s.trim())
    .filter((s) => s.includes("@"));
}

/**
 * The recipients as a clean list for display and editing: same parsing as
 * sending uses, with repeats removed (case-insensitive, first spelling kept).
 */
export function recipientList(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const address of parseRecipients(raw)) {
    const key = address.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(address);
  }
  return out;
}

/** Read the single settings row. Throws if SharePoint can't be read. */
async function readSettingsRow(): Promise<{
  siteId: string;
  listId: string;
  row: GraphListItem<SettingsFields> | null;
}> {
  const { siteId, listId } = await listContext("notificationSettings");
  const items = await graphGetAll<GraphListItem<SettingsFields>>(
    `/sites/${siteId}/lists/${listId}/items?$expand=fields&$top=1`,
  );
  return { siteId, listId, row: items[0] ?? null };
}

export async function getNotificationSettings(): Promise<NotificationSettings> {
  try {
    const { row } = await readSettingsRow();
    if (!row) return DEFAULTS;
    const f = row.fields;
    const recipientsRaw = f.Recipients ?? "";
    return {
      itemId: row.id,
      fromMailbox: (f.FromMailbox ?? "").trim(),
      recipients: parseRecipients(recipientsRaw),
      recipientsRaw,
      endOfDay: f.EnableEndOfDay ?? true,
      configChange: f.EnableConfigChange ?? true,
      override: f.EnableOverride ?? true,
    };
  } catch (err) {
    // List not created yet, or unreachable — treat as "not configured", but
    // say so in the server log, or every email silently stops.
    console.error("[notify] could not read NotificationSettings:", describeError(err));
    return DEFAULTS;
  }
}

/**
 * Save the sending settings. Recipients are managed one at a time (below);
 * when `recipientsRaw` is left out the saved recipients are kept as they are.
 * Reads strictly: if the current row can't be read, nothing is written, so a
 * passing SharePoint hiccup can never wipe the recipients or add a second row.
 */
export async function saveNotificationSettings(input: {
  fromMailbox: string;
  recipientsRaw?: string;
  endOfDay: boolean;
  configChange: boolean;
  override: boolean;
}): Promise<void> {
  const { siteId, listId, row } = await readSettingsRow();
  const fields: SettingsFields & { Title: string } = {
    Title: "Notifications",
    FromMailbox: input.fromMailbox.trim(),
    Recipients: (input.recipientsRaw ?? row?.fields.Recipients ?? "").trim(),
    EnableEndOfDay: input.endOfDay,
    EnableConfigChange: input.configChange,
    EnableOverride: input.override,
  };

  if (row) {
    await graphPatch(`/sites/${siteId}/lists/${listId}/items/${row.id}/fields`, fields);
  } else {
    await graphPost(`/sites/${siteId}/lists/${listId}/items`, { fields });
  }
}

/**
 * Write a new recipient list to the same Recipients column, in the same
 * "a@x.org; b@y.org" format the app has always used, so sending is unchanged.
 */
async function writeRecipients(
  ctx: { siteId: string; listId: string; row: GraphListItem<SettingsFields> | null },
  list: string[],
): Promise<void> {
  const Recipients = list.join("; ");
  if (ctx.row) {
    await graphPatch(`/sites/${ctx.siteId}/lists/${ctx.listId}/items/${ctx.row.id}/fields`, {
      Recipients,
    });
  } else {
    await graphPost(`/sites/${ctx.siteId}/lists/${ctx.listId}/items`, {
      fields: { Title: "Notifications", Recipients },
    });
  }
}

/** Add one recipient. "duplicate" if that address is already on the list. */
export async function addNotificationRecipient(
  email: string,
): Promise<"added" | "duplicate"> {
  const ctx = await readSettingsRow();
  const list = recipientList(ctx.row?.fields.Recipients ?? "");
  const address = email.trim();
  if (list.some((a) => a.toLowerCase() === address.toLowerCase())) return "duplicate";
  await writeRecipients(ctx, [...list, address]);
  return "added";
}

/** Remove one recipient (any spelling of it). "not_found" if it wasn't there. */
export async function removeNotificationRecipient(
  email: string,
): Promise<"removed" | "not_found"> {
  const ctx = await readSettingsRow();
  const list = recipientList(ctx.row?.fields.Recipients ?? "");
  const key = email.trim().toLowerCase();
  const next = list.filter((a) => a.toLowerCase() !== key);
  if (next.length === list.length) return "not_found";
  await writeRecipients(ctx, next);
  return "removed";
}

/**
 * Send a notification of the given kind. Best-effort: swallows all errors and
 * silently no-ops when notifications aren't configured or the kind is disabled.
 */
export async function notify(
  kind: NotificationKind,
  subject: string,
  html: string,
): Promise<void> {
  try {
    const s = await getNotificationSettings();
    // "undo" rides the same rotation-alert toggle as "override" — both are
    // rotation-floor events — so no new NotificationSettings column is needed.
    const enabled =
      kind === "endOfDay"
        ? s.endOfDay
        : kind === "configChange"
          ? s.configChange
          : s.override;
    if (!enabled) return;
    if (!s.fromMailbox || s.recipients.length === 0) {
      console.warn(
        `[notify] ${KIND_LABEL[kind]} email skipped: ${
          !s.fromMailbox ? "no From mailbox" : "no recipients"
        } in Admin Center → Notifications.`,
      );
      return;
    }
    await sendAppMail({
      from: s.fromMailbox,
      to: s.recipients,
      subject,
      html,
    });
  } catch (err) {
    // Never let a notification failure affect the action that triggered it —
    // but never hide it either: the server log and the Admin Event Log both
    // record why, so a stopped email is noticed and diagnosable the same day.
    const reason = describeError(err);
    console.error(`[notify] ${KIND_LABEL[kind]} email not sent:`, reason);
    logEvent({
      type: "Email Not Sent",
      details: `${KIND_LABEL[kind]} email "${subject.slice(0, 120)}" was not sent. Microsoft 365 said: ${reason}`,
    });
  }
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Override (section skipped) email body — matches the other emails' styling. */
export function buildOverrideEmailHtml(input: {
  store: string;
  section: string;
  byEmail: string;
  dateLabel: string;
  timeLabel: string;
}): string {
  const rows: { label: string; value: string }[] = [
    { label: "Store", value: input.store },
    { label: "Section", value: input.section },
    { label: "Skipped by", value: input.byEmail },
    { label: "Date", value: input.dateLabel },
    { label: "Time", value: input.timeLabel },
  ];
  const body = rows
    .map((r, i) => {
      const bg = i % 2 === 0 ? "#f4f9fd" : "#ffffff";
      return `<tr>
        <td style="padding:12px 18px;background:${bg};color:#5b7994;font-size:13px;width:150px;border-top:1px solid #e6eef6;">${escapeHtml(r.label)}</td>
        <td style="padding:12px 18px;background:${bg};color:#0b3d66;font-size:14px;font-weight:600;border-top:1px solid #e6eef6;">${escapeHtml(r.value)}</td>
      </tr>`;
    })
    .join("");

  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#eef5fb;padding:24px 12px;font-family:'Segoe UI',Arial,sans-serif;">
  <tr><td align="center">
    <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:16px;overflow:hidden;box-shadow:0 8px 28px rgba(11,61,102,0.12);">
      <tr><td bgcolor="#0b3d66" style="background-color:#0b3d66;background-image:linear-gradient(135deg,#0b3d66 0%,#155a94 100%);padding:26px 32px;border-bottom:4px solid #c9a227;">
        <p style="margin:0;color:#f2d27a;font-size:12px;font-weight:600;letter-spacing:3px;text-transform:uppercase;">Outlet Rotation App</p>
        <h1 style="margin:6px 0 0;color:#ffffff;font-size:22px;font-weight:700;">Section Overridden (Skipped)</h1>
        <p style="margin:6px 0 0;color:#f4f8fc;font-size:14px;">${escapeHtml(input.store)} · ${escapeHtml(input.dateLabel)} · ${escapeHtml(input.timeLabel)}</p>
      </td></tr>
      <tr><td style="padding:24px 24px 8px;">
        <p style="margin:0 0 12px;color:#0b3d66;font-size:15px;font-weight:600;">A rotation section was intentionally skipped; the rotation moved on to the next section in order.</p>
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e6eef6;border-radius:12px;overflow:hidden;">
          ${body}
        </table>
      </td></tr>
      <tr><td style="padding:16px 32px 24px;">
        <p style="margin:0;color:#8ba5ba;font-size:12px;">Outlet Rotation App · Goodwill Industries of Central Florida · Automated notification</p>
      </td></tr>
    </table>
  </td></tr>
</table>`;
}

/** Undo (last rotation reverted) email body — same styling as the others. */
export function buildUndoEmailHtml(input: {
  store: string;
  section: string;
  byEmail: string;
  dateLabel: string;
  timeLabel: string;
  rotationTimeLabel: string;
}): string {
  const rows: { label: string; value: string }[] = [
    { label: "Store", value: input.store },
    { label: "Section", value: input.section },
    { label: "Rotation time", value: input.rotationTimeLabel },
    { label: "Undone by", value: input.byEmail },
    { label: "Date", value: input.dateLabel },
    { label: "Undone at", value: input.timeLabel },
  ];
  const body = rows
    .map((r, i) => {
      const bg = i % 2 === 0 ? "#f4f9fd" : "#ffffff";
      return `<tr>
        <td style="padding:12px 18px;background:${bg};color:#5b7994;font-size:13px;width:150px;border-top:1px solid #e6eef6;">${escapeHtml(r.label)}</td>
        <td style="padding:12px 18px;background:${bg};color:#0b3d66;font-size:14px;font-weight:600;border-top:1px solid #e6eef6;">${escapeHtml(r.value)}</td>
      </tr>`;
    })
    .join("");

  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#eef5fb;padding:24px 12px;font-family:'Segoe UI',Arial,sans-serif;">
  <tr><td align="center">
    <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:16px;overflow:hidden;box-shadow:0 8px 28px rgba(11,61,102,0.12);">
      <tr><td bgcolor="#0b3d66" style="background-color:#0b3d66;background-image:linear-gradient(135deg,#0b3d66 0%,#155a94 100%);padding:26px 32px;border-bottom:4px solid #c9a227;">
        <p style="margin:0;color:#f2d27a;font-size:12px;font-weight:600;letter-spacing:3px;text-transform:uppercase;">Outlet Rotation App</p>
        <h1 style="margin:6px 0 0;color:#ffffff;font-size:22px;font-weight:700;">Rotation Undone</h1>
        <p style="margin:6px 0 0;color:#f4f8fc;font-size:14px;">${escapeHtml(input.store)} · ${escapeHtml(input.dateLabel)} · ${escapeHtml(input.timeLabel)}</p>
      </td></tr>
      <tr><td style="padding:24px 24px 8px;">
        <p style="margin:0 0 12px;color:#0b3d66;font-size:15px;font-weight:600;">At ${escapeHtml(input.timeLabel)}, the ${escapeHtml(input.store)} outlet undid the ${escapeHtml(input.section)} rotation. The rotation order has moved back to that section.</p>
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e6eef6;border-radius:12px;overflow:hidden;">
          ${body}
        </table>
      </td></tr>
      <tr><td style="padding:16px 32px 24px;">
        <p style="margin:0;color:#8ba5ba;font-size:12px;">Outlet Rotation App · Goodwill Industries of Central Florida · Automated notification</p>
      </td></tr>
    </table>
  </td></tr>
</table>`;
}
