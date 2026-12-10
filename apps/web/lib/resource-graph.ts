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
