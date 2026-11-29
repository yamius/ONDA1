/**
 * Post-build prerender using renderToString + JSDOM (no Puppeteer).
 * Works in Replit and any Node environment — no Chrome/system libs required.
 * Meta tags (title, description, og:*) are injected at build time for SEO.
 * Output: dist/index.html for /, dist/route/index.html for each route (Express-friendly).
 */
import React from 'react'
import { JSDOM } from 'jsdom'
import { renderToString } from 'react-dom/server'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'fs'
import { resolveFactsDeep, type FactLang } from '../src/data/science/facts'
import { SCIENCE_INDEX, SCIENCE_KINDS, SCIENCE_LANGS } from '../src/generated/science-pages'
import { PSYCH_HUB, PSYCH_HUB_LANGS, PSYCH_PAGES, psychLangsOf, psychPath } from '../src/lib/psych'
import { execSync, spawn } from 'child_process'
import { cpus, totalmem } from 'os'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { createApp } from '../src/entry-server'
import i18n, {
  SUPPORTED_LANGS,
  ARTICLES_ONLY_LANGS,
  LOCALIZED_PAGES,
  langFromPath,
  stripLangPrefix,
  localizedPathFor,
  isPageLocalizedFor,
  metricPathFor,
  levelPathFor,
  parseMetricRoute,
  parseLevelRoute,
  parsePartRoute,
  type Lang,
} from '../src/i18n'
import { glossaryCardPath, glossaryCardAlt } from '../src/data/glossary-cards'
import { getPrerenderRoutes, LOCALIZED_ROUTE_SET, LOCALIZED_METRIC_ROUTE_SET, LOCALIZED_LEVEL_ROUTE_SET, LOCALIZED_PART_ROUTE_SET, LOCALIZED_ARTICLE_ROUTE_SET, LOCALIZED_REVIEW_ROUTE_SET, LOCALIZED_GLOSSARY_ROUTE_SET, articleLocalizedLangs, reviewLocalizedLangs, roundupLocalizedLangs, LOCALIZED_ROUNDUP_ROUTE_SET, glossaryLocalizedLangs, REVIEW_PILOT_LANGS, GLOSSARY_INDEX_LANGS, connectDeviceLangs } from './prerender-routes'
import { CONNECT_DEVICES as CONNECT_DEVICE_LIST } from '../src/data/connect-devices'
import { SERP_OVERRIDES } from '../src/data/serp-overrides'
import { getMetaForRoute, injectMetaIntoHtml, truncateForBudget, clampTitleToIdeal, TITLE_MAX, DESC_MAX } from './meta-inject'
import { getReviewBySlug, getComparisonBySlug } from '../src/data/reviews'
import { ARTICLE_TOPIC_HUBS } from '../src/data/article-topics'
import { hubLangs } from '../src/data/article-topic-listing'

const __dirname = dirname(fileURLToPath(import.meta.url))
const projectRoot = join(__dirname, '..')
const distDir = join(projectRoot, 'dist')

const allRoutes = getPrerenderRoutes()

/**
 * Parallel prerender. renderToString + JSDOM is single-threaded and ~100 routes/min, so the full site takes ~30 min in
 * one process. Without PRERENDER_SHARD, this process becomes a coordinator: it starts PRERENDER_JOBS child processes
 * (default: one per CPU — the coordinator only waits — limited by memory at ~1.5 GB each, max 6; a shard peaks ~0.6 GB), each rendering every N-th route (PRERENDER_SHARD="i/N"), waits for all,
 * then runs the site-wide steps (sitemap, feeds, llms.txt…) once. PRERENDER_JOBS=1 keeps the old single-process path.
 */
const SHARD = process.env.PRERENDER_SHARD
const JOBS = Math.max(1, Number(process.env.PRERENDER_JOBS) || Math.min(6, cpus().length, Math.floor(totalmem() / 1.5e9)))
if (!SHARD && JOBS > 1) {
  console.log(`[prerender] parallel — ${allRoutes.length} routes in ${JOBS} processes`)
  const t0 = Date.now()
  const codes = await Promise.all(
    Array.from({ length: JOBS }, (_, i) =>
      new Promise<number>((resolve) => {
        const child = spawn(process.execPath, [...process.execArgv, ...process.argv.slice(1)], {
          env: { ...process.env, PRERENDER_SHARD: `${i}/${JOBS}` },
          stdio: 'inherit',
        })
        child.on('exit', (code) => resolve(code ?? 1))
        child.on('error', () => resolve(1))
      }),
    ),
  )
  if (codes.some((c) => c !== 0)) {
    console.error(`[prerender] a shard failed (exit codes ${codes.join(', ')})`)
    process.exit(1)
  }
  console.log(`[prerender] all shards done in ${Math.round((Date.now() - t0) / 1000)}s`)
  runSiteWideSteps()
  process.exit(0)
}
const [shardIndex, shardCount] = SHARD ? SHARD.split('/').map(Number) : [0, 1]
// PRERENDER_FILTER (regex) limits the run to matching routes — for timing / A-B checks only.
const routeFilter = process.env.PRERENDER_FILTER ? new RegExp(process.env.PRERENDER_FILTER) : null
const filteredRoutes = routeFilter ? allRoutes.filter((r) => routeFilter.test(r)) : allRoutes
const routes = shardCount > 1 ? filteredRoutes.filter((_r, i) => i % shardCount === shardIndex) : filteredRoutes
const SHARD_LABEL = shardCount > 1 ? ` [${shardIndex + 1}/${shardCount}]` : ''

/**
 * Routes that must ship with NO third-party script (privacy — task 76). Baseline reads a person's
 * own Health figures from the URL fragment; a tag that sends location.href would leak them. Kept in
 * sync with the routes rendered outside Layout in main.tsx / entry-server.tsx.
 */
const SCRIPT_FREE_ROUTES = new Set<string>(['/tools/baseline', '/connect/apple-health/file', ...SUPPORTED_LANGS.filter((l) => l !== 'en').map((l) => `/${l}/tools/baseline`)])

// ── Build/version beacon ─────────────────────────────────────────────
// Stamp the real built commit + UTC build time into every page's <head>,
// so the live build is verifiable in a single fetch (curl | grep
// onda-build-commit). The SHA comes from the host's git env when present
// (Vercel/Cloudflare/Netlify/GitHub), else from git at build time — it can
// only ever reflect what was actually built, never a hand-typed value.
const BUILD_COMMIT =
  (
    process.env.VERCEL_GIT_COMMIT_SHA ||
    process.env.CF_PAGES_COMMIT_SHA ||
    process.env.COMMIT_REF ||
    process.env.GITHUB_SHA ||
    ''
  ).slice(0, 7) ||
  (() => {
    try {
      return execSync('git rev-parse --short HEAD', { cwd: projectRoot }).toString().trim()
    } catch {
      // in-process git failed (some Replit build envs) — try the file written
      // by scripts/write-build-sha.mjs at build start before giving up.
      try {
        const s = readFileSync(join(projectRoot, '.build-sha'), 'utf-8').trim().slice(0, 12)
        if (s) return s
      } catch {
        /* no file either */
      }
      return 'unknown'
    }
  })()
const BUILD_TIME = new Date().toISOString()
const buildBeacon =
  `<meta name="onda-build-commit" content="${BUILD_COMMIT}">\n` +
  `    <meta name="onda-build-time" content="${BUILD_TIME}">\n` +
  `    <script>console.info('onda build','${BUILD_COMMIT}','${BUILD_TIME}')</script>\n  `
const template = readFileSync(join(distDir, 'index.html'), 'utf-8').replace(
  '</head>',
  `  ${buildBeacon}</head>`,
)
console.log(`[prerender] build beacon — commit ${BUILD_COMMIT}, time ${BUILD_TIME}`)

;(globalThis as Record<string, unknown>).React = React

const SITE_URL = 'https://onda-life.com'

interface PageMeta { title: string; description: string; ogImageAlt: string }
interface BioMetricSection {
  heading?: string
  body?: string
  bullets?: { label: string; text: string }[]
  highlight?: string
}
interface BioMetricFile {
  ui: { metaDescriptionTpl: string }
  metrics: Record<string, { title: string; shortTitle: string; sections?: BioMetricSection[] }>
}

// Load every localized namespace for every language so prerender can swap meta
// per (page, language) without doing async i18n during render.
const localesDir = join(projectRoot, 'public', 'locales')

// Register every locale namespace on the shared i18n instance before any
// renderToString call. The client bundle only ships the 'home' namespace
// eagerly and loads the rest on demand (ensureNamespace in i18n.ts); the SSR
// path needs them all up front, so the prerender process loads them from disk.
for (const lng of readdirSync(localesDir)) {
  let nsFiles: string[]
  try {
    nsFiles = readdirSync(join(localesDir, lng))
  } catch {
    continue
  }
  for (const nsFile of nsFiles) {
    if (!nsFile.endsWith('.json')) continue
    const data = resolveFactsDeep(JSON.parse(readFileSync(join(localesDir, lng, nsFile), 'utf-8')), `locales/${lng}/${nsFile}`, lng as FactLang)
    i18n.addResourceBundle(lng, nsFile.slice(0, -5), data, true, true)
  }
}

const localizedMeta: Record<string, Record<Lang, PageMeta>> = {}
for (const [, ns] of Object.entries(LOCALIZED_PAGES)) {
  const byLang: Record<Lang, PageMeta> = {} as Record<Lang, PageMeta>
  for (const lang of SUPPORTED_LANGS) {
    const file = JSON.parse(readFileSync(join(localesDir, lang, `${ns}.json`), 'utf-8')) as { meta: PageMeta }
    byLang[lang] = file.meta
  }
  localizedMeta[ns] = byLang
}

// Bio metric translations per language (for /bio/:metric pages).
const bioMetricByLang: Record<Lang, BioMetricFile> = {} as Record<Lang, BioMetricFile>
for (const lang of SUPPORTED_LANGS) {
  bioMetricByLang[lang] = JSON.parse(readFileSync(join(localesDir, lang, 'bio-metric.json'), 'utf-8')) as BioMetricFile
}

interface LevelFile {
  ui: { metaTitleTpl: string }
  levels: Record<string, { name: string; metaDescription?: string; subtitle?: string }>
}
// Level translations per language (for /level/:n pages).
const levelByLang: Record<Lang, LevelFile> = {} as Record<Lang, LevelFile>
for (const lang of SUPPORTED_LANGS) {
  levelByLang[lang] = JSON.parse(readFileSync(join(localesDir, lang, 'level.json'), 'utf-8')) as LevelFile
}

interface PartFile {
  parts?: Record<string, { metaDescription?: string; subtitle?: string }>
}

/**
 * Subset of the per-locale articles.json shape we read at prerender time.
 * Keys are article slugs; values carry the localised title + description
 * we splice into <title>, og:title and meta description when prerendering
 * the localised /<lang>/articles/<slug> URL.
 */
