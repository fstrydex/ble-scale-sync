import { createLogger } from '../logger.js';
import type { BodyComposition } from '../interfaces/scale-adapter.js';
import type { UserConfig, UnknownUserStrategy } from './schema.js';

const log = createLogger('UserMatch');

// --- Types ---

export interface MatchResult {
  user: UserConfig | null;
  tier: 'slot' | 'exact' | 'markers' | 'tiebreak' | 'last_known' | 'strategy';
  warning?: string;
  /**
   * True when several users fit and nothing about them decided between them,
   * so `user` is merely the first in config order. A live weigh-in still goes
   * to that user (the person on the scale can see it and correct it); a stored
   * record replayed from the scale's memory is dropped instead (D027), since
   * nobody is there to notice it landed in the wrong account.
   */
  ambiguous?: boolean;
}

export interface ReadingMarkers {
  /** Usable measured whole-body impedance in ohms (0 or undefined if absent/implausible). */
  impedance?: number;
  /**
   * Lazily computes measured/BIA body composition for a candidate user.
   * Called only when the candidate configures at least one composition marker
   * (`body_fat_pct`, `muscle_mass_kg`, `bone_mass_kg`, `water_pct`).
   * Null composition fields (weight-only reading with estimateBodyComposition: false)
   * are skipped rather than treated as mismatches.
   */
  computeForUser?: (user: UserConfig) => BodyComposition | null;
}

export interface MarkerEvaluation {
  eligible: boolean;
  evaluated: number;
  matched: number;
  mismatched: number;
  meanNormalizedDistance: number;
  disqualifiedReason?: string;
}

const COMPOSITION_MARKER_KEYS = [
  ['body_fat_pct', 'bodyFatPercent'],
  ['muscle_mass_kg', 'muscleMass'],
  ['bone_mass_kg', 'boneMass'],
  ['water_pct', 'waterPercent'],
] as const;

const TIE_EPSILON = 1e-6;

// --- Helpers ---

/**
 * The users whose `beurer_user_index` is the frame's scale user slot, in config
 * order, or none when the frame names no slot.
 *
 * Only a user who SET `beurer_user_index` claims a slot. The consent code falls
 * back to slot 1 when the key is unset, but that default is not a claim: a user
 * without the key would otherwise own every slot-1 weigh-in.
 *
 * More than one claimant is a config error, and what to do about it differs by
 * frame, so the caller decides.
 */
export function slotClaimants(users: UserConfig[], userIndex: number | undefined): UserConfig[] {
  if (userIndex === undefined) return [];
  return users.filter((u) => u.beurer_user_index === userIndex);
}

function inRange(weight: number, user: UserConfig): boolean {
  return weight >= user.weight_range.min && weight <= user.weight_range.max;
}

/**
 * True when a weight falls outside a user's configured range.
 *
 * Exported so the processor's `out_of_range` guard and the matcher share ONE
 * definition of the boundary. Both ends are inclusive, matching `inRange`
 * above: a weight exactly on `min` or `max` is in range (#395).
 */
export function isOutOfRange(user: UserConfig, weight: number): boolean {
  return !inRange(weight, user);
}

function rangeMidpoint(user: UserConfig): number {
  return (user.weight_range.min + user.weight_range.max) / 2;
}

/**
 * Evaluate how well a reading's impedance and body-composition markers fit a
 * candidate user's configured `markers` block.
 */
export function evaluateUserMarkers(
  user: UserConfig,
  readingMarkers?: ReadingMarkers,
): MarkerEvaluation {
  const cfg = user.markers;
  if (!cfg || !readingMarkers) {
    return {
      eligible: true,
      evaluated: 0,
      matched: 0,
      mismatched: 0,
      meanNormalizedDistance: Infinity,
    };
  }

  const imp = readingMarkers.impedance ?? 0;
  const hasImpedance = Number.isFinite(imp) && imp > 0;

  if (cfg.require_impedance_match && !hasImpedance) {
    return {
      eligible: false,
      evaluated: 0,
      matched: 0,
      mismatched: 0,
      meanNormalizedDistance: Infinity,
      disqualifiedReason: 'weight-only reading rejected (require_impedance_match is true)',
    };
  }

  let evaluated = 0;
  let matched = 0;
  let mismatched = 0;
  let distanceSum = 0;

  const checkRange = (value: number, range: { min: number; max: number }): void => {
    const mid = (range.min + range.max) / 2;
    const half = (range.max - range.min) / 2;
    const dist = Math.abs(value - mid) / half;
    evaluated += 1;
    if (value >= range.min && value <= range.max) matched += 1;
    else mismatched += 1;
    distanceSum += dist;
  };

  if (cfg.impedance_ohm && hasImpedance) {
    checkRange(imp, cfg.impedance_ohm);
  }

  const wantsComp = COMPOSITION_MARKER_KEYS.some(([cfgKey]) => cfg[cfgKey] !== undefined);
  if (wantsComp) {
    const comp = readingMarkers.computeForUser?.(user) ?? null;
    if (comp) {
      for (const [cfgKey, compKey] of COMPOSITION_MARKER_KEYS) {
        const range = cfg[cfgKey];
        const value = comp[compKey];
        if (range && typeof value === 'number' && Number.isFinite(value)) {
          checkRange(value, range);
        }
      }
    }
  }

  return {
    eligible: true,
    evaluated,
    matched,
    mismatched,
    meanNormalizedDistance: evaluated > 0 ? distanceSum / evaluated : Infinity,
  };
}

