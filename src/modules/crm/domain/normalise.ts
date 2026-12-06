import { domainToASCII } from "node:url";

/**
 * Normalisers used for storage, matching and search. Each returns null for input it cannot make sense of, so bad
 * data is reported rather than stored in a form that would never match anything.
 */

export function normaliseEmail(raw: string | null | undefined): string | null {
  const v = (raw ?? "").trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v) || v.length > 254) return null;
  const [local, host] = v.split("@");
  const ascii = domainToASCII(host);
  return ascii ? `${local}@${ascii}` : null;
}

/** UK-first phone normalisation to E.164. Other countries need a leading + and country code. */
export function normalisePhone(raw: string | null | undefined): string | null {
  const v = (raw ?? "").trim();
  if (!v) return null;
  const plus = v.startsWith("+") || v.startsWith("00");
  let digits = v.replace(/[^0-9]/g, "");
  if (v.startsWith("00")) digits = digits.slice(2);
  if (plus) {
    if (digits.startsWith("440")) digits = "44" + digits.slice(3); // +44 (0)20 … written with the trunk zero
    return /^[1-9][0-9]{6,14}$/.test(digits) ? `+${digits}` : null;
  }
  if (digits.startsWith("44") && digits.length === 12) return `+${digits}`;
  if (digits.startsWith("0") && digits.length === 11) return `+44${digits.slice(1)}`;
  return null;
}

/** A bare, lower-case, ASCII host name without "www.", from a URL, a host or an email address. */
export function normaliseDomain(raw: string | null | undefined): string | null {
  let v = (raw ?? "").trim().toLowerCase();
  if (!v) return null;
  if (v.includes("@") && !v.includes("/")) v = v.split("@").pop()!;
  v = v.replace(/^[a-z][a-z0-9+.-]*:\/\//, "").split(/[/?#]/)[0].split(":")[0].replace(/\.$/, "");
  v = v.replace(/^www\d?\./, "");
  const ascii = domainToASCII(v);
  if (!ascii || !/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/.test(ascii)) return null;
  return ascii;
}

export function websiteUrl(raw: string | null | undefined): string | null {
  const d = normaliseDomain(raw);
  if (!d) return null;
  const v = (raw ?? "").trim();
  return /^https?:\/\//i.test(v) ? v : `https://${v.replace(/^\/+/, "")}`;
}

/** UK postcode in its standard form ("SW1A 1AA"), or null. */
export function normalisePostcode(raw: string | null | undefined): string | null {
  const v = (raw ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!/^[A-Z]{1,2}[0-9][A-Z0-9]?[0-9][A-Z]{2}$/.test(v)) return null;
  return `${v.slice(0, -3)} ${v.slice(-3)}`;
}

/** Companies House numbers are 8 characters; leading zeros are often dropped in spreadsheets. */
export function normaliseCompanyNumber(raw: string | null | undefined): string | null {
  const v = (raw ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!v) return null;
  const padded = /^[0-9]+$/.test(v) ? v.padStart(8, "0") : v.length === 8 ? v : v.slice(0, 2) + v.slice(2).padStart(6, "0");
  return /^[A-Z0-9]{8}$/.test(padded) ? padded : null;
}

/** Free email providers: their domain says nothing about which business someone works for. */
export const FREE_MAIL_DOMAINS = new Set([
  "gmail.com", "googlemail.com", "hotmail.com", "hotmail.co.uk", "outlook.com", "outlook.co.uk", "live.com",
  "live.co.uk", "msn.com", "yahoo.com", "yahoo.co.uk", "ymail.com", "icloud.com", "me.com", "mac.com", "aol.com",
  "aol.co.uk", "btinternet.com", "btopenworld.com", "sky.com", "virginmedia.com", "ntlworld.com", "blueyonder.co.uk",
  "talktalk.net", "tiscali.co.uk", "protonmail.com", "proton.me", "pm.me", "gmx.com", "gmx.co.uk", "mail.com",
  "zoho.com", "fastmail.com", "hey.com", "yandex.com",
]);

export function isFreeMailDomain(domain: string | null): boolean {
  return domain != null && FREE_MAIL_DOMAINS.has(domain);
}

/** The business domain implied by an email address, unless it is a free-mail provider. */
export function businessDomainOfEmail(email: string | null): string | null {
  if (!email) return null;
  const d = normaliseDomain(email.split("@")[1]);
  return d && !isFreeMailDomain(d) ? d : null;
}

const ROLE_LOCAL_PARTS = new Set([
  "info", "hello", "hi", "contact", "enquiries", "enquiry", "sales", "admin", "office", "support", "accounts",
  "team", "mail", "bookings", "booking", "reception", "help", "marketing", "jobs", "careers", "noreply", "no-reply",
]);

export function isRoleAddress(email: string): boolean {
  return ROLE_LOCAL_PARTS.has(email.split("@")[0]);
}

/** Pence from "£1,250.50", "1250.5" or "1250". Null for anything else, including negatives. */
export function parsePence(raw: string | null | undefined): number | null {
  const v = (raw ?? "").trim().replace(/^£/, "").replace(/,/g, "");
  if (!/^[0-9]+(\.[0-9]{1,2})?$/.test(v)) return null;
  const [whole, frac = ""] = v.split(".");
  return Number(whole) * 100 + Number(frac.padEnd(2, "0"));
}

export function formatPence(pence: number | bigint | null | undefined): string {
  if (pence == null) return "—";
  const n = Number(pence);
  return new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP", minimumFractionDigits: n % 100 === 0 ? 0 : 2 })
    .format(n / 100);
}