interface ArticlesFile {
  breadcrumb?: { home?: string; current?: string }
  bodies?: Record<string, { title?: string; description?: string; howToSteps?: { name: string; text: string }[]; faq?: { q: string; a: string }[]; faqSchema?: { q: string; a: string }[]; imageAlt?: string }>
}

/**
 * Localised article pages inherit the EN page's JSON-LD from meta-inject. Left
 * as-is it describes an ENGLISH article (headline, HowTo, FAQ, breadcrumb) on a
 * German/Spanish/… URL — a language mismatch for Google and for AI engines that
 * quote structured data. This pass rewrites it to match the visible page:
 *  - TechArticle: localised headline/description/url + inLanguage
 *  - HowTo: localised steps when the translation has them, otherwise dropped
 *  - FAQPage: localised from bodies.<slug>.faq (rendered visibly on the page);
 *    dropped when no translation exists — never mark up invisible EN Q&A
 *  - BreadcrumbList: localised names/URLs (topic hubs are EN-only, so skipped)
 */
function localizeArticleJsonLd(html: string, lang: Lang, slug: string, url: string): string {
  const file = articlesByLang[lang]
  const body = file.bodies?.[slug]
  if (!body?.title) return html
  const home = `${SITE_URL}/${lang}`
  const library = `${SITE_URL}/${lang}/articles`
  return html.replace(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g, (whole, json: string) => {
    let data: Record<string, unknown>
    try { data = JSON.parse(json) } catch { return whole }
    const type = data['@type']
    if (type === 'FAQPage') {
      // faqSchema: Q&A that IS the visible body (e.g. hrv-questions-answered) — schema only.
      const faqList = body.faq?.length ? body.faq : body.faqSchema
      if (!faqList?.length) return ''
      data.inLanguage = lang
      if (data.url) data.url = url
      data.mainEntity = faqList.map((f) => ({ '@type': 'Question', name: f.q, acceptedAnswer: { '@type': 'Answer', text: f.a } }))
      return `<script type="application/ld+json">${JSON.stringify(data)}</script>`
    }
    if (type === 'TechArticle' || type === 'Article' || type === 'BlogPosting') {
      data.headline = body.title
      if (body.description) data.description = body.description
      data.url = url
      if (typeof data['@id'] === 'string') data['@id'] = `${url}#article`
      data.inLanguage = lang
      if (body.imageAlt && data.image && typeof data.image === 'object') (data.image as Record<string, unknown>).description = body.imageAlt
      if (data.mainEntityOfPage && typeof data.mainEntityOfPage === 'object') (data.mainEntityOfPage as Record<string, unknown>)['@id'] = url
      else if (data.mainEntityOfPage) data.mainEntityOfPage = url
    } else if (type === 'HowTo') {
      if (!body.howToSteps?.length) return ''
      data.name = body.title
      if (body.description) data.description = body.description
      data.inLanguage = lang
      data.step = body.howToSteps.map((st, i) => ({ '@type': 'HowToStep', position: i + 1, name: st.name, text: st.text, url: `${url}#step-${i + 1}` }))
    } else if (type === 'BreadcrumbList') {
      data.itemListElement = [
        { '@type': 'ListItem', position: 1, name: file.breadcrumb?.home ?? 'Home', item: home },
        { '@type': 'ListItem', position: 2, name: file.breadcrumb?.current ?? 'Articles', item: library },
        { '@type': 'ListItem', position: 3, name: body.title, item: url },
      ]
    } else {
      return whole
    }
    return `<script type="application/ld+json">${JSON.stringify(data)}</script>`
  })
}
const articlesByLang: Record<Lang, ArticlesFile> = {} as Record<Lang, ArticlesFile>
for (const lang of SUPPORTED_LANGS) {
  articlesByLang[lang] = resolveFactsDeep(JSON.parse(readFileSync(join(localesDir, lang, 'articles.json'), 'utf-8')), `locales/${lang}/articles.json`, lang as FactLang) as ArticlesFile
}

/** Parse /<lang>/articles/<slug> or /articles/<slug> into {lang, slug}. */
function parseArticleRoute(route: string): { lang: Lang; slug: string } | null {
  const m = route.match(/^(?:\/(en|es|ru|uk|zh|de|fr|it|nl|ja|pl|pt))?\/articles\/([^/]+)$/)
  if (!m) return null
  return { lang: ((m[1] as Lang) ?? 'en'), slug: m[2] }
}

function articleUrlFor(slug: string, lang: Lang): string {
  return lang === 'en' ? `${SITE_URL}/articles/${slug}` : `${SITE_URL}/${lang}/articles/${slug}`
}

/** Hreflang cluster for an article — only includes languages with a localised URL. */
function buildHreflangLinksForArticle(slug: string, langs: readonly string[]): string {
  const tags: string[] = []
  for (const lang of langs) {
    tags.push(`<link rel="alternate" hreflang="${lang}" href="${articleUrlFor(slug, lang as Lang)}">`)
  }
  tags.push(`<link rel="alternate" hreflang="x-default" href="${articleUrlFor(slug, 'en')}">`)
  return tags.join('\n  ')
}

/**
 * Subset of the per-locale reviews.json shape read at prerender time.
 * Carries the localised SEO description for review pages, plus the
 * hub intro and per-comparison title/description.
 */
interface ReviewsFile {
  hub?: { h1?: string; intro?: string }
  methodology?: { h1?: string; intro?: string }
  ui?: { metaReviewTitle?: string }
  bodies?: Record<string, { description?: string; faq?: { q: string; a: string }[] }>
  comparisons?: Record<string, { title?: string; description?: string }>
  headToHeads?: Record<string, { title?: string; description?: string; faq?: { q: string; a: string }[] }>
  categoryHubs?: Record<string, { h1?: string; intro?: string; description?: string }>
}
const reviewsByLang: Record<Lang, ReviewsFile> = {} as Record<Lang, ReviewsFile>
for (const lang of SUPPORTED_LANGS) {
  reviewsByLang[lang] = resolveFactsDeep(JSON.parse(readFileSync(join(localesDir, lang, 'reviews.json'), 'utf-8')), `locales/${lang}/reviews.json`, lang as FactLang) as ReviewsFile // {{score:}} in FAQ JSON-LD
}

/** Localized review/h2h FAQPage: rewrite the EN one to the translated Q&A, drop it when
 *  there is no translation, and add one when the page had none but a translation exists. */
/** Clean end for a subtitle cut at a character budget: drop the partial last
 *  word, anything from an unclosed "(", and trailing short function words
 *  ("im", "от", "de"…) so the title never ends mid-phrase. */
function tidyCut(s: string): string {
  let t = s.replace(/\s+\S*$/, '')
  if (t.lastIndexOf('(') > t.lastIndexOf(')')) t = t.slice(0, t.lastIndexOf('('))
  for (let i = 0; i < 3; i++) t = t.replace(/[\s,;:–—-]+$/, '').replace(/\s+\S{1,3}$/u, '')
  return t.replace(/[\s,;:–—-]+$/, '')
}

const GLOSSARY_SUFFIX: Record<string, string> = {
  es: 'Glosario ONDA Life', ru: 'Глоссарий ONDA Life', uk: 'Глосарій ONDA Life', zh: 'ONDA Life 术语表',
  de: 'ONDA Life Glossar', fr: 'Glossaire ONDA Life', it: 'Glossario ONDA Life', nl: 'ONDA Life woordenlijst',
  ja: 'ONDA Life 用語集', pl: 'Słownik ONDA Life', pt: 'Glossário ONDA Life',
}

function localizeFaqJsonLd(html: string, lang: string, url: string, faq?: { q: string; a: string }[]): string {
  let found = false
  let out = html.replace(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g, (whole, json: string) => {
    let data: Record<string, unknown>
    try { data = JSON.parse(json) } catch { return whole }
    if (data['@type'] !== 'FAQPage') return whole
    found = true
    if (!faq?.length) return ''
    data.inLanguage = lang
    data.mainEntity = faq.map((f) => ({ '@type': 'Question', name: f.q, acceptedAnswer: { '@type': 'Answer', text: f.a } }))
    return `<script type="application/ld+json">${JSON.stringify(data)}</script>`
  })
  if (!found && faq?.length) {
    const data = {
      '@context': 'https://schema.org',
      '@type': 'FAQPage',
      url,
      inLanguage: lang,
      mainEntity: faq.map((f) => ({ '@type': 'Question', name: f.q, acceptedAnswer: { '@type': 'Answer', text: f.a } })),
    }
    out = out.replace('</head>', `  <script type="application/ld+json">${JSON.stringify(data)}</script>
</head>`)
  }
  return out
}

type ReviewKind = 'hub' | 'methodology' | 'review' | 'comparison' | 'headToHead'

/** Parse a review hub / methodology / review / comparison route into {lang, kind, slug}. */
function parseReviewRoute(
  route: string,
): { lang: Lang; kind: ReviewKind; slug: string } | null {
  let m = route.match(/^(?:\/(en|es|ru|uk|zh|de|fr|it|nl|ja|pl|pt))?\/reviews$/)
  if (m) return { lang: ((m[1] as Lang) ?? 'en'), kind: 'hub', slug: '' }
  m = route.match(/^(?:\/(en|es|ru|uk|zh|de|fr|it|nl|ja|pl|pt))?\/reviews\/methodology$/)
  if (m) return { lang: ((m[1] as Lang) ?? 'en'), kind: 'methodology', slug: '' }
  m = route.match(/^(?:\/(en|es|ru|uk|zh|de|fr|it|nl|ja|pl|pt))?\/reviews\/compare\/([^/]+)$/)
  if (m) return { lang: ((m[1] as Lang) ?? 'en'), kind: 'comparison', slug: m[2] }
  m = route.match(/^(?:\/(en|es|ru|uk|zh|de|fr|it|nl|ja|pl|pt))?\/reviews\/vs\/([^/]+)$/)
  if (m) return { lang: ((m[1] as Lang) ?? 'en'), kind: 'headToHead', slug: m[2] }
  m = route.match(/^(?:\/(en|es|ru|uk|zh|de|fr|it|nl|ja|pl|pt))?\/reviews\/([^/]+)$/)
  if (m) return { lang: ((m[1] as Lang) ?? 'en'), kind: 'review', slug: m[2] }
  return null
}

function reviewUrlFor(kind: ReviewKind, slug: string, lang: Lang): string {
  const base =
    kind === 'hub' ? '/reviews'
    : kind === 'methodology' ? '/reviews/methodology'
    : kind === 'comparison' ? `/reviews/compare/${slug}`
    : kind === 'headToHead' ? `/reviews/vs/${slug}`
    : `/reviews/${slug}`
  return lang === 'en' ? `${SITE_URL}${base}` : `${SITE_URL}/${lang}${base}`
}

