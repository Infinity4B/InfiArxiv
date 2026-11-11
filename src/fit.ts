// Sizing a translation to its box in the reader.

/** How a translation lays out at one font scale. */
export interface Measure {
  /** It runs below its box. */
  tall: boolean;
  /** It sticks out sideways by more than sideSlack. */
  wide: boolean;
}

export interface Fit {
  scale: number;
  /** It is too tall for its box even at the smallest scale, and grows below it. */
  over: boolean;
}

/** sideSlack is how far, in px, a translation at a font of fontPx may stick
 * out sideways and still fit. KaTeX ends a formula with a sub- or
 * superscript in a 2px empty cell that hangs 2px past the formula's margin
 * box (.vlist-t2's margin-right: -2px), so one at the end of a line sticks
 * out by 2px at any size, and the box clips nothing but that cell. */
export function sideSlack(fontPx: number): number {
  return Math.max(3, 0.25 * fontPx);
}

/** fitScale finds the largest font scale, between min and 1, at which a
 * translation fits its box, by measure at each scale it tries. Where none
 * fits but one is short enough, it takes the largest that is: shrinking
 * cannot pull in what sticks out sideways at every size, and the box clips
 * it. Where even min is too tall, the translation is over its box. */
export function fitScale(measure: (scale: number) => Measure, min: number, steps = 6): Fit {
  const fits = (m: Measure) => !m.tall && !m.wide;
  if (fits(measure(1))) return { scale: 1, over: false };
  const low = measure(min);
  if (low.tall) return { scale: min, over: true };
  // Lines break in other places at each size, so how far a translation
  // sticks out sideways does not shrink with it; its height does.
  const ok = fits(low) ? fits : (m: Measure) => !m.tall;
  let lo = min;
  let hi = 1;
  for (let i = 0; i < steps; i++) {
    const mid = (lo + hi) / 2;
    if (ok(measure(mid))) lo = mid;
    else hi = mid;
  }
  return { scale: lo, over: false };
}

export interface LeadFit extends Fit {
  /** Set in the tighter line height. */
  tight: boolean;
}

/** fitLeading fits a translation that may be set in two line heights. One
 * too tall at full size in the normal one is set in the tighter one, and
 * shrinks only if it is too tall in that too: a few lines of Chinese take
 * as many lines as the English, but the paper set those closer together. */
export function fitLeading(measure: (scale: number, tight: boolean) => Measure, min: number, steps = 6): LeadFit {
  const tight = measure(1, false).tall;
  return { ...fitScale((s) => measure(s, tight), min, steps), tight };
}
