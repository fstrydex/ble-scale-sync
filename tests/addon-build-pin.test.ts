import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from 'yaml';
import { genericUpdate, lf } from './helpers/release-please-generic.js';

/**
 * Guard for the add-on local fork build configuration.
 *
 * The Supervisor builds the add-on locally FROM the tag-only Debian Bookworm
 * Node 22 base images in build.yaml and compiles this fork's source in
 * ble-scale-sync-addon/Dockerfile, ensuring no upstream prebuilt kristianp26,
 * floating :latest, or Supervisor-rejected @sha256: digest fallback occurs.
 */
const BUILD_PATH = 'ble-scale-sync-addon/build.yaml';
const CONFIG_PATH = 'ble-scale-sync-addon/config.yaml';
const DOCKERFILE_PATH = 'ble-scale-sync-addon/Dockerfile';
const ARCHES = ['amd64', 'aarch64', 'armv7'];

const build = lf(readFileSync(resolve(BUILD_PATH), 'utf8'));
const config = lf(readFileSync(resolve(CONFIG_PATH), 'utf8'));
const addonDockerfile = lf(readFileSync(resolve(DOCKERFILE_PATH), 'utf8'));
const rootDockerfile = lf(readFileSync(resolve('Dockerfile'), 'utf8'));
const rpConfig = JSON.parse(readFileSync(resolve('.release-please-config.json'), 'utf8')) as {
  packages: Record<string, { 'extra-files'?: Array<string | { type?: string; path: string }> }>;
};

const reportedVersion = (yamlText: string): unknown =>
  (parse(yamlText) as { version?: unknown }).version;

const buildFrom = (yamlText: string): Record<string, unknown> =>
  (parse(yamlText) as { build_from: Record<string, unknown> }).build_from;

describe('add-on fork build configuration', () => {
  it('maps every architecture in build.yaml to the root Dockerfile Bookworm Node tag without @sha256, kristianp26, or :latest', () => {
    const match = /FROM\s+(node:\d+-bookworm-slim)(?:@sha256:[0-9a-f]{64})?/.exec(rootDockerfile);
    expect(match, 'node:*-bookworm-slim not found in root Dockerfile').not.toBeNull();
    const expectedBase = match![1];

    const from = buildFrom(build);
    expect(Object.keys(from).sort()).toEqual([...ARCHES].sort());
    for (const arch of ARCHES) {
      const value = String(from[arch]);
      expect(value, `${BUILD_PATH} build_from.${arch}`).toBe(expectedBase);
      expect(value).not.toContain('@sha256:');
      expect(value).not.toContain('kristianp26');
      expect(value).not.toContain(':latest');
    }
  });

  it('defaults ARG BUILD_FROM and compiles the fork source aligned with config.yaml version', () => {
    const version = reportedVersion(config);
    expect(typeof version, `no version in ${CONFIG_PATH}`).toBe('string');
    expect(addonDockerfile).toContain('ARG BUILD_FROM=node:22-bookworm-slim');
    expect(addonDockerfile).toContain('https://github.com/fstrydex/ble-scale-sync.git');
    expect(addonDockerfile).toContain(`ARG BUILD_VERSION=${version}`);
    expect(addonDockerfile).not.toContain('kristianp26');
  });

  it('lets release-please rewrite config.yaml in the root package', () => {
    const extra = rpConfig.packages['.']?.['extra-files'] ?? [];
    const generic = (path: string): boolean =>
      extra.some((f) => typeof f === 'object' && f.type === 'generic' && f.path === path);
    expect(generic(CONFIG_PATH), `${CONFIG_PATH} missing from extra-files`).toBe(true);
    const next = '98.76.54';
    expect(reportedVersion(genericUpdate(config, next))).toBe(next);
  });
});
