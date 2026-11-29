import { describe, it, expect } from 'vitest';
import {
  matchUserByWeight,
  evaluateUserMarkers,
  detectWeightDrift,
  isOutOfRange,
  slotClaimants,
} from '../../src/config/user-matching.js';
import type { UserConfig } from '../../src/config/schema.js';
import type { BodyComposition } from '../../src/interfaces/scale-adapter.js';

// --- Test data ---

function makeUser(overrides: Partial<UserConfig> & { name: string }): UserConfig {
  return {
    slug: overrides.name.toLowerCase().replace(/\s+/g, '-'),
    height: 175,
    birth_date: '1990-01-01',
    gender: 'male',
    is_athlete: false,
    weight_range: { min: 60, max: 90 },
    last_known_weight: null,
    ...overrides,
  };
}

const ALICE = makeUser({ name: 'Alice', weight_range: { min: 50, max: 70 } });
const BOB = makeUser({ name: 'Bob', weight_range: { min: 75, max: 100 } });
const CHARLIE = makeUser({ name: 'Charlie', weight_range: { min: 65, max: 85 } });

// --- matchUserByWeight ---

describe('matchUserByWeight', () => {
  describe('single user', () => {
    it('matches the only user when weight is in range', () => {
      const result = matchUserByWeight([ALICE], 60, 'nearest');
      expect(result.user).toBe(ALICE);
      expect(result.tier).toBe('exact');
      expect(result.warning).toBeUndefined();
    });

    it('still matches when weight is out of range (with warning)', () => {
      const result = matchUserByWeight([ALICE], 120, 'nearest');
      expect(result.user).toBe(ALICE);
      expect(result.tier).toBe('exact');
      expect(result.warning).toContain('outside');
      expect(result.warning).toContain('120');
    });
  });

  describe('multiple users — no overlap', () => {
    it('matches the correct user by range', () => {
      const result = matchUserByWeight([ALICE, BOB], 65, 'nearest');
      expect(result.user).toBe(ALICE);
      expect(result.tier).toBe('exact');
    });

    it('matches second user when weight falls in their range', () => {
      const result = matchUserByWeight([ALICE, BOB], 85, 'nearest');
      expect(result.user).toBe(BOB);
      expect(result.tier).toBe('exact');
    });
  });

  describe('overlapping ranges', () => {
    it('resolves tiebreak by last_known_weight proximity', () => {
      // Alice: 50-70, Charlie: 65-85, overlap at 65-70
      const aliceWithLkw = { ...ALICE, last_known_weight: 55 };
      const charlieWithLkw = { ...CHARLIE, last_known_weight: 68 };

      const result = matchUserByWeight([aliceWithLkw, charlieWithLkw], 67, 'nearest');
      expect(result.user?.name).toBe('Charlie');
      expect(result.tier).toBe('tiebreak');
      expect(result.ambiguous).toBeUndefined();
    });

    it('falls back to config order when no last_known_weight', () => {
      // Both Alice and Charlie match at 67
      const result = matchUserByWeight([ALICE, CHARLIE], 67, 'nearest');
      expect(result.user).toBe(ALICE);
      expect(result.tier).toBe('tiebreak');
      expect(result.warning).toContain('config order');
      // D027: a stored record placed only by config order is dropped, so the
      // caller has to be able to tell this tie-break from a real one.
      expect(result.ambiguous).toBe(true);
    });

    it('prefers user with last_known_weight over one without', () => {
      const charlieWithLkw = { ...CHARLIE, last_known_weight: 80 };
      const result = matchUserByWeight([ALICE, charlieWithLkw], 67, 'nearest');
      // Only charlieWithLkw has last_known_weight among range matches
      expect(result.user?.name).toBe('Charlie');
      expect(result.tier).toBe('tiebreak');
    });
  });

  describe('no range match — last_known_weight fallback', () => {
    it('matches closest by last_known_weight', () => {
      const aliceWithLkw = { ...ALICE, last_known_weight: 55 };
      const bobWithLkw = { ...BOB, last_known_weight: 95 };

      // Weight 72 is outside both ranges, Bob's LKW is further away
      const result = matchUserByWeight([aliceWithLkw, bobWithLkw], 72, 'nearest');
      expect(result.user?.name).toBe('Alice');
      expect(result.tier).toBe('last_known');
      expect(result.warning).toContain('last_known_weight');
    });
  });

  describe('unknown_user strategies', () => {
    it('nearest: picks user with closest midpoint', () => {
      // Alice midpoint: 60, Bob midpoint: 87.5
      // Weight 72 is between ranges, closer to Alice's midpoint
      const result = matchUserByWeight([ALICE, BOB], 72, 'nearest');
      expect(result.user?.name).toBe('Alice');
      expect(result.tier).toBe('strategy');
      expect(result.warning).toContain('nearest');
    });

    it('log: returns null with warning', () => {
      const result = matchUserByWeight([ALICE, BOB], 72, 'log');
      expect(result.user).toBeNull();
      expect(result.tier).toBe('strategy');
      expect(result.warning).toContain('logging and skipping');
    });

    it('ignore: returns null without warning', () => {
      const result = matchUserByWeight([ALICE, BOB], 72, 'ignore');
      expect(result.user).toBeNull();
      expect(result.tier).toBe('strategy');
      expect(result.warning).toBeUndefined();
    });
  });

  describe('edge cases', () => {
    it('empty users array returns null', () => {
      const result = matchUserByWeight([], 75, 'nearest');
      expect(result.user).toBeNull();
      expect(result.tier).toBe('strategy');
      expect(result.warning).toContain('No users');
    });

    it('exactly on boundary is in range', () => {
      const result = matchUserByWeight([ALICE, BOB], 70, 'nearest');
      expect(result.user).toBe(ALICE);
      expect(result.tier).toBe('exact');
    });

    it('exactly on lower boundary is in range', () => {
      const result = matchUserByWeight([ALICE, BOB], 50, 'nearest');
      expect(result.user).toBe(ALICE);
      expect(result.tier).toBe('exact');
    });

    it('exactly on upper boundary of Bob is in range', () => {
      const result = matchUserByWeight([ALICE, BOB], 100, 'nearest');
      expect(result.user).toBe(BOB);
      expect(result.tier).toBe('exact');
    });
  });
});

