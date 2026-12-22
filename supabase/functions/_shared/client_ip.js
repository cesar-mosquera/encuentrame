// Resolución de la IP del cliente para el rate limiter.
//
// Las cabeceras de proxy (X-Forwarded-For, X-Real-IP, CF-Connecting-IP) las
// controla el cliente salvo que exista un proxy de confianza delante. Si se
// aceptan siempre, un atacante rota el valor en cada intento y evade el límite
// persistente. Por eso:
//   - Por defecto NO se confía en cabeceras: se usa el peer real (remoteAddr).
//   - Solo si TRUST_PROXY_HEADERS=true se leen las cabeceras.
//   - De X-Forwarded-For se toma el salto más a la derecha, que es el que añade
//     el proxy más cercano, no el primero que escribió el cliente.

export function normalizeIp(value) {
  if (value === undefined || value === null) return null;
  let ip = String(value).trim();
  if (!ip) return null;

  // IPv6 entre corchetes, p. ej. [2001:db8::1]:443
  if (ip.startsWith('[')) {
    const end = ip.indexOf(']');
    if (end !== -1) ip = ip.slice(1, end);
  } else if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(ip)) {
    // IPv4 con puerto, p. ej. 203.0.113.5:8080
    ip = ip.slice(0, ip.lastIndexOf(':'));
  }

  return ip || null;
}

function headerValue(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);
  return headers[name] ?? null;
}

export function forwardedHop(headers) {
  const xff = headerValue(headers, 'x-forwarded-for');
  if (xff) {
    const hops = String(xff)
      .split(',')
      .map(normalizeIp)
      .filter(Boolean);
    if (hops.length > 0) return hops[hops.length - 1];
  }

  return (
    normalizeIp(headerValue(headers, 'x-real-ip')) ??
    normalizeIp(headerValue(headers, 'cf-connecting-ip'))
  );
}

export function resolveClientIp({ headers, peer, trustProxyHeaders = false }) {
  const remote = normalizeIp(peer);
  if (!trustProxyHeaders) return remote ?? 'unknown-ip';
  return forwardedHop(headers) ?? remote ?? 'unknown-ip';
}
