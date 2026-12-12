import { memo, useEffect } from 'react';
import { LiquidGlassController } from './liquid-glass-engine.ts';

/**
 * Activates the 1:1 Snell's Law Apple Liquid Glass optical refraction engine
 * across all floating glass surfaces in the document (modals, selection
 * toolbars, popovers, dropdown menus, review bars, tooltips, and previews).
 */
export const LiquidGlassFilters = memo(function LiquidGlassFilters({ prefix = 'lg-dyn' }: { prefix?: string }) {
  useEffect(() => {
    const controller = new LiquidGlassController(document, prefix, true);
    return () => controller.dispose();
  }, [prefix]);

  return null;
});
