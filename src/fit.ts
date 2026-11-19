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

/** A translation below this scale is hard to read in its box. */
export const MAGNIFY_BELOW = 0.8;

/** needsMagnifier tells whether a fitted translation is worth a magnifier:
 * it is set small, below MAGNIFY_BELOW, or it is cut off in its box. */
export function needsMagnifier(fit: Pick<Fit, "scale" | "over">): boolean {
  return fit.over || fit.scale < MAGNIFY_BELOW;
}

/** One size to try a translation at: a font scale, in one line height. */
export interface Try {
  scale: number;
  tight: boolean;
}

/** Search is a fit found a measure at a time: it yields each size to try,
 * takes how the translation lays out at it, and returns the fit. */
export type Search<F> = Generator<Try, F, Measure>;

/** scaleSearch is fitScale's search, in one line height. first is the
 * measure at full size, if already taken. */
function* scaleSearch(tight: boolean, min: number, steps: number, first?: Measure): Search<Fit> {
  const fits = (m: Measure) => !m.tall && !m.wide;
  if (fits(first ?? (yield { scale: 1, tight }))) return { scale: 1, over: false };
  const low = yield { scale: min, tight };
  if (low.tall) return { scale: min, over: true };
  // Lines break in other places at each size, so how far a translation
  // sticks out sideways does not shrink with it; its height does.
  const ok = fits(low) ? fits : (m: Measure) => !m.tall;
  let lo = min;
  let hi = 1;
  for (let i = 0; i < steps; i++) {
    const mid = (lo + hi) / 2;
    if (ok(yield { scale: mid, tight })) lo = mid;
    else hi = mid;
  }
  return { scale: lo, over: false };
}

/** leadSearch is fitLeading's search. */
export function* leadSearch(min: number, steps = 6): Search<LeadFit> {
  const full = yield { scale: 1, tight: false };
  const tight = full.tall;
  // In the normal line height, the measure at full size is the one taken.
  return { ...(yield* scaleSearch(tight, min, steps, tight ? undefined : full)), tight };
}

/** run carries a search through, measuring each size as it asks. */
export function run<F>(search: Search<F>, measure: (t: Try) => Measure): F {
  for (let r = search.next(); ; r = search.next(measure(r.value))) if (r.done) return r.value;
}

/** fitScale finds the largest font scale, between min and 1, at which a
 * translation fits its box, by measure at each scale it tries. Where none
 * fits but one is short enough, it takes the largest that is: shrinking
 * cannot pull in what sticks out sideways at every size, and the box clips
 * it. Where even min is too tall, the translation is over its box. */
export function fitScale(measure: (scale: number) => Measure, min: number, steps = 6): Fit {
  return run(scaleSearch(false, min, steps), (t) => measure(t.scale));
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
  return run(leadSearch(min, steps), (t) => measure(t.scale, t.tight));
}

/** fitAll fits n translations together, as fitLeading fits each. Their
 * searches go in step: each round sets every one not yet fitted to its next
 * size (set), and only then measures them all (measure), so that in a page
 * the browser lays out once a round, not once for each translation and
 * size. A translation's fit is the same as fitLeading's, as long as setting
 * one does not change how another lays out. */
export function fitAll(n: number, set: (i: number, t: Try) => void, measure: (i: number) => Measure, min: number, steps = 6): LeadFit[] {
  const out: LeadFit[] = new Array(n);
  const searches = Array.from({ length: n }, () => leadSearch(min, steps));
  const asks = searches.map((s) => s.next());
  for (;;) {
    const live: number[] = [];
    for (let i = 0; i < n; i++) {
      const r = asks[i]!;
      if (r.done) out[i] = r.value;
      else {
        set(i, r.value);
        live.push(i);
      }
    }
    if (!live.length) return out;
    const ms = live.map(measure);
    live.forEach((i, k) => {
      asks[i] = searches[i]!.next(ms[k]!);
    });
  }
}

/** Slicer does work in groups for a budget of time at a go, so that a long
 * run of it is spread over frames: it stops at the first group to end past
 * the budget, having done at least one. Each group is done whole, and is as
 * large as the time the last one took says takes groupMs, from min to max. */
export class Slicer {
  /** How many items the next group takes. */
  group: number;

  constructor(
    private budgetMs: number,
    private groupMs: number,
    private min: number,
    private max: number,
    private now: () => number = () => performance.now(),
  ) {
    this.group = Math.max(min, Math.min(max, 12));
  }

  /** run does the items in groups, from the start, until the budget,
   * counted from start, is spent, and returns how many it did. */
  run<T>(items: readonly T[], work: (group: T[]) => void, start = this.now()): number {
    let done = 0;
    for (let t = this.now(); done < items.length && (done === 0 || t - start < this.budgetMs); ) {
      const group = items.slice(done, done + this.group);
      done += group.length;
      work(group);
      const now = this.now();
      // A clock coarser than a group's time may read none.
      if (now > t) this.group = Math.round(Math.min(this.max, Math.max(this.min, (this.groupMs * group.length) / (now - t))));
      t = now;
    }
    return done;
  }
}
