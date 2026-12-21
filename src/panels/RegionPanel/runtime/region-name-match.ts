import { normalizeAposKey } from "../../../data/agri-sql";

/**
 * Bar names come from the data ("Pastdarg‘om"), the selected name may come
 * back from the master filter in another apostrophe form ("Pastdarg'om").
 * Comparing them as plain text left the selected bar unhighlighted (seen live).
 */
function regionNameKey(value: string): string {
  return normalizeAposKey(value).toLowerCase();
}

/** Same place name, ignoring apostrophe form, case and surrounding spaces. */
export function isSameRegionName(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  if (!a || !b) return false;
  const keyA = regionNameKey(a);
  return keyA !== "" && keyA === regionNameKey(b);
}