/** Hreflang cluster for a review/comparison — only languages with a localised URL. */
function buildHreflangLinksForReview(
  kind: ReviewKind,
  slug: string,
  langs: readonly string[],
): string {
  const tags: string[] = []
  for (const lang of langs) {
    tags.push(`<link rel="alternate" hreflang="${lang}" href="${reviewUrlFor(kind, slug, lang as Lang)}">`)
  }
  tags.push(`<link rel="alternate" hreflang="x-default" href="${reviewUrlFor(kind, slug, 'en')}">`)
  return tags.join('\n  ')
}

/** Subset of public/locales/<lang>/glossary.json read at prerender time. */
interface GlossaryFile {
  meta?: { title?: string; description?: string }
  bodies?: Record<string, { title?: string; shortDescription?: string }>
}
const glossaryByLang: Record<Lang, GlossaryFile> = {} as Record<Lang, GlossaryFile>
for (const lang of SUPPORTED_LANGS) {
  glossaryByLang[lang] = resolveFactsDeep(JSON.parse(readFileSync(join(localesDir, lang, 'glossary.json'), 'utf-8')), `locales/${lang}/glossary.json`, lang as FactLang) as GlossaryFile
}

/** Parse a glossary index / term route into {lang, kind, slug}. */
function parseGlossaryRoute(
  route: string,
): { lang: Lang; kind: 'index' | 'term'; slug: string } | null {
  let m = route.match(/^(?:\/(en|es|ru|uk|zh|de|fr|it|nl|ja|pl|pt))?\/glossary$/)
  if (m) return { lang: ((m[1] as Lang) ?? 'en'), kind: 'index', slug: '' }
  m = route.match(/^(?:\/(en|es|ru|uk|zh|de|fr|it|nl|ja|pl|pt))?\/glossary\/([^/]+)$/)
  if (m) return { lang: ((m[1] as Lang) ?? 'en'), kind: 'term', slug: m[2] }
  return null
}
function glossaryUrlFor(kind: 'index' | 'term', slug: string, lang: Lang): string {
  const base = kind === 'index' ? '/glossary' : `/glossary/${slug}`
  return lang === 'en' ? `${SITE_URL}${base}` : `${SITE_URL}/${lang}${base}`
}
/** Hreflang cluster for a glossary index/term — only languages with a localised URL. */
function buildHreflangLinksForGlossary(
  kind: 'index' | 'term',
  slug: string,
  langs: readonly string[],
): string {
  const tags: string[] = []
  for (const lang of langs) {
    tags.push(`<link rel="alternate" hreflang="${lang}" href="${glossaryUrlFor(kind, slug, lang as Lang)}">`)
  }
  tags.push(`<link rel="alternate" hreflang="x-default" href="${glossaryUrlFor(kind, slug, 'en')}">`)
  return tags.join('\n  ')
}

// Part translations per language. The `parts` block is empty for languages
// whose body content hasn't been translated yet — we use this presence check
// to decide whether to apply localized meta + hreflang or fall back to EN.
/** ONDA guides translations (public/locales/<lang>/onda-guides.json). */
const guidesByLang: Partial<Record<Lang, { roundups?: Record<string, { title?: string; description?: string; faq?: { q: string; a: string }[] }> }>> = {}
for (const lang of SUPPORTED_LANGS) {
  try { guidesByLang[lang] = JSON.parse(readFileSync(join(localesDir, lang, 'onda-guides.json'), 'utf-8')) } catch { /* none */ }
}

const partByLang: Record<Lang, PartFile> = {} as Record<Lang, PartFile>
for (const lang of SUPPORTED_LANGS) {
  partByLang[lang] = JSON.parse(readFileSync(join(localesDir, lang, 'part.json'), 'utf-8')) as PartFile
}

/** Languages (incl. EN) for which a part has fully translated body content. */
function partLangsWithTranslation(slug: string): Lang[] {
  const out: Lang[] = ['en']
  for (const lang of SUPPORTED_LANGS) {
    if (lang === 'en') continue
    if (partByLang[lang].parts && partByLang[lang].parts![slug]) out.push(lang)
  }
  return out
}

function pageUrlFor(basePath: string, lang: Lang): string {
  return `${SITE_URL}${localizedPathFor(basePath, lang)}`.replace(/\/+$/, '') || SITE_URL
}

/**
 * Custom-localized pages: consumer pages localized via TS-map overlays
 * (product-i18n / faq-i18n / tools-i18n) rather than LOCALIZED_PAGES, because
 * they don't have full 5-language JSON namespaces. Pilot langs only (en/ru/es);
 * their /<lang>/<path> routes exist explicitly in the router + prerender list.
 * Emitted here so the hreflang cluster is STATIC (prerender skips useEffect).
 */
const CUSTOM_LOCALIZED_BASES: Record<string, Lang[]> = {
  // ONDA Library topic hubs: cluster = the languages in which each hub exists.
  ...Object.fromEntries(ARTICLE_TOPIC_HUBS.map((h) => [`/articles/topic/${h.slug}`, hubLangs(h.slug) as Lang[]])),
  '/product': ['en', 'ru', 'es'],
  '/faq': ['en', 'ru', 'es'],
  '/tools': [...SUPPORTED_LANGS],
  '/connect': [...SUPPORTED_LANGS],
  '/compare': ['en', 'ru', 'es'],
  '/hrv-biofeedback': ['en', 'ru', 'es'],
  '/resonance-breathing': ['en', 'ru', 'es'],
  '/hrv-vs-coherence': ['en', 'ru', 'es'],
  '/apple-watch-hrv-biofeedback': ['en', 'ru', 'es'],
  '/measurements': ['en', 'ru', 'es'],
  '/how-it-works': ['en', 'ru', 'es'],
  '/people/yakiv-bilenko': ['en', 'ru', 'es'],
  '/tools/hrv': [...SUPPORTED_LANGS],
  '/tools/resting-heart-rate': [...SUPPORTED_LANGS],
  '/tools/alcohol': [...SUPPORTED_LANGS],
  '/tools/camera-heart-rate': [...SUPPORTED_LANGS],
  '/tools/breathing': [...SUPPORTED_LANGS],
  '/tools/biological-age': [...SUPPORTED_LANGS],
  '/tools/resonance-breathing': [...SUPPORTED_LANGS],
  '/tools/wim-hof': [...SUPPORTED_LANGS],
  '/tools/sleep-cycle': [...SUPPORTED_LANGS],
  '/tools/chronotype': [...SUPPORTED_LANGS],
  '/tools/baseline': [...SUPPORTED_LANGS],
  '/tools/caffeine': [...SUPPORTED_LANGS],
  // Psychology (onda-psych): hub in every language with pages; each topic in the languages it is translated into.
  ...(PSYCH_HUB_LANGS.length > 1 ? { [PSYCH_HUB]: PSYCH_HUB_LANGS as Lang[] } : {}),
  ...Object.fromEntries(PSYCH_PAGES.filter((p) => psychLangsOf(p.topic).length > 1).map((p) => [psychPath(p.topic), psychLangsOf(p.topic) as Lang[]])),
  // ONDA Science: hub and kind lists in every live science language; each page in the languages it is translated into.
  '/science': SCIENCE_LANGS as Lang[],
  ...Object.fromEntries(SCIENCE_KINDS.map((k) => [`/science/${k}`, SCIENCE_LANGS.filter((l) => SCIENCE_INDEX.some((p) => p.kind === k && p.langs.includes(l))) as Lang[]])),
  ...Object.fromEntries(SCIENCE_INDEX.map((p) => [`/science/${p.kind}/${p.slug}`, p.langs as Lang[]])),
  // /connect/<device>: EN + each language whose translation is live in the release queue (071 2c).
  ...Object.fromEntries(CONNECT_DEVICE_LIST.map((d) => [`/connect/${d.slug}`, connectDeviceLangs(d.slug) as Lang[]])),
}

/** hreflang cluster for a custom-localized page, limited to its pilot langs.
 *  These base paths are not in LOCALIZED_PAGES, so build the /<lang> URLs
 *  directly rather than via localizedPathFor (which leaves them unprefixed). */
function customLocalizedUrl(basePath: string, lang: Lang): string {
  return lang === 'en' ? `${SITE_URL}${basePath}` : `${SITE_URL}/${lang}${basePath}`
}
function buildHreflangLinksForCustom(basePath: string, langs: Lang[]): string {
  const tags = langs.map(
    (l) => `<link rel="alternate" hreflang="${l}" href="${customLocalizedUrl(basePath, l)}">`,
  )
  tags.push(`<link rel="alternate" hreflang="x-default" href="${customLocalizedUrl(basePath, 'en')}">`)
  return tags.join('\n  ')
}

/** Build hreflang alternate <link> tags for one localized page group. */
function buildHreflangLinksFor(basePath: string): string {
  const tags: string[] = []
  for (const lang of SUPPORTED_LANGS) {
    if (!isPageLocalizedFor(basePath, lang)) continue
    tags.push(`<link rel="alternate" hreflang="${lang}" href="${pageUrlFor(basePath, lang)}">`)
  }
  // x-default → EN version of this page (Google's recommended fallback).
  tags.push(`<link rel="alternate" hreflang="x-default" href="${pageUrlFor(basePath, 'en')}">`)
  return tags.join('\n  ')
}

function metricUrlFor(metric: string, lang: Lang): string {
  return `${SITE_URL}${metricPathFor(metric, lang)}`
}

function buildHreflangLinksForMetric(metric: string): string {
  const tags: string[] = []
  for (const lang of SUPPORTED_LANGS) {
    if (ARTICLES_ONLY_LANGS.includes(lang)) continue
    tags.push(`<link rel="alternate" hreflang="${lang}" href="${metricUrlFor(metric, lang)}">`)
  }
  tags.push(`<link rel="alternate" hreflang="x-default" href="${metricUrlFor(metric, 'en')}">`)
  return tags.join('\n  ')
}

function levelUrlFor(levelNum: number, lang: Lang): string {
  return `${SITE_URL}${levelPathFor(levelNum, lang)}`
}

function buildHreflangLinksForLevel(levelNum: number): string {
  const tags: string[] = []
  for (const lang of SUPPORTED_LANGS) {
    if (ARTICLES_ONLY_LANGS.includes(lang)) continue
    tags.push(`<link rel="alternate" hreflang="${lang}" href="${levelUrlFor(levelNum, lang)}">`)
  }
  tags.push(`<link rel="alternate" hreflang="x-default" href="${levelUrlFor(levelNum, 'en')}">`)
  return tags.join('\n  ')
}

function partUrlFor(slug: string, lang: Lang): string {
  return `${SITE_URL}${lang === 'en' ? `/part/${slug}` : `/${lang}/part/${slug}`}`
}

