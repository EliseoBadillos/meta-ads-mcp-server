import { UserError } from "./env";

/** Currencies whose Marketing API amounts are whole units rather than hundredths. */
const WHOLE_UNIT = new Set(["CLP", "COP", "CRC", "HUF", "IDR", "ISK", "JPY", "KRW", "PYG", "TWD", "VND"]);

export const minorUnits = (currency: string) => (WHOLE_UNIT.has(currency) ? 1 : 100);

export const fromMinor = (value: string | number | undefined | null, currency: string) =>
  value === undefined || value === null || value === "0" || value === 0 ? null : Number(value) / minorUnits(currency);

/** An amount in the currency's normal units, as the integer minor units Meta takes. */
export function toMinor(amount: number, currency: string): number {
  const unit = minorUnits(currency);
  const minor = Math.round(amount * unit);
  if (Math.abs(amount * unit - minor) > 1e-6) throw new UserError(`${amount} has more decimals than ${currency} allows.`);
  if (minor <= 0) throw new UserError("The budget must be above zero.");
  return minor;
}
