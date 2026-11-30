import { calendarTools, loadEvents, type CalendarSettings } from "./calendar.js";
import { driveRoots, driveTools, type DriveSettings } from "./drive.js";
import { emailTools, testEmail, type EmailSettings } from "./email.js";
import type { ConnectorTool } from "./types.js";

export * from "./types.js";
export { detectDriveFolders, driveRoots, resolveDrivePath, searchDrive, type DriveRoot, type DriveSettings } from "./drive.js";
export { eventIcs, formatEvent, freeSlots, loadEvents, parseIcs, parseWhen, type CalEvent, type CalendarSettings } from "./calendar.js";
export { attachmentsOf, emailPreset, htmlToText, textPart, type EmailSettings } from "./email.js";

/**
 * Built-in connectors: email, calendar and drive, run inside the engine on this machine. They are
 * off until set up in Settings (or preset by the template). Their tools are ordinary tools, so the
 * approval rules, the admin policy and the audit log apply to them like any other.
 */
export interface ConnectorSettings {
  email?: EmailSettings;
  calendar?: CalendarSettings;
  drive?: DriveSettings;
}

export const BUILTIN_CONNECTORS = ["email", "calendar", "drive"] as const;
export type BuiltinConnector = (typeof BUILTIN_CONNECTORS)[number];

/** Where each connector keeps its password in the user's keys. */
export const connectorSecret = (name: BuiltinConnector) => `connector.${name}`;

/** Whether a connector is switched on and has enough settings to try. */
export function connectorConfigured(name: BuiltinConnector, s: ConnectorSettings): boolean {
  const c = s[name];
  if (!c || c.enabled === false) return false;
  if (name === "email") return !!(s.email?.user && (s.email.imapHost || s.email.user.includes("@")));
  if (name === "calendar") return !!(s.calendar?.feeds?.some(Boolean) || s.calendar?.caldavUrl);
  return c.enabled === true || !!s.drive?.folders?.length;
}

export function connectorTools(name: BuiltinConnector, s: ConnectorSettings, secret: (key: string) => string | undefined): ConnectorTool[] {
  const pw = () => secret(connectorSecret(name));
  if (name === "email") return emailTools(s.email, pw);
  if (name === "calendar") return calendarTools(s.calendar, pw);
  return driveTools(s.drive);
}

/** A one-line check for the Settings screen. Throws with a readable reason on failure. */
export async function testConnector(name: BuiltinConnector, s: ConnectorSettings, secret: (key: string) => string | undefined): Promise<string> {
  if (name === "email") return testEmail(s.email, secret(connectorSecret("email")));
  if (name === "calendar") {
    if (!s.calendar?.feeds?.some(Boolean) && !s.calendar?.caldavUrl) throw new Error("Add a calendar address (.ics) or a CalDAV calendar first.");
    const now = new Date();
    const { events, errors } = await loadEvents(s.calendar ?? {}, secret(connectorSecret("calendar")), now, new Date(now.getTime() + 7 * 86_400_000));
    if (errors.length && !events.length) throw new Error(errors.join("; "));
    return `Connected. ${events.length} event${events.length === 1 ? "" : "s"} in the next 7 days.${errors.length ? ` Some calendars failed: ${errors.join("; ")}` : ""}`;
  }
  const roots = driveRoots(s.drive);
  if (!roots.length) throw new Error("No drive folders found on this machine.");
  return `Found ${roots.map((r) => r.name).join(", ")}.`;
}
export * from "./catalog.js";
