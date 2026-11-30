import type { UnifiedSignal } from './unified-signal-core';
import type { SeedSignal, SeedSource } from '@hzense/content';
import { SIGNAL_EVENT_TYPE_LABELS, isSignalEventType } from '@hzense/ingestion/signal-types';

export const signalTypeLabels = SIGNAL_EVENT_TYPE_LABELS;

const publicationBasisLabels = {
  automatic_checks: '自动检查发布',
  manual_confirmation: '管理员确认发布',
  source_evidence: '依据来源证据发布',
  legacy_seed: '历史收录',
} satisfies Record<UnifiedSignal['publication']['basis'], string>;

export function formatPublicationBasis(basis: string): string {
  return Object.hasOwn(publicationBasisLabels, basis)
    ? publicationBasisLabels[basis as keyof typeof publicationBasisLabels]
    : '发布依据未记录';
}

const sourceTypeLabels = {
  website: '网站',
  rss: 'RSS',
  paper: '论文',
  company_blog: '公司公告',
  research_lab: '研究机构',
  news_media: '新闻媒体',
  newsletter: '行业通讯',
  github: 'GitHub',
  social: '社交媒体',
  regulator: '监管机构',
  patent_database: '专利数据库',
} satisfies Record<SeedSource['type'], string>;

export function formatSignalType(value: SeedSignal['type'] | 'editorial'): string {
  return value === 'editorial'
    ? '未分类'
    : isSignalEventType(value)
      ? signalTypeLabels[value]
      : '待重新分类';
}

export function formatSourceType(value: SeedSource['type']): string {
  return sourceTypeLabels[value];
}

export function formatPercentage(value: number): string {
  return `${Math.round(value * 100)}%`;
}
