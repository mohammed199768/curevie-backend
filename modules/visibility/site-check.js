/**
 * Reads every page the patient site lists in its sitemap, as a search engine would, and reports what it finds.
 * Only that one site is ever requested: addresses from the sitemap are reduced to their path first.
 */
const MAX_PAGES = 500;
const PARALLEL = 6;
const TIMEOUT_MS = 15_000;

const decode = (text) => text
  .replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const attribute = (tag, name) => decode(tag.match(new RegExp(`\\s${name}="([^"]*)"`, 'i'))?.[1] ?? '');
const tags = (html, name) => html.match(new RegExp(`<${name}\\b[^>]*>`, 'gi')) ?? [];

function inspectPage(html, headers, pageUrl) {
  const metas = tags(html, 'meta');
  const meta = (name) => metas.filter((tag) => attribute(tag, 'name') === name).map((tag) => attribute(tag, 'content'));
  const links = tags(html, 'link');
  const title = decode(html.match(/<title>([^<]*)<\/title>/)?.[1] ?? '');
  const canonical = links.filter((tag) => attribute(tag, 'rel') === 'canonical').map((tag) => attribute(tag, 'href'));
  const languages = links.map((tag) => attribute(tag, 'hreflang')).filter(Boolean);

  const problems = [];
  if (!title) problems.push('NO_TITLE');
  if (!meta('description')[0]) problems.push('NO_DESCRIPTION');
  if (/noindex/i.test(`${meta('robots').join(' ')} ${headers.get('x-robots-tag') ?? ''}`)) problems.push('NOINDEX');
  if (canonical[0] !== pageUrl) problems.push('WRONG_CANONICAL');
  if (!languages.includes('ar') || !languages.includes('en')) problems.push('MISSING_LANGUAGE');
  for (const [, json] of html.matchAll(/<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)) {
    try {
      JSON.parse(json);
    } catch {
      problems.push('BROKEN_STRUCTURED_DATA');
    }
  }
  return { title, problems };
}

async function checkSite(origin) {
  const load = (path) => fetch(origin + path, { redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) });
  const sitemapResponse = await load('/sitemap.xml');
  const sitemap = sitemapResponse.ok ? await sitemapResponse.text() : '';
  const robotsResponse = await load('/robots.txt');
  const robots = robotsResponse.ok ? await robotsResponse.text() : '';

  const paths = [...new Set([...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map(([, url]) => new URL(decode(url)).pathname))];
  const pages = [];
  const queue = paths.slice(0, MAX_PAGES);
  await Promise.all(Array.from({ length: PARALLEL }, async () => {
    for (let path = queue.pop(); path !== undefined; path = queue.pop()) {
      try {
        const response = await load(path);
        const html = await response.text();
        pages.push(response.status === 200
          ? { path, status: 200, ...inspectPage(html, response.headers, origin + path) }
          : { path, status: response.status, title: '', problems: ['NOT_OPENING'] });
      } catch {
        pages.push({ path, status: 0, title: '', problems: ['NOT_OPENING'] });
      }
    }
  }));

  const firstWithTitle = new Map();
  for (const page of pages.sort((a, b) => a.path.localeCompare(b.path))) {
    if (!page.title) continue;
    if (firstWithTitle.has(page.title)) page.problems.push('REPEATED_TITLE');
    else firstWithTitle.set(page.title, page.path);
  }

  return {
    checked_at: new Date().toISOString(),
    origin,
    sitemap_ok: paths.length > 0,
    robots_ok: /^sitemap:/im.test(robots) && !/^disallow:\s*\/\s*$/im.test(robots),
    total_in_sitemap: paths.length,
    pages,
  };
}

module.exports = { checkSite, inspectPage };
