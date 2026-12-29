"use server";

/**
 * Server Actions backing the Admin Center.
 *
 * Every action re-checks authorization itself - never trusting that a request
 * only reached this code because the UI hid a button. Two layers apply:
 *   1. requirePortalSession() - a signed-in, authorized M365 user (same gate
 *      as the rest of the app).
 *   2. requireAdminSession() - the Admin Center's own username/password
 *      elevation (see lib/auth/admin-session.ts). Every WRITE below requires it.
 *
 * Config writes are outlet-scoped; the outletId travels in the form so the
 * action can revalidate/redirect back to the right outlet view.
 */
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { z } from "zod";

import { getSession, hasPortalAccess } from "@/lib/auth/session";
import {
  getAdminSession,
  setAdminSession,
  clearAdminSession,
} from "@/lib/auth/admin-session";
import { getCurrentAdminUser } from "@/lib/auth/current-admin";
import { logEvent } from "@/lib/graph/event-log";
import { verifyAdminLogin } from "@/lib/graph/admin-users";
import { allowDuringMaintenance } from "@/lib/graph/client";
import { getOutlet, createOutlet, updateOutlet } from "@/lib/graph/outlets";
import {
  createSection,
  deleteSection,
  updateSection,
  listActiveSectionsForOutlet,
  listSectionsForOutlet,
} from "@/lib/graph/sections";
import {
  appendRotation,
  getRotationsForOperatingDay,
} from "@/lib/graph/rotation-history";
import { getNextSectionId, advancingPressCount } from "@/lib/rotation";
import { setMixQuantity, setSectionMix, type MixLine } from "@/lib/graph/section-mix";
import {
  setCommodityGoal,
  setOutletGoals,
  listGoalsForOutlet,
} from "@/lib/graph/commodity-goals";
import { appendConfigChange } from "@/lib/graph/config-change-log";
import {
  saveNotificationSettings,
  addNotificationRecipient,
  removeNotificationRecipient,
  getNotificationSettings,
} from "@/lib/graph/notifications";
import {
  getOutletSettings,
  saveOutletSettings,
} from "@/lib/graph/outlet-settings";
import {
  createOperatingDay,
  closeOperatingDay,
  getOpenOperatingDay,
} from "@/lib/graph/operating-days";
import { createDayGoal, setDayGoals } from "@/lib/graph/operating-day-goals";
import { listActiveCommodities } from "@/lib/graph/commodities";
import { getEndOfDaySummary, buildEndOfDayEmail } from "@/lib/graph/day-summary";
import {
  RESEND_MAX_DAYS,
  addDays,
  describeSendError,
  resendEndOfDayEmails,
  sendTestEmail,
} from "@/lib/graph/eod-email";
import { appendEndOfDayLog } from "@/lib/graph/end-of-day-log";
import {
  etDateString,
  etWallTimeToIso,
  parseTimeOfDay,
} from "@/lib/time";

async function requirePortalSession() {
  const session = await getSession();
  if (!session || !hasPortalAccess(session)) {
    redirect("/?error=access_denied");
  }
  return session;
}

async function requireAdminSession() {
  await requirePortalSession();
  const admin = await getAdminSession();
  if (!admin) {
    // The 30-minute Admin Center elevation expired (or was never established).
    // Redirect back to the Admin login gate instead of throwing a 500 — the
    // page shows the login form when there's no admin session.
    redirect("/admin?relogin=1");
  }
  // The cookie alone isn't enough: re-check the live AdminUsers row, so an
  // account IT has just deactivated, deleted or demoted to Location Account
  // can't keep making changes for the rest of its 30-minute elevation.
  const current = await getCurrentAdminUser();
  if (!current) redirect("/admin?relogin=1");
  return admin;
}

function adminUrl(
  outletId: string,
  opts: { status?: string; rerror?: string; rmsg?: string; tab?: string } = {},
): string {
  const q = new URLSearchParams();
  if (outletId) q.set("outletId", outletId);
  if (opts.tab) q.set("tab", opts.tab);
  if (opts.status) q.set("msg", opts.status);
  if (opts.rerror) q.set("rerror", opts.rerror);
  if (opts.rmsg) q.set("rmsg", opts.rmsg);
  return `/admin?${q.toString()}`;
}

/** A store's name for the Event Log (null if it can't be read — never throws). */
async function outletNameOf(outletId: string): Promise<string | null> {
  try {
    return (await getOutlet(outletId))?.name ?? null;
  } catch {
    return null;
  }
}

function revalidateAll() {
  revalidatePath("/admin");
  revalidatePath("/input");
  revalidatePath("/dashboard");
}

// ---------------------------------------------------------------------------
// Admin Center sign-out
//
// Ends ONLY the Admin Center elevation. The user's Microsoft 365 session — the
// one that gets them into the app at all — is deliberately left untouched, so
// they stay signed in to the Dashboard and Input Screen. Because the elevation
// lives in its own cookie and getAdminSession() is the only thing that grants
// Admin Center access, clearing it means the next visit to /admin shows the
// username/password gate again. There is no "remember me" path that could let
// the main M365 session re-open the Admin Center on its own.
// ---------------------------------------------------------------------------

export async function adminSignOutAction(): Promise<void> {
  // Keep the main app session — we only drop the elevation.
  await requirePortalSession();
  logEvent({ type: "Admin Sign-out", details: "Signed out of the Admin Center" });
  await clearAdminSession();
  revalidatePath("/admin");
  redirect("/admin?signedout=1");
}

// ---------------------------------------------------------------------------
// Admin Center login (the second gate)
// ---------------------------------------------------------------------------

export type AdminLoginState = { error: string | null };

const loginSchema = z.object({
  username: z.string().min(1).max(100),
  password: z.string().min(1).max(200),
});

