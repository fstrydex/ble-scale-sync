/**
 * Hume Health "Body Pod 2" 8-electrode segmental smart scale adapter.
 *
 * Protocol reference: JozefJarosciak/Blue2Scale.com (BLE_SCALE_PROTOCOL.md).
 *
 * GATT layout (service 0xFFF0):
 *   - 0xFFF1: write-only (never subscribe to notifications on 0xFFF1)
 *   - 0xFFF4: notify (streams unencrypted 0xCF, 0xBE, 0xDF frames with trailing XOR checksum)
 *   - 0xFFF2: read/write/notify
 *
 * Measurement lifecycle on 0xFFF4:
 *   1. 0xCF (11B): live unstable weight (`byte[2] & 0x80 === 0`) then stable weight (`0x80` set).
 *      `weight_kg = uint16LE(3) / 100`. `weight === 0` with flags `0xC0` marks session end.
 *   2. 0xBE (13B x 2): 5-segment impedance (`uint16LE / 10` ohm) in order
 *      `[rightArm, leftArm, trunk, rightLeg, leftLeg]`:
 *        - `byte[1] === 0x00`: low frequency (~50 kHz)
 *        - `byte[1] === 0x01`: high frequency (~250 kHz)
 *   3. 0xDF (17B x 4): extended measurement sub-packets indexed by `(byte[2], byte[3])`:
 *      `(0,0)`, `(1,0)`, `(0,1)`, `(1,1)` with `byte[1] === 0x02`.
 */

import type {
  BleDeviceInfo,
  BodyComposition,
  BodyCompositionExtended,
  BodyCompositionExtendedMetrics,
  CharacteristicBinding,
  GattWiring,
  HoldForComposition,
  ScaleAdapterCore,
  ScaleReading,
  SegmentalImpedanceReading,
  UserProfile,
} from '../interfaces/scale-adapter.js';
import {
  SEGMENT_IMPEDANCE_SENTINEL_OHM,
  buildPayload,
  isPlausibleImpedance,
  normalizeServiceUuid,
  r2,
  uuid16,
  xorChecksum,
} from './body-comp-helpers.js';
import type { MatchDescriptor } from './match-descriptor.js';

const SVC_UUID = uuid16(0xfff0);
const CHR_NOTIFY = uuid16(0xfff4);
const CHR_WRITE = uuid16(0xfff1);
const COMPANY_ID = 0x0061;

const REQUIRED_DF_KEYS = ['0,0', '1,0', '0,1', '1,1'] as const;
const COMPLETION_HOLD_MS = 20_000;

/** Segment order in 0xBE packets: [rightArm, leftArm, trunk, rightLeg, leftLeg]. */
export type SegmentTuple = [number, number, number, number, number];

const SEG_WEIGHT_MALE = [0.062, 0.062, 0.528, 0.174, 0.174] as const;
const SEG_WEIGHT_FEMALE = [0.054, 0.054, 0.51, 0.191, 0.191] as const;
const FAT_DIST_MALE = [0.058, 0.058, 0.515, 0.137, 0.137] as const;
const FAT_DIST_FEMALE = [0.055, 0.055, 0.4, 0.19, 0.19] as const;
const MUSCLE_FRAC = [0.8, 0.8, 0.833, 0.81, 0.81] as const;

function r1(v: number): number {
  return Math.round(v * 10) / 10;
}

function toSegmentalReading(tuple: SegmentTuple): SegmentalImpedanceReading {
  return {
    rightArm: tuple[0],
    leftArm: tuple[1],
    trunk: tuple[2],
    rightLeg: tuple[3],
    leftLeg: tuple[4],
  };
}

function hasUsableSegmentTuple(tuple: SegmentTuple | undefined): tuple is SegmentTuple {
  return (
    tuple !== undefined &&
    tuple.length === 5 &&
    tuple.every((v) => Number.isFinite(v) && v > 0 && v < SEGMENT_IMPEDANCE_SENTINEL_OHM)
  );
}

function wholeBodyPaths(impLow: SegmentTuple): {
  rightPathOhm: number;
  leftPathOhm: number;
  wholeBodyOhm: number;
} {
  const rightPathOhm = r2(impLow[0] + impLow[2] + impLow[3]);
  const leftPathOhm = r2(impLow[1] + impLow[2] + impLow[4]);
  const wholeBodyOhm = r2((rightPathOhm + leftPathOhm) / 2);
  return { rightPathOhm, leftPathOhm, wholeBodyOhm };
}

