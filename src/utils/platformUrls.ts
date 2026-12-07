import type { PlatformId } from '@/types/contracts';

export function detectPlatformFromUrl(url?: string): PlatformId {
  if (!url) return 'unknown';
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    if (hostname === 'chaoxing.com' || hostname.endsWith('.chaoxing.com')) {
      return 'chaoxing';
    }
    if (hostname === 'unipus.cn' || hostname.endsWith('.unipus.cn')) {
      return 'unipus';
    }
  } catch {
    if (/chaoxing\.com/i.test(url)) return 'chaoxing';
    if (/unipus\.cn/i.test(url)) return 'unipus';
  }
  return 'unknown';
}

export function isChaoxingStudyUrl(url: string): boolean {
  let hostname = '';
  let pathname = url;
  try {
    const parsed = new URL(url);
    hostname = parsed.hostname.toLowerCase();
    pathname = parsed.pathname.toLowerCase();
  } catch {
    pathname = url.toLowerCase();
  }

  if (
    hostname === 'i.chaoxing.com' ||
    /\/base\b|\/space\/index|\/mycourse\/stu\b|\/visit\/interaction/i.test(pathname)
  ) {
    return false;
  }

  return /\/mycourse\/studentstudy|\/knowledge\/cards|\/work\/|\/exam\/|\/exam-ans\/|\/mooc2-ans\/work|\/mooc-ans\/work|\/ananas\/modules/i.test(
    pathname,
  );
}

export function isUnipusStudyUrl(url: string): boolean {
  let hostname = '';
  let pathname = url;
  let hash = '';
  try {
    const parsed = new URL(url);
    hostname = parsed.hostname.toLowerCase();
    pathname = parsed.pathname.toLowerCase();
    hash = parsed.hash.toLowerCase();
  } catch {
    const lower = url.toLowerCase();
    pathname = lower;
    hash = lower;
  }

  if (
    hostname === 'sso.unipus.cn' ||
    hostname === 'ucloud.unipus.cn' ||
    /\/sso\/|\/cas-auth\/|\/login\b|\/portal\/|\/app\/cmgt\/|\/home\b/i.test(pathname)
  ) {
    return false;
  }

  if (hostname === 'ucontent.unipus.cn' || hostname.endsWith('.unipus.cn')) {
    return (
      /\/_pc_default\/|\/_explorationpc_default\/|\/pc\.html/i.test(pathname) ||
      /#\/course|\/courseware\//i.test(hash)
    );
  }

  return false;
}

export function isStudyUrl(url?: string): boolean {
  if (!url) return false;
  const platform = detectPlatformFromUrl(url);
  if (platform === 'chaoxing') return isChaoxingStudyUrl(url);
  if (platform === 'unipus') return isUnipusStudyUrl(url);
  return false;
}
