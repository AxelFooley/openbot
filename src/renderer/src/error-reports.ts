import type { CentralAuthUser } from "@openbot/contracts/ipc";
import { isBoolean, isDynamicRecord, isNumber } from "@openbot/contracts/runtime-values";
import { analyticsOnByDefault, type FailureProperties } from "@openbot/telemetry";

export const WEB_PREFERENCE = "openbot:web:error-reports-enabled";
const WEB_ACCOUNT_PENDING = "openbot:web:analytics-account-pending";
const WEB_KEEP_OFF = "openbot:web:analytics-keep-off";

export function configureWebReports(_user: Pick<CentralAuthUser, "id" | "email"> | null): void {}

let webChoice: boolean | null = null;

export function webReportsEnabled(): boolean {
  try {
    const stored = localStorage.getItem(WEB_PREFERENCE);
    if (stored !== null) return stored === "true";
  } catch {
    return false;
  }
  return webChoice ?? webAnalyticsDefault();
}

export function webReportsAgreed(): boolean {
  try {
    return localStorage.getItem(WEB_PREFERENCE) === "true";
  } catch {
    return false;
  }
}

function languageRegion(language: string): string | undefined {
  try {
    return new Intl.Locale(language).region;
  } catch {
    return undefined;
  }
}

export function webAnalyticsDefault(): boolean {
  return analyticsOnByDefault(languageRegion(navigator.language), Intl.DateTimeFormat().resolvedOptions().timeZone);
}

export function webKeepsOff(): boolean {
  try {
    return localStorage.getItem(WEB_PREFERENCE) === "false" && localStorage.getItem(WEB_KEEP_OFF) !== "false";
  } catch {
    return true;
  }
}

export function setWebReportsEnabled(value: boolean): boolean {
  webChoice = value;
  try {
    const keepOff = !value && webKeepsOff();
    localStorage.setItem(WEB_PREFERENCE, String(value));
    localStorage.setItem(WEB_KEEP_OFF, String(keepOff));
  } catch {}
  return value;
}

export interface WebAccountPending {
  enabled: boolean;
  at: number;
}

export function webAccountPending(): WebAccountPending | null {
  try {
    const stored = JSON.parse(localStorage.getItem(WEB_ACCOUNT_PENDING) ?? "null");
    return isDynamicRecord(stored) && isBoolean(stored.enabled) && isNumber(stored.at)
      ? { enabled: stored.enabled, at: stored.at }
      : null;
  } catch {
    return null;
  }
}

export function setWebAccountPending(value: boolean | null): void {
  try {
    if (value === null) localStorage.removeItem(WEB_ACCOUNT_PENDING);
    else localStorage.setItem(WEB_ACCOUNT_PENDING, JSON.stringify({ enabled: value, at: Date.now() }));
  } catch {}
}

export function reportNotification(_properties: FailureProperties): void {}

export function reportErrorBanner(_error: unknown, _operation: FailureProperties["operation"] = "other"): void {}