/**
 * Compute all 39 core + segmental body-composition metrics and impedance summaries
 * from Body Pod 2 raw segmental impedances and user profile per BLE_SCALE_PROTOCOL.md.
 */
export function computeBodyPod2Composition(
  impLow: SegmentTuple,
  impHigh: SegmentTuple | undefined,
  weightKg: number,
  profile: UserProfile,
  dfFrames?: Record<string, string>,
): BodyCompositionExtended {
  const isMale = profile.gender === 'male';
  const w = weightKg;
  const h = profile.height;
  const hm = h / 100;
  const age = profile.age;

  const { rightPathOhm, leftPathOhm, wholeBodyOhm } = wholeBodyPaths(impLow);
  const impIndex = (h * h) / wholeBodyOhm;

  // Total Body Water & compartments
  const tbw = isMale ? 0.464 * impIndex + 0.19 * w + 3.03 : 0.39 * impIndex + 0.107 * w + 8.3;
  const ecwRatio = isMale ? 0.37 : 0.385;
  const tbwRounded = r1(tbw);
  const ecw = r1(tbwRounded * ecwRatio);
  const icw = r1(tbwRounded - ecw);
  const waterPct = r1((tbw / w) * 100);

  // Fat-Free Mass & Fat Mass
  const ffm = tbw / 0.731;
  const fatMass = r1(Math.max(0, w - ffm));
  const bodyFatPct = r1((fatMass / w) * 100);

  // Derived from FFM
  const boneMineral = r1(0.054 * ffm);
  const mineralMass = r1(0.014 * ffm);
  const leanMass = r1(w - fatMass - boneMineral - mineralMass);
  const leanMassPct = r1((leanMass / w) * 100);
  const skeletalMass = r1(0.167 * ffm);
  const organMass = r1(0.134 * ffm);

  // Subcutaneous fat
  const subcutFatMass = r1(fatMass * 0.87);
  const subcutFatPct = r1((subcutFatMass / w) * 100);

  // BMI, Visceral Fat, BMR, Metabolic Age, BCM, SMM
  const bmi = r1(w / (hm * hm));
  const visceralFat = Math.max(
    1,
    Math.min(59, Math.round(isMale ? bmi * 0.54 - 2.5 : bmi * 0.42 - 3.0)),
  );
  const bmr = Math.round(370 + 21.2 * ffm);
  const metabolicAge = Math.max(
    18,
    Math.min(
      99,
      Math.round(isMale ? age + (bodyFatPct - 25) * 1.03 : age + (bodyFatPct - 32) * 1.03),
    ),
  );
  const bodyCellMass = r1(icw / 0.7);
  const smm = r1(leanMass - skeletalMass - organMass);

  // Segmental analysis: [rightArm, leftArm, trunk, rightLeg, leftLeg]
  const segW = isMale ? SEG_WEIGHT_MALE : SEG_WEIGHT_FEMALE;
  const fatD = isMale ? FAT_DIST_MALE : FAT_DIST_FEMALE;

  const segMuscleRaw: number[] = [];
  const segFatPct: number[] = [];
  const segFatMass: number[] = [];

  for (let i = 0; i < 5; i++) {
    const sw = w * segW[i];
    const sf = Math.min(fatMass * fatD[i], sw * 0.6);
    segMuscleRaw.push((sw - sf) * MUSCLE_FRAC[i]);
    segFatMass.push(r1(sf));
    segFatPct.push(r1((sf / Math.max(sw, 0.1)) * 100));
  }

  const rawSum = segMuscleRaw.reduce((sum, v) => sum + v, 0);
  const scaleFactor = rawSum > 0 ? smm / rawSum : 1;
  const segMuscle = segMuscleRaw.map((v) => r1(v * scaleFactor));

  // Android / Gynoid Ratio
  const trunkFat = segFatMass[2];
  const androidFat = r1(trunkFat * 0.78);
  const gynoidFat = r1((segFatMass[3] + segFatMass[4]) * 1.41);
  const agRatio = r1((androidFat / Math.max(gynoidFat, 0.1)) * 100);

  const metrics: BodyCompositionExtendedMetrics = {
    weight_kg: r2(w),
    bmi,
    body_fat_pct: bodyFatPct,
    fat_mass_kg: fatMass,
    subcut_fat_kg: subcutFatMass,
    subcut_fat_pct: subcutFatPct,
    visceral_fat: visceralFat,
    android_fat_kg: androidFat,
    gynoid_fat_kg: gynoidFat,
    ag_ratio_pct: agRatio,
    lean_mass_kg: leanMass,
    lean_mass_pct: leanMassPct,
    skel_muscle_kg: smm,
    body_cell_mass_kg: bodyCellMass,
    body_water_pct: waterPct,
    total_water_kg: tbwRounded,
    ecw_kg: ecw,
    icw_kg: icw,
    bone_mineral_kg: boneMineral,
    mineral_mass_kg: mineralMass,
    skeletal_mass_kg: skeletalMass,
    organ_mass_kg: organMass,
    bmr_kcal: bmr,
    metabolic_age: metabolicAge,
    seg_right_arm_muscle_kg: segMuscle[0],
    seg_left_arm_muscle_kg: segMuscle[1],
    seg_trunk_muscle_kg: segMuscle[2],
    seg_right_leg_muscle_kg: segMuscle[3],
    seg_left_leg_muscle_kg: segMuscle[4],
    seg_right_arm_fat_pct: segFatPct[0],
    seg_left_arm_fat_pct: segFatPct[1],
    seg_trunk_fat_pct: segFatPct[2],
    seg_right_leg_fat_pct: segFatPct[3],
    seg_left_leg_fat_pct: segFatPct[4],
    seg_right_arm_fat_kg: segFatMass[0],
    seg_left_arm_fat_kg: segFatMass[1],
    seg_trunk_fat_kg: segFatMass[2],
    seg_right_leg_fat_kg: segFatMass[3],
    seg_left_leg_fat_kg: segFatMass[4],
  };

  return {
    metrics,
    impedances: {
      wholeBodyOhm,
      rightPathOhm,
      leftPathOhm,
      lowFreq50kHz: toSegmentalReading(impLow),
      ...(hasUsableSegmentTuple(impHigh) ? { highFreq250kHz: toSegmentalReading(impHigh) } : {}),
    },
    ...(dfFrames && Object.keys(dfFrames).length > 0 ? { dfFrames: { ...dfFrames } } : {}),
  };
}

