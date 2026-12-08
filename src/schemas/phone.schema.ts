import * as z from "zod";

/** Optional phone: empty is fine; otherwise digits with + ( ) - spaces, 6+ digits. */
export const optionalPhoneSchema = z
  .string()
  .trim()
  .max(32)
  .refine(
    (value) =>
      value === "" ||
      (/^\+?[\d\s\-().]+$/.test(value) &&
        (value.match(/\d/g) ?? []).length >= 6),
    "Enter a valid phone number.",
  )
  .optional()
  .nullable();