export async function adminLoginAction(
  _prevState: AdminLoginState,
  formData: FormData,
): Promise<AdminLoginState> {
  await requirePortalSession();

  const parsed = loginSchema.safeParse({
    username: formData.get("username"),
    password: formData.get("password"),
  });
  if (!parsed.success) {
    return { error: "Enter a username and password." };
  }

  // The password check reads AdminUsers, which maintenance mode would
  // otherwise block — and IT must always be able to sign in to turn
  // maintenance off. Narrow, request-scoped carve-out.
  const result = await allowDuringMaintenance(() =>
    verifyAdminLogin(parsed.data.username, parsed.data.password),
  );

  if (!result.ok) {
    logEvent({
      type: "Admin Sign-in Failed",
      actor: parsed.data.username,
      details: `Username “${parsed.data.username}” — ${result.reason.replace(/_/g, " ")}`,
    });
    const messages: Record<typeof result.reason, string> = {
      invalid_credentials: "Incorrect username or password.",
      account_locked:
        "This account is temporarily locked after too many failed attempts. Try again later.",
      account_inactive: "This admin account is inactive.",
      setup_incomplete:
        "This account hasn't finished setup yet. Use the setup link from your invite email.",
      no_portal_access: "This account doesn't have Admin Portal access.",
    };
    return { error: messages[result.reason] };
  }

  await setAdminSession(result.username);
  logEvent({
    type: "Admin Sign-in",
    actor: result.username,
    details: `${result.displayName || result.username} signed in (${result.permissionLevel})`,
    key: `signin:${result.username.toLowerCase()}`,
  });
  redirect("/admin");
}

// ---------------------------------------------------------------------------
// Outlets (store locations)
// ---------------------------------------------------------------------------

const outletSchema = z.object({
  name: z.string().trim().min(1).max(100),
  isActive: z.boolean(),
});

export async function createOutletAction(formData: FormData): Promise<void> {
  await requireAdminSession();
  const parsed = outletSchema.safeParse({
    name: formData.get("name"),
    isActive: formData.get("isActive") === "on",
  });
  if (!parsed.success) redirect("/admin");
  await createOutlet(parsed.data);
  logEvent({
    type: "Location Added",
    outlet: parsed.data.name,
    details: `${parsed.data.name} (${parsed.data.isActive ? "active" : "inactive"})`,
  });
  revalidateAll();
  redirect(adminUrl("", { status: "outlet_added", tab: "locations" }));
}

export async function toggleOutletActiveAction(
  itemId: string,
  isActive: boolean,
): Promise<void> {
  await requireAdminSession();
  await updateOutlet(itemId, { isActive });
  try {
    const outlet = await getOutlet(itemId);
    logEvent({
      type: isActive ? "Location Activated" : "Location Deactivated",
      outlet: outlet?.name ?? null,
      details: `${outlet?.name ?? "Location"} is now ${isActive ? "active" : "inactive"}`,
    });
  } catch {
    // The change is saved; the log entry is best-effort.
  }
  revalidateAll();
  redirect(adminUrl("", { status: "outlet_saved", tab: "locations" }));
}

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

/**
 * Parse the Order field ("1,3" / "2") into sorted, de-duped 1-based integers.
 * Returns null if empty or any entry is not a positive whole number.
 */
function parseOrderList(raw: string): number[] | null {
  const parts = raw
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;
  const nums: number[] = [];
  for (const p of parts) {
    const n = Number(p);
    if (!Number.isInteger(n) || n < 1 || n > 9999) return null;
    nums.push(n);
  }
  return Array.from(new Set(nums)).sort((a, b) => a - b);
}

/** The smallest position number not already used by any of the outlet's sections. */
function nextFreePosition(sections: { orderPositions: number[] }[]): number {
  const used = new Set<number>();
  for (const s of sections) for (const p of s.orderPositions) used.add(p);
  let n = 1;
  while (used.has(n)) n += 1;
  return n;
}

/** True if a Graph error is "the RotationOrder column doesn't exist yet". */
function isMissingRotationOrderColumn(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : "";
  return /RotationOrder/i.test(msg) && /not recognized|does not exist|invalid/i.test(msg);
}

const ROTATION_COLUMN_MSG =
  "The Sections list is missing the ‘RotationOrder’ column. Add it to the Sections list (Single line of text) and try again.";

export async function createSectionAction(formData: FormData): Promise<void> {
  const session = await requirePortalSession();
  await requireAdminSession();

  const outletId = String(formData.get("outletId") ?? "");
  const name = String(formData.get("name") ?? "").trim();
  const isActive = formData.get("isActive") === "on";
  if (!outletId || !name) redirect("/admin");

  // A new section is appended at the next free position; the admin then arranges
  // the full order in the single-button Rotation Order editor below.
  const existing = await listSectionsForOutlet(outletId);
  const position = nextFreePosition(existing);

  try {
    await createSection({ name, outletId, orderPositions: [position], isActive });
  } catch (e) {
    if (isMissingRotationOrderColumn(e)) {
      redirect(
        adminUrl(outletId, { rerror: "order_invalid", rmsg: ROTATION_COLUMN_MSG, tab: "sections" }),
      );
    }
    redirect(
      adminUrl(outletId, {
        rerror: "order_invalid",
        rmsg: "Couldn’t add the section — please try again.",
        tab: "sections",
      }),
    );
  }

  try {
    const outlet = await getOutlet(outletId);
    await appendConfigChange({
      storeName: outlet?.name ?? "Outlet",
      action: "Section Added",
      changedByEmail: session.email,
      details: [
        { label: "Section", value: name },
        { label: "Order", value: String(position) },
        { label: "Status", value: isActive ? "Active" : "Inactive" },
      ],
    });
  } catch {
    // Swallow — the section was added; the email is a nice-to-have.
  }

  logEvent({
    type: "Section Added",
    outlet: await outletNameOf(outletId),
    details: `${name} — position ${position}, ${isActive ? "active" : "inactive"}`,
  });
  revalidateAll();
  redirect(adminUrl(outletId, { status: "section_added", tab: "sections" }));
}

