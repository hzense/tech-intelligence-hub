import { getDomain } from 'tldts';

export function normalizeHost(host: string) {
  return host.toLowerCase().replace(/\.$/, '');
}

export function siteDomain(hostname: string) {
  if (/(?:^|\.)(?:localhost|local|internal|lan|home|example|invalid|test|arpa)$/.test(hostname))
    return null;
  return getDomain(hostname, { allowPrivateDomains: true });
}

export function sourceArticle(value: string) {
  if (!/^https?:\/\//i.test(value) || /[\s\\\p{Cc}]/u.test(value) || !URL.canParse(value))
    return null;
  const url = new URL(value);
  if (url.username || url.password) return null;
  const hostname = normalizeHost(url.hostname);
  const domain = siteDomain(hostname);
  if (!domain) return null;

  url.hash = '';
  // Preserve the order and encoding of functional parameters when removing tracking.
  const parameters = url.search.slice(1).split('&');
  url.search = parameters
    .filter((part) => {
      const key = new URLSearchParams(part).keys().next().value ?? '';
      return !/^(?:utm_.*|gclid|fbclid|msclkid)$/i.test(key);
    })
    .join('&');
  return { domain, hostname, url: url.href };
}
