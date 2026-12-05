/**
 * Proxy agent builder untuk routing semua panggilan Google API dari AuthFleet
 * lewat exit IP yang bukan datacenter VPS (mobile sticky Multilogin / provider
 * residential sejenis). Tujuan: hilangkan sinyal "impossible travel" antara
 * IP consent user (rumah/mobile) dan IP API call (sebelumnya VPS datacenter)
 * yang memicu Google protection untuk sign-out semua sesi user.
 *
 * Satu URL per gmail (desain yang dipilih operator: 1 IP = 1 gmail), dengan
 * fallback ke proxy default di folder ketika per-gmail belum di-set. Operator
 * bebas pakai HTTP/HTTPS (dengan basic auth di URL) atau SOCKS5 — builder
 * auto-detect dari skema URL. Format Multilogin native `host:port:user:pass`
 * juga diterima dan di-normalisasi ke `socks5://user:pass@host:port`.
 */
import type { Agent } from 'node:http';
import { randomBytes } from 'node:crypto';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { SocksProxyAgent } from 'socks-proxy-agent';

/**
 * Normalisasi input proxy. Menerima:
 *  - URL lengkap: `socks5://user:pass@host:port`, `http://user:pass@host:port`
 *  - Format Multilogin: `host:port:user:pass` → default SOCKS5
 * Return URL string yang sudah ter-encode, atau null kalau tidak kenal.
 */
export function normalizeProxyInput(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^(https?|socks4?|socks5h?):\/\//i.test(trimmed)) return trimmed;
  const m = trimmed.match(/^([a-z0-9][a-z0-9.-]*[a-z0-9]):(\d{1,5}):([^:\s]+):([^:\s]+)$/i);
  if (!m) return null;
  const [, host, port, user, pass] = m;
  // socks5h (bukan socks5): DNS di-resolve di sisi proxy/exit mobile, bukan
  // lokal di VPS. Lihat buildProxyAgent untuk alasannya.
  return `socks5h://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${host}:${port}`;
}

export function isSupportedProxyUrl(url: string): boolean {
  const normalized = normalizeProxyInput(url);
  if (!normalized) return false;
  return /^(https?|socks4?|socks5h?):\/\/[^\s]+:\d+/i.test(normalized);
}

export function buildProxyAgent(url: string | null | undefined): Agent | null {
  const normalized = normalizeProxyInput(url);
  if (!normalized) return null;
  try {
    if (/^socks[45]?h?:\/\//i.test(normalized)) {
      // Paksa DNS resolve di sisi proxy (socks5h / socks4a), bukan lokal di
      // VPS. Dengan socks5 (DNS lokal), VPS datacenter resolve host Google via
      // GeoDNS ke IP yang TIDAK bisa dijangkau exit mobile Telkomsel → proxy
      // balas "Socks5 proxy rejected connection - Failure" khusus untuk Google
      // (ipinfo anycast tetap lolos, menyamarkan gejalanya). socks5h membuat
      // exit mobile yang memilih IP Google yang reachable.
      const remoteDns = normalized
        .replace(/^socks5:\/\//i, 'socks5h://')
        .replace(/^socks4:\/\//i, 'socks4a://');
      return new SocksProxyAgent(remoteDns) as unknown as Agent;
    }
    if (/^https?:\/\//i.test(normalized)) {
      return new HttpsProxyAgent(normalized) as unknown as Agent;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Apakah error terjadi di layer transport proxy (SEBELUM request sampai ke
 * server tujuan)? Hanya kasus ini yang aman di-retry + layak rotasi sid:
 * sticky mobile session menolak/putus koneksi, bukan server tujuan membalas.
 * Error dengan `response.status` (HTTP reply dari tujuan, mis. 400
 * invalid_grant) sengaja dikecualikan — itu bukan masalah proxy.
 */
export function isProxyTransportError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const anyErr = err as { code?: string; message?: string; response?: { status?: number } };
  if (anyErr.response && typeof anyErr.response.status === 'number') return false;
  const code = anyErr.code;
  if (code === 'ECONNRESET' || code === 'ECONNREFUSED' || code === 'ETIMEDOUT' ||
      code === 'ENOTFOUND' || code === 'EPIPE' || code === 'ERR_SOCKET_CLOSED') return true;
  const msg = String(anyErr.message || '').toLowerCase();
  return /socks|tunneling socket|socket hang up|network error|fetch failed|epipe|proxy connect|rejected connection/i.test(msg);
}

/**
 * Apakah URL proxy memuat token sticky-session `-sid-<x>` di username?
 * Dipakai untuk tahu apakah sid bisa dirotasi (mobile residential) atau
 * proxy statis biasa (tidak ada yang bisa dirotasi).
 */
export function hasStickySid(url: string | null | undefined): boolean {
  const normalized = normalizeProxyInput(url);
  if (!normalized) return false;
  try {
    return /-sid-[^-]+/i.test(decodeURIComponent(new URL(normalized).username));
  } catch {
    return false;
  }
}

/**
 * Rotasi token `-sid-<x>` di username ke nilai acak baru, supaya panggilan
 * berikut keluar lewat exit IP mobile yang berbeda (fresh sticky session).
 * Dipakai saat retry: sticky session yang baru saja menolak koneksi
 * ("Socks5 proxy rejected connection") sedang di jendela rebind — mengulang
 * sid yang sama kehabisan semua attempt, sid baru biasanya langsung dapat IP
 * hidup. URL tanpa token `-sid-` dikembalikan apa adanya (tidak ada yang bisa
 * dirotasi). Input tak dikenal → null.
 */
export function rotateSid(url: string | null | undefined): string | null {
  const normalized = normalizeProxyInput(url);
  if (!normalized) return null;
  try {
    const u = new URL(normalized);
    const raw = decodeURIComponent(u.username);
    if (!/-sid-[^-]+/i.test(raw)) return normalized; // tidak ada sticky sid
    const sid = randomBytes(6).toString('base64url').replace(/[-_]/g, '').slice(0, 10);
    const next = /-sid-[^-]+-/i.test(raw)
      ? raw.replace(/-sid-[^-]+-/i, `-sid-${sid}-`)
      : raw.replace(/-sid-[^-]+$/i, `-sid-${sid}`);
    u.username = encodeURIComponent(next);
    return u.toString();
  } catch {
    return normalized;
  }
}

/**
 * Masking URL untuk ditampilkan di UI tanpa membocorkan credential.
 * `http://user:pass@host:port` → `http://user:***@host:port`.
 * Input Multilogin `host:port:user:pass` dinormalisasi dulu.
 */
export function maskProxyUrl(url: string | null | undefined): string {
  if (!url) return '';
  const normalized = normalizeProxyInput(url) || url;
  try {
    const u = new URL(normalized);
    if (u.password) u.password = '***';
    return u.toString();
  } catch {
    return normalized.length > 32 ? normalized.slice(0, 16) + '…' + normalized.slice(-12) : normalized;
  }
}