/** Rename / activate a single section. Rotation order is handled separately. */
export async function updateSectionAction(formData: FormData): Promise<void> {
  await requireAdminSession();

  const outletId = String(formData.get("outletId") ?? "");
  const itemId = String(formData.get("itemId") ?? "");
  const name = String(formData.get("name") ?? "").trim();
  const isActive = formData.get("isActive") === "on";
  if (!outletId || !itemId || !name) redirect("/admin");

  await updateSection(itemId, { name, isActive });
  logEvent({
    type: "Section Updated",
    outlet: await outletNameOf(outletId),
    details: `${name} — ${isActive ? "active" : "inactive"}`,
  });
  revalidateAll();
  redirect(adminUrl(outletId, { status: "section_saved", tab: "sections" }));
}

/**
 * Save EVERY section's rotation order in one shot, all-or-nothing.
 *
 * Reads one field per section (order_<id>), validates the whole set BEFORE any
 * write, and only then writes the sections whose order actually changed:
 *  - every section must have a valid order (whole numbers like 1 or 1,3),
 *  - every position number must be unique across all sections,
 *  - nothing is written unless the entire set passes.
 * On any problem it redirects back with a specific, human message and writes
 * nothing.
 */
export async function saveRotationOrderAction(
  formData: FormData,
): Promise<void> {
  await requireAdminSession();

  const outletId = String(formData.get("outletId") ?? "");
  if (!outletId) redirect("/admin");

  const sections = await listSectionsForOutlet(outletId);
  if (sections.length === 0) {
    redirect(adminUrl(outletId, { status: "rotation_saved", tab: "sections" }));
  }

  // 1) Parse + per-section validation. Nothing is written in this phase.
  const parsed: { id: string; name: string; positions: number[]; current: string }[] = [];
  for (const s of sections) {
    const positions = parseOrderList(String(formData.get(`order_${s.id}`) ?? ""));
    if (!positions) {
      redirect(
        adminUrl(outletId, {
          rerror: "order_invalid",
          rmsg: `“${s.name}”: enter the order as whole numbers like 1 or 1,3.`,
          tab: "sections",
        }),
      );
    }
    parsed.push({
      id: s.id,
      name: s.name,
      positions,
      current: s.orderPositions.join(","),
    });
  }

  // 2) Global uniqueness — each position number belongs to exactly one section.
  // Keyed by section id (not name), so two sections that happen to share a
  // name still can't be given the same position.
  const owner = new Map<number, { id: string; name: string }>();
  for (const p of parsed) {
    for (const pos of p.positions) {
      const existing = owner.get(pos);
      if (existing && existing.id !== p.id) {
        redirect(
          adminUrl(outletId, {
            rerror: "order_invalid",
            rmsg: `Position ${pos} is used by more than one section (“${existing.name}” and “${p.name}”). Each position must be unique.`,
            tab: "sections",
          }),
        );
      }
      owner.set(pos, { id: p.id, name: p.name });
    }
  }

  // 3) All valid — write only the sections whose order actually changed.
  try {
    for (const p of parsed) {
      if (p.current !== p.positions.join(",")) {
        await updateSection(p.id, { orderPositions: p.positions });
      }
    }
  } catch (e) {
    const rmsg = isMissingRotationOrderColumn(e)
      ? ROTATION_COLUMN_MSG
      : "Couldn’t save the rotation order — please try again.";
    redirect(adminUrl(outletId, { rerror: "order_invalid", rmsg, tab: "sections" }));
  }

  const changedOrder = parsed.filter((p) => p.current !== p.positions.join(","));
  if (changedOrder.length > 0) {
    logEvent({
      type: "Rotation Order Changed",
      outlet: await outletNameOf(outletId),
      details: changedOrder
        .map((p) => `${p.name}: ${p.current || "—"} → ${p.positions.join(",")}`)
        .join("; "),
    });
  }
  revalidateAll();
  redirect(adminUrl(outletId, { status: "rotation_saved", tab: "sections" }));
}

export async function toggleSectionActiveAction(
  outletId: string,
  itemId: string,
  isActive: boolean,
): Promise<void> {
  const session = await requirePortalSession();
  await requireAdminSession();

  // Capture names for the notification (before/independent of the write).
  let sectionName = "Section";
  let storeName = "Outlet";
  try {
    const [sections, outlet] = await Promise.all([
      listSectionsForOutlet(outletId),
      getOutlet(outletId),
    ]);
    sectionName = sections.find((s) => s.id === itemId)?.name ?? sectionName;
    storeName = outlet?.name ?? storeName;
  } catch {
    // Non-fatal — fall back to generic labels.
  }

  await updateSection(itemId, { isActive });

  try {
    await appendConfigChange({
      storeName,
      action: isActive ? "Section Activated" : "Section Deactivated",
      changedByEmail: session.email,
      details: [
        { label: "Section", value: sectionName },
        { label: "Status", value: isActive ? "Active" : "Inactive" },
      ],
    });
  } catch {
    // Swallow — the change is already saved.
  }

  logEvent({
    type: isActive ? "Section Activated" : "Section Deactivated",
    outlet: storeName,
    details: sectionName,
  });
  revalidateAll();
  redirect(adminUrl(outletId, { status: "section_saved", tab: "sections" }));
}

