import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  SNAPSHOT_SIZE_BUDGET_BYTES,
  compareAscii,
  normalizePosixPath,
  type ArchitectureLayer,
} from '../schema/snapshot.js';
import { readTextFileSafe } from '../scanners/files.js';
import { parseJsonc } from '../scanners/tsconfig.js';

export const ConfigSeveritySchema = z.enum(['error', 'warn']);

export const ConfigRuleIdSchema = z.enum([
  'no-circular-deps',
  'no-god-modules',
  'layer-boundaries',
  'max-fan-out',
  'no-orphan-modules',
  'snapshot-size-budget',
  'forbidden-imports',
]);

export const ForbiddenImportRuleSchema = z.object({
  from: z.string().min(1),
  to: z.string().min(1),
  severity: ConfigSeveritySchema.optional(),
  message: z.string().min(1).optional(),
});

export const SyneThresholdsSchema = z.object({
  maxFanIn: z.number().int().min(0).optional(),
  maxOut: z.number().int().min(0).optional(),
  maxFanOut: z.number().int().min(0).optional(),
  snapshotBudgetKb: z.number().positive().optional(),
});

export const SyneConfigRulesSchema = z.object({
  forbiddenImports: z.array(ForbiddenImportRuleSchema).optional(),
  allowOrphans: z.array(z.string().min(1)).optional(),
  severities: z
    .object({
      'no-circular-deps': ConfigSeveritySchema,
      'no-god-modules': ConfigSeveritySchema,
      'layer-boundaries': ConfigSeveritySchema,
      'max-fan-out': ConfigSeveritySchema,
      'no-orphan-modules': ConfigSeveritySchema,
      'snapshot-size-budget': ConfigSeveritySchema,
      'forbidden-imports': ConfigSeveritySchema,
    })
    .partial()
    .optional(),
});

export const SyneConfigSchema = z.object({
  ignore: z.array(z.string().min(1)).optional(),
  maxDepth: z.number().int().min(1).max(8).optional(),
  thresholds: SyneThresholdsSchema.optional(),
  layers: z.record(z.string(), z.array(z.string().min(1))).optional(),
  rules: SyneConfigRulesSchema.optional(),
});

export type ConfigSeverity = z.infer<typeof ConfigSeveritySchema>;
export type ConfigRuleId = z.infer<typeof ConfigRuleIdSchema>;
export type ForbiddenImportRule = z.infer<typeof ForbiddenImportRuleSchema>;
export type SyneThresholds = z.infer<typeof SyneThresholdsSchema>;
export type SyneConfig = z.infer<typeof SyneConfigSchema>;

export interface LoadedSyneConfig {
  path: string;
  config: SyneConfig;
}

export interface ConvertedRulesConfig {
  maxFanIn?: number;
  maxFanOut?: number;
  maxSnapshotBytes?: number;
  allowOrphans?: string[];
  layerBoundaries?: Array<{ from: ArchitectureLayer; disallow: ArchitectureLayer[] }>;
  severities?: Partial<Record<ConfigRuleId, ConfigSeverity>>;
  layers?: Record<string, string[]>;
  forbiddenImports?: ForbiddenImportRule[];
}

export interface EffectiveConfigResult {
  syneConfig?: SyneConfig;
  rulesConfig?: ConvertedRulesConfig;
}

