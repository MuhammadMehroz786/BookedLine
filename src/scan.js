'use strict';
// Magic Site Scan: fetch a site (homepage + up to 13 more pages), extract content, links,
// JSON-LD, contacts, CTAs, images, and heuristic brand (logo, colours, fonts, radius).
// No LLM here — build.js turns the dossier into a config.

const dns = require('dns').promises;
const net = require('net');
const cheerio = require('cheerio');
const { normUrl, pool, parseHex, toHex, rgbToHsl, hslToRgb, contrast, clip, uid } = require('./util');

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const MAX_PAGES = 14;
const MAX_BYTES = 2 * 1024 * 1024;
const TEXT_CAP = 6000;

// ---------------------------------------------------------------- SSRF-guarded fetch

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return (
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19))
    );
  }
  if (net.isIPv6(ip)) {
    const s = ip.toLowerCase();
    if (s === '::1' || s === '::') return true;
    if (s.startsWith('::ffff:')) return isPrivateIp(s.slice(7));
    if (/^f[cd]/.test(s) || /^fe[89ab]/.test(s)) return true;
    return false;
  }
  return true;
}

async function assertPublicUrl(u) {
  let url;
  try {
    url = new URL(u);
  } catch {
    throw new Error('invalid URL');
  }
  if (!/^https?:$/.test(url.protocol)) throw new Error('only http and https URLs are allowed');
  if (process.env.SCAN_ALLOW_PRIVATE === '1') return url;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal')) throw new Error('blocked host');
  const addrs = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true, verbatim: true });
  if (!addrs.length) throw new Error('could not resolve host');
  for (const a of addrs) if (isPrivateIp(a.address)) throw new Error('blocked private address');
  return url;
}

async function readCapped(res, maxBytes) {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > maxBytes) {
      chunks.push(value.subarray(0, value.length - (size - maxBytes)));
      try {
        await reader.cancel();
      } catch {}
      break;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// Fetch with manual redirects (each hop re-checked against the SSRF guard).
async function safeFetch(u, { timeoutMs = 15000, maxBytes = MAX_BYTES, method = 'GET', accept, headers = {}, raw = false } = {}) {
  let current = u;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    for (let hop = 0; hop < 6; hop++) {
      await assertPublicUrl(current);
      const res = await fetch(current, {
        method,
        redirect: 'manual',
        signal: ctrl.signal,
        headers: {
          'user-agent': UA,
          accept: accept || 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'accept-language': 'en-GB,en;q=0.9',
          ...headers,
        },
      });
      if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
        current = new URL(res.headers.get('location'), current).toString();
        try {
          await res.body?.cancel();
        } catch {}
        continue;
      }
      if (raw) return { url: current, status: res.status, headers: res.headers, res };
      const body = method === 'HEAD' ? '' : await readCapped(res, maxBytes);
      return { url: current, status: res.status, ok: res.ok, contentType: res.headers.get('content-type') || '', body };
    }
    throw new Error('too many redirects');
  } catch (err) {
    if (err.name === 'AbortError') throw new Error(`timeout after ${timeoutMs}ms`);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------- classification tables

const PAGE_GROUPS = [
  ['about', /about|who-we-are|our-story|company|mission/, 8],
  ['services', /service|what-we-do|solutions|treatments|offerings|capabilit/, 9],
  ['products', /product|shop|menu|collections|catalog/, 7],
  ['pricing', /pricing|prices|plans|packages|rates|fees|tickets/, 10],
  ['faq', /faq|questions|help|support/, 8],
  ['contact', /contact|get-in-touch|enquir|inquir|find-us|visit/, 9],
  ['booking', /book|booking|schedule|appointment|reserve|register|signup|sign-up/, 8],
  ['testimonials', /testimonial|reviews|clients|success-stor/, 6],
  ['cases', /case-stud|work|portfolio|projects/, 5],
  ['offers', /offer|deal|special|promo|discount/, 6],
  ['team', /team|people|staff|doctors|instructors|speakers/, 4],
  ['events', /event|expo|conference|workshop|webinar|agenda|calendar/, 6],
  ['locations', /location|stores|branches|directions/, 4],
  ['policies', /polic|terms|refund|returns|shipping|cancellation|warranty/, 3],
];

const SKIP_PATH = /\.(pdf|jpe?g|png|gif|webp|svg|zip|mp4|mov|mp3|docx?|xlsx?|pptx?|css|js|xml|ico)(\?|$)|\/(wp-admin|wp-login|wp-json|cart|checkout|login|logout|account|my-account|signin|feed|tag|author|category|page\/\d+)(\/|$)|add-to-cart|\?replytocom|\/cdn-cgi\//i;

const SOCIAL = [
  ['facebook', /(^|\.)facebook\.com|fb\.me/],
  ['instagram', /(^|\.)instagram\.com/],
  ['linkedin', /(^|\.)linkedin\.com/],
  ['x', /(^|\.)(twitter|x)\.com$/],
  ['youtube', /(^|\.)youtube\.com|youtu\.be/],
  ['tiktok', /(^|\.)tiktok\.com/],
  ['pinterest', /(^|\.)pinterest\./],
  ['threads', /(^|\.)threads\.net/],
];

const BOOKING = /calendly\.com|acuityscheduling\.com|as\.me\/|squareup\.com\/appointments|book\.squareup|square\.site|opentable\.|resy\.com|eventbrite\.|meetings\.hubspot\.com|hubspot\.com\/meetings|setmore\.com|simplybook|youcanbook\.me|fresha\.com|vagaro\.com|mindbodyonline|booksy\.com|tidycal\.com|cal\.com\/|zcal\.co|savvycal\.com|appointlet|schedulicity|zocdoc\.com|jane\.app|tock\.com|sevenrooms\.com|luma\.com|lu\.ma\/|ticketmaster|tito\.io|typeform\.com|jotform\.com|forms\.gle|docs\.google\.com\/forms|wa\.me\//i;

const JSONLD_TYPES = /Organization|LocalBusiness|Corporation|Product|Offer|FAQPage|Question|Event|Review|AggregateRating|Service|WebSite|Restaurant|Store|MedicalBusiness|ProfessionalService|Person|Course|HowTo|Place|Brand/i;

// ---------------------------------------------------------------- page extraction

function flattenJsonLd(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    node.forEach((n) => flattenJsonLd(n, out));
    return out;
  }
  if (node['@graph']) flattenJsonLd(node['@graph'], out);
  const t = [].concat(node['@type'] || []).join(',');
  if (t && JSONLD_TYPES.test(t)) out.push(node);
  return out;
}