export async function deleteSectionAction(
  outletId: string,
  itemId: string,
): Promise<void> {
  const session = await requirePortalSession();
  await requireAdminSession();

  // Capture the section name BEFORE deleting it (for the notification).
  let sectionName = "Section";
  let storeName = "Outlet";
  try {
    const [sections, outlet] = await Promise.all([
      listSectionsForOutlet(outletId),
      getOutlet(outletId),
    ]);
    sectionName = sections.find((s) => s.id === itemId)?.name ?? sectionName;
    storeName = outlet?.name ?? storeName;
  } catch {
    // Non-fatal — fall back to generic labels.
  }

  await deleteSection(itemId);

  try {
    await appendConfigChange({
      storeName,
      action: "Section Removed",
      changedByEmail: session.email,
      details: [{ label: "Section", value: sectionName }],
    });
  } catch {
    // Swallow — the section is already removed.
  }

  logEvent({ type: "Section Removed", outlet: storeName, details: sectionName });
  revalidateAll();
  redirect(adminUrl(outletId, { status: "section_removed", tab: "sections" }));
}

// ---------------------------------------------------------------------------
// Section commodity mix
// ---------------------------------------------------------------------------

const mixSchema = z.object({
  outletId: z.string().min(1),
  sectionId: z.string().min(1),
  sectionName: z.string().min(1),
  commodityId: z.string().min(1),
  commodityName: z.string().min(1),
  quantity: z.coerce.number().int().min(0).max(100000),
});

export async function setMixQuantityAction(formData: FormData): Promise<void> {
  await requireAdminSession();
  const parsed = mixSchema.safeParse({
    outletId: formData.get("outletId"),
    sectionId: formData.get("sectionId"),
    sectionName: formData.get("sectionName"),
    commodityId: formData.get("commodityId"),
    commodityName: formData.get("commodityName"),
    quantity: formData.get("quantity") ?? 0,
  });
  if (!parsed.success) redirect("/admin");

  await setMixQuantity(parsed.data);
  logEvent({
    type: "Section Mix Changed",
    outlet: await outletNameOf(parsed.data.outletId),
    details: `${parsed.data.sectionName} — ${parsed.data.commodityName}: ${parsed.data.quantity}`,
  });
  revalidateAll();
  redirect(adminUrl(parsed.data.outletId, { status: "mix_saved", tab: "mix" }));
}

/** Save a whole section's mix in one submit: reads qty_<commodityId> fields. */
export async function saveSectionMixAction(formData: FormData): Promise<void> {
  const session = await requirePortalSession();
  await requireAdminSession();

  const outletId = String(formData.get("outletId") ?? "");
  const outletName = String(formData.get("outletName") ?? "");
  const sectionId = String(formData.get("sectionId") ?? "");
  const sectionName = String(formData.get("sectionName") ?? "");
  if (!outletId || !sectionId) redirect("/admin");

  const commodities = await listActiveCommodities();
  const entries = commodities.map((c) => ({
    commodityId: c.id,
    commodityName: c.name,
    quantity: clampQuantity(formData.get(`qty_${c.id}`)),
  }));

  // Reads existing mix once, writes only what changed, and returns the
  // before/after for every commodity so we can both detect a real change and
  // describe it for the notification email.
  const lines = await setSectionMix({ sectionId, sectionName, entries });

  // Only notify when Save actually changed something.
  const changed = lines.filter((l) => l.from !== l.to);
  if (changed.length > 0) {
    // Best-effort: a missing ConfigChangeLog list (not set up yet) or a
    // mail-flow hiccup must never stop the mix from saving.
    try {
      await appendConfigChange({
        storeName: outletName || "Outlet",
        action: "Section Mix Changed",
        changedByEmail: session.email,
        details: [
          { label: "Section", value: sectionName || "Section" },
          {
            label: "What changed",
            value: changed
              .map((l) => `${l.commodityName}: ${l.from} → ${l.to}`)
              .join(", "),
          },
          { label: "Previous mix", value: describeMix(lines, "from") },
          { label: "New mix", value: describeMix(lines, "to") },
        ],
      });
    } catch {
      // Swallow — the mix is already saved; the email is a nice-to-have.
    }
  }

  if (changed.length > 0) {
    logEvent({
      type: "Section Mix Changed",
      outlet: outletName || null,
      details: `${sectionName || "Section"} — ${changed
        .map((l) => `${l.commodityName}: ${l.from} → ${l.to}`)
        .join(", ")}`,
    });
  }
  revalidateAll();
  redirect(adminUrl(outletId, { status: "mix_saved", tab: "mix" }));
}

/** "Shirts: 5, Pants: 3, Shoes: 0" for one side of a mix change. */
function describeMix(lines: MixLine[], side: "from" | "to"): string {
  return lines.map((l) => `${l.commodityName}: ${l[side]}`).join(", ");
}

// ---------------------------------------------------------------------------
// Commodity daily goals
// ---------------------------------------------------------------------------

const goalSchema = z.object({
  outletId: z.string().min(1),
  outletName: z.string().min(1),
  commodityId: z.string().min(1),
  commodityName: z.string().min(1),
  dailyGoal: z.coerce.number().int().min(0).max(100000),
});

export async function setCommodityGoalAction(formData: FormData): Promise<void> {
  await requireAdminSession();
  const parsed = goalSchema.safeParse({
    outletId: formData.get("outletId"),
    outletName: formData.get("outletName"),
    commodityId: formData.get("commodityId"),
    commodityName: formData.get("commodityName"),
    dailyGoal: formData.get("dailyGoal") ?? 0,
  });
  if (!parsed.success) redirect("/admin");

  await setCommodityGoal(parsed.data);
  logEvent({
    type: "Daily Goals Saved",
    outlet: parsed.data.outletName,
    details: `${parsed.data.commodityName}: ${parsed.data.dailyGoal}`,
  });
  revalidateAll();
  redirect(adminUrl(parsed.data.outletId, { status: "goal_saved", tab: "goals" }));
}

