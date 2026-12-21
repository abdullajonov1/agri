import { isSameRegionName } from "./region-name-match";

describe("isSameRegionName", () => {
  // Live: the filter echoes "Pastdarg'om" (ASCII) while the bar is "Pastdarg‘om".
  it("treats apostrophe forms as the same name", () => {
    expect(isSameRegionName("Pastdarg'om", "Pastdarg\u2018om")).toBe(true);
    expect(isSameRegionName("Kattaqo'rg'on shahri", "Kattaqo\u2018rg\u2018on shahri")).toBe(true);
  });

  it("ignores case and surrounding spaces", () => {
    expect(isSameRegionName(" urgut ", "Urgut")).toBe(true);
  });

  it("keeps different places apart", () => {
    expect(isSameRegionName("Kattaqo'rg'on shahri", "Kattaqo\u2018rg\u2018on tumani")).toBe(false);
    expect(isSameRegionName("Urgut", "Narpay")).toBe(false);
  });

  it("is false when either side is empty", () => {
    expect(isSameRegionName(null, "Urgut")).toBe(false);
    expect(isSameRegionName("Urgut", "")).toBe(false);
  });
});