// --- detectWeightDrift ---

describe('detectWeightDrift', () => {
  // Alice: 50-70, span 20, threshold 2
  it('returns null when weight is in safe zone', () => {
    expect(detectWeightDrift(ALICE, 60)).toBeNull();
  });

  it('warns near lower boundary', () => {
    const warning = detectWeightDrift(ALICE, 51);
    expect(warning).toContain('near the lower boundary');
    expect(warning).toContain('Alice');
  });

  it('warns near upper boundary', () => {
    const warning = detectWeightDrift(ALICE, 69);
    expect(warning).toContain('near the upper boundary');
    expect(warning).toContain('Alice');
  });

  it('warns when outside range (below)', () => {
    const warning = detectWeightDrift(ALICE, 45);
    expect(warning).toContain('outside');
  });

  it('warns when outside range (above)', () => {
    const warning = detectWeightDrift(ALICE, 75);
    expect(warning).toContain('outside');
  });

  it('returns null exactly at the safe zone threshold', () => {
    // threshold = 2, so min+threshold = 52 is in safe zone
    expect(detectWeightDrift(ALICE, 52)).toBeNull();
    // max-threshold = 68 is in safe zone
    expect(detectWeightDrift(ALICE, 68)).toBeNull();
  });
});

// --- isOutOfRange ---

/**
 * Pins the exported predicate the processor's out_of_range guard shares with
 * the matcher (#395). Both ends inclusive, so the boundary itself is IN range
 * and a reading exactly on a user's limit is never discarded.
 */
describe('isOutOfRange', () => {
  it('treats both ends of the range as inside it', () => {
    expect(isOutOfRange(ALICE, 50)).toBe(false);
    expect(isOutOfRange(ALICE, 70)).toBe(false);
  });

  it('is true just outside either end', () => {
    expect(isOutOfRange(ALICE, 49.9)).toBe(true);
    expect(isOutOfRange(ALICE, 70.1)).toBe(true);
  });
});

// --- slotClaimants ---

describe('slotClaimants', () => {
  const slot1 = makeUser({ name: 'Slot One', beurer_user_index: 1 });
  const slot2 = makeUser({ name: 'Slot Two', beurer_user_index: 2 });
  const unset = makeUser({ name: 'Unset' });

  it('returns the one user who claims the slot', () => {
    expect(slotClaimants([slot1, slot2], 2)).toEqual([slot2]);
  });

  it('returns nobody when the frame names no slot', () => {
    expect(slotClaimants([slot1, slot2], undefined)).toEqual([]);
  });

  it('returns nobody when no user claims the slot', () => {
    expect(slotClaimants([slot1, slot2], 7)).toEqual([]);
  });

  it('returns every claimant in config order when several claim one slot', () => {
    const alsoSlot1 = makeUser({ name: 'Also One', beurer_user_index: 1 });
    expect(slotClaimants([alsoSlot1, slot2, slot1], 1)).toEqual([alsoSlot1, slot1]);
  });

  // The consent code falls back to slot 1 when beurer_user_index is unset; that
  // default must not make the user the owner of every slot-1 weigh-in.
  it('never counts a user without beurer_user_index as a claimant of slot 1', () => {
    expect(slotClaimants([unset, slot2], 1)).toEqual([]);
  });
});