/** Save all of an outlet's daily goals in one submit: reads goal_<commodityId>. */
export async function saveGoalsAction(formData: FormData): Promise<void> {
  await requireAdminSession();
  const outletId = String(formData.get("outletId") ?? "");
  const outletName = String(formData.get("outletName") ?? "");
  if (!outletId) redirect("/admin");

  const commodities = await listActiveCommodities();
  await setOutletGoals({
    outletId,
    outletName,
    entries: commodities.map((c) => ({
      commodityId: c.id,
      commodityName: c.name,
      dailyGoal: clampQuantity(formData.get(`goal_${c.id}`)),
    })),
  });
  logEvent({
    type: "Daily Goals Saved",
    outlet: outletName || null,
    details: commodities
      .map((c) => `${c.name}: ${clampQuantity(formData.get(`goal_${c.id}`))}`)
      .join(", "),
  });
  revalidateAll();
  redirect(adminUrl(outletId, { status: "goals_saved", tab: "goals" }));
}

/**
 * Explicitly push the outlet's current saved goals onto TODAY's open operating
 * day. Start Day snapshots goals once; goals edited afterward only change the
 * default for future days (by design). This lets an admin apply a mid-day goal
 * change to the running day so the dashboard reflects it — without ending the
 * day and losing its rotation progress.
 */
export async function applyGoalsToTodayAction(
  formData: FormData,
): Promise<void> {
  await requireAdminSession();
  const outletId = String(formData.get("outletId") ?? "");
  const outletName = String(formData.get("outletName") ?? "");
  if (!outletId) redirect("/admin");

  const commodities = await listActiveCommodities();
  const entries = commodities.map((c) => ({
    commodityId: c.id,
    commodityName: c.name,
    dailyGoal: clampQuantity(formData.get(`goal_${c.id}`)),
  }));

  // Save as the default for future days (same as Save goals)...
  await setOutletGoals({ outletId, outletName, entries });

  // ...and push these onto today's open day so the dashboard reflects them now.
  const openDay = await getOpenOperatingDay(outletId);
  if (!openDay) {
    redirect(adminUrl(outletId, { rerror: "no_open_day", tab: "goals" }));
  }
  await setDayGoals({
    operatingDayId: openDay.id,
    titlePrefix: outletName || "Outlet",
    entries: entries.map((e) => ({
      commodityId: e.commodityId,
      commodityName: e.commodityName,
      goalQuantity: e.dailyGoal,
    })),
  });

  logEvent({
    type: "Goals Applied to Today",
    outlet: outletName || null,
    details: entries.map((e) => `${e.commodityName}: ${e.dailyGoal}`).join(", "),
  });
  revalidateAll();
  redirect(adminUrl(outletId, { status: "goals_applied", tab: "goals" }));
}

// ---------------------------------------------------------------------------
// Notification settings (global) — who gets emails, which mailbox sends them,
// and which notifications are on. Stored in the NotificationSettings list and
// used by lib/graph/notifications.ts when the app sends email directly.
// ---------------------------------------------------------------------------

export async function saveNotificationSettingsAction(
  formData: FormData,
): Promise<void> {
  await requireAdminSession();
  await saveNotificationSettings({
    fromMailbox: String(formData.get("fromMailbox") ?? ""),
    // Recipients are added and removed one at a time now; keep them unless an
    // older form still posts the whole list.
    recipientsRaw: formData.has("recipients") ? String(formData.get("recipients")) : undefined,
    endOfDay: formData.get("enableEndOfDay") === "on",
    configChange: formData.get("enableConfigChange") === "on",
    override: formData.get("enableOverride") === "on",
  });
  logEvent({
    type: "Notification Settings Saved",
    details: [
      `End of Day ${formData.get("enableEndOfDay") === "on" ? "on" : "off"}`,
      `Config changes ${formData.get("enableConfigChange") === "on" ? "on" : "off"}`,
      `Overrides ${formData.get("enableOverride") === "on" ? "on" : "off"}`,
    ].join(", "),
  });
  revalidateAll();
  redirect(adminUrl("", { status: "notifications_saved", tab: "notifications" }));
}

const recipientSchema = z.email().max(254);

/** Add one email recipient (Admin Center → Notifications). */
export async function addNotificationRecipientAction(formData: FormData): Promise<void> {
  await requireAdminSession();
  const parsed = recipientSchema.safeParse(String(formData.get("email") ?? "").trim());
  if (!parsed.success) {
    redirect(adminUrl("", { rerror: "invalid_email", tab: "notifications" }));
  }
  let result: "added" | "duplicate";
  try {
    result = await addNotificationRecipient(parsed.data);
  } catch {
    redirect(adminUrl("", { rerror: "recipients_unavailable", tab: "notifications" }));
  }
  if (result === "duplicate") {
    redirect(adminUrl("", { rerror: "duplicate_email", tab: "notifications" }));
  }
  logEvent({ type: "Notification Settings Saved", details: `Recipient added: ${parsed.data}` });
  revalidateAll();
  redirect(adminUrl("", { status: "recipient_added", tab: "notifications" }));
}

/** Remove one email recipient (Admin Center → Notifications). */
export async function removeNotificationRecipientAction(formData: FormData): Promise<void> {
  await requireAdminSession();
  const email = String(formData.get("email") ?? "").trim();
  if (!email) redirect(adminUrl("", { tab: "notifications" }));
  let result: "removed" | "not_found";
  try {
    result = await removeNotificationRecipient(email);
  } catch {
    redirect(adminUrl("", { rerror: "recipients_unavailable", tab: "notifications" }));
  }
  if (result === "removed") {
    logEvent({ type: "Notification Settings Saved", details: `Recipient removed: ${email}` });
  }
  revalidateAll();
  redirect(adminUrl("", { status: "recipient_removed", tab: "notifications" }));
}

