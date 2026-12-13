import { describe, expect, it } from "vitest";
import { meetsPasswordRules, PASSWORD_RULES } from "../passwordRules";

// The checklist and the submit buttons on Register / Reset password follow these rules; they must match the
// backend (Program.cs Identity options + the Register/ResetPassword validators) or valid passwords get blocked.
describe("password rules", () => {
  it("accepts a password without symbols (symbols are allowed, not required)", () => {
    expect(meetsPasswordRules("NoSymbols123")).toBe(true);
    expect(meetsPasswordRules("With-Symbol1")).toBe(true);
    expect(PASSWORD_RULES.map((rule) => rule.label)).toEqual([
      "At least 8 characters",
      "One uppercase letter",
      "One lowercase letter",
      "One number",
    ]);
  });

  it("still requires length, upper and lower case, and a number", () => {
    expect(meetsPasswordRules("Short1")).toBe(false);
    expect(meetsPasswordRules("nouppercase1")).toBe(false);
    expect(meetsPasswordRules("NOLOWERCASE1")).toBe(false);
    expect(meetsPasswordRules("NoNumbersHere")).toBe(false);
  });
});
