export const defaultPath = '/networking';

export function normalizePath(path: string | undefined): string {
  const value = path === undefined || path === '' ? defaultPath : path;
  return value.startsWith('/') ? value : `/${value}`;
}

export function pathnameOf(url: string | undefined): string {
  if (url === undefined || url === '') {
    return '/';
  }
  const query = url.indexOf('?');
  return query === -1 ? url : url.slice(0, query);
}

export function isUnderPath(url: string | undefined, path: string): boolean {
  const pathname = pathnameOf(url);
  return pathname === path || pathname.startsWith(`${path}/`);
}
