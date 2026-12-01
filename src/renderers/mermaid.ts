import type { ContextSlice } from '../core/graph.js';
import type { Snapshot } from '../schema/snapshot.js';

export type MermaidGroupBy = 'layer' | 'domain';

export type MermaidDirection = 'LR' | 'TD';

export interface MermaidRenderOptions {
  groupBy?: MermaidGroupBy;
  direction?: MermaidDirection;
  maxNodes?: number;
  maxEdges?: number;
  maxDepth?: number;
  includeInfra?: boolean;
}

export interface MermaidRenderResult {
  diagram: string;
  renderedNodes: number;
  renderedEdges: number;
  foldedNodes: number;
  suppressedUtilities: string[];
}

/** Renders a full-repo architecture diagram with anti-clutter folding and safe node IDs. */
export function renderMermaid(
  _snapshot: Snapshot,
  _options?: MermaidRenderOptions,
): MermaidRenderResult {
  throw new Error('Not implemented: renderMermaid');
}

/** Renders a compact neighborhood Mermaid diagram for a `syne context` slice. */
export function renderContextMermaid(
  _slice: ContextSlice,
  _options?: Pick<MermaidRenderOptions, 'direction' | 'includeInfra'>,
): string {
  throw new Error('Not implemented: renderContextMermaid');
}
