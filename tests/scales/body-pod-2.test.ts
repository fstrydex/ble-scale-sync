import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { BodyPod2Adapter, computeBodyPod2Composition } from '../../src/scales/body-pod-2.js';
import { adapters } from '../../src/scales/index.js';
import { resolveAdapter, resolveAfterDiscovery } from '../../src/scales/resolve.js';
import { waitForRawReading } from '../../src/ble/shared.js';
import type { BleChar, BleDevice } from '../../src/ble/session/ports.js';
import { estimateBodyFat, uuid16 } from '../../src/scales/body-comp-helpers.js';
import type { UserProfile } from '../../src/interfaces/scale-adapter.js';
import { mockPeripheral, assertPayloadRanges } from '../helpers/scale-test-utils.js';

const hex = (s: string): Buffer => Buffer.from(s.replace(/\s+/g, ''), 'hex');

// Exact live notification frames captured on 0000fff4 from Body Pod 2
const FRAME_UNSTABLE = hex('cf 00 00 5e 15 00 00 00 01 01 84');
const FRAME_STABLE = hex('cf 00 80 5e 15 00 00 00 01 05 00');
const FRAME_BE0 = hex('be 00 d6 0e b9 0d f1 00 70 09 b8 09 eb');
const FRAME_BE1 = hex('be 01 99 0c c9 0b e5 00 5d 08 85 08 d5');
const FRAME_DF_00 = hex('df 02 00 00 06 1c 0e 50 f7 f3 fc 11 92 1e a1 50 0d');
const FRAME_DF_10 = hex('df 02 01 00 f4 a6 b1 51 08 6b de 70 00 00 00 00 a3');
const FRAME_DF_01 = hex('df 02 00 01 d6 1a ad 20 41 0f 9b 30 c1 a0 a7 50 ee');
const FRAME_DF_11 = hex('df 02 01 01 41 bc e2 51 d6 14 69 10 00 00 00 00 28');
const FRAME_SESSION_END = hex('cf 3a c0 00 00 00 00 00 00 00 35');

const FEMALE_PROFILE: UserProfile = {
  height: 165,
  age: 30,
  gender: 'female',
  isAthlete: false,
};

const MALE_PROFILE: UserProfile = {
  height: 170,
  age: 30,
  gender: 'male',
  isAthlete: false,
};

