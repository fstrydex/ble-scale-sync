import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from 'yaml';
import { genericUpdate, lf } from './helpers/release-please-generic.js';

/**
 * Guard for the add-on local fork build configuration.
 *
 * The Supervisor passes `--build-arg BUILD_FROM=ghcr.io/home-assistant/base:latest`
 * when no legacy build.yaml is used, which overrides `FROM ${BUILD_FROM}` if declared.
 * ble-scale-sync-addon/Dockerfile therefore removes `ARG BUILD_FROM` and uses literal
 * `FROM node:22-bookworm-slim` directly on all Debian Bookworm Node stages, and
 * deprecated build.yaml / build.json files are absent.
 */
const BUILD_YAML_PATH = 'ble-scale-sync-addon/build.yaml';
const BUILD_JSON_PATH = 'ble-scale-sync-addon/build.json';
const CONFIG_PATH = 'ble-scale-sync-addon/config.yaml';
const DOCKERFILE_PATH = 'ble-scale-sync-addon/Dockerfile';

const config = lf(readFileSync(resolve(CONFIG_PATH), 'utf8'));
const addonDockerfile = lf(readFileSync(resolve(DOCKERFILE_PATH), 'utf8'));
const rootDockerfile = lf(readFileSync(resolve('Dockerfile'), 'utf8'));
const rpConfig = JSON.parse(readFileSync(resolve('.release-please-config.json'), 'utf8')) as {
  packages: Record<string, { 'extra-files'?: Array<string | { type?: string; path: string }> }>;
};

const reportedVersion = (yamlText: string): unknown =>
  (parse(yamlText) as { version?: unknown }).version;

describe('add-on fork build configuration', () => {
  it('removes deprecated build.yaml and build.json so Supervisor uses literal Dockerfile FROM lines', () => {
    expect(existsSync(resolve(BUILD_YAML_PATH)), `${BUILD_YAML_PATH} should be removed`).toBe(
      false,
    );
    expect(existsSync(resolve(BUILD_JSON_PATH)), `${BUILD_JSON_PATH} should be removed`).toBe(
      false,
    );
  });

  it('hardcodes literal FROM node:*-bookworm-slim on all non-Python stages without ARG BUILD_FROM', () => {
    const match = /FROM\s+(node:\d+-bookworm-slim)(?:@sha256:[0-9a-f]{64})?/.exec(rootDockerfile);
    expect(match, 'node:*-bookworm-slim not found in root Dockerfile').not.toBeNull();
    const expectedBase = match![1];

    expect(addonDockerfile).not.toMatch(/ARG\s+BUILD_FROM/);
    expect(addonDockerfile).not.toContain('${BUILD_FROM}');
    expect(addonDockerfile).not.toContain('kristianp26');

    const fromLines = addonDockerfile.split('\n').filter((line) => /^FROM\s+/.test(line));
    expect(fromLines).toEqual([
      `FROM ${expectedBase} AS fork-build`,
      expect.stringMatching(/^FROM python:3\.12-slim-bookworm/),
      `FROM ${expectedBase} AS native`,
      `FROM ${expectedBase}`,
    ]);
  });

  it('compiles the fork source aligned with config.yaml version', () => {
    const version = reportedVersion(config);
    expect(typeof version, `no version in ${CONFIG_PATH}`).toBe('string');
    expect(addonDockerfile).toContain('https://github.com/fstrydex/ble-scale-sync.git');
    expect(addonDockerfile).toContain(`ARG BUILD_VERSION=${version}`);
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
