import { createLucideIcon } from 'lucide-react';

// Keep the 24-unit grid and round joins of the surrounding controls. At
// 14–17 px, leave space around the secondary shape instead of crossing lines.
export const CollectionResearchIcon = createLucideIcon('CollectionResearch', [
  ['path', { d: 'M8.5 18H5a3 3 0 0 1-3-3V6a2 2 0 0 1 2-2h4.4a2 2 0 0 1 1.5.7L12 7h6.5A2.5 2.5 0 0 1 21 9.5', key: 'folder' }],
  ['circle', { cx: '15.5', cy: '15', r: '4.5', fill: 'currentColor', fillOpacity: '.09', key: 'lens' }],
  ['path', { d: 'm19 18.5 3 3', key: 'handle' }],
]);

export const GenerateImageIcon = createLucideIcon('GenerateImage', [
  ['path', { d: 'M11 4H6a3 3 0 0 0-3 3v10a3 3 0 0 0 3 3h12a3 3 0 0 0 3-3v-5M3.5 16l4-4a2 2 0 0 1 3 0l7.5 8', key: 'image' }],
  ['path', { d: 'M18 0c.9 4.2 1.6 4.9 5.7 6-4.1 1.1-4.8 1.8-5.7 6-.9-4.2-1.6-4.9-5.7-6C16.4 4.9 17.1 4.2 18 0Z', fill: 'currentColor', stroke: 'none', key: 'spark' }],
]);

export const ReasoningIcon = createLucideIcon('Reasoning', [
  ['path', { d: 'M12 5.5a3.5 3.5 0 0 0-7 0v1a5 5 0 0 0 0 9.2v2a3.5 3.5 0 0 0 7 0V5.5a3.5 3.5 0 0 1 7 0v1a5 5 0 0 1 0 9.2v2a3.5 3.5 0 0 1-7 0', key: 'brain' }],
  ['path', { d: 'M5 6.5a4 4 0 0 1 3 2.7m11 6.5a4 4 0 0 1-3-2.7', key: 'folds' }],
]);
