import { describe, expect, it } from 'vitest';
import { planFullExport } from '../src/lib/imageExport.ts';

describe('[전체 사용] whole-photo export plan', () => {
  it('keeps the whole rotated photo (12MP preview 1800×1350 → 90° → 1200×1600), regardless of the screen layout', () => {
    expect(planFullExport(1800, 1350, 90, 1600)).toMatchObject({ rotate: 90, outWidth: 1200, outHeight: 1600 });
    expect(planFullExport(1800, 1350, 0, 1600)).toMatchObject({ rotate: 0, outWidth: 1600, outHeight: 1200 });
    expect(planFullExport(1800, 1350, 180, 1600)).toMatchObject({ rotate: 180, outWidth: 1600, outHeight: 1200 });
  });

  it('normalizes accumulated and negative rotations and never upscales small photos', () => {
    expect(planFullExport(800, 600, 450, 1600)).toMatchObject({ rotate: 90, outWidth: 600, outHeight: 800, drawWidth: 800, drawHeight: 600 });
    expect(planFullExport(800, 600, -90, 1600).rotate).toBe(270);
    expect(planFullExport(800, 600, 360, 1600)).toMatchObject({ rotate: 0, outWidth: 800, outHeight: 600 });
  });
});
