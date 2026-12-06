import { describe, expect, it } from "vitest";
import {
  businessDomainOfEmail, formatPence, isFreeMailDomain, isRoleAddress, normaliseCompanyNumber, normaliseDomain,
  normaliseEmail, normalisePhone, normalisePostcode, parsePence, websiteUrl,
} from "@/modules/crm/domain/normalise";
import { CsvError, parseCsv, toCsv } from "@/modules/crm/domain/csv";
import { guessMapping, mapRow } from "@/modules/crm/domain/import-mapping";

describe("normalising contact details", () => {
  it.each([
    ["  Alice@Example.CO.UK ", "alice@example.co.uk"],
    ["bob+tag@sub.example.com", "bob+tag@sub.example.com"],
    ["café@bücher.example", "café@xn--bcher-kva.example"],
    ["not an email", null], ["a@b", null], ["@example.com", null], ["", null], [null, null],
  ])("email %j → %j", (raw, out) => expect(normaliseEmail(raw)).toBe(out));

  it.each([
    ["07700 900123", "+447700900123"],
    ["(0113) 496 0000", "+441134960000"],
    ["+44 (0)20 7946 0000", "+442079460000"],
    ["0044 20 7946 0000", "+442079460000"],
    ["447700900123", "+447700900123"],
    ["+1 415 555 0100", "+14155550100"],
    ["0770090012", null], ["12345", null], ["+0 123", null], ["phone me", null], ["", null],
  ])("phone %j → %j", (raw, out) => expect(normalisePhone(raw)).toBe(out));

  it.each([
    ["https://www.Example.co.uk/about?x=1", "example.co.uk"],
    ["example.com", "example.com"],
    ["http://example.com:8080/", "example.com"],
    ["www2.example.org", "example.org"],
    ["jo@shop.example.com", "shop.example.com"],
    ["bücher.example", "xn--bcher-kva.example"],
    ["localhost", null], ["not a domain", null], ["http://", null], ["", null],
  ])("domain %j → %j", (raw, out) => expect(normaliseDomain(raw)).toBe(out));

  it("keeps a full website address and adds https to a bare one", () => {
    expect(websiteUrl("http://example.com/x")).toBe("http://example.com/x");
    expect(websiteUrl("example.com")).toBe("https://example.com");
    expect(websiteUrl("nonsense")).toBeNull();
  });

  it.each([
    ["sw1a1aa", "SW1A 1AA"], [" ls1  4ap ", "LS1 4AP"], ["M1 1AE", "M1 1AE"], ["CR2 6XH", "CR2 6XH"],
    ["DN55 1PT", "DN55 1PT"], ["12345", null], ["SW1A", null], ["", null],
  ])("postcode %j → %j", (raw, out) => expect(normalisePostcode(raw)).toBe(out));

  it.each([
    ["1234567", "01234567"], ["01234567", "01234567"], ["SC123456", "SC123456"], ["sc 12345", "SC012345"],
    ["NI 1234", "NI001234"], ["123456789", null], ["", null],
  ])("company number %j → %j", (raw, out) => expect(normaliseCompanyNumber(raw)).toBe(out));

  it("tells business domains from free mail, and role addresses from people", () => {
    expect(isFreeMailDomain("gmail.com")).toBe(true);
    expect(isFreeMailDomain("archer.co.uk")).toBe(false);
    expect(businessDomainOfEmail("jo@btinternet.com")).toBeNull();
    expect(businessDomainOfEmail("jo@archer.co.uk")).toBe("archer.co.uk");
    expect(isRoleAddress("info@archer.co.uk")).toBe(true);
    expect(isRoleAddress("jo@archer.co.uk")).toBe(false);
  });

  it("reads and writes money in pence without floating-point errors", () => {
    expect(parsePence("£1,250.50")).toBe(125050);
    expect(parsePence("0.1")).toBe(10);
    expect(parsePence("19.99")).toBe(1999);
    expect(parsePence("1250")).toBe(125000);
    expect(parsePence("-5")).toBeNull();
    expect(parsePence("1.234")).toBeNull();
    expect(formatPence(125050)).toBe("£1,250.50");
    expect(formatPence(125000)).toBe("£1,250");
    expect(formatPence(BigInt(99))).toBe("£0.99");
    expect(formatPence(null)).toBe("—");
  });
});

describe("CSV", () => {
  it("reads quoted fields, doubled quotes, line breaks inside quotes, CRLF and a BOM", () => {
    const t = parseCsv('﻿Name,Note\r\n"Smith, Jo","Said ""hi""\nthen left"\r\nAl,\r\n');
    expect(t.headers).toEqual(["Name", "Note"]);
    expect(t.rows).toEqual([["Smith, Jo", 'Said "hi"\nthen left'], ["Al", ""]]);
  });

  it("detects semicolon-separated files and pads or trims rows to the header", () => {
    const t = parseCsv("a;b;c\n1;2\n1;2;3;4\n");
    expect(t.rows).toEqual([["1", "2", ""], ["1", "2", "3"]]);
  });

  it("skips blank lines and rejects files it cannot read honestly", () => {
    expect(parseCsv("a\n\n1\n\n").rows).toEqual([["1"]]);
    expect(() => parseCsv("")).toThrow(CsvError);
    expect(() => parseCsv('a\n"open')).toThrow(/never closed/);
    expect(() => parseCsv("Email,email\nx,y")).toThrow(/both called/);
    expect(() => parseCsv(",\n1,2")).toThrow(/column names/);
    expect(() => parseCsv("a\n1\n2\n3", 2)).toThrow(/more than 2 rows/);
  });

  it("writes CSV that reads back the same, with formulas neutralised", () => {
    const rows = [["Jo, \"The\" Boss", "=HYPERLINK(\"x\")", 42, null], ["+44 7700", "-1", "@SUM(A1)", new Date("2026-01-02T03:04:05Z")]];
    const csv = toCsv(["a", "b", "c", "d"], rows);
    expect(csv.startsWith("﻿")).toBe(true);
    const back = parseCsv(csv);
    expect(back.rows).toEqual([
      ['Jo, "The" Boss', "'=HYPERLINK(\"x\")", "42", ""],
      ["'+44 7700", "'-1", "'@SUM(A1)", "2026-01-02T03:04:05.000Z"],
    ]);
  });
});

describe("import column mapping", () => {
  it("guesses fields from common column names, each field once", () => {
    expect(guessMapping(["Company Name", "Contact", "E-mail", "Mobile", "Post_Code", "Notes", "Email", "Unknown"])).toEqual({
      0: "organization_name", 1: "person_name", 2: "email", 3: "phone", 4: "postcode", 5: "note",
    });
    expect(guessMapping(["First name", "Surname", "Job Title", "Companies House Number"])).toEqual({
      0: "first_name", 1: "last_name", 2: "role_title", 3: "company_number",
    });
  });

  it("maps a row, joins first and last names and leaves empty values out", () => {
    const mapping = { 0: "first_name", 1: "last_name", 2: "email", 3: "custom:person:shoe_size" } as const;
    expect(mapRow([" Jo ", "Bloggs", "", "9"], mapping)).toEqual({ person_name: "Jo Bloggs", "custom:person:shoe_size": "9" });
    expect(mapRow(["", "Bloggs"], mapping)).toEqual({ person_name: "Bloggs" });
    expect(mapRow(["Jo", "Bloggs"], { ...mapping, 4: "person_name" } as never)).toEqual({ person_name: "Jo Bloggs" });
  });
});
