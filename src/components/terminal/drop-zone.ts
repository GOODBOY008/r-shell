import type { SplitDirection } from '../../lib/terminal-group-types';

export type DropZone = SplitDirection | 'center';

const EDGE_THRESHOLD = 0.25;

export function getZoneFromPosition(
  clientX: number,
  clientY: number,
  rect: DOMRect,
): DropZone {
  const relX = (clientX - rect.left) / rect.width;
  const relY = (clientY - rect.top) / rect.height;

  if (relY < EDGE_THRESHOLD) return 'up';
  if (relY > 1 - EDGE_THRESHOLD) return 'down';
  if (relX < EDGE_THRESHOLD) return 'left';
  if (relX > 1 - EDGE_THRESHOLD) return 'right';
  return 'center';
}
