import { z } from "zod";

export const isoDateTimeUtcSchema = z.iso.datetime({
  offset: false,
  local: false,
});

/** `true` when `value` is a valid IANA timezone identifier (FR-036). */
export function isValidIanaTimezone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export const ianaTimezoneSchema = z
  .string()
  .refine(isValidIanaTimezone, "Must be a valid IANA timezone identifier");

export const koboAmountSchema = z
  .number()
  .int("Amount must be an integer number of kobo")
  .nonnegative("Amount in kobo cannot be negative");
