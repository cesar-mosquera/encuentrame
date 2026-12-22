// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  forwardedHop,
  normalizeIp,
  resolveClientIp,
} from '../../supabase/functions/_shared/client_ip.js';

const headers = (values) => new Headers(values);

describe('normalizeIp', () => {
  it('quita el puerto de IPv4', () => {
    expect(normalizeIp('203.0.113.5:8080')).toBe('203.0.113.5');
  });

  it('quita corchetes y puerto de IPv6', () => {
    expect(normalizeIp('[2001:db8::1]:443')).toBe('2001:db8::1');
  });

  it('devuelve null para valores vacíos', () => {
    expect(normalizeIp('')).toBeNull();
    expect(normalizeIp(undefined)).toBeNull();
  });
});

describe('resolveClientIp sin proxy de confianza (por defecto)', () => {
  it('ignora X-Forwarded-For falsificado y usa el peer real', () => {
    expect(
      resolveClientIp({
        headers: headers({ 'x-forwarded-for': '1.2.3.4' }),
        peer: '198.51.100.9',
        trustProxyHeaders: false,
      })
    ).toBe('198.51.100.9');
  });

  it('ignora CF-Connecting-IP y X-Real-IP', () => {
    expect(
      resolveClientIp({
        headers: headers({
          'cf-connecting-ip': '1.2.3.4',
          'x-real-ip': '5.6.7.8',
        }),
        peer: '198.51.100.9',
      })
    ).toBe('198.51.100.9');
  });

  it('cae a unknown-ip si no hay peer ni confianza en cabeceras', () => {
    expect(
      resolveClientIp({
        headers: headers({ 'x-forwarded-for': '1.2.3.4' }),
        peer: undefined,
      })
    ).toBe('unknown-ip');
  });
});

describe('resolveClientIp con proxy de confianza', () => {
  it('usa el salto más a la derecha de X-Forwarded-For', () => {
    expect(
      resolveClientIp({
        headers: headers({ 'x-forwarded-for': '1.2.3.4, 198.51.100.9, 203.0.113.7' }),
        peer: '10.0.0.1',
        trustProxyHeaders: true,
      })
    ).toBe('203.0.113.7');
  });

  it('prefiere X-Forwarded-For sobre X-Real-IP y CF-Connecting-IP', () => {
    expect(
      resolveClientIp({
        headers: headers({
          'x-forwarded-for': '198.51.100.9',
          'x-real-ip': '5.6.7.8',
          'cf-connecting-ip': '1.2.3.4',
        }),
        peer: '10.0.0.1',
        trustProxyHeaders: true,
      })
    ).toBe('198.51.100.9');
  });

  it('cae a cabeceras individuales cuando no hay X-Forwarded-For', () => {
    expect(
      resolveClientIp({
        headers: headers({ 'x-real-ip': '5.6.7.8' }),
        peer: '10.0.0.1',
        trustProxyHeaders: true,
      })
    ).toBe('5.6.7.8');
  });

  it('cae al peer real si no hay cabeceras', () => {
    expect(
      resolveClientIp({ headers: headers({}), peer: '10.0.0.1', trustProxyHeaders: true })
    ).toBe('10.0.0.1');
  });
});

describe('forwardedHop', () => {
  it('ignora entradas vacías de la cadena', () => {
    expect(forwardedHop(headers({ 'x-forwarded-for': ' , 198.51.100.9 , ' }))).toBe(
      '198.51.100.9'
    );
  });

  it('devuelve null sin cabeceras de proxy', () => {
    expect(forwardedHop(headers({}))).toBeNull();
  });
});
