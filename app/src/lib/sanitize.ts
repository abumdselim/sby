// Standby — text sanitization (abuse layer, cheapest first after the honeypot).
// - strip zero-width chars (invisible spam / fingerprinting)
// - collapse 5+ line breaks
// - hard server cap 3,500 chars (client caps at 2,000)

const ZERO_WIDTH = /[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/g;

export function sanitizeText(raw: string): string {
  let s = raw.replace(ZERO_WIDTH, '');
  s = s.replace(/\n{5,}/g, '\n\n\n\n');
  // normalize CRLF / CR to LF
  s = s.replace(/\r\n?/g, '\n');
  return s.trim();
}

export const SERVER_TEXT_CAP = 3500;
export const CLIENT_TEXT_CAP = 2000;

export function validateText(s: string): string | null {
  if (!s) return 'empty';
  if (s.length > SERVER_TEXT_CAP) return 'too long';
  return null;
}