// Keep JSON-LD compact: drop noisy keys, cap size.
function compactJsonLd(node) {
  const drop = new Set(['@context', 'potentialAction', 'breadcrumb', 'isPartOf', 'mainEntityOfPage', 'inLanguage', 'thumbnailUrl', 'primaryImageOfPage', 'datePublished', 'dateModified']);
  const walk = (v, depth) => {
    if (depth > 5) return undefined;
    if (Array.isArray(v)) return v.slice(0, 25).map((x) => walk(x, depth + 1)).filter((x) => x !== undefined);
    if (v && typeof v === 'object') {
      const o = {};
      for (const [k, val] of Object.entries(v)) if (!drop.has(k)) o[k] = walk(val, depth + 1);
      return o;
    }
    return typeof v === 'string' ? clip(v, 600) : v;
  };
  const out = walk(node, 0);
  const s = JSON.stringify(out);
  return s.length > 5000 ? JSON.parse(JSON.stringify(out, (k, v) => (typeof v === 'string' ? clip(v, 200) : v))) : out;
}

function textOf($, root) {
  const $r = root.clone();
  // Insert line breaks after block elements so text keeps its structure.
  $r.find('h1,h2,h3,h4,h5,h6,p,li,div,section,article,tr,dt,dd,blockquote,figcaption,header,footer').append('\n');
  $r.find('br').replaceWith('\n');
  $r.find('td,th').append(' | ');
  const lines = $r
    .text()
    .split('\n')
    .map((l) => l.replace(/[\t  ]+/g, ' ').trim())
    .filter(Boolean);
  const seen = new Set();
  const out = [];
  for (const l of lines) {
    const k = l.toLowerCase();
    if (l.length > 2 && seen.has(k)) continue;
    seen.add(k);
    out.push(l);
  }
  return out.join('\n');
}

function pickSrc($img, base) {
  const cands = [$img.attr('src'), $img.attr('data-src'), $img.attr('data-lazy-src'), $img.attr('data-original')];
  const srcset = $img.attr('srcset') || $img.attr('data-srcset');
  if (srcset) {
    const parts = srcset.split(',').map((p) => p.trim().split(/\s+/));
    parts.sort((a, b) => parseInt(b[1] || '0', 10) - parseInt(a[1] || '0', 10));
    if (parts[0]?.[0]) cands.unshift(parts[0][0]);
  }
  for (const c of cands) {
    if (!c || c.startsWith('data:')) continue;
    const u = normUrl(c, base);
    if (u) return u;
  }
  return null;
}

const PHONE_RE = /(?:\+\d{1,3}[\s.-]?)?(?:\(\d{2,5}\)[\s.-]?)?\d{2,5}[\s.-]\d{3,4}[\s.-]?\d{0,4}/g;
const EMAIL_TEXT_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;