interface CandidateScore {
  user: UserConfig;
  eval: MarkerEvaluation;
  bucket: 0 | 1 | 2;
  matchRatio: number;
}

function scoreCandidate(user: UserConfig, evalResult: MarkerEvaluation): CandidateScore {
  let bucket: 0 | 1 | 2;
  if (evalResult.evaluated > 0 && evalResult.mismatched === 0) bucket = 0;
  else if (evalResult.evaluated === 0) bucket = 1;
  else bucket = 2;

  return {
    user,
    eval: evalResult,
    bucket,
    matchRatio: evalResult.evaluated > 0 ? evalResult.matched / evalResult.evaluated : 0,
  };
}

function compareScores(a: CandidateScore, b: CandidateScore): number {
  if (a.bucket !== b.bucket) return a.bucket - b.bucket;
  if (a.bucket === 2) {
    const ratioDiff = b.matchRatio - a.matchRatio;
    if (Math.abs(ratioDiff) > TIE_EPSILON) return ratioDiff;
  }
  if (a.bucket === 0 || a.bucket === 2) {
    const distDiff = a.eval.meanNormalizedDistance - b.eval.meanNormalizedDistance;
    if (Math.abs(distDiff) > TIE_EPSILON) return distDiff;
  }
  return 0;
}

function tiebreakByLastKnownOrOrder(candidates: UserConfig[], weight: number): MatchResult {
  const withLastKnown = candidates.filter((u) => u.last_known_weight !== null);
  if (withLastKnown.length > 0) {
    withLastKnown.sort(
      (a, b) => Math.abs(weight - a.last_known_weight!) - Math.abs(weight - b.last_known_weight!),
    );
    const best = withLastKnown[0];
    log.info(`Multiple range matches — resolved to ${best.name} by last_known_weight proximity`);
    return { user: best, tier: 'tiebreak' };
  }

  const first = candidates[0];
  const warning = `Multiple range matches for ${weight} kg — using ${first.name} (config order)`;
  log.warn(warning);
  return { user: first, tier: 'tiebreak', warning, ambiguous: true };
}

// --- Weight drift detection ---

/**
 * Warn if a measurement falls in the outer 10% of a user's weight range.
 * Returns a warning string, or null if the weight is in the safe zone.
 */
export function detectWeightDrift(user: UserConfig, weight: number): string | null {
  const { min, max } = user.weight_range;
  const span = max - min;
  const threshold = span * 0.1;

  if (weight < min || weight > max) {
    return `Weight ${weight} kg is outside ${user.name}'s range [${min}–${max}]`;
  }

  if (weight < min + threshold) {
    return `Weight ${weight} kg is near the lower boundary of ${user.name}'s range [${min}–${max}]`;
  }

  if (weight > max - threshold) {
    return `Weight ${weight} kg is near the upper boundary of ${user.name}'s range [${min}–${max}]`;
  }

  return null;
}

// --- Main matching ---

/**
 * Match a weight (and optional multi-marker reading) to a user:
 *
 * 1. Single user → match unless disqualified by `require_impedance_match` (warn if out of range)
 * 2. Exact weight-range match (one eligible user) → return
 * 3. Multiple weight-range matches → disambiguate with `markers` (impedance + per-user BIA),
 *    then tiebreak by `last_known_weight` proximity, fallback config order
 * 4. No range match + has `last_known_weight` among eligible users → closest
 * 5. No match → apply `unknown_user` strategy over eligible users
 */
