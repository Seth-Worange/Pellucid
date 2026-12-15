import { memo, useEffect } from 'react';
import { LiquidGlassController } from './liquid-glass-engine.ts';

/** Attach the shared glass renderer to floating desktop surfaces. */
export const LiquidGlassFilters = memo(function LiquidGlassFilters({ prefix = 'lg-dyn' }: { prefix?: string }) {
  useEffect(() => {
    const controller = new LiquidGlassController(document, prefix, true);
    return () => controller.dispose();
  }, [prefix]);

  return null;
});
