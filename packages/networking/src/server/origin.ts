function stripIpv6Brackets(hostname: string): string {
  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    return hostname.slice(1, -1);
  }
  return hostname;
}

export function hostnameFromHostHeader(host: string): string {
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    return end === -1 ? host : host.slice(1, end);
  }
  const colon = host.lastIndexOf(':');
  if (colon !== -1 && host.indexOf(':') === colon) {
    return host.slice(0, colon);
  }
  return host;
}

export function defaultCheckOrigin(origin: string | undefined, host: string | undefined): boolean {
  if (origin === undefined || origin === '' || host === undefined || host === '') {
    return false;
  }
  try {
    return stripIpv6Brackets(new URL(origin).hostname) === hostnameFromHostHeader(host);
  } catch {
    return false;
  }
}

export function headerValue(value: string | Array<string> | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  return Array.isArray(value) ? value[0] : value;
}