export function matchUserByWeight(
  users: UserConfig[],
  weight: number,
  strategy: UnknownUserStrategy,
  readingMarkers?: ReadingMarkers,
): MatchResult {
  // Edge case: no users
  if (users.length === 0) {
    return { user: null, tier: 'strategy', warning: 'No users configured' };
  }

  // Tier 1: single user — always match unless disqualified by markers
  if (users.length === 1) {
    const user = users[0];
    const markerEval = evaluateUserMarkers(user, readingMarkers);
    if (!markerEval.eligible) {
      const warning = `Skipping ${weight} kg for ${user.name}: ${markerEval.disqualifiedReason}`;
      log.warn(warning);
      return { user: null, tier: 'strategy', warning };
    }
    const warning = !inRange(weight, user)
      ? `Weight ${weight} kg is outside ${user.name}'s range [${user.weight_range.min}–${user.weight_range.max}]`
      : undefined;
    if (warning) log.warn(warning);
    return { user, tier: 'exact', warning };
  }

  // Tier 2/3: find users whose range includes the weight
  const rangeMatches = users.filter((u) => inRange(weight, u));
  const evaluatedRange = rangeMatches.map((u) => ({
    user: u,
    eval: evaluateUserMarkers(u, readingMarkers),
  }));
  const eligibleRange = evaluatedRange.filter((e) => e.eval.eligible);

  if (rangeMatches.length === 1 && eligibleRange.length === 1) {
    // Tier 2: exact single match
    return { user: eligibleRange[0].user, tier: 'exact' };
  }

  if (rangeMatches.length === 1 && eligibleRange.length === 0) {
    log.warn(
      `${rangeMatches[0].name} matched weight ${weight} kg, but ${evaluatedRange[0].eval.disqualifiedReason}`,
    );
  } else if (rangeMatches.length > 1) {
    if (eligibleRange.length === 0) {
      log.warn(
        `Multiple range matches for ${weight} kg, but all candidates were disqualified by markers`,
      );
    } else if (eligibleRange.length === 1) {
      const winner = eligibleRange[0].user;
      log.info(
        `Multiple range matches — resolved to ${winner.name} by markers (other candidate(s) require impedance)`,
      );
      return { user: winner, tier: 'markers' };
    } else {
      const anyEvaluated = eligibleRange.some((e) => e.eval.evaluated > 0);
      if (anyEvaluated) {
        const scored = eligibleRange.map((e) => scoreCandidate(e.user, e.eval));
        scored.sort(compareScores);
        const topGroup = scored.filter((s) => compareScores(scored[0], s) === 0);

        if (topGroup.length === 1) {
          const best = topGroup[0];
          if (best.bucket === 2) {
            const warning =
              `Multiple range matches for ${weight} kg — no candidate matched all markers; ` +
              `resolved to ${best.user.name} (${best.eval.matched}/${best.eval.evaluated} markers in range)`;
            log.warn(warning);
            return { user: best.user, tier: 'markers', warning };
          }
          log.info(
            `Multiple range matches — resolved to ${best.user.name} by markers ` +
              `(${best.eval.matched}/${best.eval.evaluated} markers in range)`,
          );
          return { user: best.user, tier: 'markers' };
        }

        return tiebreakByLastKnownOrOrder(
          topGroup.map((s) => s.user),
          weight,
        );
      }

      return tiebreakByLastKnownOrOrder(
        eligibleRange.map((e) => e.user),
        weight,
      );
    }
  }

  // Tier 4/5 operate only over eligible users
  const eligibleAll = users.filter((u) => evaluateUserMarkers(u, readingMarkers).eligible);
  if (eligibleAll.length === 0) {
    const warning = `No eligible user for ${weight} kg (all users require impedance)`;
    log.warn(warning);
    return { user: null, tier: 'strategy', warning };
  }

  // Tier 4: no range match — try last_known_weight
  const withLastKnown = eligibleAll.filter((u) => u.last_known_weight !== null);
  if (withLastKnown.length > 0) {
    withLastKnown.sort(
      (a, b) => Math.abs(weight - a.last_known_weight!) - Math.abs(weight - b.last_known_weight!),
    );
    const best = withLastKnown[0];
    const warning = `No range match for ${weight} kg — matched ${best.name} by last_known_weight`;
    log.warn(warning);
    return { user: best, tier: 'last_known', warning };
  }

  // Tier 5: apply unknown_user strategy
  switch (strategy) {
    case 'nearest': {
      const sorted = [...eligibleAll].sort(
        (a, b) => Math.abs(weight - rangeMidpoint(a)) - Math.abs(weight - rangeMidpoint(b)),
      );
      const best = sorted[0];
      const warning = `No match for ${weight} kg — nearest user ${best.name} (midpoint ${rangeMidpoint(best)} kg)`;
      log.warn(warning);
      return { user: best, tier: 'strategy', warning };
    }

    case 'log': {
      const warning = `No match for ${weight} kg — logging and skipping (unknown_user: log)`;
      log.warn(warning);
      return { user: null, tier: 'strategy', warning };
    }

    case 'ignore':
      return { user: null, tier: 'strategy' };
  }
}