/** Pure snapshot carried on `ScaleReading.scaleComposition` (never shares mutable session refs). */
export interface BodyPod2RawData {
  impLow?: SegmentTuple;
  impHigh?: SegmentTuple;
  dfFrames?: Record<string, string>;
  complete: boolean;
}

class BodyPod2Session {
  stableWeight = 0;
  impLow?: SegmentTuple;
  impHigh?: SegmentTuple;
  dfFrames: Record<string, string> = {};
  sessionEnded = false;
  lastFrameHex = '';

  hasAllCompositionFrames(): boolean {
    return (
      this.impLow !== undefined &&
      this.impHigh !== undefined &&
      REQUIRED_DF_KEYS.every((k) => k in this.dfFrames)
    );
  }

  isFinalState(): boolean {
    return this.stableWeight > 0 && (this.hasAllCompositionFrames() || this.sessionEnded);
  }

  snapshot(): BodyPod2RawData {
    const dfKeys = Object.keys(this.dfFrames);
    return {
      ...(this.impLow ? { impLow: [...this.impLow] as SegmentTuple } : {}),
      ...(this.impHigh ? { impHigh: [...this.impHigh] as SegmentTuple } : {}),
      ...(dfKeys.length > 0 ? { dfFrames: { ...this.dfFrames } } : {}),
      complete: this.isFinalState(),
    };
  }

  wholeBodyImpedance(): number {
    return hasUsableSegmentTuple(this.impLow) ? wholeBodyPaths(this.impLow).wholeBodyOhm : 0;
  }

  toReading(): ScaleReading<BodyPod2RawData> {
    return {
      weight: this.stableWeight,
      impedance: this.wholeBodyImpedance(),
      scaleComposition: this.snapshot(),
    };
  }
}

export class BodyPod2Adapter implements ScaleAdapterCore, GattWiring, HoldForComposition {
  readonly name = 'Body Pod 2';
  readonly match: MatchDescriptor = {
    priority: 255,
    custom: true,
    names: { exact: ['body pod 2'] },
    manufacturerId: COMPANY_ID,
  };
  readonly charNotifyUuid = CHR_NOTIFY;
  readonly charWriteUuid = CHR_WRITE;
  // Subscribe ONLY to 0000fff4 — never subscribe to write-only 0000fff1.
  readonly characteristics: CharacteristicBinding[] = [
    { service: SVC_UUID, uuid: CHR_NOTIFY, type: 'notify' },
  ];
  readonly completionHoldMs = COMPLETION_HOLD_MS;

