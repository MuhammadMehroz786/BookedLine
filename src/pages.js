'use strict';
// Marketing pages: one shared layout (nav + footer) wrapped around each page body in site/pages/.
// A page file starts with <!-- title: ... --> and <!-- description: ... --> comments.

const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, '..', 'site');
const ROUTES = {
  '/': 'home',
  '/product': 'product',
  '/shops': 'shops',
  '/agencies': 'agencies',
  '/solar': 'solar',
  '/pricing': 'pricing',
  '/faq': 'faq',
};
// Sub-pages that should also highlight their parent dropdown in the nav.
const SECTION = { shops: 'solutions', agencies: 'solutions', solar: 'solutions' };
const cache = new Map();

function meta(src, key) {
  const m = src.match(new RegExp('<!--\\s*' + key + ':\\s*([\\s\\S]*?)-->'));
  return m ? m[1].trim() : '';
}

function render(name) {
  if (process.env.NODE_ENV === 'production' && cache.has(name)) return cache.get(name);
  const layout = fs.readFileSync(path.join(DIR, 'layout.html'), 'utf8');
  const page = fs.readFileSync(path.join(DIR, 'pages', name + '.html'), 'utf8');
  const body = page.replace(/<!--\s*(title|description):[\s\S]*?-->\s*/g, '');
  const html = layout
    .replace('{{title}}', () => meta(page, 'title'))
    .replace('{{description}}', () => meta(page, 'description'))
    .replace('{{page}}', () => name)
    .replace('{{body}}', () => body)
    .split(`data-nav="${name}"`).join(`data-nav="${name}" aria-current="page"`)
    .split(`data-nav="${SECTION[name] || '-'}"`).join(`data-nav="${SECTION[name]}" aria-current="true"`);
  cache.set(name, html);
  return html;
}

module.exports = { ROUTES, render };
