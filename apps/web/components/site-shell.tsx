import Image from 'next/image';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { MobileNavigation } from './mobile-navigation';
import { ThemeToggle } from './theme-toggle';
import { primaryNavigation, repositoryUrl } from '../lib/site-navigation';

export function SiteShell({
  children,
  showFooter = true,
}: {
  children: ReactNode;
  showFooter?: boolean;
}) {
  return (
    <div className="site-frame">
      <header className="site-header">
        <div className="section-shell header-inner">
          <Link prefetch={false} className="brand" href="/" aria-label="HZense 首页">
            <Image src="/hzense-logo.png" width={44} height={44} alt="" priority unoptimized />
            <span>
              <strong>HZense</strong>
              <small>科技情报</small>
            </span>
          </Link>
          <nav className="desktop-nav" aria-label="主导航">
            {primaryNavigation.map((item) => (
              <Link prefetch={false} key={item.href} href={item.href}>
                {item.label}
              </Link>
            ))}
          </nav>
          <div className="header-actions">
            <Link prefetch={false} className="search-link" href="/search" aria-label="搜索">
              <span aria-hidden="true">⌕</span>
            </Link>
            <ThemeToggle />
            <a
              className="ask-link"
              href={repositoryUrl}
              target="_blank"
              rel="noopener noreferrer"
              aria-label="前往 HZense GitHub 代码仓库（在新窗口打开）"
            >
              联系 HZense <span aria-hidden="true">↗</span>
            </a>
            <MobileNavigation />
          </div>
        </div>
      </header>
      {children}
      {showFooter && (
        <footer className="site-footer">
          <div className="section-shell footer-inner">
            <div>
              <strong>HZense</strong>
              <span>感知科技的变化</span>
            </div>
            <p>结构化信号，关联证据，更清晰的决策。</p>
            <span>© 2026 HZense</span>
          </div>
        </footer>
      )}
    </div>
  );
}
