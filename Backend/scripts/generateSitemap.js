/**
 * Generates Frontend/public/robots.txt and Frontend/public/sitemap.xml.
 *
 * Run from the Backend directory (it needs Backend/.env for MONGODB_URL):
 *   node scripts/generateSitemap.js
 *
 * Writes into Frontend/public/ so every subsequent `npm run build` carries the
 * files, and also copies them straight into Frontend/dist/ when that exists, so
 * the change is live without a rebuild.
 *
 * Re-run it after adding products, otherwise the sitemap goes stale.
 */
require('dotenv').config();
const mongoose = require('mongoose');
const fs = require('fs');
const path = require('path');

const SITE = process.env.FRONTEND_URL || 'https://piscesshoes.in';

// Public, indexable routes. Anything behind login or tied to one user is left
// out here AND disallowed in robots.txt below.
const STATIC_ROUTES = [
  ['/', '1.0', 'daily'],
  ['/all-products', '0.9', 'daily'],
  ['/categories', '0.8', 'weekly'],
  ['/crazy-deals', '0.8', 'daily'],
  ['/top-selection', '0.7', 'weekly'],
  ['/about-us', '0.4', 'monthly'],
  ['/support', '0.4', 'monthly'],
  ['/privacy', '0.3', 'yearly'],
  ['/terms', '0.3', 'yearly'],
  ['/return-exchange-policy', '0.3', 'yearly'],
];

// Private / duplicate / infinite-space routes kept out of search engines.
const DISALLOW = [
  '/cart', '/wishlist', '/orders', '/profile', '/account', '/settings',
  '/wallet', '/coupons', '/refer', '/r/', '/login', '/review-order',
  '/order-success', '/order-details/', '/track-order/', '/saved-addresses',
  '/search', '/similar-products', '/studio',
];

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

(async () => {
  await mongoose.connect(process.env.MONGODB_URL);
  const Product = require(path.join(__dirname, '..', 'Models', 'Product'));

  // Only live products: an unapproved product 404s or renders empty, and
  // crawlers penalise a sitemap full of dead URLs.
  const products = await Product.find({ status: 'Approved' })
    .select('_id updatedAt')
    .lean();

  const today = new Date().toISOString().split('T')[0];
  const urls = [];

  for (const [loc, priority, freq] of STATIC_ROUTES) {
    urls.push(
      `  <url>\n    <loc>${esc(SITE + loc)}</loc>\n    <lastmod>${today}</lastmod>\n` +
      `    <changefreq>${freq}</changefreq>\n    <priority>${priority}</priority>\n  </url>`
    );
  }

  for (const p of products) {
    const lastmod = (p.updatedAt ? new Date(p.updatedAt) : new Date()).toISOString().split('T')[0];
    urls.push(
      `  <url>\n    <loc>${esc(`${SITE}/product/${p._id}`)}</loc>\n    <lastmod>${lastmod}</lastmod>\n` +
      `    <changefreq>weekly</changefreq>\n    <priority>0.8</priority>\n  </url>`
    );
  }

  const sitemap =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>\n`;

  const robots =
    `# robots.txt for ${SITE}\n` +
    `User-agent: *\n` +
    `Allow: /\n\n` +
    `# Private, per-user or infinite-space routes — no value in the index.\n` +
    DISALLOW.map((d) => `Disallow: ${d}`).join('\n') + '\n\n' +
    `# Internal APIs and uploads.\n` +
    `Disallow: /api/\n` +
    `Disallow: /uploads/\n\n` +
    `Sitemap: ${SITE}/sitemap.xml\n`;

  const publicDir = path.join(__dirname, '..', '..', 'Frontend', 'public');
  const distDir = path.join(__dirname, '..', '..', 'Frontend', 'dist');

  for (const dir of [publicDir, distDir]) {
    if (!fs.existsSync(dir)) { console.log(`skipped (missing): ${dir}`); continue; }
    fs.writeFileSync(path.join(dir, 'sitemap.xml'), sitemap);
    fs.writeFileSync(path.join(dir, 'robots.txt'), robots);
    console.log(`wrote robots.txt + sitemap.xml -> ${dir}`);
  }

  console.log(`sitemap URLs: ${urls.length} (${STATIC_ROUTES.length} static + ${products.length} products)`);
  await mongoose.disconnect();
})().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });
