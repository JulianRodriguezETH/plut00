// Runs after `next build`. Next writes small inline scripts into each page; this reads them, and allows exactly
// those (by their hash) in a Content-Security-Policy, so the page runs nothing else: no injected script, no
// outside host (but the YouTube player of the how-to-play video), no frame around it. The policy goes in two places:
//   - a <meta> tag in every page, which works on any static host;
//   - out/_headers, for hosts that read it (Cloudflare Pages, Netlify), with the headers a <meta> tag cannot carry.

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const OUT = new URL('../out/', import.meta.url).pathname;
const base = (process.env.NEXT_PUBLIC_BASE_PATH || '').replace(/\/$/, '');
const server = (process.env.NEXT_PUBLIC_MATCH_SERVER || '').replace(/\/$/, '');
const solana = server ? (process.env.NEXT_PUBLIC_SOLANA_RPC || 'https://api.devnet.solana.com').replace(/\/$/, '') : '';
const connect = ["'self'", ...(server ? [server, server.replace(/^http/, 'ws'), new URL(solana).origin] : [])].join(' ');

const pages = readdirSync(OUT, { recursive: true }).filter((f) => f.endsWith('.html')).map((f) => join(OUT, f));
const hashes = new Set();
const inline = /<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/g;
for (const page of pages) {
  for (const [, body] of readFileSync(page, 'utf8').matchAll(inline)) {
    if (body) hashes.add(`'sha256-${createHash('sha256').update(body).digest('base64')}'`);
  }
}

const policy = [
  "default-src 'none'",
  `script-src 'self' ${[...hashes].join(' ')}`,
  "style-src 'self'",
  "img-src 'self' data:",
  "media-src 'self'",
  "font-src 'self'",
  "frame-src https://www.youtube-nocookie.com",                    // the how-to-play video, and nothing else
  `connect-src ${connect}`,
  "manifest-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
];

for (const page of pages) {
  const html = readFileSync(page, 'utf8');
  if (html.includes('http-equiv="Content-Security-Policy"')) continue;
  writeFileSync(page, html.replace('<head>', `<head><meta http-equiv="Content-Security-Policy" content="${policy.join('; ')}"/>`));
}

writeFileSync(join(OUT, '_headers'), `/*
  Content-Security-Policy: ${[...policy, "frame-ancestors 'none'"].join('; ')}
  X-Content-Type-Options: nosniff
  X-Frame-Options: DENY
  Referrer-Policy: no-referrer
  Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()
  Cross-Origin-Opener-Policy: same-origin
  Strict-Transport-Security: max-age=31536000; includeSubDomains

${base}/_next/static/*
  Cache-Control: public, max-age=31536000, immutable

${base}/media/*
  Cache-Control: public, max-age=604800
`);

console.log(`hardened ${pages.length} pages; ${hashes.size} inline scripts allowed by hash`);
