import { z } from 'zod';

/** Upper bound on how many WhatsApp numbers the storefront lists. */
export const MAX_WHATSAPP_NUMBERS = 10;

/**
 * Normalise a phone number to the digits-only international form `wa.me`
 * links need (country code, no `+`, no spaces). Bangladeshi local numbers
 * (`01XXXXXXXXX`) get the 880 country code. Returns null when the input is
 * not a plausible phone number.
 */
export function normalizeWhatsAppNumber(input: string): string | null {
  const trimmed = input.trim();
  if (!/^\+?[\d\s\-().]+$/.test(trimmed)) return null;
  let digits = trimmed.replace(/\D/g, '');
  if (trimmed.startsWith('00')) digits = digits.slice(2);
  // Bangladeshi mobile written locally: 01XXXXXXXXX (11 digits).
  if (/^01[3-9]\d{8}$/.test(digits)) return `88${digits}`;
  // Bangladeshi mobile with country code must be exactly 880 1X XXXXXXXX.
  if (digits.startsWith('880')) {
    return /^8801[3-9]\d{8}$/.test(digits) ? digits : null;
  }
  // Any other country: E.164 allows 8-15 digits and no leading zero.
  return /^[1-9]\d{7,14}$/.test(digits) ? digits : null;
}

const WhatsAppNumberSchema = z.object({
  label: z.string().trim().max(40),
  number: z
    .string()
    .max(32)
    .transform((value, context) => {
      const normalized = normalizeWhatsAppNumber(value);
      if (!normalized) {
        context.addIssue({
          code: 'custom',
          message: 'Enter a valid WhatsApp number, e.g. 01712345678',
        });
        return z.NEVER;
      }
      return normalized;
    }),
});

export const WhatsAppNumbersSchema = z
  .object({
    numbers: z.array(WhatsAppNumberSchema).max(MAX_WHATSAPP_NUMBERS),
  })
  .superRefine((value, context) => {
    const seen = new Set<string>();
    value.numbers.forEach((entry, index) => {
      if (seen.has(entry.number)) {
        context.addIssue({
          code: 'custom',
          path: ['numbers', index, 'number'],
          message: 'This number is already in the list',
        });
      }
      seen.add(entry.number);
    });
  });

export type WhatsAppNumbers = z.infer<typeof WhatsAppNumbersSchema>;