function escapeRegexLiteral(ch: string): string {
  return /[.+^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

function compileLayerGlobRegex(pattern: string): RegExp {
  let regex = '^';
  let i = 0;

  while (i < pattern.length) {
    const ch = pattern[i] ?? '';
    const next = pattern[i + 1] ?? '';

    if (ch === '*' && next === '*') {
      const prev = i > 0 ? pattern[i - 1] : '';
      const after = pattern[i + 2] ?? '';
      if ((i === 0 || prev === '/') && after === '/') {
        regex += '(?:.*/)?';
        i += 3;
        continue;
      }
      if (prev === '/' && i + 2 === pattern.length) {
        regex = regex.slice(0, -1) + '(?:/.*)?';
        i += 2;
        continue;
      }
      regex += '.*';
      i += 2;
      continue;
    }

    if (ch === '*') {
      regex += '[^/]*';
      i++;
      continue;
    }

    if (ch === '?') {
      regex += '[^/]';
      i++;
      continue;
    }

    regex += escapeRegexLiteral(ch);
    i++;
  }

  regex += '$';
  return new RegExp(regex);
}

/** Matches a normalized POSIX module/file path against a layer prefix or glob pattern. */
export function matchesLayerPattern(targetPath: string, pattern: string): boolean {
  const normTarget = normalizePosixPath(targetPath);
  const normPattern = normalizePosixPath(pattern.trim());
  if (!normPattern) return false;
  if (normPattern === '**') return true;

  const hasWildcard = /[*?]/.test(normPattern);
  if (!hasWildcard) {
    if (normPattern === '.') return normTarget === '.';
    return normTarget === normPattern || normTarget.startsWith(`${normPattern}/`);
  }

  if (normPattern.endsWith('/**')) {
    const prefix = normPattern.slice(0, -3);
    if (!/[*?]/.test(prefix)) {
      if (!prefix || prefix === '.') return true;
      return normTarget === prefix || normTarget.startsWith(`${prefix}/`);
    }
  }

  return compileLayerGlobRegex(normPattern).test(normTarget);
}

/** Validates an unknown payload against SyneConfigSchema. */
export function parseSyneConfig(raw: unknown): SyneConfig {
  return SyneConfigSchema.parse(raw);
}

/** Converts a validated SyneConfig object into RulesConfig fields for evaluateRules. */
export function syneConfigToRulesConfig(config: SyneConfig): ConvertedRulesConfig {
  const maxFanOut = config.thresholds?.maxOut ?? config.thresholds?.maxFanOut;
  const maxSnapshotBytes =
    config.thresholds?.snapshotBudgetKb !== undefined
      ? Math.round(config.thresholds.snapshotBudgetKb * 1024)
      : undefined;

  const allowOrphans = config.rules?.allowOrphans
    ? [...new Set(config.rules.allowOrphans.map(normalizePosixPath))].sort(compareAscii)
    : undefined;

  let layers: Record<string, string[]> | undefined;
  if (config.layers) {
    layers = {};
    for (const key of Object.keys(config.layers).sort(compareAscii)) {
      const patterns = config.layers[key];
      if (patterns) {
        layers[key] = patterns.map((p) => normalizePosixPath(p.trim()));
      }
    }
  }

  return {
    ...(config.thresholds?.maxFanIn !== undefined ? { maxFanIn: config.thresholds.maxFanIn } : {}),
    ...(maxFanOut !== undefined ? { maxFanOut } : {}),
    ...(maxSnapshotBytes !== undefined ? { maxSnapshotBytes } : {}),
    ...(allowOrphans !== undefined ? { allowOrphans } : {}),
    ...(config.rules?.severities !== undefined ? { severities: config.rules.severities } : {}),
    ...(layers !== undefined ? { layers } : {}),
    ...(config.rules?.forbiddenImports !== undefined
      ? { forbiddenImports: config.rules.forbiddenImports }
      : {}),
  };
}

/** Returns the effective snapshot size budget in bytes for a loaded config. */
export function getSnapshotBudgetBytes(config?: SyneConfig | null): number {
  if (config?.thresholds?.snapshotBudgetKb !== undefined) {
    return Math.round(config.thresholds.snapshotBudgetKb * 1024);
  }
  return SNAPSHOT_SIZE_BUDGET_BYTES;
}

/** Loads and validates syne.config.json (or an explicit path), returning null when absent. */
export async function loadSyneConfig(
  rootDir: string,
  explicitPath?: string,
): Promise<LoadedSyneConfig | null> {
  const resolvedRoot = path.resolve(rootDir);
  let raw: string | null = null;
  let configLabel = 'syne.config.json';

  if (explicitPath) {
    const absTarget = path.isAbsolute(explicitPath)
      ? explicitPath
      : path.resolve(resolvedRoot, explicitPath);
    configLabel = normalizePosixPath(path.relative(resolvedRoot, absTarget) || absTarget);
    try {
      raw = await readFile(absTarget, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return null;
      }
      throw err;
    }
  } else {
    raw = await readTextFileSafe(resolvedRoot, 'syne.config.json');
  }

  if (raw === null) return null;

  let parsedJson: unknown;
  try {
    parsedJson = parseJsonc(raw);
  } catch (err) {
    throw new Error(`Invalid syne config (${configLabel}): ${(err as Error).message}`);
  }

  try {
    const config = parseSyneConfig(parsedJson);
    return { path: configLabel, config };
  } catch (err) {
    throw new Error(`Invalid syne config (${configLabel}): ${(err as Error).message}`);
  }
}

async function loadLegacyRulesFile(configPath: string): Promise<ConvertedRulesConfig | undefined> {
  try {
    const raw = await readFile(configPath, 'utf8');
    return JSON.parse(raw) as ConvertedRulesConfig;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return undefined;
    }
    throw err;
  }
}

/** Loads syne.config.json (and legacy .syne/rules.json fallback) for CLI and MCP commands. */
export async function loadEffectiveConfig(
  rootDir: string,
  explicitConfigOpt?: string,
): Promise<EffectiveConfigResult> {
  const resolvedRoot = path.resolve(rootDir);

  if (explicitConfigOpt) {
    const configPath = path.isAbsolute(explicitConfigOpt)
      ? explicitConfigOpt
      : path.resolve(resolvedRoot, explicitConfigOpt);

    let raw: string;
    try {
      raw = await readFile(configPath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        throw new Error(`Config file not found: ${configPath}`);
      }
      throw err;
    }

    const parsed = parseJsonc<Record<string, unknown>>(raw);
    const isLegacyRulesShape =
      parsed !== null &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      ('maxFanIn' in parsed ||
        'maxFanOut' in parsed ||
        'maxSnapshotBytes' in parsed ||
        'layerBoundaries' in parsed ||
        'allowOrphans' in parsed);

    if (isLegacyRulesShape) {
      return { rulesConfig: parsed as ConvertedRulesConfig };
    }

    const syneConfig = parseSyneConfig(parsed);
    return { syneConfig, rulesConfig: syneConfigToRulesConfig(syneConfig) };
  }

  const [loadedSyne, legacyRules] = await Promise.all([
    loadSyneConfig(resolvedRoot),
    loadLegacyRulesFile(path.resolve(resolvedRoot, '.syne/rules.json')),
  ]);
  const syneRules = loadedSyne ? syneConfigToRulesConfig(loadedSyne.config) : undefined;
  const mergedRules =
    legacyRules || syneRules ? { ...legacyRules, ...syneRules } : undefined;
  return {
    syneConfig: loadedSyne?.config,
    rulesConfig: mergedRules,
  };
}