// ---------------------------------------------------------------------------
// Operating settings (hours, thresholds, misc amount)
// ---------------------------------------------------------------------------

const settingsSchema = z.object({
  outletId: z.string().min(1),
  outletName: z.string().min(1),
  operatingHoursStart: z.string().max(20).optional(),
  operatingHoursEnd: z.string().max(20).optional(),
  greenThresholdMinutes: z.coerce.number().int().min(1).max(1440),
  yellowThresholdMinutes: z.coerce.number().int().min(1).max(1440),
  miscAmount: z.coerce.number().min(0).max(1_000_000),
});

export async function saveSettingsAction(formData: FormData): Promise<void> {
  const session = await requirePortalSession();
  await requireAdminSession();

  const parsed = settingsSchema.safeParse({
    outletId: formData.get("outletId"),
    outletName: formData.get("outletName"),
    operatingHoursStart: formData.get("operatingHoursStart") ?? "",
    operatingHoursEnd: formData.get("operatingHoursEnd") ?? "",
    greenThresholdMinutes: formData.get("greenThresholdMinutes") ?? 60,
    yellowThresholdMinutes: formData.get("yellowThresholdMinutes") ?? 120,
    miscAmount: formData.get("miscAmount") ?? 0,
  });
  if (!parsed.success) redirect("/admin");

  // Store hours as Date-and-Time values whose ET time-of-day is the chosen
  // HH:MM (the date part is irrelevant - only the time is ever read back).
  const today = etDateString();
  const startTime = parseTimeOfDay(parsed.data.operatingHoursStart || null);
  const endTime = parseTimeOfDay(parsed.data.operatingHoursEnd || null);

  await saveOutletSettings({
    outletId: parsed.data.outletId,
    outletName: parsed.data.outletName,
    updatedByEmail: session.email,
    operatingHoursStart: startTime
      ? etWallTimeToIso(today, startTime) ?? undefined
      : undefined,
    operatingHoursEnd: endTime
      ? etWallTimeToIso(today, endTime) ?? undefined
      : undefined,
    greenThresholdMinutes: parsed.data.greenThresholdMinutes,
    yellowThresholdMinutes: parsed.data.yellowThresholdMinutes,
    miscAmount: parsed.data.miscAmount,
  });

  logEvent({
    type: "Store Settings Saved",
    outlet: parsed.data.outletName,
    details: [
      `Hours ${parsed.data.operatingHoursStart || "—"}–${parsed.data.operatingHoursEnd || "—"}`,
      `green under ${parsed.data.greenThresholdMinutes}m`,
      `red after ${parsed.data.yellowThresholdMinutes}m`,
    ].join(", "),
  });
  revalidateAll();
  redirect(adminUrl(parsed.data.outletId, { status: "settings_saved", tab: "settings" }));
}

// ---------------------------------------------------------------------------
// Start Day / End Day
// ---------------------------------------------------------------------------

/**
 * Outlets with a Start Day in progress on this server. Two presses at the same
 * moment (two tabs, two admins) used to both pass the "already open?" check
 * and create two open days. The second one now waits for the first to finish,
 * then sees the day is already open.
 */
const startDayQueue = new Map<string, Promise<unknown>>();

export async function startDayAction(formData: FormData): Promise<void> {
  const outletId = String(formData.get("outletId") ?? "");
  const previous = startDayQueue.get(outletId) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(() => startDayNow(formData));
  startDayQueue.set(outletId, run);
  try {
    await run;
  } finally {
    if (startDayQueue.get(outletId) === run) startDayQueue.delete(outletId);
  }
}

async function startDayNow(formData: FormData): Promise<void> {
  const session = await requirePortalSession();
  await requireAdminSession();

  const outletId = String(formData.get("outletId") ?? "");
  if (!outletId) redirect("/admin");

  const existing = await getOpenOperatingDay(outletId);
  if (existing) {
    redirect(adminUrl(outletId, { status: "already_open", tab: "overview" }));
  }

  const [outlet, settings, commodities] = await Promise.all([
    getOutlet(outletId),
    getOutletSettings(outletId),
    listActiveCommodities(),
  ]);
  const goals = await listGoalsForOutlet(outletId);
  const goalById = new Map(goals.map((g) => [g.commodityId, g.dailyGoal]));

  const today = etDateString();
  const operatingDateIso =
    etWallTimeToIso(today, { hours: 12, minutes: 0 }) ??
    new Date().toISOString();

  const day = await createOperatingDay({
    outletId,
    title: `${outlet?.name ?? "Outlet"} — ${today}`,
    operatingDate: operatingDateIso,
    startedByEmail: session.email,
    operatingHoursStart: settings.operatingHoursStart,
    operatingHoursEnd: settings.operatingHoursEnd,
    greenThresholdMinutes: settings.greenThresholdMinutes,
    yellowThresholdMinutes: settings.yellowThresholdMinutes,
  });

  // Snapshot each active commodity's goal onto the day.
  for (const commodity of commodities) {
    await createDayGoal({
      operatingDayId: day.id,
      title: `${outlet?.name ?? "Outlet"} — ${commodity.name} — ${today}`,
      commodityId: commodity.id,
      goalQuantity: goalById.get(commodity.id) ?? 0,
    });
  }

  revalidateAll();
  redirect(adminUrl(outletId, { status: "day_started", tab: "overview" }));
}