  private s = new BodyPod2Session();

  matches(device: BleDeviceInfo): boolean {
    const name = (device.localName || '').toLowerCase();
    if (name === 'body pod 2') return true;

    if (device.manufacturerData?.id === COMPANY_ID) {
      const uuids = (device.serviceUuids || []).map((u) => u.toLowerCase());
      if (uuids.some((u) => u === 'fff0' || normalizeServiceUuid(u) === SVC_UUID)) {
        return true;
      }
    }

    return false;
  }

  parseNotification(data: Buffer): ScaleReading<BodyPod2RawData> | null {
    if (data.length < 11) return null;
    if (xorChecksum(data, 0, data.length - 1) !== data[data.length - 1]) return null;

    const hex = data.toString('hex');
    if (hex === this.s.lastFrameHex) return null;

    const header = data[0];

    if (header === 0xcf) {
      const flags = data[2];
      const stable = (flags & 0x80) !== 0;
      const weight = data.readUInt16LE(3) / 100;

      if (weight === 0) {
        if ((flags & 0xc0) === 0xc0 && this.s.stableWeight > 0) {
          this.s.lastFrameHex = hex;
          this.s.sessionEnded = true;
          return this.s.toReading();
        }
        return null;
      }

      if (!stable) return null;

      this.s.lastFrameHex = hex;
      this.s.stableWeight = weight;
      return this.s.toReading();
    }

    if (header === 0xbe && data.length >= 13) {
      const idx = data[1];
      if (idx !== 0x00 && idx !== 0x01) return null;

      const tuple: SegmentTuple = [
        data.readUInt16LE(2) / 10,
        data.readUInt16LE(4) / 10,
        data.readUInt16LE(6) / 10,
        data.readUInt16LE(8) / 10,
        data.readUInt16LE(10) / 10,
      ];

      this.s.lastFrameHex = hex;
      if (idx === 0x00) this.s.impLow = tuple;
      else this.s.impHigh = tuple;

      return this.s.stableWeight > 0 ? this.s.toReading() : null;
    }

    if (header === 0xdf && data.length >= 17) {
      if (data[1] !== 0x02) return null;
      this.s.lastFrameHex = hex;
      this.s.dfFrames[`${data[2]},${data[3]}`] = hex;
      return this.s.stableWeight > 0 ? this.s.toReading() : null;
    }

    return null;
  }

  isComplete(reading: ScaleReading<BodyPod2RawData>): boolean {
    return reading.weight > 0;
  }

  isFinal(reading: ScaleReading<BodyPod2RawData>): boolean {
    return reading.scaleComposition?.complete === true;
  }

  isCompositionPending(): boolean {
    return (
      this.s.stableWeight > 0 &&
      (this.s.impLow !== undefined ||
        this.s.impHigh !== undefined ||
        Object.keys(this.s.dfFrames).length > 0) &&
      !this.s.isFinalState()
    );
  }

  onSessionStart(): void {
    this.s = new BodyPod2Session();
  }

  computeMetrics(reading: ScaleReading<BodyPod2RawData>, profile: UserProfile): BodyComposition {
    const raw = reading.scaleComposition;
    if (
      !raw ||
      !hasUsableSegmentTuple(raw.impLow) ||
      !(reading.impedance > 0) ||
      !isPlausibleImpedance(wholeBodyPaths(raw.impLow).wholeBodyOhm)
    ) {
      return buildPayload(reading.weight, 0, {}, profile);
    }

    const extended = computeBodyPod2Composition(
      raw.impLow,
      raw.impHigh,
      reading.weight,
      profile,
      raw.dfFrames,
    );
    const m = extended.metrics;

    const payload = buildPayload(
      reading.weight,
      extended.impedances.wholeBodyOhm,
      {
        fat: m.body_fat_pct,
        water: m.body_water_pct,
        bone: m.bone_mineral_kg,
        muscle: (m.lean_mass_kg / reading.weight) * 100,
        visceralFat: m.visceral_fat,
        bmr: m.bmr_kcal,
        metabolicAge: m.metabolic_age,
        skeletalMuscle: (m.skel_muscle_kg / reading.weight) * 100,
      },
      profile,
    );

    return { ...payload, extended };
  }
}