describe('BodyPod2Adapter', () => {
  let adapter: BodyPod2Adapter;

  beforeEach(() => {
    adapter = new BodyPod2Adapter();
    adapter.onSessionStart();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('matching & registry precedence', () => {
    it('matches exact "Body Pod 2" name case-insensitively and with padding', () => {
      expect(adapter.matches(mockPeripheral('Body Pod 2', []))).toBe(true);
      expect(adapter.matches(mockPeripheral('body pod 2', []))).toBe(true);
      expect(
        resolveAdapter(mockPeripheral('Body Pod 2   \0', ['fff0', '1812']), adapters)?.name,
      ).toBe('Body Pod 2');
    });

    it('matches nameless device with service 0xFFF0 and manufacturer company ID 0x0061', () => {
      expect(
        adapter.matches({
          localName: '',
          serviceUuids: ['fff0', '1812'],
          manufacturerData: { id: 0x0061, data: Buffer.from([0x01, 0x02]) },
        }),
      ).toBe(true);

      expect(
        adapter.matches({
          localName: '',
          serviceUuids: [uuid16(0xfff0)],
          manufacturerData: { id: 0x0061, data: Buffer.from([0x01]) },
        }),
      ).toBe(true);
    });

    it('does not match bare 0xFFF0 without company ID 0x0061 or wrong company ID', () => {
      expect(adapter.matches(mockPeripheral('', ['fff0', '1812']))).toBe(false);
      expect(
        adapter.matches({
          localName: '',
          serviceUuids: ['fff0'],
          manufacturerData: { id: 0x0062, data: Buffer.from([0x01]) },
        }),
      ).toBe(false);
      expect(
        adapter.matches({
          localName: '',
          serviceUuids: [],
          manufacturerData: { id: 0x0061, data: Buffer.from([0x01]) },
        }),
      ).toBe(false);
    });

    it('beats QN Scale and Inlife in both pre-connect and post-discovery resolution', () => {
      const advertised = {
        localName: 'Body Pod 2',
        serviceUuids: ['fff0', '1812'],
        manufacturerData: { id: 0x0061, data: Buffer.from([0x01, 0x02]) },
      };
      expect(resolveAdapter(advertised, adapters)?.name).toBe('Body Pod 2');

      const resolved = resolveAfterDiscovery(
        advertised,
        {
          serviceUuids: [0x1800, 0x1801, 0x1812, 0xfff0].map(uuid16),
          characteristicUuids: [0xfff1, 0xfff2, 0xfff4].map(uuid16),
        },
        adapters,
      );
      expect(resolved?.name).toBe('Body Pod 2');
    });

    it('declares only 0xFFF4 notify characteristic (never subscribes to write-only 0xFFF1)', () => {
      expect(adapter.characteristics).toEqual([
        { service: uuid16(0xfff0), uuid: uuid16(0xfff4), type: 'notify' },
      ]);
    });
  });

  describe('live notification frame decoding', () => {
    it('replays the exact captured frames and decodes weight, segmental impedances, and completion', () => {
      // Unstable weight -> null
      expect(adapter.parseNotification(FRAME_UNSTABLE)).toBeNull();

      // Final stabilized weight -> 54.70 kg, complete but not final
      const stable = adapter.parseNotification(FRAME_STABLE);
      expect(stable).not.toBeNull();
      expect(stable!.weight).toBe(54.7);
      expect(stable!.impedance).toBe(0);
      expect(adapter.isComplete(stable!)).toBe(true);
      expect(adapter.isFinal(stable!)).toBe(false);
      expect(adapter.isCompositionPending()).toBe(false);

      // BE0 (low-freq ~50kHz): [379.8, 351.3, 24.1, 241.6, 248.8] -> wholeBody = 634.85
      const be0 = adapter.parseNotification(FRAME_BE0);
      expect(be0).not.toBeNull();
      expect(be0!.weight).toBe(54.7);
      expect(be0!.impedance).toBe(634.85);
      expect(be0!.scaleComposition?.impLow).toEqual([379.8, 351.3, 24.1, 241.6, 248.8]);
      expect(adapter.isFinal(be0!)).toBe(false);
      expect(adapter.isCompositionPending()).toBe(true);

      // BE1 (high-freq ~250kHz): [322.5, 301.7, 22.9, 214.1, 218.1]
      const be1 = adapter.parseNotification(FRAME_BE1);
      expect(be1).not.toBeNull();
      expect(be1!.scaleComposition?.impHigh).toEqual([322.5, 301.7, 22.9, 214.1, 218.1]);
      expect(adapter.isFinal(be1!)).toBe(false);
      expect(adapter.isCompositionPending()).toBe(true);

      // First 3 DF extended frames keep isFinal false
      expect(adapter.isFinal(adapter.parseNotification(FRAME_DF_00)!)).toBe(false);
      expect(adapter.isFinal(adapter.parseNotification(FRAME_DF_10)!)).toBe(false);
      expect(adapter.isFinal(adapter.parseNotification(FRAME_DF_01)!)).toBe(false);

      // Fourth DF frame completes the measurement
      const finalReading = adapter.parseNotification(FRAME_DF_11);
      expect(finalReading).not.toBeNull();
      expect(adapter.isFinal(finalReading!)).toBe(true);
      expect(adapter.isCompositionPending()).toBe(false);
      expect(finalReading!.scaleComposition?.dfFrames).toEqual({
        '0,0': FRAME_DF_00.toString('hex'),
        '1,0': FRAME_DF_10.toString('hex'),
        '0,1': FRAME_DF_01.toString('hex'),
        '1,1': FRAME_DF_11.toString('hex'),
      });
    });

    it('finalizes a partial session cleanly when session-end frame arrives after stable weight + BE frames', () => {
      adapter.parseNotification(FRAME_STABLE);
      adapter.parseNotification(FRAME_BE0);
      const partial = adapter.parseNotification(FRAME_BE1);
      expect(adapter.isFinal(partial!)).toBe(false);

      const ended = adapter.parseNotification(FRAME_SESSION_END);
      expect(ended).not.toBeNull();
      expect(ended!.weight).toBe(54.7);
      expect(ended!.impedance).toBe(634.85);
      expect(adapter.isFinal(ended!)).toBe(true);
    });

    it('ignores session-end and idle frames before a stable weight is seen', () => {
      expect(adapter.parseNotification(FRAME_SESSION_END)).toBeNull();
      const idle = Buffer.from('cf000000000000000000cf', 'hex');
      expect(adapter.parseNotification(idle)).toBeNull();
    });

    it('rejects frames with invalid checksums or short lengths and ignores consecutive duplicates', () => {
      const badXor = Buffer.from(FRAME_STABLE);
      badXor[badXor.length - 1] ^= 0xff;
      expect(adapter.parseNotification(badXor)).toBeNull();
      expect(adapter.parseNotification(Buffer.alloc(0))).toBeNull();
      expect(adapter.parseNotification(Buffer.from([0xcf, 0x00, 0x80]))).toBeNull();

      expect(adapter.parseNotification(FRAME_STABLE)).not.toBeNull();
      // Exact duplicate consecutive frame ignored
      expect(adapter.parseNotification(FRAME_STABLE)).toBeNull();
    });

    it('resets per-session state cleanly on onSessionStart', () => {
      adapter.parseNotification(FRAME_STABLE);
      adapter.parseNotification(FRAME_BE0);
      adapter.onSessionStart();
      expect(adapter.parseNotification(FRAME_BE1)).toBeNull();
      expect(adapter.isCompositionPending()).toBe(false);
    });
  });

  describe('39-metric BIA & standard BodyComposition calculations', () => {
    it('computes all 39 metrics and standard BodyComposition fields for captured 54.70 kg frames (female)', () => {
      adapter.parseNotification(FRAME_STABLE);
      adapter.parseNotification(FRAME_BE0);
      adapter.parseNotification(FRAME_BE1);
      adapter.parseNotification(FRAME_DF_00);
      adapter.parseNotification(FRAME_DF_10);
      adapter.parseNotification(FRAME_DF_01);
      const reading = adapter.parseNotification(FRAME_DF_11)!;

      const payload = adapter.computeMetrics(reading, FEMALE_PROFILE);
      assertPayloadRanges(payload);

      // Standard fields for Garmin / HA MQTT auto-discovery
      expect(payload.weight).toBe(54.7);
      expect(payload.impedance).toBe(634.85);
      expect(payload.bmi).toBe(20.09);
      expect(payload.bodyFatPercent).toBe(22.9);
      expect(payload.waterPercent).toBe(56.4);
      expect(payload.boneMass).toBe(2.3);
      expect(payload.muscleMass).toBe(39.3);
      expect(payload.skeletalMusclePercent).toBe(48.45);
      expect(payload.visceralFat).toBe(5);
      expect(payload.bmr).toBe(1265);
      expect(payload.metabolicAge).toBe(21);

      // Extended 39-metric payload
      expect(payload.extended).toBeDefined();
      expect(Object.keys(payload.extended!.metrics)).toHaveLength(39);
      expect(payload.extended!.metrics).toEqual({
        weight_kg: 54.7,
        bmi: 20.1,
        body_fat_pct: 22.9,
        fat_mass_kg: 12.5,
        subcut_fat_kg: 10.9,
        subcut_fat_pct: 19.9,
        visceral_fat: 5,
        android_fat_kg: 3.9,
        gynoid_fat_kg: 6.8,
        ag_ratio_pct: 57.4,
        lean_mass_kg: 39.3,
        lean_mass_pct: 71.8,
        skel_muscle_kg: 26.5,
        body_cell_mass_kg: 27.1,
        body_water_pct: 56.4,
        total_water_kg: 30.9,
        ecw_kg: 11.9,
        icw_kg: 19,
        bone_mineral_kg: 2.3,
        mineral_mass_kg: 0.6,
        skeletal_mass_kg: 7.1,
        organ_mass_kg: 5.7,
        bmr_kcal: 1265,
        metabolic_age: 21,
        seg_right_arm_muscle_kg: 1.3,
        seg_left_arm_muscle_kg: 1.3,
        seg_trunk_muscle_kg: 14.1,
        seg_right_leg_muscle_kg: 4.8,
        seg_left_leg_muscle_kg: 4.8,
        seg_right_arm_fat_pct: 23.3,
        seg_left_arm_fat_pct: 23.3,
        seg_trunk_fat_pct: 17.9,
        seg_right_leg_fat_pct: 22.7,
        seg_left_leg_fat_pct: 22.7,
        seg_right_arm_fat_kg: 0.7,
        seg_left_arm_fat_kg: 0.7,
        seg_trunk_fat_kg: 5,
        seg_right_leg_fat_kg: 2.4,
        seg_left_leg_fat_kg: 2.4,
      });

      expect(payload.extended!.impedances).toEqual({
        wholeBodyOhm: 634.85,
        rightPathOhm: 645.5,
        leftPathOhm: 624.2,
        lowFreq50kHz: {
          rightArm: 379.8,
          leftArm: 351.3,
          trunk: 24.1,
          rightLeg: 241.6,
          leftLeg: 248.8,
        },
        highFreq250kHz: {
          rightArm: 322.5,
          leftArm: 301.7,
          trunk: 22.9,
          rightLeg: 214.1,
          leftLeg: 218.1,
        },
      });
    });

    it('computes all 39 metrics for captured 54.70 kg frames (male)', () => {
      adapter.parseNotification(FRAME_STABLE);
      adapter.parseNotification(FRAME_BE0);
      adapter.parseNotification(FRAME_BE1);
      const reading = adapter.parseNotification(FRAME_SESSION_END)!;

      const payload = adapter.computeMetrics(reading, MALE_PROFILE);
      assertPayloadRanges(payload);
      expect(payload.extended!.metrics).toMatchObject({
        weight_kg: 54.7,
        bmi: 18.9,
        body_fat_pct: 13.5,
        fat_mass_kg: 7.4,
        body_water_pct: 63.2,
        total_water_kg: 34.5,
        lean_mass_kg: 44,
        skel_muscle_kg: 29.8,
        bmr_kcal: 1372,
        visceral_fat: 8,
        metabolic_age: 18,
      });
    });

    it('matches the BLE_SCALE_PROTOCOL.md worked example (93.05 kg, Male, 52y, 173 cm)', () => {
      const ext = computeBodyPod2Composition(
        [331.9, 322.9, 27.0, 230.7, 232.1],
        [295.1, 289.0, 20.9, 199.7, 203.7],
        93.05,
        { height: 173, age: 52, gender: 'male', isAthlete: false },
      );

      expect(ext.impedances.wholeBodyOhm).toBe(585.8);
      expect(ext.metrics.bmi).toBe(31.1);
      expect(ext.metrics.body_fat_pct).toBe(34.7);
      expect(ext.metrics.fat_mass_kg).toBe(32.3);
      expect(ext.metrics.total_water_kg).toBe(44.4);
      expect(ext.metrics.body_water_pct).toBe(47.7);
      expect(ext.metrics.bmr_kcal).toBe(1658);
      expect(ext.metrics.visceral_fat).toBe(14);
      expect(ext.metrics.metabolic_age).toBe(62);
    });

    it('preserves reading purity across structuredClone and subsequent sessions', () => {
      adapter.parseNotification(FRAME_STABLE);
      adapter.parseNotification(FRAME_BE0);
      adapter.parseNotification(FRAME_BE1);
      adapter.parseNotification(FRAME_DF_00);
      adapter.parseNotification(FRAME_DF_10);
      adapter.parseNotification(FRAME_DF_01);
      const reading = adapter.parseNotification(FRAME_DF_11)!;
      const cloned = structuredClone(reading);

      const original = adapter.computeMetrics(reading, FEMALE_PROFILE);
      // Reset session and mutate with another session
      adapter.onSessionStart();
      expect(adapter.computeMetrics(cloned, FEMALE_PROFILE)).toEqual(original);
    });

    it('falls back to weight-only BMI estimate (or withheld) when no impedance arrives', () => {
      const weightOnly = adapter.parseNotification(FRAME_STABLE)!;
      const estimated = adapter.computeMetrics(weightOnly, FEMALE_PROFILE);
      expect(estimated.extended).toBeUndefined();
      expect(estimated.impedance).toBe(0);
      const bmi = 54.7 / 1.65 ** 2;
      expect(estimated.bodyFatPercent).toBeCloseTo(estimateBodyFat(bmi, FEMALE_PROFILE), 2);

      const withheld = adapter.computeMetrics(weightOnly, {
        ...FEMALE_PROFILE,
        estimateBodyComposition: false,
      });
      expect(withheld.extended).toBeUndefined();
      expect(withheld.bodyFatPercent).toBeNull();
      expect(withheld.waterPercent).toBeNull();
      expect(withheld.boneMass).toBeNull();
      expect(withheld.muscleMass).toBeNull();
    });
  });

  describe('GATT session integration (waitForRawReading)', () => {
    it('subscribes only to 0xFFF4 (never 0xFFF1), writes nothing, and completes on live frame replay', async () => {
      vi.spyOn(console, 'log').mockImplementation(() => {});
      vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

      let notifyCb: ((data: Buffer) => void) | null = null;
      const charFff1: BleChar = {
        subscribe: vi.fn(async () => () => {}),
        write: vi.fn(async () => {}),
        read: vi.fn(async () => Buffer.alloc(0)),
      };
      const charFff2: BleChar = {
        subscribe: vi.fn(async () => () => {}),
        write: vi.fn(async () => {}),
        read: vi.fn(async () => Buffer.alloc(0)),
      };
      const charFff4: BleChar = {
        subscribe: vi.fn(async (cb) => {
          notifyCb = cb;
          return () => {
            notifyCb = null;
          };
        }),
        write: vi.fn(async () => {}),
        read: vi.fn(async () => Buffer.alloc(0)),
      };

      const charMap = new Map<string, BleChar>([
        [uuid16(0xfff1), charFff1],
        [uuid16(0xfff2), charFff2],
        [uuid16(0xfff4), charFff4],
      ]);
      const device: BleDevice = {
        onDisconnect: () => {},
        fireDisconnect: () => {},
      };

      const promise = waitForRawReading({
        charMap,
        device,
        adapter,
        profile: FEMALE_PROFILE,
        address: '704BCAD77BCA',
        scaleAuth: undefined,
      });

      await vi.waitFor(() => expect(notifyCb).not.toBeNull());
      expect(charFff1.subscribe).not.toHaveBeenCalled();
      expect(charFff2.subscribe).not.toHaveBeenCalled();
      expect(charFff4.subscribe).toHaveBeenCalledTimes(1);
      expect(charFff1.write).not.toHaveBeenCalled();

      for (const frame of [
        FRAME_UNSTABLE,
        FRAME_STABLE,
        FRAME_BE0,
        FRAME_BE1,
        FRAME_DF_00,
        FRAME_DF_10,
        FRAME_DF_01,
        FRAME_DF_11,
      ]) {
        notifyCb!(frame);
      }

      const raw = await promise;
      expect(raw.reading.weight).toBe(54.7);
      expect(raw.reading.impedance).toBe(634.85);
      const metrics = raw.adapter.computeMetrics(raw.reading, FEMALE_PROFILE);
      expect(metrics.extended?.metrics.body_fat_pct).toBe(22.9);
      expect(Object.keys(metrics.extended!.metrics)).toHaveLength(39);
    });
  });
});