function extractPage(html, pageUrl) {
  const $ = cheerio.load(html);
  const base = $('base[href]').attr('href') ? normUrl($('base[href]').attr('href'), pageUrl) || pageUrl : pageUrl;
  const origin = new URL(pageUrl).origin;
  const meta = (sel) => ($(sel).attr('content') || '').trim();

  // JSON-LD first (before scripts are removed).
  const jsonld = [];
  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      const parsed = JSON.parse($(el).contents().text().trim().replace(/^﻿/, ''));
      flattenJsonLd(parsed).forEach((n) => jsonld.push(compactJsonLd(n)));
    } catch {}
  });

  const page = {
    url: pageUrl,
    title: clip($('title').first().text().trim().replace(/\s+/g, ' '), 200),
    description: clip(meta('meta[name="description"]') || meta('meta[property="og:description"]'), 400),
    ogImage: normUrl(meta('meta[property="og:image"]') || meta('meta[name="twitter:image"]'), base) || '',
    siteName: meta('meta[property="og:site_name"]') || meta('meta[name="application-name"]'),
    themeColor: meta('meta[name="theme-color"]'),
    headings: [],
    text: '',
    jsonld: jsonld.slice(0, 12),
    ctas: [],
    images: [],
    emails: [],
    phones: [],
    links: [],
    navLinks: [],
    social: [],
    booking: [],
    icons: [],
    stylesheets: [],
    inlineCss: '',
    googleFonts: [],
    logoImgs: [],
    source: 'html',
  };

  $('link[rel]').each((_, el) => {
    const rel = ($(el).attr('rel') || '').toLowerCase();
    const href = $(el).attr('href');
    if (!href) return;
    const u = normUrl(href, base);
    if (!u) return;
    if (/apple-touch-icon/.test(rel)) page.icons.push({ url: u, kind: 'apple', size: parseInt(($(el).attr('sizes') || '180').split('x')[0], 10) || 180 });
    else if (/\bicon\b/.test(rel)) page.icons.push({ url: u, kind: 'icon', size: parseInt(($(el).attr('sizes') || '32').split('x')[0], 10) || 32 });
    if (/stylesheet/.test(rel)) {
      if (/fonts\.googleapis\.com/.test(u)) page.googleFonts.push(u);
      else page.stylesheets.push(u);
    }
  });
  $('style').each((_, el) => {
    const css = $(el).text();
    page.inlineCss += css.slice(0, 200000) + '\n';
    const m = css.match(/@import\s+url\(["']?([^"')]+fonts\.googleapis\.com[^"')]+)/g);
    if (m) m.forEach((x) => page.googleFonts.push(x.replace(/@import\s+url\(["']?/, '')));
  });
  // Inline style attributes contribute to colour weighting.
  $('[style]').slice(0, 400).each((_, el) => {
    page.inlineCss += `x{${$(el).attr('style')}}\n`;
  });

  // Logo images
  $('img').each((_, el) => {
    const $el = $(el);
    const hint = [$el.attr('src'), $el.attr('alt'), $el.attr('class'), $el.attr('id'), $el.parent().attr('class'), $el.parent().attr('id')].join(' ').toLowerCase();
    const inHeader = $el.closest('header, nav, [class*="header"], [id*="header"], [class*="navbar"]').length > 0;
    if (/logo/.test(hint) || (inHeader && $el.closest('a[href="/"], a[href="./"], a[href="' + origin + '"], a[href="' + origin + '/"]').length)) {
      const src = pickSrc($el, base);
      if (src) page.logoImgs.push({ url: src, inHeader, score: (/logo/.test(hint) ? 3 : 0) + (inHeader ? 2 : 0) });
    }
  });

  // Nav/header/footer links (scoring signal)
  $('nav a[href], header a[href], footer a[href], [role="navigation"] a[href]').each((_, el) => {
    const u = normUrl($(el).attr('href'), base);
    if (u) page.navLinks.push(u);
  });

  // All links
  const seenLinks = new Set();
  $('a[href]').each((_, el) => {
    const $el = $(el);
    const href = ($el.attr('href') || '').trim();
    if (/^mailto:/i.test(href)) {
      const e = decodeURIComponent(href.slice(7).split('?')[0]).trim();
      if (e) page.emails.push(e.toLowerCase());
      return;
    }
    if (/^tel:/i.test(href)) {
      const p = decodeURIComponent(href.slice(4)).trim();
      if (p) page.phones.push(p);
      return;
    }
    const u = normUrl(href, base);
    if (!u) return;
    const text = $el.text().replace(/\s+/g, ' ').trim() || $el.attr('aria-label') || $el.attr('title') || '';
    let host = '';
    try {
      host = new URL(u).hostname.replace(/^www\./, '');
    } catch {}
    const soc = SOCIAL.find(([, re]) => re.test(host));
    if (soc) {
      if (!/sharer|share\?|intent\/tweet|\/share\b|plugins/.test(u)) page.social.push({ platform: soc[0], url: u });
    } else if (BOOKING.test(u)) {
      page.booking.push({ url: u, text: clip(text, 60) });
    }
    if (!seenLinks.has(u)) {
      seenLinks.add(u);
      page.links.push({ url: u, text: clip(text, 80) });
    }
    // CTA-ish anchors
    const cls = (($el.attr('class') || '') + ' ' + ($el.attr('role') || '') + ' ' + ($el.parent().attr('class') || '')).toLowerCase();
    if (text && text.length >= 2 && text.length <= 40 && /btn|button|cta|wp-block-button|elementor-button|action|primary/.test(cls)) {
      page.ctas.push({ text, url: u });
    }
  });
  $('button').each((_, el) => {
    const t = $(el).text().replace(/\s+/g, ' ').trim();
    const form = $(el).closest('form');
    const action = form.attr('action') ? normUrl(form.attr('action'), base) : null;
    if (t && t.length <= 40 && action && !/search/i.test(t)) page.ctas.push({ text: t, url: action });
  });

  // Images with alt, skipping icons/tracking.
  const imgs = [];
  $('img').each((i, el) => {
    const $el = $(el);
    const src = pickSrc($el, base);
    if (!src) return;
    if (/sprite|pixel|tracking|spacer|blank|gravatar|emoji|icon|favicon|\.svg(\?|$)|facebook\.com\/tr|googletagmanager|doubleclick|analytics/i.test(src)) return;
    const w = parseInt($el.attr('width') || '0', 10);
    const h = parseInt($el.attr('height') || '0', 10);
    if ((w && w < 120) || (h && h < 80)) return;
    const alt = ($el.attr('alt') || '').trim();
    const hero = $el.closest('header, [class*="hero"], [class*="banner"], [class*="slider"], main section:first-child').length > 0;
    imgs.push({ src, alt: clip(alt, 140), score: (hero ? 3 : 0) + (alt ? 2 : 0) + (w >= 600 ? 2 : 0) - i * 0.02 });
  });
  const seenImg = new Set();
  page.images = imgs
    .sort((a, b) => b.score - a.score)
    .filter((x) => (seenImg.has(x.src) ? false : seenImg.add(x.src)))
    .slice(0, 10)
    .map(({ src, alt }) => ({ src, alt }));

  // Headings
  $('h1, h2').each((_, el) => {
    const t = $(el).text().replace(/\s+/g, ' ').trim();
    if (t && t.length < 160) page.headings.push(($(el).is('h1') ? '# ' : '## ') + t);
  });
  page.headings = [...new Set(page.headings)].slice(0, 24);

  // Clean main text
  $('script, style, noscript, svg, iframe, template, canvas, form select, link, meta').remove();
  $('[id*="cookie" i], [class*="cookie" i], [id*="consent" i], [class*="consent" i], [class*="gdpr" i], [aria-modal="true"], [class*="popup" i], [class*="modal" i]').remove();
  const footerText = clip(textOf($, $('footer').first()), 900);
  $('nav, [role="navigation"], [class*="breadcrumb"], [class*="skip-link"]').remove();
  let root = $('main').first();
  if (!root.length || root.text().trim().length < 300) root = $('[role="main"]').first();
  if (!root.length || root.text().trim().length < 300) root = $('article').first();
  if (!root.length || root.text().trim().length < 300) {
    $('footer').remove();
    root = $('body');
  }
  let text = textOf($, root);
  if (footerText && !text.includes(footerText.slice(0, 60))) text += '\n[Footer]\n' + footerText;
  page.text = clip(text, TEXT_CAP);

  for (const m of (page.text.match(EMAIL_TEXT_RE) || []).slice(0, 10)) {
    if (!/\.(png|jpe?g|gif|webp|svg)$/i.test(m) && !/example\.|sentry|wixpress|@2x/i.test(m)) page.emails.push(m.toLowerCase());
  }
  if (!page.phones.length) {
    for (const m of (page.text.match(PHONE_RE) || []).slice(0, 6)) {
      const digits = m.replace(/\D/g, '');
      if (digits.length >= 9 && digits.length <= 14 && !/^(19|20)\d{2}\s?[-–]\s?(19|20)\d{2}$/.test(m.trim())) page.phones.push(m.trim());
    }
  }
  page.emails = [...new Set(page.emails)].slice(0, 6);
  page.phones = [...new Set(page.phones)].slice(0, 4);
  page.ctas = dedupeBy(page.ctas, (c) => c.text.toLowerCase() + c.url).slice(0, 12);
  page.social = dedupeBy(page.social, (s) => s.url).slice(0, 12);
  page.booking = dedupeBy(page.booking, (s) => s.url).slice(0, 8);
  return page;
}

function dedupeBy(list, key) {
  const seen = new Set();
  return list.filter((x) => {
    const k = key(x);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

// ---------------------------------------------------------------- discovery

function sameSite(u, origin) {
  try {
    const a = new URL(u).hostname.replace(/^www\./, '');
    const b = new URL(origin).hostname.replace(/^www\./, '');
    return a === b;
  } catch {
    return false;
  }
}

async function fetchSitemap(origin, log) {
  const urls = [];
  const tried = new Set();
  const candidates = [origin + '/sitemap.xml', origin + '/sitemap_index.xml'];
  try {
    const robots = await safeFetch(origin + '/robots.txt', { timeoutMs: 8000, maxBytes: 200000, accept: 'text/plain' });
    if (robots.ok) {
      for (const m of robots.body.matchAll(/^sitemap:\s*(\S+)/gim)) candidates.unshift(m[1].trim());
    }
  } catch {}
  const parse = (xml) => {
    const $ = cheerio.load(xml, { xmlMode: true });
    const locs = (sel) => $(sel).map((_, el) => $(el).text().trim()).get();
    return { index: locs('sitemap > loc'), urls: locs('url > loc') };
  };
  for (const sm of candidates.slice(0, 3)) {
    if (tried.has(sm)) continue;
    tried.add(sm);
    try {
      const r = await safeFetch(sm, { timeoutMs: 10000, accept: 'application/xml,text/xml' });
      if (!r.ok || !/<(urlset|sitemapindex)/i.test(r.body)) continue;
      const { index, urls: found } = parse(r.body);
      urls.push(...found);
      if (index.length) {
        // First level of a sitemap index; prefer page sitemaps over posts/products.
        const ranked = index.slice().sort((a, b) => score(b) - score(a));
        function score(x) {
          return (/page/i.test(x) ? 3 : 0) + (/service|product|event/i.test(x) ? 1 : 0) - (/post|tag|author|categor|image/i.test(x) ? 2 : 0);
        }
        for (const child of ranked.slice(0, 3)) {
          try {
            const c = await safeFetch(child, { timeoutMs: 10000, accept: 'application/xml,text/xml' });
            if (c.ok) urls.push(...parse(c.body).urls);
          } catch {}
        }
      }
      if (urls.length) break;
    } catch {}
  }
  if (urls.length) log(`Found ${urls.length} URLs in the sitemap`);
  return urls.slice(0, 1500);
}

function rankPages(urls, navSet, homeUrl) {
  const home = new URL(homeUrl);
  const scored = [];
  const seen = new Set();
  for (const raw of urls) {
    const u = normUrl(raw, homeUrl);
    if (!u || !sameSite(u, homeUrl) || SKIP_PATH.test(u)) continue;
    const url = new URL(u);
    const key = url.pathname.replace(/\/+$/, '') || '/';
    if (key === (home.pathname.replace(/\/+$/, '') || '/')) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    const p = decodeURIComponent(url.pathname.toLowerCase());
    const depth = p.split('/').filter(Boolean).length;
    let best = null;
    let s = 0;
    for (const [group, re, w] of PAGE_GROUPS) {
      if (re.test(p)) {
        if (!best || w > s) {
          best = group;
          s = w;
        }
      }
    }
    if (navSet.has(u)) s += 3;
    s -= Math.max(0, depth - 1) * 1.5;
    if (/\/\d{4}\/\d{2}\//.test(p) || /blog|news|article|post/.test(p)) s -= 3;
    if (url.search) s -= 2;
    scored.push({ url: u, group: best || 'other', score: s });
  }
  scored.sort((a, b) => b.score - a.score);
  // Diversity: at most 3 pages per group.
  const perGroup = {};
  const out = [];
  for (const x of scored) {
    perGroup[x.group] = (perGroup[x.group] || 0) + 1;
    if (perGroup[x.group] > 3) continue;
    out.push(x);
  }
  return out;
}

async function jinaText(url) {
  if (process.env.SCAN_NO_JINA === '1') return '';
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 25000);
    const res = await fetch('https://r.jina.ai/' + url, { signal: ctrl.signal, headers: { accept: 'text/plain', 'x-return-format': 'markdown' } });
    clearTimeout(t);
    if (!res.ok) return '';
    const txt = await readCapped(res, MAX_BYTES);
    return txt
      .replace(/^(Title|URL Source|Published Time|Markdown Content):.*$/gm, '')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------- brand

const COLOR_RE = /#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})\b|rgba?\([^)]+\)|hsla?\([^)]+\)|okl(?:ch|ab)\([^)]+\)/gi;

// OKLab / OKLCH -> sRGB hex (modern design systems, e.g. Basecamp, Tailwind v4, write colours this way)
function oklabToHex(L, a, b) {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;
  const l = l_ ** 3, m = m_ ** 3, s = s_ ** 3;
  const lin = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
  const rgb = lin.map((x) => {
    const v = x <= 0.0031308 ? 12.92 * x : 1.055 * Math.pow(Math.max(x, 0), 1 / 2.4) - 0.055;
    return Math.round(Math.min(1, Math.max(0, v)) * 255);
  });
  return toHex(rgb);
}

// Resolve var(--x) references against the custom properties declared in the same CSS, so
// `oklch(var(--oklch-blue))` or `var(--brand)` becomes a concrete colour.
function collectVars(css, vars) {
  const re = /(--[\w-]+)\s*:\s*([^;{}]+)/g;
  let m;
  while ((m = re.exec(css))) if (!(m[1] in vars)) vars[m[1]] = m[2].trim();
  return vars;
}
function resolveVars(value, vars, depth = 0) {
  if (depth > 4 || !value.includes('var(')) return value;
  return resolveVars(value.replace(/var\(\s*(--[\w-]+)\s*(?:,\s*([^()]*))?\)/g, (all, name, fb) => vars[name] ?? fb ?? all), vars, depth + 1);
}
const FRAMEWORK_DEFAULTS = new Set(['#007bff', '#0d6efd', '#6c757d', '#28a745', '#198754', '#dc3545', '#ffc107', '#17a2b8', '#0dcaf0', '#0073aa', '#2271b1', '#1e73be', '#3b5998', '#1da1f2', '#ff0000', '#00ff00', '#0000ff', '#e1306c', '#0077b5', '#25d366', '#4285f4', '#34a853', '#fbbc05', '#ea4335', '#000080', '#008000', '#800080', '#ffff00',
  // WordPress core block palette + Astra/Kadence/GeneratePress theme defaults
  '#0170b9', '#3a3a3a', '#cf2e2e', '#ff6900', '#fcb900', '#7bdcb5', '#00d084', '#8ed1fc', '#0693e3', '#abb8c3', '#f78da7', '#9b51e0', '#3182ce', '#2b6cb0', '#1e66f5', '#046bd2', '#1b75bc']);

function parseColor(s) {
  s = s.trim().toLowerCase();
  if (s.startsWith('#')) {
    let h = s.slice(1);
    let alpha = 1;
    if (h.length === 4) {
      alpha = parseInt(h[3] + h[3], 16) / 255;
      h = h.slice(0, 3);
    } else if (h.length === 8) {
      alpha = parseInt(h.slice(6), 16) / 255;
      h = h.slice(0, 6);
    }
    const rgb = parseHex(h);
    return rgb && alpha >= 0.5 ? toHex(rgb) : null;
  }
  const nums = (s.match(/-?[\d.]+%?/g) || []).map((x) => x);
  if (s.startsWith('rgb')) {
    if (nums.length < 3) return null;
    const v = nums.slice(0, 3).map((x) => (x.endsWith('%') ? (parseFloat(x) * 255) / 100 : parseFloat(x)));
    const a = nums[3] != null ? (nums[3].endsWith('%') ? parseFloat(nums[3]) / 100 : parseFloat(nums[3])) : 1;
    if (a < 0.5 || v.some((x) => isNaN(x))) return null;
    return toHex(v);
  }
  if (s.startsWith('okl')) {
    if (nums.length < 3) return null;
    const v = nums.slice(0, 3).map((x, i) => (x.endsWith('%') ? parseFloat(x) / (i === 0 ? 100 : 250) : parseFloat(x)));
    const a = nums[3] != null ? (nums[3].endsWith('%') ? parseFloat(nums[3]) / 100 : parseFloat(nums[3])) : 1;
    if (a < 0.5 || v.some((x) => isNaN(x))) return null;
    if (s.startsWith('oklch')) {
      const [L, C, H] = v;
      return oklabToHex(L, C * Math.cos((H * Math.PI) / 180), C * Math.sin((H * Math.PI) / 180));
    }
    return oklabToHex(v[0], v[1], v[2]);
  }
  if (s.startsWith('hsl')) {
    if (nums.length < 3) return null;
    const h = parseFloat(nums[0]);
    const sat = parseFloat(nums[1]) / 100;
    const l = parseFloat(nums[2]) / 100;
    const a = nums[3] != null ? (nums[3].endsWith('%') ? parseFloat(nums[3]) / 100 : parseFloat(nums[3])) : 1;
    if (a < 0.5 || [h, sat, l].some((x) => isNaN(x))) return null;
    return toHex(hslToRgb([h, sat, l]));
  }
  return null;
}

function isNeutral(hex) {
  const [, s, l] = rgbToHsl(parseHex(hex));
  return s < 0.16 || l > 0.94 || l < 0.07;
}

const GENERIC_FONTS = /^(inherit|initial|unset|revert|serif|sans-serif|monospace|cursive|fantasy|system-ui|ui-sans-serif|ui-serif|ui-monospace|-apple-system|blinkmacsystemfont|segoe ui|helvetica neue|helvetica|arial|sans|times new roman|times|georgia|verdana|tahoma|courier new|courier|apple color emoji|segoe ui emoji|segoe ui symbol|noto color emoji|var\(.*|font ?awesome.*|fa-.*|dashicons|icomoon|eicons|slick|swiper-icons|material icons.*|material symbols.*|glyphicons.*|revicons|star|woocommerce|ionicons|themify|feather|bootstrap-icons|lucide)$/i;

// "SourceSansProBold" / "source-sans-pro-regular" -> "Source Sans Pro": self-hosted font faces are often
// named per weight; collapse them to the family so weights don't count as different fonts.
function familyName(f) {
  let s = String(f || '').trim();
  if (!s || /^var\(/.test(s)) return s;
  s = s.replace(/[-_ ]?(ExtraBold|SemiBold|Semibold|DemiBold|ExtraLight|UltraLight|Bold|Regular|Light|Medium|Italic|Black|Thin|Book|Heavy|Roman|Oblique)$/i, '');
  s = s.replace(/[-_ ]?(ExtraBold|SemiBold|Bold|Regular|Light|Medium|Black|Thin)$/i, '');
  if (!/\s/.test(s)) s = s.replace(/[-_]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2');
  return s.replace(/\b[a-z]/g, (c) => c.toUpperCase()).replace(/\s+/g, ' ').trim();
}

function analyseCss(css, bag) {
  const vars = collectVars(css, bag.vars || (bag.vars = {}));
  // rules: selector { decls }
  const ruleRe = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  let count = 0;
  while ((m = ruleRe.exec(css)) && count < 60000) {
    count++;
    const selector = m[1].trim().toLowerCase();
    const decls = m[2];
    const declRe = /(--[\w-]+|[a-z-]+)\s*:\s*([^;]+)/gi;
    let d;
    while ((d = declRe.exec(decls))) {
      const prop = d[1].toLowerCase();
      const value = resolveVars(d[2].trim(), vars);
      // colours
      if (!/^--wp--preset--color--|^--wp-admin|^--bs-(gray|white|black|light|dark|secondary|success|info|warning|danger|red|orange|yellow|green|teal|cyan|indigo|purple|pink)/.test(prop)) {
        const colors = value.match(COLOR_RE);
        if (colors) {
          let w = 0;
          if (/^--.*(primary|brand|accent|main|theme|highlight|key)/.test(prop)) w = 8;
          else if (/^--/.test(prop)) w = 0.6;
          else if (/^background/.test(prop)) w = /btn|button|cta|primary|header|hero|nav/.test(selector) ? 5 : 2.5;
          else if (prop === 'color') w = /a\b|a:|link|btn|button|h1|h2|h3|heading|title/.test(selector) ? 2 : 1;
          else if (/^border/.test(prop)) w = /btn|button/.test(selector) ? 2 : 0.6;
          else if (prop === 'fill' || prop === 'stroke') w = 1.2;
          else if (/shadow|gradient/.test(prop)) w = 0.4;
          else w = 0.3;
          for (const c of colors) {
            const hex = parseColor(c);
            if (!hex) continue;
            const weight = w * (FRAMEWORK_DEFAULTS.has(hex) ? 0.15 : 1);
            bag.colors[hex] = (bag.colors[hex] || 0) + weight;
          }
        }
      }
      // fonts
      if (prop === 'font-family' || prop === 'font') {
        const fam = familyName((prop === 'font' ? (value.split(/\d+(?:px|rem|em|%)?(?:\/[\d.]+\w*)?\s+/).pop() || '') : value)
          .split(',')[0]
          .replace(/["']/g, '')
          .replace(/!important/, '')
          .trim());
        if (fam && !GENERIC_FONTS.test(fam) && fam.length < 40) {
          const heading = /(^|[\s,])h[1-3]\b|heading|title|display/.test(selector);
          const target = heading ? bag.headingFonts : bag.fonts;
          target[fam] = (target[fam] || 0) + (/^(body|html)\b|:root/.test(selector) ? 5 : 1);
        }
      }
      if (/^--.*(font-(body|base|primary|sans|text)|body-font|font-family-base)/.test(prop)) {
        const fam = value.split(',')[0].replace(/["']/g, '').trim();
        if (fam && !GENERIC_FONTS.test(fam)) bag.fonts[fam] = (bag.fonts[fam] || 0) + 4;
      }
      if (/^--.*(font-(heading|display|title)|heading-font)/.test(prop)) {
        const fam = value.split(',')[0].replace(/["']/g, '').trim();
        if (fam && !GENERIC_FONTS.test(fam)) bag.headingFonts[fam] = (bag.headingFonts[fam] || 0) + 4;
      }
      // radius on buttons
      if (prop === 'border-radius' && /btn|button|cta/.test(selector)) {
        const px = /(\d+(?:\.\d+)?)(px|rem|em|%)/.exec(value);
        if (px) {
          let v = parseFloat(px[1]);
          if (px[2] === 'rem' || px[2] === 'em') v *= 16;
          if (px[2] === '%') v = v >= 50 ? 999 : v;
          bag.radii.push(v);
        }
      }
    }
  }
}

function clusterColors(weights) {
  const entries = Object.entries(weights)
    .filter(([hex]) => !isNeutral(hex))
    .sort((a, b) => b[1] - a[1]);
  const clusters = [];
  for (const [hex, w] of entries) {
    const [h, s, l] = rgbToHsl(parseHex(hex));
    const c = clusters.find((k) => {
      const dh = Math.min(Math.abs(k.h - h), 360 - Math.abs(k.h - h));
      return dh < 14 && Math.abs(k.l - l) < 0.14 && Math.abs(k.s - s) < 0.35;
    });
    if (c) c.w += w;
    else clusters.push({ hex, h, s, l, w });
  }
  return clusters.sort((a, b) => b.w - a.w);
}

function parseGoogleFontFamilies(href) {
  const out = [];
  try {
    const u = new URL(href.replace(/&amp;/g, '&'));
    for (const fam of u.searchParams.getAll('family')) {
      for (const part of fam.split('|')) {
        const name = part.split(':')[0].replace(/\+/g, ' ').trim();
        if (name) out.push(name);
      }
    }
  } catch {}
  return out;
}

async function extractBrand(pages, origin, log) {
  const home = pages[0];
  const bag = { colors: {}, fonts: {}, headingFonts: {}, radii: [] };
  log('Extracting brand colours and fonts');

  // Fetch stylesheets first so custom properties declared in one file (e.g. :root in root.css)
  // resolve colours used in another (buttons in elements.css).
  const sheets = [...new Set(pages.flatMap((p) => p.stylesheets || []))]
    .filter((u) => sameSite(u, origin) || /\.(cloudfront|squarespace-cdn|wixstatic|shopify|webflow)\b/.test(u))
    .filter((u) => !/wp-includes|dashicons|font-?awesome|bootstrap(\.min)?\.css|jquery|admin-bar|block-library|woocommerce-(layout|smallscreen)|reset|normali[sz]e/i.test(u))
    .slice(0, 12);
  const cssBodies = [];
  await pool(sheets, 6, async (u) => {
    try {
      const r = await safeFetch(u, { timeoutMs: 12000, accept: 'text/css,*/*;q=0.1' });
      if (r.ok) {
        cssBodies.push(r.body);
        for (const m of r.body.matchAll(/@import\s+url\(["']?([^"')]+fonts\.googleapis\.com[^"')]+)/g)) home.googleFonts.push(m[1]);
      }
    } catch {}
  });
  bag.vars = {};
  for (const css of cssBodies) collectVars(css, bag.vars);
  for (const p of pages) collectVars(p.inlineCss || '', bag.vars);

  // Theme colour + inline css from every page (home weighted by being first).
  for (const p of pages) {
    if (p.themeColor) {
      const hex = parseColor(p.themeColor);
      if (hex) bag.colors[hex] = (bag.colors[hex] || 0) + 12;
    }
    analyseCss(p.inlineCss || '', bag);
  }
  for (const css of cssBodies) analyseCss(css, bag);

  const clusters = clusterColors(bag.colors);
  const colorCandidates = clusters.slice(0, 8).map((c) => c.hex);
  // The primary colour carries white or black button text, so skip pale tints and near-blacks
  // that only work as backgrounds or ink; fall back to the top cluster if nothing qualifies.
  const buttonable = clusters.find((c) => c.l >= 0.18 && c.l <= 0.72 && c.s >= 0.25);
  const primary = (buttonable || clusters[0] || {}).hex || '';
  let accent = '';
  const base = buttonable || clusters[0];
  if (base) {
    const alt = clusters.find((c) => {
      if (c === base) return false;
      const dh = Math.min(Math.abs(c.h - base.h), 360 - Math.abs(c.h - base.h));
      return dh > 28 || Math.abs(c.l - base.l) > 0.25;
    });
    accent = alt ? alt.hex : '';
  }

  const googleFamilies = [...new Set(pages.flatMap((p) => p.googleFonts || []).flatMap(parseGoogleFontFamilies))];
  const rank = (o) => Object.entries(o).sort((a, b) => b[1] - a[1]).map(([k]) => k);
  const bodyFonts = rank(bag.fonts);
  const headingFonts = rank(bag.headingFonts);
  const fontCandidates = [...new Set([...bodyFonts.slice(0, 4), ...headingFonts.slice(0, 3), ...googleFamilies])].slice(0, 8);
  const body = bodyFonts.find((f) => googleFamilies.includes(f)) || bodyFonts[0] || googleFamilies[0] || '';
  const heading = headingFonts.find((f) => f !== body) || googleFamilies.find((f) => f !== body) || '';

  // Logo candidates: JSON-LD logo → header logo images → any logo images → apple-touch-icon → og:image.
  const logos = [];
  for (const p of pages) {
    for (const n of p.jsonld || []) {
      const l = n.logo;
      const url = typeof l === 'string' ? l : l && (l.url || l.contentUrl);
      if (url) logos.push({ url: normUrl(url, p.url), score: 10 });
    }
  }
  for (const l of home.logoImgs || []) logos.push({ url: l.url, score: 6 + l.score });
  for (const p of pages.slice(1)) for (const l of p.logoImgs || []) logos.push({ url: l.url, score: 3 + l.score });
  for (const i of (home.icons || []).sort((a, b) => b.size - a.size)) {
    if (i.kind === 'apple' || i.size >= 96) logos.push({ url: i.url, score: 2 });
  }
  if (home.ogImage) logos.push({ url: home.ogImage, score: 1 });
  const logoCandidates = dedupeBy(logos.filter((l) => l.url).sort((a, b) => b.score - a.score), (l) => l.url).map((l) => l.url).slice(0, 8);
  const avatarCandidates = (home.icons || []).filter((i) => i.kind === 'apple' || i.size >= 96).map((i) => i.url);

  let radius = 14;
  let style = 'soft';
  if (bag.radii.length) {
    const sorted = bag.radii.slice().sort((a, b) => a - b);
    const med = sorted[Math.floor(sorted.length / 2)];
    if (med >= 40) style = 'pill';
    else if (med <= 3) style = 'sharp';
    radius = style === 'pill' ? 18 : style === 'sharp' ? 4 : Math.max(8, Math.min(20, Math.round(med * 1.4)));
  }

  log(`Brand: ${colorCandidates.length} colour candidates, fonts ${fontCandidates.slice(0, 3).join(', ') || 'none detected'}, ${logoCandidates.length} logo candidates`);
  return {
    siteName: home.siteName || '',
    themeColor: home.themeColor || '',
    primary,
    accent,
    colorCandidates,
    logoCandidates,
    avatarCandidates,
    fonts: { body, heading, google: googleFamilies, candidates: fontCandidates },
    radius,
    style,
  };
}

// ---------------------------------------------------------------- main

async function scanSite(inputUrl, log = () => {}, onEvent = () => {}) {
  let start = String(inputUrl || '').trim();
  if (!/^https?:\/\//i.test(start)) start = 'https://' + start;
  start = normUrl(start);
  if (!start) throw new Error('That does not look like a website address');

  log(`Fetching ${start}`);
  const first = await safeFetch(start);
  if (!first.ok) throw new Error(`Homepage returned HTTP ${first.status}`);
  if (!/html/i.test(first.contentType) && !/<html|<body/i.test(first.body)) throw new Error('Homepage is not an HTML page');
  const homeUrl = normUrl(first.url) || start;
  const origin = new URL(homeUrl).origin;
  const home = extractPage(first.body, homeUrl);
  onEvent({ type: 'page', page: { url: homeUrl, title: home.title, group: 'home' } });
  if (home.text.length < 400) {
    log('Homepage looks script-rendered; reading it through a renderer');
    const alt = await jinaText(homeUrl);
    if (alt.length > home.text.length) {
      home.text = clip(alt, TEXT_CAP);
      home.source = 'rendered';
    }
  }

  const navSet = new Set(home.navLinks);
  const internal = home.links.map((l) => l.url).filter((u) => sameSite(u, origin));
  log(`Found ${internal.length} links on the homepage`);
  const sitemap = await fetchSitemap(origin, log).catch(() => []);
  const ranked = rankPages([...internal, ...sitemap], navSet, homeUrl);
  const toFetch = ranked.slice(0, MAX_PAGES - 1);
  log(`Reading ${toFetch.length + 1} pages`);

  const pages = [home];
  const failed = [];
  await pool(toFetch, 4, async (item) => {
    const path = new URL(item.url).pathname;
    log(`Reading ${path}`);
    try {
      const r = await safeFetch(item.url);
      if (!r.ok || !/html/i.test(r.contentType)) {
        failed.push({ url: item.url, status: r.status });
        return;
      }
      const p = extractPage(r.body, normUrl(r.url) || item.url);
      p.group = item.group;
      if (p.text.length < 400) {
        const alt = await jinaText(p.url);
        if (alt.length > p.text.length) {
          p.text = clip(alt, TEXT_CAP);
          p.source = 'rendered';
        }
      }
      pages.push(p);
      onEvent({ type: 'page', page: { url: p.url, title: p.title, group: p.group } });
    } catch (err) {
      failed.push({ url: item.url, error: err.message });
    }
  });
  home.group = 'home';
  // Keep a stable, useful order: home first, then by rank.
  const order = new Map(toFetch.map((x, i) => [x.url, i]));
  pages.sort((a, b) => (a === home ? -1 : b === home ? 1 : (order.get(a.url) ?? 99) - (order.get(b.url) ?? 99)));
  if (failed.length) log(`${failed.length} pages could not be read`);

  const brand = await extractBrand(pages, origin, log);
  onEvent({ type: 'brand', brand });

  // Everything the LLM is allowed to reference.
  const allLinks = dedupeBy(pages.flatMap((p) => p.links), (l) => l.url);
  const social = dedupeBy(pages.flatMap((p) => p.social), (s) => s.platform + s.url);
  const booking = dedupeBy(pages.flatMap((p) => p.booking), (b) => b.url);
  const emails = [...new Set(pages.flatMap((p) => p.emails))];
  const phones = [...new Set(pages.flatMap((p) => p.phones))];
  const images = dedupeBy(pages.flatMap((p) => p.images.map((i) => ({ ...i, page: p.url }))), (i) => i.src).slice(0, 40);

  const result = {
    id: uid('scan_'),
    url: start,
    finalUrl: homeUrl,
    origin,
    fetchedAt: new Date().toISOString(),
    pages: pages.map((p) => ({
      url: p.url,
      group: p.group,
      title: p.title,
      description: p.description,
      ogImage: p.ogImage,
      headings: p.headings,
      text: p.text,
      jsonld: p.jsonld,
      ctas: p.ctas,
      images: p.images,
      emails: p.emails,
      phones: p.phones,
      source: p.source,
    })),
    links: {
      internal: allLinks.filter((l) => sameSite(l.url, origin)).slice(0, 400),
      external: allLinks.filter((l) => !sameSite(l.url, origin)).slice(0, 120),
      social,
      booking,
    },
    contacts: { emails, phones },
    images,
    brand,
    failed,
  };
  log(`Read ${pages.length} pages`);
  return result;
}

module.exports = { scanSite, safeFetch, assertPublicUrl, isPrivateIp, extractPage, parseColor, clusterColors, _test: { rankPages, analyseCss } };