/** Hreflang cluster for a part — only includes languages that have a body translation. */
function buildHreflangLinksForPart(slug: string, langs: Lang[]): string {
  const tags: string[] = []
  for (const lang of langs) {
    tags.push(`<link rel="alternate" hreflang="${lang}" href="${partUrlFor(slug, lang)}">`)
  }
  tags.push(`<link rel="alternate" hreflang="x-default" href="${partUrlFor(slug, 'en')}">`)
  return tags.join('\n  ')
}

const OG_LOCALE_MAP: Record<Lang, string> = {
  en: 'en_US',
  es: 'es_ES',
  ru: 'ru_RU',
  uk: 'uk_UA',
  zh: 'zh_CN',
  de: 'de_DE',
  fr: 'fr_FR',
  it: 'it_IT',
  nl: 'nl_NL',
  ja: 'ja_JP',
  pl: 'pl_PL',
  pt: 'pt_BR',
}

function escAttr(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/**
 * Replace title/description/og:* with locale-specific values, set <html lang>,
 * inject hreflang alternates + og:locale. Used for every page in LOCALIZED_PAGES.
 */
function applyLocalizedMeta(html: string, basePath: string, lang: Lang): string {
  const ns = LOCALIZED_PAGES[basePath]
  if (!ns) return html
  const m = localizedMeta[ns][lang]
  let out = html

  out = out.replace(/<html\s+lang="[^"]*"/i, `<html lang="${lang}"`)

  const title = escAttr(m.title)
  const desc = escAttr(m.description)
  // Pages added later (privacy/terms) ship without an explicit ogImageAlt —
  // fall back to title so the og:image:alt tag is never undefined.
  const ogAlt = escAttr(m.ogImageAlt ?? m.title)
  const url = pageUrlFor(basePath, lang)
  const escUrl = escAttr(url)

  out = out.replace(/<title>[^<]*<\/title>/i, `<title>${title}</title>`)
  out = out.replace(/<meta\s+name="description"\s+content="[^"]*">/i, `<meta name="description" content="${desc}">`)
  out = out.replace(/<meta\s+name="title"\s+content="[^"]*">/i, `<meta name="title" content="${title}">`)
  out = out.replace(/<link\s+rel="canonical"\s+href="[^"]*">/i, `<link rel="canonical" href="${escUrl}">`)
  out = out.replace(/<meta\s+property="og:title"\s+content="[^"]*">/gi, `<meta property="og:title" content="${title}">`)
  out = out.replace(/<meta\s+property="og:description"\s+content="[^"]*">/gi, `<meta property="og:description" content="${desc}">`)
  out = out.replace(/<meta\s+property="og:url"\s+content="[^"]*">/gi, `<meta property="og:url" content="${escUrl}">`)
  out = out.replace(/<meta\s+property="og:image:alt"\s+content="[^"]*">/gi, `<meta property="og:image:alt" content="${ogAlt}">`)
  out = out.replace(/<meta\s+property="og:locale"\s+content="[^"]*">/gi, '')
  out = out.replace(/<meta\s+property="twitter:title"\s+content="[^"]*">/gi, `<meta property="twitter:title" content="${title}">`)
  out = out.replace(/<meta\s+property="twitter:description"\s+content="[^"]*">/gi, `<meta property="twitter:description" content="${desc}">`)
  out = out.replace(/<meta\s+property="twitter:url"\s+content="[^"]*">/gi, `<meta property="twitter:url" content="${escUrl}">`)

  const hreflang = buildHreflangLinksFor(basePath)
  const ogLocale = `<meta property="og:locale" content="${OG_LOCALE_MAP[lang]}">`
  out = out.replace('</head>', `  ${hreflang}\n  ${ogLocale}\n</head>`)

  return out
}

/**
 * Same idea as applyLocalizedMeta but for /bio/:metric pages — title and
 * description come from bio-metric.json instead of a flat page meta block.
 */
function applyMetricLocalizedMeta(html: string, metric: string, lang: Lang): string {
  const file = bioMetricByLang[lang]
  const m = file.metrics[metric]
  if (!m) return html

  // Translated subtitles run longer than EN, and meta-inject tail-cuts anything
  // over budget with "…". Degrade gracefully instead: drop "Bio OS", then the
  // poetic subtitle after the colon, keeping the metric name + brand intact.
  // Keep as much of the translated subtitle as fits (cut at a word boundary):
  // the bare metric name ("CSI | ONDA Life") is identical in every language.
  const [name, ...rest] = m.title.split(/\s*[:：]\s*/)
  const sub = rest.join(': ')
  const room = 60 - ' | ONDA Life'.length - name.length - 2
  const cutSub = sub && room > 8
    ? (sub.length <= room ? sub : tidyCut(sub.slice(0, room)))
    : ''
  // Prefer the hand-written short seoTitle (≤47 chars, a complete phrase per
  // language); the cut subtitle is only a fallback for metrics without one.
  const seoTitle = (m as { seoTitle?: string }).seoTitle
  const title = seoTitle
    ? `${seoTitle} | ONDA Life`
    : [`${m.title} | ONDA Life Bio OS`, `${m.title} | ONDA Life`]
        .find((t) => t.length <= 60) ?? (cutSub ? `${name}: ${cutSub} | ONDA Life` : `${name} | ONDA Life`)
  const desc = file.ui.metaDescriptionTpl.replace('{{title}}', m.title)
  const url = metricUrlFor(metric, lang)
  const escTitle = escAttr(title)
  const escDesc = escAttr(desc)
  const escUrl = escAttr(url)

  let out = html
  out = out.replace(/<html\s+lang="[^"]*"/i, `<html lang="${lang}"`)
  out = out.replace(/<title>[^<]*<\/title>/i, `<title>${escTitle}</title>`)
  out = out.replace(/<meta\s+name="description"\s+content="[^"]*">/i, `<meta name="description" content="${escDesc}">`)
  out = out.replace(/<meta\s+name="title"\s+content="[^"]*">/i, `<meta name="title" content="${escTitle}">`)
  out = out.replace(/<link\s+rel="canonical"\s+href="[^"]*">/i, `<link rel="canonical" href="${escUrl}">`)
  out = out.replace(/<meta\s+property="og:title"\s+content="[^"]*">/gi, `<meta property="og:title" content="${escTitle}">`)
  out = out.replace(/<meta\s+property="og:description"\s+content="[^"]*">/gi, `<meta property="og:description" content="${escDesc}">`)
  out = out.replace(/<meta\s+property="og:url"\s+content="[^"]*">/gi, `<meta property="og:url" content="${escUrl}">`)
  out = out.replace(/<meta\s+property="twitter:title"\s+content="[^"]*">/gi, `<meta property="twitter:title" content="${escTitle}">`)
  out = out.replace(/<meta\s+property="twitter:description"\s+content="[^"]*">/gi, `<meta property="twitter:description" content="${escDesc}">`)
  out = out.replace(/<meta\s+property="twitter:url"\s+content="[^"]*">/gi, `<meta property="twitter:url" content="${escUrl}">`)
  out = out.replace(/<meta\s+property="og:locale"\s+content="[^"]*">/gi, '')

  // Localized DefinedTerm — mirrors the EN /bio/<metric> structured data
  // (finding #1) in the page's own language, so non-JS AI crawlers get a
  // citable definition per locale. Uses the localized bio-metric.json body.
  const firstBody = (m.sections ?? []).find((s) => s.body && s.body.trim())?.body?.trim()
  if (firstBody) {
    const term = {
      '@context': 'https://schema.org',
      '@type': 'DefinedTerm',
      name: m.title,
      description: firstBody,
      url,
      inLanguage: lang,
      inDefinedTermSet: {
        '@type': 'DefinedTermSet',
        '@id': `${SITE_URL}/bio#metrics`,
        name: 'ONDA Bio OS metrics',
        url: `${SITE_URL}/bio`,
      },
    }
    out = out.replace('</head>', `  <script type="application/ld+json">${JSON.stringify(term)}</script>\n</head>`)
  }

  const hreflang = buildHreflangLinksForMetric(metric)
  const ogLocale = `<meta property="og:locale" content="${OG_LOCALE_MAP[lang]}">`
  out = out.replace('</head>', `  ${hreflang}\n  ${ogLocale}\n</head>`)

  return out
}

/**
 * Same idea as applyMetricLocalizedMeta but for /level/:n pages — title and
 * description come from level.json keyed by level number.
 */
function applyLevelLocalizedMeta(html: string, levelNum: number, lang: Lang): string {
  const file = levelByLang[lang]
  const lvl = file.levels[String(levelNum)]
  if (!lvl) return html

  // Two-part level names ("X / Y") overflow the SERP budget in DE/ES/RU; fall back to the first half.
  const levelTitle = (name: string) => file.ui.metaTitleTpl.replace('{{number}}', String(levelNum)).replace('{{name}}', name)
  const fullTitle = levelTitle(lvl.name)
  const title = fullTitle.length <= 60 ? fullTitle : levelTitle(lvl.name.split(/\s*\/\s*/)[0])
  const desc = lvl.metaDescription ?? lvl.subtitle ?? ''
  const url = levelUrlFor(levelNum, lang)
  const escTitle = escAttr(title)
  const escDesc = escAttr(desc)
  const escUrl = escAttr(url)

  let out = html
  out = out.replace(/<html\s+lang="[^"]*"/i, `<html lang="${lang}"`)
  out = out.replace(/<title>[^<]*<\/title>/i, `<title>${escTitle}</title>`)
  out = out.replace(/<meta\s+name="description"\s+content="[^"]*">/i, `<meta name="description" content="${escDesc}">`)
  out = out.replace(/<meta\s+name="title"\s+content="[^"]*">/i, `<meta name="title" content="${escTitle}">`)
  out = out.replace(/<link\s+rel="canonical"\s+href="[^"]*">/i, `<link rel="canonical" href="${escUrl}">`)
  out = out.replace(/<meta\s+property="og:title"\s+content="[^"]*">/gi, `<meta property="og:title" content="${escTitle}">`)
  out = out.replace(/<meta\s+property="og:description"\s+content="[^"]*">/gi, `<meta property="og:description" content="${escDesc}">`)
  out = out.replace(/<meta\s+property="og:url"\s+content="[^"]*">/gi, `<meta property="og:url" content="${escUrl}">`)
  out = out.replace(/<meta\s+property="twitter:title"\s+content="[^"]*">/gi, `<meta property="twitter:title" content="${escTitle}">`)
  out = out.replace(/<meta\s+property="twitter:description"\s+content="[^"]*">/gi, `<meta property="twitter:description" content="${escDesc}">`)
  out = out.replace(/<meta\s+property="twitter:url"\s+content="[^"]*">/gi, `<meta property="twitter:url" content="${escUrl}">`)
  out = out.replace(/<meta\s+property="og:locale"\s+content="[^"]*">/gi, '')

  // Localized CreativeWork — the level is an ONDA Path stage (experiential
  // framework), so CreativeWork, not Article. Mirrors the EN level's structured
  // data in the page's language for non-JS AI crawlers.
  if (desc) {
    const cw = {
      '@context': 'https://schema.org',
      '@type': 'CreativeWork',
      name: title.replace(/\s*\|\s*ONDA Life\s*$/i, '').trim() || lvl.name,
      description: desc,
      url,
      inLanguage: lang,
      about: ['ONDA Path', 'nervous-system self-regulation practice', 'experiential framework'],
    }
    out = out.replace('</head>', `  <script type="application/ld+json">${JSON.stringify(cw)}</script>\n</head>`)
  }

  const hreflang = buildHreflangLinksForLevel(levelNum)
  const ogLocale = `<meta property="og:locale" content="${OG_LOCALE_MAP[lang]}">`
  out = out.replace('</head>', `  ${hreflang}\n  ${ogLocale}\n</head>`)

  return out
}

console.log(`[prerender]${SHARD_LABEL} start — ${routes.length} routes, renderToString + JSDOM`)

// Construct the JSDOM window ONCE, reuse it across every route. Before
// this hoist we created `new JSDOM(template)` inside the loop — 842
// fresh DOM trees + 842 parses of the ~7KB index template = significant
// GC pressure and the main contributor to the Replit OOM crash.
//
// All per-route HTML mutation happens through #root.innerHTML and
// dom.serialize(); the surrounding meta tags / hreflang / OG image
// rewrites all run against the *serialized string*, not the DOM, so
// reusing the same window is safe and idempotent.
const dom = new JSDOM(template)
const sharedDoc = dom.window.document
const sharedRoot = sharedDoc.getElementById('root')
// The page shell is serialized ONCE with a marker in #root; each route's renderToString output is then
// spliced into that string. Re-parsing every page into JSDOM and serializing it back (the old way,
// still available with PRERENDER_DOM=1 for A/B diffs) only re-encoded the same markup and cost most
// of the prerender time.
const USE_DOM = process.env.PRERENDER_DOM === '1'
const ROOT_MARK = '<!--onda-prerender-root-->'
if (sharedRoot) sharedRoot.innerHTML = ROOT_MARK
const [shellHead, shellTail] = (() => {
  const shell = dom.serialize()
  const i = shell.indexOf(ROOT_MARK)
  return i < 0 ? [shell, ''] : [shell.slice(0, i), shell.slice(i + ROOT_MARK.length)]
})()

let done = 0
let failed = 0
const HEARTBEAT_EVERY = 100
// GC cadence — decoupled from the (rarer) heartbeat log. Each route churns a
// React tree + a fresh JSDOM node graph (innerHTML reassign) + two big HTML
// strings; left uncollected, 100 routes' worth piles up between heartbeats and
// balloons peak heap → OOM on small CI/Replit build containers. A major GC
// every ~12 routes keeps the baseline low for ~2s total. No-op without
// --expose-gc (the build script sets it).
const GC_EVERY = 12
for (const route of routes) {
  try {
    const isLocalized = LOCALIZED_ROUTE_SET.has(route)
    const isMetricLocalized = LOCALIZED_METRIC_ROUTE_SET.has(route)
    const isLevelLocalized = LOCALIZED_LEVEL_ROUTE_SET.has(route)
    const isPartLocalized = LOCALIZED_PART_ROUTE_SET.has(route)
    const isArticleLocalized = LOCALIZED_ARTICLE_ROUTE_SET.has(route)
    const isReviewLocalized = LOCALIZED_REVIEW_ROUTE_SET.has(route)
    const isGlossaryLocalized = LOCALIZED_GLOSSARY_ROUTE_SET.has(route)
    const metricInfo = isMetricLocalized ? parseMetricRoute(route) : null
    const levelInfo = isLevelLocalized ? parseLevelRoute(route) : null
    const partInfo = isPartLocalized ? parsePartRoute(route) : null
    // articleInfo also fires for the EN /articles/<slug> route — used to
    // emit a hreflang cluster on the EN side when the slug has a
    // localised sibling. parseArticleRoute returns lang='en' for the EN URL.
    const articleInfo = parseArticleRoute(route)
    // reviewInfo fires for EN review/comparison/hub routes too — used to
    // emit a hreflang cluster on the EN side when a RU sibling exists.
    const reviewInfo = parseReviewRoute(route)
    // glossaryInfo fires for EN /glossary[/<slug>] too — emits a hreflang
    // cluster on the EN side when an ES sibling is live.
    const glossaryInfo = parseGlossaryRoute(route)
    const lang: Lang = isLocalized
      ? langFromPath(route)
      : metricInfo ? metricInfo.lang
      : levelInfo ? levelInfo.lang
      : partInfo ? partInfo.lang
      : isArticleLocalized && articleInfo ? articleInfo.lang
      : isReviewLocalized && reviewInfo ? reviewInfo.lang
      : isGlossaryLocalized && glossaryInfo ? glossaryInfo.lang
      // Every other /<lang>/… page (tools, hubs, how-it-works, …): the language is
      // the URL prefix — otherwise the shared Layout (menu, footer) renders in EN.
      : langFromPath(route)
    const basePath = isLocalized ? stripLangPrefix(route) : route

    const html = renderToString(createApp(route, lang))
    // Reuse the shared JSDOM window — see the hoisted construction above.
    let out: string
    if (USE_DOM) {
      if (sharedRoot) sharedRoot.innerHTML = html
      out = dom.serialize()
    } else {
      out = shellHead + html + shellTail
    }
    // The template preloads the homepage hero background (LCP of / only). Every other page never shows
    // it, yet downloaded it at high priority, competing with that page's own LCP — keep it on homes only.
    if (route !== '/' && !/^\/[a-z]{2}$/.test(route)) {
      out = out.replace(/<link rel="preload" as="image" type="image\/webp"[^>]*onda-life-hrv-consciousness-hero[^>]*>\s*/, '')
      // Same for the HomePage chunk modulepreload: an extra 27 KB request on every non-home page view.
      out = out.replace(/\s*<link rel="modulepreload" crossorigin="?"? href="\/assets\/HomePage-[^"]+\.js">/, '')
    }
    // GTM runs site-wide, on every page, on purpose (analytics for articles/tools/reviews,
    // not just the homepage). There used to be a `route !== '/'` strip here meant to keep
    // GTM to the homepage, but its head-block regex never matched the real opener comment
    // (`<!-- Google Tag Manager: dataLayer init… -->`), so GTM shipped everywhere regardless —
    // the strip was dead, misleading code. Removed 2026-09-05 after confirming the intent is
    // GTM on all pages. The only pages that must stay script-free are handled below.
    // Script-free routes: strip EVERY third-party script from the HTML. Baseline
    // (/tools/baseline) reads a person's own Apple Health figures out of the URL
    // fragment; the fragment is private only while nothing loads a tag that would
    // send location.href — GTM/GA4 and the Reddit pixel both do. Belt-and-suspenders
    // with rendering the route outside Layout (no route tracker). Openers matched
    // loosely (the GTM head comment carries trailing text; the Reddit comment spans
    // lines) so a copy-edit to a snippet cannot silently re-arm tracking here.
    // 104: paid traffic (utm_source=meta) on /tools/vibration-breathing opens straight on the mode
    // picker. The SEO HTML is the same for everyone (canonical/indexing unchanged); this tiny inline
    // script flags <html> before first paint so CSS hides the intro — no flash, no hydration mismatch.
    // Route-scoped on purpose (strict-CSP routes must stay inline-script-free). The page sets the same
    // class on SPA navigation (VB_AD_CLASS in VibrationBreathingPage).
    if (route === '/tools/vibration-breathing') {
      out = out.replace(
        /(<meta name="viewport"[^>]*>)/,
        `$1\n    <script>try{if(/(^|[?&])utm_source=meta(&|$)/i.test(location.search))document.documentElement.classList.add('vb-ad')}catch(e){}</script>`,
      )
    }
    if (SCRIPT_FREE_ROUTES.has(route)) {
      out = out
        .replace(/<!-- Google Tag Manager[\s\S]*?<!-- End Google Tag Manager -->\s*/g, '')
        .replace(/<!-- Google Tag Manager \(noscript\)[\s\S]*?<!-- End Google Tag Manager \(noscript\) -->\s*/g, '')
        .replace(/<!-- Reddit Pixel[\s\S]*?<!-- End Reddit Pixel -->\s*/g, '')
        // Resource hints to tracker hosts open a connection (and reveal the visit) even with no
        // script loaded — drop them too.
        .replace(/<link[^>]+rel="(?:preconnect|dns-prefetch)"[^>]+(?:googletagmanager|google-analytics|redditstatic|reddit)\.com[^>]*>\s*/g, '')
    }
    // For /<lang>/articles/<slug>, ask getMetaForRoute about the EN
    // equivalent so injectMetaIntoHtml emits the proper TechArticle
    // JSON-LD, FAQPage, HowTo, breadcrumbs etc. Localised strings are
    // patched in the article branch below.
    const metaRoute = isArticleLocalized && articleInfo
      ? `/articles/${articleInfo.slug}`
      : isReviewLocalized && reviewInfo
        ? (reviewInfo.kind === 'hub'
            ? '/reviews'
            : reviewInfo.kind === 'methodology'
              ? '/reviews/methodology'
              : reviewInfo.kind === 'comparison'
                ? `/reviews/compare/${reviewInfo.slug}`
                : `/reviews/${reviewInfo.slug}`)
        : isGlossaryLocalized && glossaryInfo
          ? (glossaryInfo.kind === 'index' ? '/glossary' : `/glossary/${glossaryInfo.slug}`)
          : LOCALIZED_ROUNDUP_ROUTE_SET.has(route)
            ? stripLangPrefix(route)
          : isLocalized && basePath === '/about'
            ? '/about'
            : route
    const meta = getMetaForRoute(metaRoute)
    // /<lang>/about (task 069): same AboutPage + Organization + Person graph as
    // EN, with the localized name/description/url on the AboutPage node.
    if (isLocalized && basePath === '/about' && meta.aboutPage) {
      const lm = localizedMeta[LOCALIZED_PAGES['/about']][lang]
      meta.aboutPage = { name: lm.title, description: lm.description, url: pageUrlFor('/about', lang) }
    }
    // The glossary FAQPage is built from the EN entry text — never emit it on
    // a localized glossary page.
    if (isGlossaryLocalized) delete meta.faq
    out = injectMetaIntoHtml(out, meta)

    if (isLocalized) {
      out = applyLocalizedMeta(out, basePath, lang)
    } else if (metricInfo) {
      out = applyMetricLocalizedMeta(out, metricInfo.metric, metricInfo.lang)
    } else if (levelInfo) {
      out = applyLevelLocalizedMeta(out, levelInfo.levelNum, levelInfo.lang)
    } else if (partInfo) {
      const translatedLangs = partLangsWithTranslation(partInfo.slug)
      const hasTranslation = translatedLangs.includes(partInfo.lang)
      out = out.replace(/<html\s+lang="[^"]*"/i, `<html lang="${partInfo.lang}"`)

      if (hasTranslation && partInfo.lang !== 'en') {
        // Translated body — apply localized meta and hreflang cluster (only
        // includes languages that actually have translations so far).
        const partFile = partByLang[partInfo.lang]
        const partData = partFile.parts?.[partInfo.slug]
        const desc = partData?.metaDescription ?? ''
        const subtitle = partData?.subtitle ?? ''
        const url = partUrlFor(partInfo.slug, partInfo.lang)
        const escDesc = escAttr(desc)
        const escUrl = escAttr(url)
        out = out.replace(/<link\s+rel="canonical"\s+href="[^"]*">/i, `<link rel="canonical" href="${escUrl}">`)
        if (subtitle) {
          const title = fitTitle(subtitle, " | ONDA Life")
          const escTitle = escAttr(title)
          out = out.replace(/<title>[^<]*<\/title>/i, `<title>${escTitle}</title>`)
          out = out.replace(/<meta\s+name="title"\s+content="[^"]*">/i, `<meta name="title" content="${escTitle}">`)
          out = out.replace(/<meta\s+property="og:title"\s+content="[^"]*">/gi, `<meta property="og:title" content="${escTitle}">`)
          out = out.replace(/<meta\s+property="twitter:title"\s+content="[^"]*">/gi, `<meta property="twitter:title" content="${escTitle}">`)
        }
        if (desc) {
          out = out.replace(/<meta\s+name="description"\s+content="[^"]*">/i, `<meta name="description" content="${escDesc}">`)
          out = out.replace(/<meta\s+property="og:description"\s+content="[^"]*">/gi, `<meta property="og:description" content="${escDesc}">`)
          out = out.replace(/<meta\s+property="twitter:description"\s+content="[^"]*">/gi, `<meta property="twitter:description" content="${escDesc}">`)
        }
        out = out.replace(/<meta\s+property="og:url"\s+content="[^"]*">/gi, `<meta property="og:url" content="${escUrl}">`)
        out = out.replace(/<meta\s+property="twitter:url"\s+content="[^"]*">/gi, `<meta property="twitter:url" content="${escUrl}">`)
        out = out.replace(/<meta\s+property="og:locale"\s+content="[^"]*">/gi, '')
        // Localized CreativeWork — the Part is an ONDA Path stage (experiential
        // framework, not science), mirrored in the page's language.
        if (desc) {
          const cw = {
            '@context': 'https://schema.org',
            '@type': 'CreativeWork',
            name: subtitle || partInfo.slug,
            description: desc,
            url,
            inLanguage: partInfo.lang,
            about: ['ONDA Path', 'nervous-system self-regulation practice', 'experiential framework'],
          }
          out = out.replace('</head>', `  <script type="application/ld+json">${JSON.stringify(cw)}</script>\n</head>`)
        }
        const hreflang = buildHreflangLinksForPart(partInfo.slug, translatedLangs)
        const ogLocale = `<meta property="og:locale" content="${OG_LOCALE_MAP[partInfo.lang]}">`
        out = out.replace('</head>', `  ${hreflang}\n  ${ogLocale}\n</head>`)
      } else if (partInfo.lang !== 'en') {
        // No translation yet — canonical points to EN to avoid duplicate-content.
        const enUrl = partUrlFor(partInfo.slug, 'en')
        out = out.replace(/<link\s+rel="canonical"\s+href="[^"]*">/i, `<link rel="canonical" href="${enUrl}">`)
      } else if (translatedLangs.length > 1) {
        // EN URL with siblings translated — emit hreflang cluster from EN side too.
        const hreflang = buildHreflangLinksForPart(partInfo.slug, translatedLangs)
        out = out.replace('</head>', `  ${hreflang}\n</head>`)
      }
    } else if (articleInfo) {
      // Article route — either /articles/<slug> (EN) or /<lang>/articles/<slug>
      // (currently only ES, gated by ES_PILOT_ARTICLE_SLUGS in prerender-routes.ts).
      const articleLangs = articleLocalizedLangs(articleInfo.slug)
      const hasLocalizedSibling = articleLangs.length > 1
      out = out.replace(/<html\s+lang="[^"]*"/i, `<html lang="${articleInfo.lang}"`)

      if (articleInfo.lang !== 'en') {
        // Localised article URL — patch title, description, canonical,
        // og:url, og:locale to the localised values, then emit the cluster.
        const body = articlesByLang[articleInfo.lang].bodies?.[articleInfo.slug]
        const subtitle = body?.title ?? ''
        const seoTitle = (body as { seoTitle?: string } | undefined)?.seoTitle
        const desc = body?.description ?? ''
        const url = articleUrlFor(articleInfo.slug, articleInfo.lang)
        const escUrl = escAttr(url)
        out = out.replace(/<link\s+rel="canonical"\s+href="[^"]*">/i, `<link rel="canonical" href="${escUrl}">`)
        if (subtitle) {
          // Hand-written short seoTitle wins; otherwise fit the long title.
          const title = seoTitle ? `${seoTitle} — ONDA Life` : fitTitle(subtitle, " — ONDA Life")
          const escTitle = escAttr(title)
          out = out.replace(/<title>[^<]*<\/title>/i, `<title>${escTitle}</title>`)
          out = out.replace(/<meta\s+name="title"\s+content="[^"]*">/i, `<meta name="title" content="${escTitle}">`)
          out = out.replace(/<meta\s+property="og:title"\s+content="[^"]*">/gi, `<meta property="og:title" content="${escTitle}">`)
          out = out.replace(/<meta\s+property="twitter:title"\s+content="[^"]*">/gi, `<meta property="twitter:title" content="${escTitle}">`)
        }
        if (desc) {
          const escDesc = escAttr(desc)
          out = out.replace(/<meta\s+name="description"\s+content="[^"]*">/i, `<meta name="description" content="${escDesc}">`)
          out = out.replace(/<meta\s+property="og:description"\s+content="[^"]*">/gi, `<meta property="og:description" content="${escDesc}">`)
          out = out.replace(/<meta\s+property="twitter:description"\s+content="[^"]*">/gi, `<meta property="twitter:description" content="${escDesc}">`)
        }
        out = out.replace(/<meta\s+property="og:url"\s+content="[^"]*">/gi, `<meta property="og:url" content="${escUrl}">`)
        out = out.replace(/<meta\s+property="twitter:url"\s+content="[^"]*">/gi, `<meta property="twitter:url" content="${escUrl}">`)
        out = out.replace(/<meta\s+property="og:locale"\s+content="[^"]*">/gi, '')
        const hreflang = buildHreflangLinksForArticle(articleInfo.slug, articleLangs)
        const ogLocale = `<meta property="og:locale" content="${OG_LOCALE_MAP[articleInfo.lang]}">`
        out = out.replace('</head>', `  ${hreflang}\n  ${ogLocale}\n</head>`)
        out = localizeArticleJsonLd(out, articleInfo.lang, articleInfo.slug, url)
      } else if (hasLocalizedSibling) {
        // EN URL whose slug has a localised sibling — emit cluster from EN side
        // so Google/Bing find the alt-language URLs from the EN page too.
        const hreflang = buildHreflangLinksForArticle(articleInfo.slug, articleLangs)
        out = out.replace('</head>', `  ${hreflang}\n</head>`)
      }
    } else if (reviewInfo) {
      // Review hub / review / comparison route — either the EN URL or a
      // localised /<lang>/reviews/... URL (RU pilot: sleep-app category).
      const reviewLangs =
        reviewInfo.kind === 'hub' || reviewInfo.kind === 'methodology'
          ? ['en', ...REVIEW_PILOT_LANGS]
          : reviewLocalizedLangs(reviewInfo.slug)
      const hasLocalizedSibling = reviewLangs.length > 1
      out = out.replace(/<html\s+lang="[^"]*"/i, `<html lang="${reviewInfo.lang}"`)

      if (reviewInfo.lang !== 'en') {
        const rf = reviewsByLang[reviewInfo.lang]
        let title = ''
        let desc = ''
        if (reviewInfo.kind === 'hub') {
          title = rf.hub?.h1 ? `${rf.hub.h1} | ONDA Life` : ''
          desc = rf.hub?.intro ?? ''
        } else if (reviewInfo.kind === 'methodology') {
          title = rf.methodology?.h1 ? `${rf.methodology.h1} | ONDA Life` : ''
          desc = rf.methodology?.intro ?? ''
        } else if (reviewInfo.kind === 'comparison') {
          const c = rf.comparisons?.[reviewInfo.slug]
          title = c?.title ? `${c.title} | ONDA Life` : ''
          desc = c?.description ?? ''
        } else if (reviewInfo.kind === 'headToHead') {
          const h = rf.headToHeads?.[reviewInfo.slug]
          title = h?.title ? fitTitle(h.title, ' | ONDA Life') : ''
          desc = h?.description ?? ''
          out = localizeFaqJsonLd(out, reviewInfo.lang, reviewUrlFor('headToHead', reviewInfo.slug, reviewInfo.lang), h?.faq)
        } else if (rf.categoryHubs?.[reviewInfo.slug]?.h1) {
          // Localized category hub (/<lang>/reviews/<category-url-slug>).
          const hub = rf.categoryHubs[reviewInfo.slug]
          title = fitTitle(hub.h1, ' | ONDA Life')
          desc = hub.description ?? hub.intro ?? ''
        } else {
          const review = getReviewBySlug(reviewInfo.slug)
          if (review) {
            const tpl = rf.ui?.metaReviewTitle ?? '{{name}} review — scored {{score}}/10'
            title = `${tpl
              .replace('{{name}}', review.name)
              .replace('{{score}}', review.overallScore.toFixed(1))} | ONDA Life`
          }
          desc = rf.bodies?.[reviewInfo.slug]?.description ?? ''
          out = localizeFaqJsonLd(out, reviewInfo.lang, reviewUrlFor('review', reviewInfo.slug, reviewInfo.lang), rf.bodies?.[reviewInfo.slug]?.faq)
        }
        const url = reviewUrlFor(reviewInfo.kind, reviewInfo.slug, reviewInfo.lang)
        const escUrl = escAttr(url)
        out = out.replace(/<link\s+rel="canonical"\s+href="[^"]*">/i, `<link rel="canonical" href="${escUrl}">`)
        if (title) {
          const escTitle = escAttr(title)
          out = out.replace(/<title>[^<]*<\/title>/i, `<title>${escTitle}</title>`)
          out = out.replace(/<meta\s+name="title"\s+content="[^"]*">/i, `<meta name="title" content="${escTitle}">`)
          out = out.replace(/<meta\s+property="og:title"\s+content="[^"]*">/gi, `<meta property="og:title" content="${escTitle}">`)
          out = out.replace(/<meta\s+property="twitter:title"\s+content="[^"]*">/gi, `<meta property="twitter:title" content="${escTitle}">`)
        }
        if (desc) {
          const escDesc = escAttr(desc)
          out = out.replace(/<meta\s+name="description"\s+content="[^"]*">/i, `<meta name="description" content="${escDesc}">`)
          out = out.replace(/<meta\s+property="og:description"\s+content="[^"]*">/gi, `<meta property="og:description" content="${escDesc}">`)
          out = out.replace(/<meta\s+property="twitter:description"\s+content="[^"]*">/gi, `<meta property="twitter:description" content="${escDesc}">`)
        }
        out = out.replace(/<meta\s+property="og:url"\s+content="[^"]*">/gi, `<meta property="og:url" content="${escUrl}">`)
        out = out.replace(/<meta\s+property="twitter:url"\s+content="[^"]*">/gi, `<meta property="twitter:url" content="${escUrl}">`)
        out = out.replace(/<meta\s+property="og:locale"\s+content="[^"]*">/gi, '')
        const hreflang = buildHreflangLinksForReview(reviewInfo.kind, reviewInfo.slug, reviewLangs)
        const ogLocale = `<meta property="og:locale" content="${OG_LOCALE_MAP[reviewInfo.lang]}">`
        out = out.replace('</head>', `  ${hreflang}\n  ${ogLocale}\n</head>`)
      } else if (hasLocalizedSibling) {
        // EN URL whose slug has a localised sibling — emit cluster from EN side.
        const hreflang = buildHreflangLinksForReview(reviewInfo.kind, reviewInfo.slug, reviewLangs)
        out = out.replace('</head>', `  ${hreflang}\n</head>`)
      }
    } else if (glossaryInfo) {
      // Glossary index / term — either the EN URL or a localised
      // /<lang>/glossary[/<slug>] URL (ES + RU rollouts, date-gated).
      const glossaryLangs = glossaryInfo.kind === 'index'
        ? GLOSSARY_INDEX_LANGS
        : glossaryLocalizedLangs(glossaryInfo.slug)
      const hasLocalizedSibling = glossaryLangs.length > 1
      out = out.replace(/<html\s+lang="[^"]*"/i, `<html lang="${glossaryInfo.lang}"`)

      if (glossaryInfo.lang !== 'en') {
        const gf = glossaryByLang[glossaryInfo.lang]
        let title = ''
        let desc = ''
        if (glossaryInfo.kind === 'index') {
          title = gf.meta?.title ?? ''
          desc = gf.meta?.description ?? ''
        } else {
          const body = gf.bodies?.[glossaryInfo.slug]
          // Localized suffix: an untranslated term name ("Apoptosis") plus the EN
          // suffix made the title identical to the EN page's.
          if (body?.title) title = `${body.title} | ${GLOSSARY_SUFFIX[glossaryInfo.lang] ?? 'ONDA Life Glossary'}`
          desc = body?.shortDescription ?? ''
        }
        const url = glossaryUrlFor(glossaryInfo.kind, glossaryInfo.slug, glossaryInfo.lang)
        const escUrl = escAttr(url)
        out = out.replace(/<link\s+rel="canonical"\s+href="[^"]*">/i, `<link rel="canonical" href="${escUrl}">`)
        if (title) {
          const escTitle = escAttr(title)
          out = out.replace(/<title>[^<]*<\/title>/i, `<title>${escTitle}</title>`)
          out = out.replace(/<meta\s+name="title"\s+content="[^"]*">/i, `<meta name="title" content="${escTitle}">`)
          out = out.replace(/<meta\s+property="og:title"\s+content="[^"]*">/gi, `<meta property="og:title" content="${escTitle}">`)
          out = out.replace(/<meta\s+property="twitter:title"\s+content="[^"]*">/gi, `<meta property="twitter:title" content="${escTitle}">`)
        }
        if (desc) {
          const escDesc = escAttr(desc)
          out = out.replace(/<meta\s+name="description"\s+content="[^"]*">/i, `<meta name="description" content="${escDesc}">`)
          out = out.replace(/<meta\s+property="og:description"\s+content="[^"]*">/gi, `<meta property="og:description" content="${escDesc}">`)
          out = out.replace(/<meta\s+property="twitter:description"\s+content="[^"]*">/gi, `<meta property="twitter:description" content="${escDesc}">`)
        }
        out = out.replace(/<meta\s+property="og:url"\s+content="[^"]*">/gi, `<meta property="og:url" content="${escUrl}">`)
        out = out.replace(/<meta\s+property="twitter:url"\s+content="[^"]*">/gi, `<meta property="twitter:url" content="${escUrl}">`)
        out = out.replace(/<meta\s+property="og:locale"\s+content="[^"]*">/gi, '')
        // Term card in the page language (og:image, twitter:image, JSON-LD ImageObject, alt).
        if (glossaryInfo.kind === 'term') {
          const enCard = glossaryCardPath(glossaryInfo.slug)
          out = out.split(enCard).join(glossaryCardPath(glossaryInfo.slug, glossaryInfo.lang))
          const body = gf.bodies?.[glossaryInfo.slug]
          // DefinedTerm JSON-LD in the page language: name, description, url, inLanguage, image caption.
          out = out.replace(/<script type="application\/ld\+json">(\{"@context":"https:\/\/schema\.org","@type":"DefinedTerm"[\s\S]*?)<\/script>/, (m, json: string) => {
            try {
              const d = JSON.parse(json) as Record<string, unknown> & { image?: Record<string, unknown> }
              if (body?.title) d.name = body.title
              if (body?.shortDescription) d.description = body.shortDescription
              d.url = url
              d.inLanguage = glossaryInfo.lang
              if (d.image && body?.title) d.image.caption = glossaryCardAlt(body.title, body.shortDescription ?? '')
              return `<script type="application/ld+json">${JSON.stringify(d)}</script>`
            } catch {
              return m
            }
          })
          if (body?.title) {
            const altL = escAttr(glossaryCardAlt(body.title, body.shortDescription ?? ''))
            out = out.replace(/(<meta\s+property="og:image:alt"\s+content=")[^"]*(")/i, `$1${altL}$2`)
            out = out.replace(/(<meta\s+(?:property|name)="twitter:image:alt"\s+content=")[^"]*(")/i, `$1${altL}$2`)
          }
        }
        const hreflang = buildHreflangLinksForGlossary(glossaryInfo.kind, glossaryInfo.slug, glossaryLangs)
        const ogLocale = `<meta property="og:locale" content="${OG_LOCALE_MAP[glossaryInfo.lang]}">`
        out = out.replace('</head>', `  ${hreflang}\n  ${ogLocale}\n</head>`)
      } else if (hasLocalizedSibling) {
        // EN URL whose glossary slug has a localised ES sibling.
        const hreflang = buildHreflangLinksForGlossary(glossaryInfo.kind, glossaryInfo.slug, glossaryLangs)
        out = out.replace('</head>', `  ${hreflang}\n</head>`)
      }
    }

    // ONDA guides (/compare/<roundup-slug>): localized title/description/canonical/FAQ on
    // /<lang>/compare/<slug>, and the hreflang cluster on every language version (EN included).
    const roundupMatch = route.match(/^(?:\/(es|ru|uk|zh|de|fr|it|nl|ja|pl|pt))?\/compare\/([^/]+)$/)
    if (roundupMatch && roundupLocalizedLangs(roundupMatch[2]).length > 1 && !/hreflang=/.test(out)) {
      const rLang = (roundupMatch[1] ?? 'en') as Lang
      const rSlug = roundupMatch[2]
      const rLangs = roundupLocalizedLangs(rSlug) as Lang[]
      const rUrl = (l: Lang) => (l === 'en' ? `${SITE_URL}/compare/${rSlug}` : `${SITE_URL}/${l}/compare/${rSlug}`)
      if (rLang !== 'en') {
        const g = (guidesByLang[rLang]?.roundups ?? {})[rSlug]
        const escUrl = escAttr(rUrl(rLang))
        out = out.replace(/<html\s+lang="[^"]*"/i, `<html lang="${rLang}"`)
        out = out.replace(/<link\s+rel="canonical"\s+href="[^"]*">/i, `<link rel="canonical" href="${escUrl}">`)
        if (g?.title) {
          const escTitle = escAttr(fitTitle(g.title, ' | ONDA Life'))
          out = out.replace(/<title>[^<]*<\/title>/i, `<title>${escTitle}</title>`)
          out = out.replace(/<meta\s+name="title"\s+content="[^"]*">/i, `<meta name="title" content="${escTitle}">`)
          out = out.replace(/<meta\s+property="og:title"\s+content="[^"]*">/gi, `<meta property="og:title" content="${escTitle}">`)
          out = out.replace(/<meta\s+property="twitter:title"\s+content="[^"]*">/gi, `<meta property="twitter:title" content="${escTitle}">`)
        }
        if (g?.description) {
          const escDesc = escAttr(g.description)
          out = out.replace(/<meta\s+name="description"\s+content="[^"]*">/i, `<meta name="description" content="${escDesc}">`)
          out = out.replace(/<meta\s+property="og:description"\s+content="[^"]*">/gi, `<meta property="og:description" content="${escDesc}">`)
          out = out.replace(/<meta\s+property="twitter:description"\s+content="[^"]*">/gi, `<meta property="twitter:description" content="${escDesc}">`)
        }
        out = out.replace(/<meta\s+property="og:url"\s+content="[^"]*">/gi, `<meta property="og:url" content="${escUrl}">`)
        out = out.replace(/<meta\s+property="twitter:url"\s+content="[^"]*">/gi, `<meta property="twitter:url" content="${escUrl}">`)
        out = out.replace(/<meta\s+property="og:locale"\s+content="[^"]*">/gi, '')
        out = out.replace('</head>', `  <meta property="og:locale" content="${OG_LOCALE_MAP[rLang]}">\n</head>`)
        out = localizeFaqJsonLd(out, rLang, rUrl(rLang), g?.faq)
      }
      const tags = rLangs.map((l) => `<link rel="alternate" hreflang="${l}" href="${rUrl(l)}">`)
      tags.push(`<link rel="alternate" hreflang="x-default" href="${rUrl('en')}">`)
      out = out.replace('</head>', `  ${tags.join('\n  ')}\n</head>`)
    }

    // Hand-written SERP title/description for a /<lang>/ route (serp-overrides.ts). Localized branches
    // above write their own strings from the locale files, so a /<lang>/ key is applied here, last.
    const serpO = route !== stripLangPrefix(route) ? SERP_OVERRIDES[route] : undefined
    if (serpO?.title) {
      const t = escAttr(serpO.title)
      out = out.replace(/<title>[^<]*<\/title>/i, `<title>${t}</title>`)
      out = out.replace(/<meta\s+(name="title"|property="og:title"|property="twitter:title")\s+content="[^"]*">/gi, (_m, k: string) => `<meta ${k} content="${t}">`)
    }
    if (serpO?.description) {
      const d = escAttr(serpO.description)
      out = out.replace(/<meta\s+(name="description"|property="og:description"|property="twitter:description")\s+content="[^"]*">/gi, (_m, k: string) => `<meta ${k} content="${d}">`)
    }

    // Final-pass title + description truncate. Catches localized branches
    // (applyLocalizedMeta, metric, level, part) that write <title> and
    // <meta description> directly without going through injectMetaIntoHtml.
    // Idempotent: a value already within budget is returned unchanged.
    out = out.replace(/<title>([^<]*)<\/title>/i, (_m, t: string) => `<title>${truncateForBudget(t, TITLE_MAX)}</title>`)
    out = out.replace(/<meta\s+name="description"\s+content="([^"]*)">/i, (_m, d: string) => `<meta name="description" content="${truncateForBudget(d, DESC_MAX)}">`)
    out = out.replace(/<meta\s+property="og:title"\s+content="([^"]*)">/gi, (_m, t: string) => `<meta property="og:title" content="${truncateForBudget(t, TITLE_MAX)}">`)
    out = out.replace(/<meta\s+property="og:description"\s+content="([^"]*)">/gi, (_m, d: string) => `<meta property="og:description" content="${truncateForBudget(d, DESC_MAX)}">`)
    out = out.replace(/<meta\s+property="twitter:title"\s+content="([^"]*)">/gi, (_m, t: string) => `<meta property="twitter:title" content="${truncateForBudget(t, TITLE_MAX)}">`)
    out = out.replace(/<meta\s+property="twitter:description"\s+content="([^"]*)">/gi, (_m, d: string) => `<meta property="twitter:description" content="${truncateForBudget(d, DESC_MAX)}">`)

    // Custom-localized pages (product / faq / tools + their /ru,/es variants):
    // emit the proper en/ru/es + x-default cluster statically, and set the
    // right <html lang>. Runs before the self-hreflang fallback so those pages
    // get a real cluster instead of a self-referential en/x-default.
    const customBase = stripLangPrefix(route)
    if (CUSTOM_LOCALIZED_BASES[customBase] && !/hreflang=/.test(out)) {
      const cluster = buildHreflangLinksForCustom(customBase, CUSTOM_LOCALIZED_BASES[customBase])
      out = out.replace('</head>', `  ${cluster}\n</head>`)
      const cl: Lang = langFromPath(route)
      if (cl !== 'en') out = out.replace(/<html\s+lang="[^"]*"/i, `<html lang="${cl}"`)
    }

    // Self-referencing hreflang fallback for pages that didn't get a localized
    // cluster from the branches above (EN-only pages: glossary terms, articles,
    // license, privacy, terms, contact, etc). Reads the canonical URL injected
    // by injectMetaIntoHtml and emits hreflang="en" + hreflang="x-default"
    // pointing to the same canonical. Idempotent — gated on the absence of any
    // existing hreflang= attribute.
    if (!/hreflang=/.test(out)) {
      const canonMatch = out.match(/<link\s+rel="canonical"\s+href="([^"]+)"/i)
      if (canonMatch) {
        const canonUrl = canonMatch[1]
        const selfHreflang = [
          `<link rel="alternate" hreflang="en" href="${canonUrl}">`,
          `<link rel="alternate" hreflang="x-default" href="${canonUrl}">`,
        ].join('\n  ')
        out = out.replace('</head>', `  ${selfHreflang}\n</head>`)
      }
    }

    // Build fingerprint for deployment verification (view page source, search "onda-build")
    const buildStamp = `<!-- onda-build: ${new Date().toISOString()} -->`
    out = out.replace('</head>', `  ${buildStamp}\n</head>`)

    // Final-pass title clamp — the localized / bio / level / part / comparison
    // / glossary paths set <title> through their own writers (not
    // injectMetaIntoHtml), so shape the rendered <title> to the ideal SERP
    // length here once, catching every path. Brand-aware, no ellipsis;
    // idempotent for titles already in budget.
    out = out.replace(/<title>([\s\S]*?)<\/title>/i, (_m, inner) => {
      const decoded = inner
        .replace(/&amp;/g, '&')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
      const clamped = clampTitleToIdeal(decoded)
      return clamped === decoded ? `<title>${inner}</title>` : `<title>${escAttr(clamped)}</title>`
    })

    // ONDA Science: the template's og:locale:alternate list covers every site language; science pages exist only in
    // their translated languages (hreflang above), so drop it.
    if (/^\/(?:[a-z]{2}\/)?science(?:\/|$)/.test(route)) out = out.replace(/\s*<meta property="og:locale:alternate"[^>]*>/g, '')

    // Strict-CSP route (vercel.json: script-src 'self', no 'unsafe-inline'). Last step before writing so
    // nothing injected above slips through: drop the inline build-beacon console script (the
    // onda-build-commit meta still carries the SHA) and load fonts.css as a plain stylesheet instead of
    // the preload + inline onload handler, which the CSP would block.
    if (route === '/connect/apple-health/file') {
      out = out
        .replace(/\s*<script>console\.info\('onda build'[^<]*<\/script>/g, '')
        .replace(/<link rel="preload" href="\/fonts\/fonts\.css" as="style" onload="[^"]*"\s*\/?>/g, '<link rel="stylesheet" href="/fonts/fonts.css">')
        .replace(/\s*<noscript><link rel="stylesheet" href="\/fonts\/fonts\.css"\s*\/?><\/noscript>/g, '')
      if (/<script(?![^>]*(?:type="application\/ld\+json"|src=))[^>]*>/.test(out) || / on[a-z]+="/.test(out)) {
        throw new Error('[prerender] inline script/handler left on strict-CSP route /connect/apple-health/file')
      }
    }

    const outDir = route === '/' ? distDir : join(distDir, route.slice(1))
    mkdirSync(outDir, { recursive: true })
    const outPath = join(outDir, 'index.html')
    writeFileSync(outPath, out)

    done++
    if (done % HEARTBEAT_EVERY === 0) {
      console.log(`[prerender]${SHARD_LABEL} ... ${done}/${routes.length}`)
    }
    // Major GC every GC_EVERY routes to cap peak heap (see GC_EVERY above).
    // Requires --expose-gc (set by the `build` npm script); else a no-op.
    if (done % GC_EVERY === 0 && typeof global.gc === 'function') global.gc()
  } catch (err) {
    failed++
    console.error('[prerender] FAIL', route, '—', (err as Error).message)
  }
}

// Tear down the shared JSDOM window once the loop is done. Only one
// close() call total now — instead of 842 per-route window.close() of
// the previous implementation, which itself created the windows we had
// to close.
try {
  dom.window.close()
} catch {
  // JSDOM occasionally throws on close when the document was
  // partially mutated; process exit will reclaim the memory anyway.
}

console.log(`[prerender]${SHARD_LABEL} done — ${done} rendered, ${failed} failed (of ${routes.length})`)
// A failed route ships as the bare SPA shell (soft 404 for crawlers) — never deploy that.
if (failed > 0) {
  console.error(`[prerender]${SHARD_LABEL} ${failed} route(s) failed — aborting the build`)
  process.exit(1)
}

// A shard renders only; the coordinator runs the site-wide steps once.
if (!SHARD) runSiteWideSteps()

/** Site-wide outputs built from dist after every route is rendered. */
function runSiteWideSteps(): void {
console.log('[build] sitemap')
execSync('tsx scripts/sitemap.ts', { cwd: join(__dirname, '..'), stdio: 'inherit' })
// Google News sitemap — articles modified in the last 48h. Crawled at a
// significantly higher cadence than the main sitemap.
console.log('[build] sitemap-news')
execSync('tsx scripts/sitemap-news.ts', { cwd: join(__dirname, '..'), stdio: 'inherit' })
// RSS + Atom feeds for aggregators (Bing News, Inoreader, Feedly).
console.log('[build] feed')
execSync('tsx scripts/feed.ts', { cwd: join(__dirname, '..'), stdio: 'inherit' })
// llms.txt + llms-full.txt for AI search (Perplexity, ChatGPT, Claude).
console.log('[build] llms-txt')
execSync('tsx scripts/llms-txt.ts', { cwd: join(__dirname, '..'), stdio: 'inherit' })
// Single-fetch RAG corpus (JSONL + .gz) for AI ingestion pipelines.
console.log('[build] rag-corpus')
execSync('tsx scripts/rag-corpus.ts', { cwd: join(__dirname, '..'), stdio: 'inherit' })
// IndexNow ping (Bing/Yandex/Seznam/Naver). OPT-IN: runs only with
// INDEXNOW_ENABLED=1 on a Vercel production build (set by `vercel-build`).
console.log('[build] indexnow')
try {
  execSync('tsx scripts/indexnow.ts', { cwd: join(__dirname, '..'), stdio: 'inherit' })
} catch {
  // Non-fatal: never let IndexNow break the build.
  console.warn('[build] indexnow step failed (non-fatal)')
}
console.log('[build] all stages complete')
}

/**
 * Keep a localised <title> inside the ~60-char SERP budget without the
 * "…" tail-cut: full title + brand, then title alone, then the part before
 * the colon + brand.
 */
function fitTitle(base: string, suffix: string): string {
  const MAX = 60
  if (`${base}${suffix}`.length <= MAX) return `${base}${suffix}`
  if (base.length <= MAX) return base
  // The segment before ":" / "(" only when it is a real title on its own —
  // "VFC (HRV): 52 respuestas…" must not become "VFC — ONDA Life" (roadmap 8.5).
  const head = base.split(/\s*[:：]\s*|\s+\(/)[0]
  if (head.length >= 25 && `${head}${suffix}`.length <= MAX) return `${head}${suffix}`
  // Otherwise keep the meaning, not the brand: word-trim the title itself to MAX
  // (CJK: by characters) and never end on a dangling short word ("…sobre la").
  const cut = base.slice(0, MAX + 1)
  const sp = cut.lastIndexOf(' ')
  let trimmed = sp > MAX * 0.6 ? cut.slice(0, sp) : base.slice(0, MAX)
  for (let i = 0; i < 3 && / \S{1,3}$/.test(trimmed); i++) trimmed = trimmed.replace(/ \S{1,3}$/, '')
  return trimmed.replace(/[\s,:;(—–-]+$/, '')
}
