// Form bookkeeping for the settings dialog, kept apart from the DOM so it
// can be tested: whether a form has changed since it opened, and checking
// the numbers typed into it.

/** A form's values by field name: text as typed, checkboxes as booleans. */
export type FormValues = Record<string, string | boolean>;

/** changedFields lists the fields whose values differ between a and b. */
export function changedFields(a: FormValues, b: FormValues): string[] {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].filter((k) => a[k] !== b[k]);
}

/**
 * Tracker remembers the values a form opened with, or was last saved with,
 * and tells whether it has changed since. Changing a field and changing it
 * back leaves the form clean.
 */
export class Tracker {
  private base: FormValues;

  constructor(private read: () => FormValues) {
    this.base = { ...read() };
  }

  /** reset takes the form's current values as the saved ones. */
  reset() {
    this.base = { ...this.read() };
  }

  get dirty(): boolean {
    return this.changed().length > 0;
  }

  changed(): string[] {
    return changedFields(this.base, this.read());
  }
}

export type Parsed = { ok: true; value: number } | { ok: false; error: string };

/** parseInteger reads a whole number between min and max. */
export function parseInteger(raw: string, min: number, max: number): Parsed {
  const s = raw.trim();
  const n = Number(s);
  if (s === "" || !Number.isInteger(n) || n < min || n > max) return { ok: false, error: `请填写 ${min}–${max} 之间的整数` };
  return { ok: true, value: n };
}

/** parsePrice reads a price; empty means none (0). */
export function parsePrice(raw: string): Parsed {
  const s = raw.trim();
  if (s === "") return { ok: true, value: 0 };
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0) return { ok: false, error: "请填写不小于 0 的数字，或留空" };
  return { ok: true, value: n };
}