// --- multi-marker matching ---

function makeBodyComp(overrides: Partial<BodyComposition>): BodyComposition {
  return {
    weight: 75,
    impedance: 550,
    bmi: 24,
    bodyFatPercent: 25,
    waterPercent: 52,
    boneMass: 3.0,
    muscleMass: 52,
    visceralFat: 8,
    physiqueRating: 5,
    bmr: 1650,
    metabolicAge: 32,
    ...overrides,
  };
}

describe('multi-marker user matching', () => {
  const userA = makeUser({
    name: 'User A',
    slug: 'user-a',
    weight_range: { min: 70, max: 85 },
    last_known_weight: 76,
    markers: {
      impedance_ohm: { min: 440, max: 520 },
      body_fat_pct: { min: 15, max: 23 },
      muscle_mass_kg: { min: 55, max: 65 },
      bone_mass_kg: { min: 3.0, max: 3.7 },
      water_pct: { min: 55, max: 64 },
      require_impedance_match: false,
    },
  });

  const userB = makeUser({
    name: 'User B',
    slug: 'user-b',
    gender: 'female',
    height: 165,
    weight_range: { min: 70, max: 85 },
    last_known_weight: 76.2,
    markers: {
      impedance_ohm: { min: 580, max: 690 },
      body_fat_pct: { min: 28, max: 38 },
      muscle_mass_kg: { min: 42, max: 50 },
      bone_mass_kg: { min: 2.2, max: 2.8 },
      water_pct: { min: 44, max: 52 },
      require_impedance_match: false,
    },
  });

  it('disambiguates overlapping weight ranges by impedance_ohm', () => {
    const impOnlyA = makeUser({
      name: 'Imp A',
      weight_range: { min: 70, max: 85 },
      last_known_weight: 78,
      markers: { impedance_ohm: { min: 450, max: 530 }, require_impedance_match: false },
    });
    const impOnlyB = makeUser({
      name: 'Imp B',
      weight_range: { min: 70, max: 85 },
      last_known_weight: 76,
      markers: { impedance_ohm: { min: 590, max: 680 }, require_impedance_match: false },
    });

    // Weight 76 is closer to Imp B's last_known_weight, but 490 Ohm matches Imp A
    const result = matchUserByWeight([impOnlyA, impOnlyB], 76, 'nearest', { impedance: 490 });
    expect(result.user).toBe(impOnlyA);
    expect(result.tier).toBe('markers');
    expect(result.ambiguous).toBeUndefined();
  });

  it('disambiguates overlapping weight ranges using per-candidate calculated composition markers', () => {
    const result = matchUserByWeight([userA, userB], 76, 'nearest', {
      impedance: 635,
      computeForUser: (u) =>
        u.slug === 'user-a'
          ? makeBodyComp({
              impedance: 635,
              bodyFatPercent: 25,
              muscleMass: 53,
              boneMass: 2.9,
              waterPercent: 52,
            })
          : makeBodyComp({
              impedance: 635,
              bodyFatPercent: 33,
              muscleMass: 46,
              boneMass: 2.5,
              waterPercent: 48,
            }),
    });

    // User A's last_known_weight (76) is an exact match, yet markers pick User B cleanly
    expect(result.user).toBe(userB);
    expect(result.tier).toBe('markers');
    expect(result.warning).toBeUndefined();
  });

  it('breaks ties when both users match all markers by normalized distance to marker midpoints', () => {
    const overlap1 = makeUser({
      name: 'Overlap 1',
      weight_range: { min: 70, max: 85 },
      markers: { impedance_ohm: { min: 450, max: 550 }, require_impedance_match: false }, // mid 500
    });
    const overlap2 = makeUser({
      name: 'Overlap 2',
      weight_range: { min: 70, max: 85 },
      markers: { impedance_ohm: { min: 500, max: 600 }, require_impedance_match: false }, // mid 550
    });

    // 540 is inside both [450, 550] and [500, 600], closer to 550 (dist 0.2 vs 0.8)
    const result = matchUserByWeight([overlap1, overlap2], 77, 'nearest', { impedance: 540 });
    expect(result.user).toBe(overlap2);
    expect(result.tier).toBe('markers');
  });

  it('falls back to last_known_weight then config order when markers tie exactly', () => {
    const tie1 = makeUser({
      name: 'Tie 1',
      weight_range: { min: 70, max: 85 },
      markers: { impedance_ohm: { min: 450, max: 550 }, require_impedance_match: false },
    });
    const tie2 = makeUser({
      name: 'Tie 2',
      weight_range: { min: 70, max: 85 },
      markers: { impedance_ohm: { min: 450, max: 550 }, require_impedance_match: false },
    });

    const configOrder = matchUserByWeight([tie1, tie2], 77, 'nearest', { impedance: 500 });
    expect(configOrder.user).toBe(tie1);
    expect(configOrder.tier).toBe('tiebreak');
    expect(configOrder.ambiguous).toBe(true);

    const byLkw = matchUserByWeight([tie1, { ...tie2, last_known_weight: 77 }], 77, 'nearest', {
      impedance: 500,
    });
    expect(byLkw.user?.name).toBe('Tie 2');
    expect(byLkw.tier).toBe('tiebreak');
    expect(byLkw.ambiguous).toBeUndefined();
  });

  it('ranks partial marker matches by match ratio then normalized distance, with warning', () => {
    // 550 Ohm is outside both [440,520] and [580,690], but User A's composition fits 3/4 vs User B's 1/4
    const result = matchUserByWeight([userA, userB], 76, 'nearest', {
      impedance: 550,
      computeForUser: (u) =>
        u.slug === 'user-a'
          ? makeBodyComp({ bodyFatPercent: 20, muscleMass: 58, boneMass: 3.2, waterPercent: 54 })
          : makeBodyComp({ bodyFatPercent: 25, muscleMass: 48, boneMass: 2.9, waterPercent: 54 }),
    });

    expect(result.user).toBe(userA);
    expect(result.tier).toBe('markers');
    expect(result.warning).toContain('no candidate matched all markers');
  });

  it('handles mixed households where only one user configures markers', () => {
    const plain = makeUser({
      name: 'Plain User',
      slug: 'plain',
      weight_range: { min: 70, max: 85 },
    });

    // When marker user matches all configured markers, bucket 0 beats marker-free bucket 1
    const matched = matchUserByWeight([plain, userA], 76, 'nearest', {
      impedance: 480,
      computeForUser: () =>
        makeBodyComp({
          impedance: 480,
          bodyFatPercent: 19,
          muscleMass: 60,
          boneMass: 3.3,
          waterPercent: 59,
        }),
    });
    expect(matched.user).toBe(userA);
    expect(matched.tier).toBe('markers');

    // When marker user mismatches (bucket 2), marker-free user (bucket 1) wins cleanly
    const mismatched = matchUserByWeight([userA, plain], 76, 'nearest', {
      impedance: 650,
      computeForUser: () =>
        makeBodyComp({
          impedance: 650,
          bodyFatPercent: 34,
          muscleMass: 44,
          boneMass: 2.4,
          waterPercent: 46,
        }),
    });
    expect(mismatched.user).toBe(plain);
    expect(mismatched.tier).toBe('markers');
  });

  describe('require_impedance_match', () => {
    it('disqualifies a user requiring impedance on a weight-only reading and picks the eligible user', () => {
      const strictUser = {
        ...userA,
        markers: { ...userA.markers!, require_impedance_match: true },
      };
      const lenientUser = {
        ...userB,
        markers: { ...userB.markers!, require_impedance_match: false },
      };

      const res = matchUserByWeight([strictUser, lenientUser], 76, 'nearest', {
        impedance: 0,
        computeForUser: () => null,
      });
      expect(res.user).toBe(lenientUser);
      expect(res.tier).toBe('markers');
    });

    it('returns null when all overlapping or all configured users require impedance on weight-only reading', () => {
      const strictA = { ...userA, markers: { ...userA.markers!, require_impedance_match: true } };
      const strictB = { ...userB, markers: { ...userB.markers!, require_impedance_match: true } };

      const multiRes = matchUserByWeight([strictA, strictB], 76, 'nearest', { impedance: 0 });
      expect(multiRes.user).toBeNull();
      expect(multiRes.tier).toBe('strategy');
      expect(multiRes.warning).toContain('require impedance');

      const singleRes = matchUserByWeight([strictA], 76, 'nearest', { impedance: 0 });
      expect(singleRes.user).toBeNull();
      expect(singleRes.tier).toBe('strategy');
      expect(singleRes.warning).toContain('require_impedance_match');
    });

    it('lets weight-only readings fall back to last_known_weight when require_impedance_match is false', () => {
      const res = matchUserByWeight([userA, userB], 76, 'nearest', {
        impedance: 0,
        computeForUser: () => null,
      });
      expect(res.user).toBe(userA);
      expect(res.tier).toBe('tiebreak');
    });

    it('evaluateUserMarkers skips null composition fields without counting mismatches', () => {
      const evalRes = evaluateUserMarkers(userA, {
        impedance: 480,
        computeForUser: () => ({
          ...makeBodyComp({ impedance: 480 }),
          bodyFatPercent: null,
          muscleMass: null,
          boneMass: null,
          waterPercent: null,
        }),
      });
      expect(evalRes.eligible).toBe(true);
      expect(evalRes.evaluated).toBe(1);
      expect(evalRes.matched).toBe(1);
      expect(evalRes.mismatched).toBe(0);
    });
  });
});
