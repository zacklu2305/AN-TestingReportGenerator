import type { BlockMeta } from '../types';

export const MAX_SAMPLES = 6;
export const MAX_SAMPLE_NAME_LENGTH = 40;
export const MAX_SAVED_RESULTS_CHARS = 45000;

export const SHARED_SEPARATE_MODE_V1 = true;
export const ADH_PER_SAMPLE = true;

export const PER_SAMPLE_FIELD_KEYS = new Set<string>([
  'GLOSS_RESULT',
  'DFT_RESULT',
  'ADH_CROSS_RESULT',
  'ADH_XCUT_RESULT',
  'UVA_RATING',
  'UVB_RATING',
  'HEAT_RATING',
  ...(ADH_PER_SAMPLE ? ['CYCLE_ADH_RESULT', 'WATER_ADH_RESULT'] : []),
  ...(SHARED_SEPARATE_MODE_V1 ? ['CYCLE_RESULT', 'WATER_RESULT'] : []),
]);

export const PER_SAMPLE_TABLE_KEYS = new Set<string>([
  'YEL_UVA_XR',
  'YEL_UVB_XR',
  'HEAT_XR',
  'QUV100',
]);

export const SAMPLE_PRESETS: { label: string; names: string[] }[] = [
  { label: 'Veneer + Solid', names: ['Veneer', 'Solid'] },
  { label: 'Option 1 + Option 2', names: ['Option 1', 'Option 2'] },
  { label: 'Flat + Non-flat', names: ['Flat', 'Non-flat'] },
  {
    label: 'Flat/Non-flat x Option 1/2',
    names: [
      'Non-Flat_Option 1',
      'Non-Flat_Option 2',
      'Flat_Option 1',
      'Flat_Option 2',
    ],
  },
];

export function isPerSampleField(fieldKey: string): boolean {
  return PER_SAMPLE_FIELD_KEYS.has(fieldKey);
}

export function isPerSampleTable(blockKey: string): boolean {
  return PER_SAMPLE_TABLE_KEYS.has(blockKey);
}

export function blockHasPerSampleContent(
  blockKey: string,
  block: BlockMeta
): boolean {
  if (PER_SAMPLE_TABLE_KEYS.has(blockKey)) return true;
  if (
    Array.isArray(block.fields) &&
    block.fields.some(([k]) => PER_SAMPLE_FIELD_KEYS.has(k))
  ) {
    return true;
  }
  if (block.slot && block.slot !== 'SYSTEM') return true;
  return false;
}

export function getSampleSlotName(
  baseSlot: string,
  sampleIndex: number,
  samplesActive: boolean
): string {
  if (!baseSlot || baseSlot === 'SYSTEM' || !samplesActive || sampleIndex <= 0) {
    return baseSlot;
  }
  return `${baseSlot}#${sampleIndex + 1}`;
}

export function parsePhotoSlotSampleNumber(slot: string): number {
  if (!slot || slot === 'SYSTEM') return 1;
  const match = /#(\d+)$/.exec(slot);
  if (!match) return 1;
  const n = Number(match[1]);
  return Number.isFinite(n) && n >= 1 ? n : 1;
}

export function isDuplicateSampleName(
  samples: string[],
  candidate: string,
  ignoreIndex = -1
): boolean {
  const lower = candidate.trim().toLowerCase();
  if (!lower) return false;
  return samples.some(
    (name, idx) => idx !== ignoreIndex && name.trim().toLowerCase() === lower
  );
}
