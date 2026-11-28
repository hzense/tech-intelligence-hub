'use client';

import { useMemo, useState } from 'react';
import { formatSourceType } from '../lib/signal-presentation';
import type { SourceDirectory, SourceDirectoryRow } from '../lib/source-directory';
import {
  filterSourceDirectoryRows,
  selectSourceDirectoryScope,
  type SourceDirectoryScope,
} from '../lib/source-directory-view';
import { filterAndSortTasks, type TaskSortDirection } from '../lib/task-list';
import { AdminSourceSiteRow } from './admin-source-site-row';
import { TaskSortHeader } from './admin-task-list';
import tables from './admin-task-table.module.css';
import styles from './admin-source-directory.module.css';

const scopes = [
  { key: 'cited', label: '已引用' },
  { key: 'uncited', label: '已登记未引用' },
  { key: 'all', label: '全部站点' },
] as const;
const sortValues = {
  domain: (row: SourceDirectoryRow) =>
    row.registrations.length === 1 ? row.registrations[0]!.name : row.domain,
  signals: (row: SourceDirectoryRow) => row.signalCount,
  urls: (row: SourceDirectoryRow) => row.urlCount,
  latest: (row: SourceDirectoryRow) => row.latestDate,
};
type Sort = { key: keyof typeof sortValues; direction: TaskSortDirection };
const defaultSort: Sort = { key: 'signals', direction: 'desc' };
const nameSort: Sort = { key: 'domain', direction: 'asc' };
const sortOptions: (Sort & { label: string })[] = [
  { ...defaultSort, label: '信号数从多到少' },
  { key: 'signals', direction: 'asc', label: '信号数从少到多' },
  { key: 'urls', direction: 'desc', label: '原文数从多到少' },
  { key: 'urls', direction: 'asc', label: '原文数从少到多' },
  { key: 'latest', direction: 'desc', label: '日期从新到旧' },
  { key: 'latest', direction: 'asc', label: '日期从旧到新' },
  { ...nameSort, label: '名称升序' },
  { key: 'domain', direction: 'desc', label: '名称降序' },
];
const pageSize = 20;

function searchTerms(row: SourceDirectoryRow) {
  const terms = new Set([row.domain, ...row.registeredHosts]);
  for (const registration of row.registrations) {
    terms.add(registration.name);
    terms.add(registration.id);
    terms.add(formatSourceType(registration.type));
  }
  for (const reference of row.references) {
    for (const url of reference.urls) terms.add(new URL(url).hostname);
  }
  return [...terms].join(' ');
}

