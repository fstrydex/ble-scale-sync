import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { AppConfig, UserConfig } from '../../src/config/schema.js';
import type { AppContext } from '../../src/runtime/context.js';
import type { Exporter } from '../../src/interfaces/exporter.js';
import type { RawReading } from '../../src/ble/shared.js';
import { BodyPod2Adapter, type BodyPod2RawData } from '../../src/scales/body-pod-2.js';
import type { ScaleReading } from '../../src/interfaces/scale-adapter.js';
import { AppConfigSchema } from '../../src/config/schema.js';
import { collectUnknownKeys } from '../../src/config/unknown-keys.js';

vi.spyOn(console, 'log').mockImplementation(() => {});
vi.spyOn(console, 'warn').mockImplementation(() => {});
vi.spyOn(console, 'error').mockImplementation(() => {});
vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

vi.mock(import('../../src/orchestrator.js'), () => ({
  dispatchExports: vi.fn(),
  runHealthchecks: vi.fn(),
}));

vi.mock(import('../../src/config/write.js'), async (importOriginal) => {
  const mod = await importOriginal();
  return {
    ...mod,
    updateLastKnownWeight: vi.fn(),
  };
});

vi.mock(import('../../src/update-check.js'), () => ({
  checkAndLogUpdate: vi.fn(),
}));

const { processReading } = await import('../../src/runtime/processor.js');
const { dispatchExports } = await import('../../src/orchestrator.js');

const userA: UserConfig = {
  name: 'User A',
  slug: 'user-a',
  height: 180,
  birth_date: '1990-01-01',
  gender: 'male',
  is_athlete: false,
  weight_range: { min: 70, max: 85 },
  last_known_weight: 76.0,
  markers: {
    impedance_ohm: { min: 440, max: 540 },
    body_fat_pct: { min: 14, max: 22 },
    muscle_mass_kg: { min: 55, max: 64 },
    bone_mass_kg: { min: 3.2, max: 3.8 },
    water_pct: { min: 57, max: 64 },
    require_impedance_match: false,
  },
};

const userB: UserConfig = {
  name: 'User B',
  slug: 'user-b',
  height: 165,
  birth_date: '1990-01-01',
  gender: 'female',
  is_athlete: false,
  weight_range: { min: 70, max: 85 },
  last_known_weight: 78.0,
  markers: {
    impedance_ohm: { min: 570, max: 670 },
    body_fat_pct: { min: 34, max: 43 },
    muscle_mass_kg: { min: 40, max: 48 },
    bone_mass_kg: { min: 2.2, max: 2.8 },
    water_pct: { min: 41, max: 49 },
    require_impedance_match: false,
  },
};

function makeCtx(users: UserConfig[]): AppContext {
  const config: AppConfig = {
    version: 1,
    scale: { weight_unit: 'kg', height_unit: 'cm', display_unit: 'weight_unit' },
    unknown_user: 'nearest',
    out_of_range: 'warn',
    update_check: false,
    users: users.map((u) => ({ ...u })),
  };
  return {
    config,
    scaleMac: undefined,
    weightUnit: 'kg',
    dryRun: false,
    mqttProxy: undefined,
    configSource: 'env',
    configPath: undefined,
    bleHandler: 'auto',
    bleAdapter: undefined,
    adapterPrivacy: false,
    esphomeProxy: undefined,
    haBluetooth: undefined,
    signal: new AbortController().signal,
    exporterCache: new Map(),
    lastExportedWeights: new Map(),
    lastExportedAt: new Map(),
    replayAnchorsPath: undefined,
    embeddedBroker: null,
    display: undefined,
    retryFailedExports: false,
    exportQueuePath: undefined,
    abortApp: vi.fn(),
    setConfig: vi.fn(),
  } as AppContext;
}

function makeExporter(): Exporter {
  return {
    name: 'mock',
    supportsBackdate: true,
    export: vi.fn(async () => ({ success: true as const })),
  };
}

