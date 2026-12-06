/** The fields a CSV column can be mapped to, and a best guess from the column's name. */
export const IMPORT_FIELDS = {
  organization_name: { label: "Organisation name", aliases: ["company", "company name", "organisation", "organization", "business", "business name", "account", "account name"] },
  company_number: { label: "Company number", aliases: ["company number", "companies house number", "crn", "company no", "registration number"] },
  legal_form: { label: "Legal form", aliases: ["legal form", "company type", "entity type"] },
  website: { label: "Website", aliases: ["website", "web", "url", "domain", "site"] },
  org_phone: { label: "Organisation phone", aliases: ["company phone", "office phone", "main phone", "business phone"] },
  address_line1: { label: "Address line 1", aliases: ["address", "address 1", "address line 1", "street"] },
  town: { label: "Town", aliases: ["town", "city", "locality"] },
  postcode: { label: "Postcode", aliases: ["postcode", "post code", "zip", "postal code"] },
  category: { label: "Category", aliases: ["category", "industry", "sector", "business type"] },
  person_name: { label: "Person's name", aliases: ["name", "full name", "contact", "contact name", "person"] },
  first_name: { label: "First name", aliases: ["first name", "firstname", "forename", "given name"] },
  last_name: { label: "Last name", aliases: ["last name", "lastname", "surname", "family name"] },
  role_title: { label: "Job title", aliases: ["job title", "title", "role", "position"] },
  email: { label: "Email", aliases: ["email", "e-mail", "email address", "contact email"] },
  phone: { label: "Phone", aliases: ["phone", "telephone", "mobile", "tel", "phone number", "contact phone"] },
  lifecycle: { label: "Lifecycle", aliases: ["lifecycle", "status", "stage"] },
  note: { label: "Note", aliases: ["note", "notes", "comments", "description"] },
} as const;

export type ImportField = keyof typeof IMPORT_FIELDS;
export const IMPORT_FIELD_KEYS = Object.keys(IMPORT_FIELDS) as ImportField[];

/** Column index → field ("custom:<key>" for a custom field), or absent to ignore the column. */
export type ImportMapping = Record<string, ImportField | `custom:${string}`>;

const columnKey = (h: string) => h.trim().toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");

export function guessMapping(headers: string[]): ImportMapping {
  const mapping: ImportMapping = {};
  const used = new Set<string>();
  headers.forEach((h, i) => {
    const key = columnKey(h);
    for (const f of IMPORT_FIELD_KEYS) {
      if (used.has(f)) continue;
      // Aliases go through the same normalising as the column name, so "e-mail" matches "E-mail" and "E_mail".
      if (key === columnKey(f) || (IMPORT_FIELDS[f].aliases as readonly string[]).some((a) => columnKey(a) === key)) {
        mapping[String(i)] = f;
        used.add(f);
        return;
      }
    }
  });
  return mapping;
}

/** Applies a mapping to one row: field → trimmed value (empty values left out). */
export function mapRow(row: string[], mapping: ImportMapping): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [idx, field] of Object.entries(mapping)) {
    const v = (row[Number(idx)] ?? "").trim();
    if (v) out[field] = v;
  }
  if (!out.person_name && (out.first_name || out.last_name)) {
    out.person_name = [out.first_name, out.last_name].filter(Boolean).join(" ");
  }
  delete out.first_name;
  delete out.last_name;
  return out;
}