export async function endDayAction(formData: FormData): Promise<void> {
  const session = await requirePortalSession();
  await requireAdminSession();

  const outletId = String(formData.get("outletId") ?? "");
  if (!outletId) redirect("/admin");

  const openDay = await getOpenOperatingDay(outletId);
  if (!openDay) {
    redirect(adminUrl(outletId, { status: "no_open_day", tab: "overview" }));
  }

  await closeOperatingDay(openDay.id, session.email);

  // If a duplicate open day ever slipped in (two Start Day presses at once
  // before the guard above existed), close it too, so it can't reappear as
  // "today" after End Day. Best-effort; never blocks End Day.
  try {
    for (let i = 0; i < 5; i++) {
      const stray = await getOpenOperatingDay(outletId);
      if (!stray || stray.id === openDay.id) break;
      await closeOperatingDay(stray.id, session.email);
    }
  } catch {
    // Ignore — the main day is already closed.
  }

  // Record the End-of-Day summary + a ready-to-send email body. Best-effort:
  // a missing EndOfDayLog list or a mail hiccup must never stop End Day from
  // succeeding (the day is already closed, and the on-screen summary still
  // renders from the live data).
  try {
    const summary = await getEndOfDaySummary(openDay.id);
    if (summary.found) {
      // Week to date: Monday's email holds Monday only; each later day adds
      // itself, so Friday's email holds Monday–Friday. Resets every Monday.
      // If the earlier days can't be read, fall back to today's report alone,
      // exactly as before — the email is never skipped because of this.
      // (Same builder as Admin Center → EOD Emails → Resend.)
      const email = await buildEndOfDayEmail(outletId, openDay.id, summary);
      const dateLabel = email.dateLabel;
      const emailBodyHtml = email.html;
      await appendEndOfDayLog({
        outletName: summary.outletName,
        dateLabel,
        subject: email.subject,
        totalRotations: summary.totalRotations,
        totalUnits: summary.totalUnits,
        goalsMet: summary.goalsMet,
        goalsTotal: summary.goalsTotal,
        skipped: summary.overrides,
        manualRotations: summary.manualRotations,
        endedByEmail: session.email,
        emailBodyHtml,
      });
    }
  } catch {
    // Swallow — the day is closed and the dashboard summary is unaffected.
  }

  revalidateAll();
  // Show the End-of-Day dashboard for the day we just closed.
  redirect(
    `/admin/day-summary?outletId=${encodeURIComponent(
      outletId,
    )}&dayId=${encodeURIComponent(openDay.id)}`,
  );
}

// ---------------------------------------------------------------------------
// Manual rotation (Admin Center) — leadership recording a rotation that
// physically happened but wasn't entered on the Input Screen. They pick the
// section that's up next and type the quantity per commodity.
//
// It is a REAL rotation: recorded as RotationType=Manual (so it stays
// identifiable in the audit trail and the end-of-day report), and it counts
// toward the section's freshness, the day's Total Rotations, and commodity
// goal progress exactly like a Standard rotation — see lib/graph/day-view.ts.
//
// Because it advances the rotation cycle, it is ORDER-ENFORCED here with the
// same rule the Input Screen uses. Without that check a manual entry for a
// section that isn't up next would still push the pointer one slot forward,
// silently skipping whichever section the store actually owed next.
// ---------------------------------------------------------------------------

function clampQuantity(raw: FormDataEntryValue | null): number {
  const n = Number(raw ?? 0);
  return Number.isFinite(n) ? Math.max(0, Math.min(100000, Math.floor(n))) : 0;
}

export async function manualRotationAction(formData: FormData): Promise<void> {
  const session = await requirePortalSession();
  await requireAdminSession();

  const outletId = String(formData.get("outletId") ?? "");
  const sectionId = String(formData.get("sectionId") ?? "");
  if (!outletId || !sectionId) redirect("/admin");

  const openDay = await getOpenOperatingDay(outletId);
  if (!openDay) {
    redirect(adminUrl(outletId, { rerror: "no_open_day", tab: "rotation" }));
  }

  const [sections, commodities] = await Promise.all([
    listActiveSectionsForOutlet(outletId),
    listActiveCommodities(),
  ]);
  const section = sections.find((s) => s.id === sectionId);
  if (!section) {
    redirect(adminUrl(outletId, { rerror: "unknown_section", tab: "rotation" }));
  }

  // Same order rule as the Input Screen — a manual entry advances the cycle,
  // so it may only be recorded against the section that is currently up next.
  const rotations = await getRotationsForOperatingDay(openDay.id);
  const nextId = getNextSectionId(sections, advancingPressCount(rotations));
  if (nextId && sectionId !== nextId) {
    redirect(adminUrl(outletId, { rerror: "out_of_order", tab: "rotation" }));
  }

  const items = commodities
    .map((c) => ({
      commodityId: c.id,
      commodityName: c.name,
      quantity: clampQuantity(formData.get(`qty_${c.id}`)),
    }))
    .filter((x) => x.quantity > 0);

  if (items.length === 0) {
    redirect(adminUrl(outletId, { rerror: "no_quantities", tab: "rotation" }));
  }

  // Re-check immediately before writing: the reads above are the window in
  // which a near-simultaneous press on the Input Screen could also have passed
  // the check. This shrinks that window to near-zero.
  const latestRotations = await getRotationsForOperatingDay(openDay.id);
  const latestNextId = getNextSectionId(
    sections,
    advancingPressCount(latestRotations),
  );
  if (latestNextId && sectionId !== latestNextId) {
    redirect(adminUrl(outletId, { rerror: "out_of_order", tab: "rotation" }));
  }

  await appendRotation({
    operatingDayId: openDay.id,
    outletId,
    sectionId,
    sectionName: section.name,
    rotationType: "Manual",
    performedByEmail: session.email,
    commodities: items,
  });

  revalidateAll();
  redirect(adminUrl(outletId, { status: "manual_done", tab: "rotation" }));
}

