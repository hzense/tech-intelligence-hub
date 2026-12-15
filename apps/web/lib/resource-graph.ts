import type { ResourceMedia } from './resource-presentation.ts';

export interface ResourceGraphResource {
  id: string;
  name: string;
  type: 'company' | 'institution' | 'person';
  href: string;
  introduction: string;
  media?: ResourceMedia;
  signalCount: number;
  recentCount: number;
}

export interface ResourceGraphDomain {
  id: string;
  name: string;
  signalCount: number;
}

export interface ResourceGraphSignal {
  id: string;
  date: string;
  title?: string;
  resourceIds: string[];
  domainIds: string[];
}

export interface ResourceGraph {
  resources: ResourceGraphResource[];
  domains: ResourceGraphDomain[];
  signals: ResourceGraphSignal[];
  relations: { id: string; source: string; target: string; label: string }[];
}

/** Preserve the public graph's event order and skip signals the tour cannot locate. */
export function latestResourceSignals(graph: ResourceGraph, limit = 10): ResourceGraphSignal[] {
  if (!Number.isSafeInteger(limit) || limit < 1) return [];
  const resources = new Set(graph.resources.map(({ id }) => id));
  const latest = new Map<string, ResourceGraphSignal>();
  for (const signal of graph.signals) {
    if (!signal.title?.trim() || latest.has(signal.id)) continue;
    if (!signal.resourceIds.some((id) => resources.has(id))) continue;
    latest.set(signal.id, signal);
    if (latest.size === limit) break;
  }
  return [...latest.values()];
}