describe('multi-marker matching in processReading', () => {
  const adapter = new BodyPod2Adapter();

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(dispatchExports).mockResolvedValue({
      success: true,
      attempts: [],
      details: [],
    });
  });

  it('routes an overlapping-weight live reading to User B via impedance + per-candidate BIA markers', async () => {
    const ctx = makeCtx([{ ...userA }, { ...userB }]);
    const reading: ScaleReading<BodyPod2RawData> = {
      weight: 76.0,
      impedance: 616,
      scaleComposition: {
        impLow: [340, 340, 26, 250, 250],
        complete: true,
      },
    };
    const raw: RawReading = { reading, adapter };

    const ok = await processReading(ctx, raw, {
      getExportersForUser: () => [makeExporter()],
    });

    expect(ok).toBe(true);
    expect(dispatchExports).toHaveBeenCalledTimes(1);
    const [, payload, exportCtx] = vi.mocked(dispatchExports).mock.calls[0];
    // User A had exact last_known_weight=76.0, yet markers chose User B
    expect(exportCtx?.userSlug).toBe('user-b');
    expect(payload.bodyFatPercent).toBe(39.3);
    expect(payload.muscleMass).toBe(43);
  });

  it('does not evaluate composition markers from Deurenberg BMI fallback on weight-only readings', async () => {
    // Only composition markers configured (no impedance_ohm, require_impedance_match: false)
    const compOnlyA: UserConfig = {
      ...userA,
      last_known_weight: 80.0,
      markers: {
        body_fat_pct: { min: 14, max: 22 },
        require_impedance_match: false,
      },
    };
    const compOnlyB: UserConfig = {
      ...userB,
      last_known_weight: 76.0,
      markers: {
        body_fat_pct: { min: 34, max: 43 },
        require_impedance_match: false,
      },
    };

    const ctx = makeCtx([compOnlyA, compOnlyB]);
    const reading: ScaleReading<BodyPod2RawData> = {
      weight: 76.0,
      impedance: 0,
      scaleComposition: { complete: true },
    };

    await processReading(
      ctx,
      { reading, adapter },
      {
        getExportersForUser: () => [makeExporter()],
      },
    );

    expect(dispatchExports).toHaveBeenCalledTimes(1);
    const [, , exportCtx] = vi.mocked(dispatchExports).mock.calls[0];
    // Falls back to last_known_weight (User B = 76.0) rather than Deurenberg matching User A
    expect(exportCtx?.userSlug).toBe('user-b');
  });

  it('rejects weight-only readings when require_impedance_match is true (multi-user)', async () => {
    const strictA: UserConfig = {
      ...userA,
      markers: { ...userA.markers!, require_impedance_match: true },
    };
    const strictB: UserConfig = {
      ...userB,
      markers: { ...userB.markers!, require_impedance_match: true },
    };

    const ctx = makeCtx([strictA, strictB]);
    const reading: ScaleReading<BodyPod2RawData> = {
      weight: 76.0,
      impedance: 0,
      scaleComposition: { complete: true },
    };

    await processReading(
      ctx,
      { reading, adapter },
      {
        getExportersForUser: () => [makeExporter()],
      },
    );

    expect(dispatchExports).not.toHaveBeenCalled();
  });

  it('rejects weight-only readings when require_impedance_match is true (single-user)', async () => {
    const strictSingle: UserConfig = {
      ...userA,
      markers: { ...userA.markers!, require_impedance_match: true },
    };

    const ctx = makeCtx([strictSingle]);
    const reading: ScaleReading<BodyPod2RawData> = {
      weight: 76.0,
      impedance: 0,
      scaleComposition: { complete: true },
    };

    await processReading(
      ctx,
      { reading, adapter },
      {
        singleUserExporters: [makeExporter()],
      },
    );

    expect(dispatchExports).not.toHaveBeenCalled();
  });

  it('attributes stored historical readings using markers even without last_known_weight', async () => {
    const storedA: UserConfig = { ...userA, last_known_weight: null };
    const storedB: UserConfig = { ...userB, last_known_weight: null };
    const ctx = makeCtx([storedA, storedB]);

    const historical: ScaleReading<BodyPod2RawData> = {
      weight: 76.0,
      impedance: 616,
      timestamp: new Date('2026-10-01T08:00:00Z'),
      fromMemory: true,
      scaleComposition: {
        impLow: [340, 340, 26, 250, 250],
        complete: true,
      },
    };

    await processReading(
      ctx,
      { reading: historical, adapter },
      {
        getExportersForUser: () => [makeExporter()],
      },
    );

    expect(dispatchExports).toHaveBeenCalledTimes(1);
    const [, , exportCtx] = vi.mocked(dispatchExports).mock.calls[0];
    expect(exportCtx?.userSlug).toBe('user-b');
    expect(exportCtx?.historical).toBe(true);
  });

  it('publishes to unmatched_mqtt_topic when multi-user reading matches no user and stops without exporting', async () => {
    const ctx = makeCtx([
      { ...userA, markers: { ...userA.markers!, require_impedance_match: true } },
      { ...userB, markers: { ...userB.markers!, require_impedance_match: true } },
    ]);
    ctx.config.unknown_user = 'log';
    ctx.config.unmatched_mqtt_topic = 'scale/unmatched';

    const publishRaw = vi.fn(async () => ({ success: true as const }));
    const mqttExporter = {
      name: 'mqtt',
      export: vi.fn(async () => ({ success: true as const })),
      publishRaw,
    };

    const reading: ScaleReading<BodyPod2RawData> = {
      weight: 95.0,
      impedance: 0,
      scaleComposition: { complete: true },
    };

    await processReading(
      ctx,
      { reading, adapter },
      {
        getExportersForUser: () => [mqttExporter],
      },
    );

    expect(dispatchExports).not.toHaveBeenCalled();
    expect(publishRaw).toHaveBeenCalledTimes(1);
    expect(publishRaw).toHaveBeenCalledWith(
      'scale/unmatched',
      expect.objectContaining({
        weight: 95.0,
        impedance: 0,
        scale: 'Body Pod 2',
        reason: 'no_matching_user',
      }),
    );
  });

  it('does not publish to unmatched_mqtt_topic in dryRun mode', async () => {
    const ctx = makeCtx([{ ...userA }, { ...userB }]);
    ctx.dryRun = true;
    ctx.config.unknown_user = 'log';
    ctx.config.unmatched_mqtt_topic = 'scale/unmatched';

    const publishRaw = vi.fn(async () => ({ success: true as const }));
    const mqttExporter = {
      name: 'mqtt',
      export: vi.fn(async () => ({ success: true as const })),
      publishRaw,
    };

    await processReading(
      ctx,
      { reading: { weight: 120.0, impedance: 500 }, adapter },
      {
        getExportersForUser: () => [mqttExporter],
      },
    );

    expect(publishRaw).not.toHaveBeenCalled();
  });

  it('validates unmatched_mqtt_topic in schema and unknown-key check', () => {
    const raw = {
      version: 1,
      unmatched_mqtt_topic: 'scale/unmatched',
      users: [
        {
          name: 'Example',
          slug: 'example',
          height: 175,
          birth_date: '1990-01-01',
          gender: 'male',
          is_athlete: false,
          weight_range: { min: 70, max: 85 },
          markers: { impedance_ohm: { min: 450, max: 550 } },
        },
      ],
    };
    expect(collectUnknownKeys(raw)).toEqual([]);
    expect(AppConfigSchema.safeParse(raw).success).toBe(true);
    expect(AppConfigSchema.safeParse({ ...raw, unmatched_mqtt_topic: 'scale/#' }).success).toBe(
      false,
    );
  });
});
