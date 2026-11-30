'use strict';
// What a visitor, a shop user, or an email/SMS is allowed to see.
// Client-facing surfaces use the agency brand and do not mention BookedLine.

const PLATFORM = {
  name: 'BookedLine',
  logoUrl: '',
  primary: '#4f46e5',
  accent: '#6366f1',
  domain: '',
  hidePlatform: false,
};

function safeColor(value, fallback) {
  return /^#[0-9a-fA-F]{6}$/.test(String(value || '')) ? String(value) : fallback;
}

function safeLogo(url) {
  const s = String(url || '').trim();
  if (!s) return '';
  if (!/^https:\/\/.{1,400}$/i.test(s)) return '';
  return s;
}

function fromAgency(agency) {
  const b = agency?.data?.brand || {};
  return {
    name: String(b.name || agency?.data?.name || 'Your team').slice(0, 80),
    logoUrl: safeLogo(b.logoUrl),
    primary: safeColor(b.primary, PLATFORM.primary),
    accent: safeColor(b.accent, PLATFORM.accent),
    domain: String(b.domain || ''),
    hidePlatform: true,
    agencyId: agency?.id || null,
  };
}

function platform() {
  return { ...PLATFORM };
}

// Shell brand for someone who is logged in.
function forViewer({ user, agency, actingAsShop }) {
  const clientSide = !!actingAsShop || !!user?.data?.agencyId;
  if (clientSide && agency) return fromAgency(agency);
  return platform();
}

function publicBrand(brand) {
  return {
    name: brand.name,
    logoUrl: brand.logoUrl || '',
    primary: brand.primary,
    accent: brand.accent,
    domain: brand.domain || '',
    hidePlatform: !!brand.hidePlatform,
  };
}

function signature(brand, company) {
  if (brand?.hidePlatform && brand.name) return brand.name;
  return company || brand?.name || 'Your shop';
}

function bookingEmail({ brand, company, booking }) {
  const who = signature(brand, company);
  const d = booking?.data || booking || {};
  const subject = `New job for ${company || who}`;
  const lines = [
    `${who} — new booking`,
    '',
    `Customer: ${d.clientName || 'Unknown'}`,
    `Phone: ${d.phone || ''}`,
    `Address: ${d.address || ''}`,
    `Problem: ${d.problem || ''}`,
    `Requested window: ${d.window || ''}`,
    '',
    'Reply YES to the text we sent to confirm this time.',
  ];
  if (!brand?.hidePlatform) lines.push('', 'Sent by BookedLine');
  const text = lines.join('\n');
  const html = `<div style="font-family:Source Sans 3,Segoe UI,sans-serif;color:#14221f;line-height:1.5">
    <p style="margin:0 0 8px;font-weight:700;color:${brand?.primary || PLATFORM.primary}">${escapeHtml(who)}</p>
    <h1 style="font-size:20px;margin:0 0 12px">New job${company ? ` for ${escapeHtml(company)}` : ''}</h1>
    <p><strong>Customer:</strong> ${escapeHtml(d.clientName || 'Unknown')}<br>
    <strong>Phone:</strong> ${escapeHtml(d.phone || '')}<br>
    <strong>Address:</strong> ${escapeHtml(d.address || '')}<br>
    <strong>Problem:</strong> ${escapeHtml(d.problem || '')}<br>
    <strong>Requested window:</strong> ${escapeHtml(d.window || '')}</p>
    <p>Reply YES to the text message to confirm this time.</p>
    ${brand?.hidePlatform ? '' : '<p style="color:#5c6b66;font-size:13px">Sent by BookedLine</p>'}
  </div>`;
  return { subject, text, html, fromName: who };
}

function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

module.exports = { PLATFORM, safeColor, safeLogo, fromAgency, platform, forViewer, publicBrand, signature, bookingEmail };