export function AdminSourceDirectory({ directory }: { directory: SourceDirectory }) {
  const { domains, rows, stats } = directory;
  const [scope, setScope] = useState<SourceDirectoryScope>('cited');
  const [domainKey, setDomainKey] = useState('all');
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('all');
  const [sort, setSort] = useState<Sort>(defaultSort);
  const [page, setPage] = useState(0);
  const registryOnly = scope === 'uncited';
  const activeSort = registryOnly && sort.key !== 'domain' ? nameSort : sort;
  const scopeCounts = {
    all: stats.sites,
    cited: stats.citedSites,
    uncited: stats.sites - stats.citedSites,
  };
  const domainLabels = useMemo(
    () => new Map(domains.map(({ key, label }) => [key, label])),
    [domains],
  );
  const scopedRows = useMemo(
    () => filterSourceDirectoryRows(selectSourceDirectoryScope(rows, scope), domainKey),
    [rows, scope, domainKey],
  );
  const searchIndex = useMemo(
    () => new Map(scopedRows.map((row) => [row.domain, searchTerms(row)])),
    [scopedRows],
  );
  const matches = useMemo(
    () =>
      filterAndSortTasks(scopedRows, {
        query,
        status,
        searchText: (row) => searchIndex.get(row.domain) ?? row.domain,
        statusValue: (row) => (row.registrations.length ? 'registered' : 'unregistered'),
        sortValue: sortValues[activeSort.key],
        direction: activeSort.direction,
      }),
    [scopedRows, query, status, searchIndex, activeSort],
  );
  const pages = Math.ceil(matches.length / pageSize);
  const currentPage = Math.min(page, Math.max(0, pages - 1));
  const from = currentPage * pageSize;
  const pageRows = matches.slice(from, from + pageSize);
  const registeredCount = scopedRows.filter((row) => row.registrations.length > 0).length;
  const choices = [
    { key: 'all', label: '全部领域', siteCount: scopeCounts[scope] },
    ...domains.filter(
      ({ key, siteCount }) => key !== 'uncited' && (key !== 'unclassified' || siteCount > 0),
    ),
  ];
  const isFiltered = Boolean(
    query ||
    status !== 'all' ||
    domainKey !== 'all' ||
    activeSort.key !== (registryOnly ? 'domain' : 'signals') ||
    activeSort.direction !== (registryOnly ? 'asc' : 'desc'),
  );

  function changeScope(value: SourceDirectoryScope) {
    setScope(value);
    setDomainKey('all');
    setStatus('all');
    setPage(0);
  }
  function changeDomain(value: string) {
    setDomainKey(value);
    setPage(0);
  }
  function changeSort(value: Sort) {
    setSort(value);
    setPage(0);
  }
  function reset() {
    setDomainKey('all');
    setStatus('all');
    setQuery('');
    setSort(defaultSort);
    setPage(0);
  }
  const sortHeader = {
    sortKey: activeSort.key,
    direction: activeSort.direction,
    toggleSort(key: string) {
      const option = sortOptions.find((value) => value.key === key);
      if (option)
        changeSort({
          key: option.key,
          direction: key === activeSort.key && activeSort.direction === 'asc' ? 'desc' : 'asc',
        });
    },
  };
  const totalSignals = stats.signalsWithSources + stats.signalsWithoutSources;

  return (
    <>
      <p className={styles.coverage}>
        名录登记 <b>{stats.registeredSources}</b> 条<span aria-hidden="true"> · </span>
        公开信号中{' '}
        <b>
          {stats.signalsWithSources} / {totalSignals}
        </b>{' '}
        条附有原文
      </p>
      <div className={styles.scopeBar} role="group" aria-label="信源范围">
        {scopes.map(({ key, label }) => (
          <button
            key={key}
            type="button"
            aria-pressed={key === scope}
            aria-label={`${label}，${scopeCounts[key]} 个站点`}
            onClick={() => {
              if (scope !== key) changeScope(key);
            }}
          >
            {label}
            <span>{scopeCounts[key]}</span>
          </button>
        ))}
      </div>
      <div className={styles.workspace} data-registry={registryOnly}>
        {!registryOnly && (
          <fieldset className={styles.sidebar}>
            <legend>按一级领域查看</legend>
            {choices.map(({ key, label, siteCount }) => (
              <button
                key={key}
                type="button"
                aria-pressed={key === domainKey}
                aria-label={`${label}，${siteCount} 个站点`}
                onClick={() => changeDomain(key)}
              >
                {label}
                <span>{siteCount}</span>
              </button>
            ))}
          </fieldset>
        )}
        <div className={styles.panel}>
          {registryOnly && (
            <p className={styles.registryNote}>这些站点已收入名录，目前没有公开信号引用其原文。</p>
          )}
          <div className={styles.toolbar} role="group" aria-label="信源筛选">
            <input
              type="search"
              aria-label="搜索信源"
              placeholder="搜索名称、域名或登记主机"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setPage(0);
              }}
            />
            {!registryOnly && (
              <>
                <select
                  aria-label="技术领域"
                  className={styles.mobileControl}
                  value={domainKey}
                  onChange={(e) => changeDomain(e.target.value)}
                >
                  {choices.map(({ key, label, siteCount }) => (
                    <option key={key} value={key}>
                      {label}（{siteCount}）
                    </option>
                  ))}
                </select>
                <select
                  aria-label="登记状态"
                  value={status}
                  onChange={(e) => {
                    setStatus(e.target.value);
                    setPage(0);
                  }}
                >
                  <option value="all">全部登记状态</option>
                  <option value="registered">已登记（{registeredCount}）</option>
                  <option value="unregistered">
                    未登记（{scopedRows.length - registeredCount}）
                  </option>
                </select>
              </>
            )}
            <select
              aria-label="排序方式"
              className={styles.mobileControl}
              value={activeSort.key + '-' + activeSort.direction}
              onChange={(e) => {
                const value = sortOptions.find(
                  (item) => item.key + '-' + item.direction === e.target.value,
                );
                if (value) changeSort(value);
              }}
            >
              {sortOptions
                .filter((item) => !registryOnly || item.key === 'domain')
                .map((item) => (
                  <option key={item.label} value={item.key + '-' + item.direction}>
                    {item.label}
                  </option>
                ))}
            </select>
            <button
              type="button"
              className={styles.reset}
              aria-label="重置筛选与排序"
              disabled={!isFiltered}
              onClick={reset}
            >
              重置
            </button>
          </div>
          <div className={styles.resultLine} role="status" aria-live="polite" aria-atomic="true">
            <span>
              {domainKey !== 'all'
                ? domainLabels.get(domainKey)
                : scopes.find((item) => item.key === scope)?.label}
            </span>
            <span>{matches.length} 个站点</span>
          </div>
          <div className={styles.tableWrap}>
            <table
              className={`${tables.table} ${styles.table}`}
              data-registry={registryOnly}
              aria-label="信源站点"
            >
              <thead>
                <tr>
                  <TaskSortHeader sortKey="domain" list={sortHeader}>
                    信源
                  </TaskSortHeader>
                  {registryOnly ? (
                    <>
                      <th scope="col">登记主机</th>
                      <th scope="col">信源类型</th>
                    </>
                  ) : (
                    <>
                      <th scope="col">覆盖领域</th>
                      <TaskSortHeader sortKey="signals" list={sortHeader}>
                        关联信号数
                      </TaskSortHeader>
                      <TaskSortHeader sortKey="urls" list={sortHeader}>
                        不同原文数
                      </TaskSortHeader>
                      <TaskSortHeader sortKey="latest" list={sortHeader}>
                        最近信号日期
                      </TaskSortHeader>
                    </>
                  )}
                </tr>
              </thead>
              <tbody>
                {pageRows.map((row) => (
                  <AdminSourceSiteRow
                    key={row.domain}
                    row={row}
                    domainLabels={domainLabels}
                    registryOnly={registryOnly}
                  />
                ))}
                {!matches.length && (
                  <tr>
                    <td colSpan={registryOnly ? 3 : 5} className={styles.empty}>
                      <p>{isFiltered ? '没有符合当前条件的站点。' : '这个范围内暂无站点。'}</p>
                      {query.trim() && scope !== 'all' && (
                        <button type="button" onClick={() => changeScope('all')}>
                          在全部站点中搜索
                        </button>
                      )}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          {pages > 1 && (
            <nav className={styles.pager} aria-label="信源列表分页">
              <span>
                第 {from + 1}–{from + pageRows.length} 个，共 {matches.length} 个站点
              </span>
              <button
                type="button"
                disabled={!currentPage}
                onClick={() => setPage(currentPage - 1)}
              >
                上一页
              </button>
              <button
                type="button"
                disabled={currentPage + 1 >= pages}
                onClick={() => setPage(currentPage + 1)}
              >
                下一页
              </button>
            </nav>
          )}
        </div>
      </div>
    </>
  );
}
