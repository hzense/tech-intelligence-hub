import type { MetadataRoute } from 'next';

export default function robots(): MetadataRoute.Robots {
  return {
    rules: [
      // Stop non-search crawling without excluding Googlebot or link previews.
      { userAgent: ['GoogleOther', 'SemrushBot'], disallow: '/' },
      {
        userAgent: '*',
        allow: '/',
        disallow: ['/admin', '/api/admin', '/api/auth'],
      },
    ],
    sitemap: 'https://hzense.com/sitemap.xml',
    host: 'https://hzense.com',
  };
}