// ---------------------------------------------------------------------------
// Admin Center → EOD Emails: test email + resend past End-of-Day emails.
// Both send directly (lib/graph/eod-email.ts) and never change End Day, the
// notification settings or any rotation data.
// ---------------------------------------------------------------------------

function eodUrl(opts: { status?: string; rerror?: string; rmsg?: string }): string {
  return adminUrl("", { ...opts, tab: "eod" });
}

/** Send one test email to one of the configured recipients. */
export async function sendTestEmailAction(formData: FormData): Promise<void> {
  const session = await requirePortalSession();
  await requireAdminSession();
  const to = String(formData.get("to") ?? "").trim();

  let settings;
  try {
    settings = await getNotificationSettings();
  } catch {
    redirect(eodUrl({ rerror: "recipients_unavailable" }));
  }
  if (!settings.fromMailbox) redirect(eodUrl({ rerror: "no_from_mailbox" }));
  if (!settings.recipients.some((r) => r.toLowerCase() === to.toLowerCase())) {
    redirect(eodUrl({ rerror: "unknown_recipient" }));
  }

  let failure: string | null = null;
  try {
    await sendTestEmail({ fromMailbox: settings.fromMailbox, to, sentBy: session.email });
  } catch (err) {
    failure = describeSendError(err);
  }

  if (failure) {
    console.error("[eod] test email not sent:", failure);
    logEvent({
      type: "Email Not Sent",
      details: `Test email to ${to} was not sent. Microsoft 365 said: ${failure}`,
    });
    redirect(
      eodUrl({
        rerror: "send_failed",
        rmsg: `The test email to ${to} was not sent. Microsoft 365 said: ${failure}`,
      }),
    );
  }
  logEvent({ type: "Test Email Sent", details: `To ${to}, from ${settings.fromMailbox}` });
  redirect(
    eodUrl({
      status: "test_sent",
      rmsg: `Microsoft 365 accepted the test email for ${to}. It should arrive within a few minutes — check Junk if it doesn't.`,
    }),
  );
}

/** Resend the End-of-Day emails of up to 7 past days to chosen recipients. */
export async function resendEndOfDayEmailsAction(formData: FormData): Promise<void> {
  await requirePortalSession();
  await requireAdminSession();

  const fromDate = String(formData.get("fromDate") ?? "");
  const days = Number(formData.get("days") ?? 0);
  const outlet = String(formData.get("outletId") ?? "all");
  const picked = formData.getAll("to").map((v) => String(v).trim()).filter(Boolean);

  if (!/^\d{4}-\d{2}-\d{2}$/.test(fromDate) || !Number.isInteger(days) || days < 1 || days > RESEND_MAX_DAYS) {
    redirect(eodUrl({ rerror: "bad_range" }));
  }
  const today = etDateString();
  if (fromDate > today) redirect(eodUrl({ rerror: "bad_range" }));
  const lastDate = addDays(fromDate, days - 1);
  const toDate = lastDate > today ? today : lastDate;

  let settings;
  try {
    settings = await getNotificationSettings();
  } catch {
    redirect(eodUrl({ rerror: "recipients_unavailable" }));
  }
  if (!settings.fromMailbox) redirect(eodUrl({ rerror: "no_from_mailbox" }));
  // Only the configured recipients can be chosen — never a typed address.
  const known = new Map(settings.recipients.map((r) => [r.toLowerCase(), r]));
  const to = [...new Set(picked.map((p) => p.toLowerCase()))]
    .map((k) => known.get(k))
    .filter((v): v is string => Boolean(v));
  if (to.length === 0) redirect(eodUrl({ rerror: "no_recipients_selected" }));

  let result;
  try {
    result = await resendEndOfDayEmails({
      fromMailbox: settings.fromMailbox,
      to,
      outletIds: outlet === "all" ? "all" : [outlet],
      fromDate,
      toDate,
    });
  } catch (err) {
    redirect(eodUrl({ rerror: "send_failed", rmsg: `Nothing was sent: ${describeSendError(err)}` }));
  }

  const rangeLabel = fromDate === toDate ? fromDate : `${fromDate} to ${toDate}`;
  const who = to.length === 1 ? to[0] : `${to.length} recipients`;

  if (result.sent.length > 0) {
    logEvent({
      type: "End-of-Day Email Resent",
      details: `${result.sent.length} email(s) for ${rangeLabel} to ${to.join(", ")}: ${result.sent
        .map((s) => `${s.outlet} ${s.date}`)
        .join(", ")}`,
    });
  }
  for (const f of result.failed) {
    console.error("[eod] resend failed:", f.outlet, f.date, f.reason);
    logEvent({
      type: "Email Not Sent",
      outlet: f.outlet,
      details: `End of Day email for ${f.date} (resend) was not sent. Microsoft 365 said: ${f.reason}`,
    });
  }

  if (result.found === 0) {
    redirect(eodUrl({ rerror: "no_days", rmsg: `No ended days were found for ${rangeLabel}.` }));
  }
  if (result.failed.length > 0) {
    redirect(
      eodUrl({
        rerror: "send_failed",
        rmsg: `${result.sent.length} of ${result.found} End-of-Day emails sent. Not sent: ${result.failed
          .map((f) => `${f.outlet} ${f.date}`)
          .join(", ")}. Microsoft 365 said: ${result.failed[0].reason}`,
      }),
    );
  }
  redirect(
    eodUrl({
      status: "eod_resent",
      rmsg:
        result.sent.length === 1
          ? `Microsoft 365 accepted the End-of-Day email (${result.sent[0].outlet}, ${rangeLabel}) for ${who}.`
          : `Microsoft 365 accepted all ${result.sent.length} End-of-Day emails (${rangeLabel}) for ${who}.`,
    }),
  );
}

