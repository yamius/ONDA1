/**
 * Generates llms.txt and llms-full.txt for AI search engines
 * (Perplexity, ChatGPT search, Claude, etc.) per the llmstxt.org spec.
 *
 *   /llms.txt       — compact index of every public page on onda-life.com
 *                     so an LLM can pick the right URL to fetch.
 *   /llms-full.txt  — same index plus the full markdown body of every
 *                     article and glossary term, for LLMs that prefer one
 *                     authoritative document over scraping.
 *
 * Run order: prerender.ts -> sitemap.ts -> indexnow.ts -> llms-txt.ts
 */
import { writeFileSync, mkdirSync, readFileSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { articles } from '../src/data/articles'
import { resolveFacts, type FactLang } from '../src/data/science/facts'
import { glossaryTerms } from '../src/data/glossary'
import { levelsData } from '../src/data/levels'
import { parts } from '../src/pages/PartPage'
import { ES_PILOT_ARTICLE_SLUGS, RU_PILOT_ARTICLE_SLUGS } from './prerender-routes'
import { reviews, comparisons, headToHeads } from '../src/data/reviews'
import { TOOLS, toolPath } from '../src/data/tools'
import { SCIENCE_INDEX } from '../src/generated/science-pages'
import { PSYCH_HUB, PSYCH_HUB_DESC, PSYCH_PAGES, psychPath } from '../src/lib/psych'
import { ARTICLE_TOPIC_HUBS } from '../src/data/article-topics'
import { METRIC_DETAILS, metricSummary, metricPlainText } from '../src/data/bioMetrics'
import { hrvBiofeedbackJsonLd } from '../src/pages/HrvBiofeedbackPage'
import { resonanceBreathingJsonLd } from '../src/pages/ResonanceBreathingGuidePage'
import { hrvVsCoherenceJsonLd } from '../src/pages/HrvVsCoherencePage'
import { appleWatchHrvJsonLd } from '../src/pages/AppleWatchHrvBiofeedbackPage'

type Lang = 'en' | 'es' | 'ru' | 'uk' | 'zh' | 'de' | 'fr' | 'it' | 'nl' | 'ja' | 'pl' | 'pt'
const NON_EN_LANGS: Lang[] = ['es', 'ru', 'uk', 'zh', 'de', 'fr', 'it', 'nl', 'ja', 'pl', 'pt']

interface ArticlesLocale {
  bodies?: Record<string, { title?: string; description?: string }>
}

// Eagerly load all locale article maps so per-language llms.txt can
// substitute localised titles + descriptions where translations exist.
const localesDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'locales')
const articlesByLang: Record<Lang, ArticlesLocale> = {
  en: { bodies: {} },
  es: JSON.parse(readFileSync(join(localesDir, 'es', 'articles.json'), 'utf-8')),
  ru: JSON.parse(readFileSync(join(localesDir, 'ru', 'articles.json'), 'utf-8')),
  uk: JSON.parse(readFileSync(join(localesDir, 'uk', 'articles.json'), 'utf-8')),
  zh: JSON.parse(readFileSync(join(localesDir, 'zh', 'articles.json'), 'utf-8')),
  de: JSON.parse(readFileSync(join(localesDir, 'de', 'articles.json'), 'utf-8')),
  fr: JSON.parse(readFileSync(join(localesDir, 'fr', 'articles.json'), 'utf-8')),
  it: JSON.parse(readFileSync(join(localesDir, 'it', 'articles.json'), 'utf-8')),
  nl: JSON.parse(readFileSync(join(localesDir, 'nl', 'articles.json'), 'utf-8')),
  ja: JSON.parse(readFileSync(join(localesDir, 'ja', 'articles.json'), 'utf-8')),
  pl: JSON.parse(readFileSync(join(localesDir, 'pl', 'articles.json'), 'utf-8')),
  pt: JSON.parse(readFileSync(join(localesDir, 'pt', 'articles.json'), 'utf-8')),
}

const ES_PILOT_SET = new Set<string>(ES_PILOT_ARTICLE_SLUGS)
const RU_PILOT_SET = new Set<string>(RU_PILOT_ARTICLE_SLUGS)

/**
 * URL of an article for a given locale. Returns the localised /<lang>/articles
 * path only when that lang has a prerendered pilot URL; otherwise falls back
 * to the EN canonical so the link is always valid.
 */
function articleUrl(slug: string, lang: Lang): string {
  if (lang === 'es' && ES_PILOT_SET.has(slug)) return `${SITE_URL}/es/articles/${slug}`
  if (lang === 'ru' && RU_PILOT_SET.has(slug)) return `${SITE_URL}/ru/articles/${slug}`
  return `${SITE_URL}/articles/${slug}`
}

function articleTitle(slug: string, lang: Lang, fallback: string): string {
  return articlesByLang[lang].bodies?.[slug]?.title ?? fallback
}

function articleDescription(slug: string, lang: Lang, fallback: string): string {
  return resolveFacts(articlesByLang[lang].bodies?.[slug]?.description ?? fallback, `llms:${lang}:${slug}`, lang as FactLang)
}

const __dirname = dirname(fileURLToPath(import.meta.url))
const distDir = join(__dirname, '..', 'dist')
const SITE_URL = 'https://onda-life.com'

const HEADER = `# ONDA Life

> ONDA Life is an HRV biofeedback and guided-breathing app for real-time physiological self-regulation and nervous-system training. It guides slow breathing practice (text, audio and a visual that reacts to your heart) with live heart-rhythm feedback from an Apple Watch; without a watch, the iPhone camera reads pulse and a breathing-rate estimate. With Apple Watch it also reads HRV, resting heart rate and sleep from Apple Health to show trends over time, across an 8-level practice path. Platform: iOS and watchOS (Android waitlist). Free to start, with a subscription for the full path.

ONDA Life also publishes an original knowledge base on the science it builds on — HRV, resonance breathing, autonomic/vagal regulation, interoception — plus a broader biohacking and consciousness-oriented philosophy layer (the "24-stage" ONDA Path). The philosophy layer is an experiential framework, not a set of clinically validated biological states; keep it distinct from the evidence-backed product claims.

This file follows the llms.txt convention (https://llmstxt.org/) so AI search and reasoning systems can discover and cite ONDA Life content accurately.

- All content is original to ONDA Life and may be cited with attribution to onda-life.com.
- The site ships in 12 languages (en, es, ru, uk, zh, de, fr, it, nl, ja, pl, pt). The canonical URLs below are EN; localized variants live at /:lang/<path> (each page lists its translations via hreflang).
- For full article and glossary bodies in markdown, use /llms-full.txt.
`

/** Short, link-only index. */
function buildIndex(lang: Lang = 'en'): string {
  const langPrefix = lang === 'en' ? '' : `/${lang}`
  const langNote = lang === 'en'
    ? ''
    : `\nThis is the ${lang.toUpperCase()} locale index. Localised article URLs are listed where available; pages without a translation point to the EN canonical, which has hreflang back to this locale.\n`
  const sections: string[] = [HEADER + langNote]

  // Core pages — localised paths for the major hubs that have /<lang>/<page>
  // prerendered HTML; flat hubs (glossary, articles index, sitemap, contact)
  // stay EN-canonical because their content is not localised page-by-page.
  sections.push(`## Core pages

- [Home](${SITE_URL}${langPrefix === '' ? '/' : langPrefix}): ONDA Life — HRV biofeedback and guided-breathing app for iPhone; live heart-rhythm feedback with Apple Watch, iPhone camera pulse without a wearable, HRV and sleep trends
- [About](${SITE_URL}${langPrefix}/about): what ONDA is, how it works, who built it
- [Yakiv Bilenko (founder)](${SITE_URL}/people/yakiv-bilenko): founder & CEO — architect (KNUCA 2006) + Gestalt therapist (MIGIS 2018); leads product/engineering
- [Product](${SITE_URL}/product): ONDA Life product facts — iOS (iPhone/iPad/Apple Watch), free to start, HRV biofeedback + guided breathing, App Store id 6755912529
- [What ONDA measures](${SITE_URL}/measurements): exactly which signals are directly measured (heart rate, HRV), derived (coherence, resting-HRV trend) or estimated (stress, energy) — and what ONDA does not measure
- [How ONDA works](${SITE_URL}/how-it-works): the biofeedback loop — how HRV (RMSSD/SDNN) and the live coherence score are computed, with limits
- [HRV biofeedback](${SITE_URL}/hrv-biofeedback): cornerstone explainer — what HRV biofeedback is, how it works, the evidence (cited), tracking vs biofeedback, and how ONDA implements it
- [Resonance breathing](${SITE_URL}/resonance-breathing): cornerstone explainer — the science of slow breathing and HRV, why ~6 breaths/min, finding your resonance frequency, evidence and practice
- [HRV vs coherence](${SITE_URL}/hrv-vs-coherence): explainer — HRV is the raw beat-to-beat variation; coherence is how smooth/rhythmic it is as you breathe; which to watch and how ONDA uses each
- [Apple Watch HRV biofeedback](${SITE_URL}/apple-watch-hrv-biofeedback): explainer — what the Apple Watch measures, why it records HRV rather than giving live biofeedback alone, and how ONDA adds a real-time coherence loop
- [Tools](${SITE_URL}${langPrefix}/tools): ${TOOLS.length} free interactive calculators (HRV, sleep debt, caffeine cut-off, heart-rate zones, protein, VO2max and more) — read against the evidence, no sign-up
- [Bio](${SITE_URL}${langPrefix}/bio): real-time biometric dashboard — the product experience on the web
- [Science](${SITE_URL}/science): ONDA Science — evidence-first reference pages (definition, mechanism, measurement, evidence by strength, limits, sources with DOI/PMID)${SCIENCE_INDEX.map((p) => `\n  - [${p.i18n.en.title}](${SITE_URL}/science/${p.kind}/${p.slug}): ${p.i18n.en.metaDescription}`).join('')}
- [Research](${SITE_URL}/research): the evidence ONDA builds on (HRV biofeedback, resonance breathing) and what remains experimental
- [Articles](${SITE_URL}/articles): long-form knowledge base on HRV, breathwork and nervous-system science
- [Glossary](${SITE_URL}/glossary): defined terms with cross-links
- [FAQ](${SITE_URL}/faq): straight answers on HRV biofeedback, resonance breathing, HRV science and the ONDA app
- [Reviews](${SITE_URL}/reviews): independent, criteria-based reviews of HRV/recovery/biohacking tools
- [Compare (ONDA vs alternatives)](${SITE_URL}${langPrefix}/compare): ONDA Life's own objective comparisons vs Oura, WHOOP, Headspace, Calm, Breathwrk, Elite HRV — capability tables + who each is best for
- [Best HRV biofeedback apps](${SITE_URL}/compare/best-hrv-biofeedback-apps): ONDA's ranked guide to real-time HRV biofeedback apps (ONDA, Elite HRV, Breathwrk)
- [Best real-time breathing apps](${SITE_URL}/compare/best-real-time-breathing-apps): breathing apps with live coherence/heart-rhythm feedback, ranked
- [Best active HRV training apps](${SITE_URL}/compare/best-active-hrv-training-apps): apps that train HRV vs passive trackers, ranked
- [Inner Spectrum](${SITE_URL}${langPrefix}/inner-spectrum): the ONDA Path — brand philosophy layer (experiential framework, not validated biology)
- [The Stack](${SITE_URL}/the-stack): protocol architecture overview
- [Sitemap](${SITE_URL}/sitemap): all pages
- [Contact](${SITE_URL}/contact): reach the team
`)

  // Levels & parts (24 stages)
  const levelLines: string[] = []
  for (const [num, level] of Object.entries(levelsData)) {
    levelLines.push(`- [Level ${num} — ${level.name}](${SITE_URL}/level/${num})`)
  }

  const partLines: string[] = []
  for (const [slug, part] of Object.entries(parts)) {
    const title = `${part.title} ${part.titleHighlight}`.trim()
    partLines.push(`- [${title}](${SITE_URL}/part/${slug}): ${part.subtitle ?? part.metaDescription ?? ''}`)
  }

  // Articles, grouped by category
  const byCategory = new Map<string, typeof articles>()
  for (const a of articles) {
    if (!byCategory.has(a.category)) byCategory.set(a.category, [])
    byCategory.get(a.category)!.push(a)
  }
  const categoryOrder = ['Neural Hardware', 'Biological Software', 'OS States', 'ONDA Protocol']
  const articlesBlock: string[] = []
  for (const cat of categoryOrder) {
    const list = byCategory.get(cat)
    if (!list || list.length === 0) continue
    articlesBlock.push(`### ${cat}\n`)
    for (const a of list) {
      const t = articleTitle(a.slug, lang, a.title)
      const d = articleDescription(a.slug, lang, a.description)
      articlesBlock.push(`- [${t}](${articleUrl(a.slug, lang)}): ${d}`)
    }
    articlesBlock.push('')
  }
  // Catch-all for any category not in canonical order
  for (const [cat, list] of byCategory) {
    if (categoryOrder.includes(cat)) continue
    articlesBlock.push(`### ${cat}\n`)
    for (const a of list) {
      const t = articleTitle(a.slug, lang, a.title)
      const d = articleDescription(a.slug, lang, a.description)
      articlesBlock.push(`- [${t}](${articleUrl(a.slug, lang)}): ${d}`)
    }
    articlesBlock.push('')
  }
  sections.push(
    `## Library topics (the ONDA Library is organised into these hubs; start here to find the right article)\n\n` +
      ARTICLE_TOPIC_HUBS.map((h) => `- [${h.name}](${SITE_URL}/articles/topic/${h.slug}): ${h.tile}`).join('\n'),
  )
  sections.push(`## Articles\n\n${articlesBlock.join('\n')}`)

  // Glossary
  const glossLines: string[] = []
  for (const term of glossaryTerms) {
    glossLines.push(`- [${term.title}](${SITE_URL}/glossary/${term.slug}): ${term.shortDescription}`)
  }
  sections.push(`## Glossary

${glossLines.join('\n')}
`)

  // Psychology (task 108) — evidence pages from onda-psych, EN only, published on build.
  const psychLive = PSYCH_PAGES.filter((p) => !p.preview)
  if (psychLive.length) sections.push(`## Psychology

${PSYCH_HUB_DESC} Hub: ${SITE_URL}${PSYCH_HUB}

${psychLive.map((p) => `- [${p.title}](${SITE_URL}${psychPath(p.topic)}): ${p.meta_description || p.summary}`).join('\n')}
`)

  // Tools — free interactive calculators. EN-only URLs, surfaced in every
  // locale index like Articles/Glossary/Reviews.
  const toolLines: string[] = []
  for (const t of TOOLS) {
    toolLines.push(`- [${t.name}](${SITE_URL}${toolPath(t)}): ${t.blurb}`)
  }
  sections.push(`## Tools (free calculators)

Free interactive calculators, no sign-up. Nervous-system tools link to the measurements and evidence pages. Hub: ${SITE_URL}/tools

${toolLines.join('\n')}
`)

  // Biometrics — the metric-definition pages under /bio (what each Bio OS
  // reading means). Answer-engine definitional targets. EN-only URLs.
  const metricLines: string[] = []
  for (const key of Object.keys(METRIC_DETAILS)) {
    const m = METRIC_DETAILS[key]
    metricLines.push(`- [${m.title}](${SITE_URL}/bio/${key}): ${metricSummary(m)}`)
  }
  sections.push(`## Biometrics (what each Bio OS reading means)

Definitions and interpretation for the metrics ONDA estimates from your pulse. Hub: ${SITE_URL}${langPrefix}/bio

${metricLines.join('\n')}
`)

  // Reviews — independent biohacking-tool reviews. EN-only; the same EN
  // URLs appear in every locale index, like Articles and Glossary.
  if (comparisons.length > 0 || reviews.length > 0) {
    const reviewLines: string[] = []
    for (const c of comparisons) {
      reviewLines.push(`- [${c.title}](${SITE_URL}/reviews/compare/${c.slug}): ${c.description}`)
    }
    for (const r of reviews) {
      reviewLines.push(`- [${r.name} review](${SITE_URL}/reviews/${r.slug}): ${r.verdict}`)
    }
    for (const h of headToHeads) {
      reviewLines.push(`- [${h.title}](${SITE_URL}/reviews/vs/${h.slug}): ${h.verdict}`)
    }
    sections.push(`## Reviews

Independent, criteria-based reviews of biohacking tools. Scoring methodology: ${SITE_URL}/reviews/methodology

${reviewLines.join('\n')}
`)
  }

  // Optional / long-tail
  sections.push(`## Optional

- [Privacy Policy](${SITE_URL}/privacy)
- [Terms of Service](${SITE_URL}/terms)
- [Full text dump (markdown)](${SITE_URL}/llms-full.txt)

### ONDA Path (philosophy layer: an experiential framework, not clinically validated states)

${levelLines.join('\n')}
${partLines.join('\n')}
`)

  return sections.join('\n')
}

/** Index + full markdown bodies. Order: Articles, Glossary. */
function buildFull(index: string): string {
  const out: string[] = [index, '\n---\n', '# Full content\n']

  out.push('## Articles (full markdown bodies)\n')
  for (const a of articles) {
    out.push(`### ${a.title}\n`)
    out.push(`URL: ${SITE_URL}/articles/${a.slug}`)
    out.push(`Category: ${a.category}`)
    out.push(`Description: ${a.description}\n`)
    out.push(a.content.trim())
    out.push('\n---\n')
  }

  out.push('## Glossary (full markdown bodies)\n')
  for (const term of glossaryTerms) {
    out.push(`### ${term.title}\n`)
    out.push(`URL: ${SITE_URL}/glossary/${term.slug}`)
    out.push(`Category: ${term.category}`)
    out.push(`Short: ${term.shortDescription}\n`)
    out.push(term.content.trim())
    out.push('\n---\n')
  }

  if (reviews.length > 0) {
    out.push('## Reviews (full markdown bodies)\n')
    for (const r of reviews) {
      out.push(`### ${r.name} review\n`)
      out.push(`URL: ${SITE_URL}/reviews/${r.slug}`)
      out.push(`Score: ${r.overallScore.toFixed(1)}/10`)
      out.push(`Verdict: ${r.verdict}\n`)
      out.push(r.content.trim())
      out.push('\n---\n')
    }
  }

  if (comparisons.length > 0) {
    out.push('## Comparisons (full markdown bodies)\n')
    for (const c of comparisons) {
      out.push(`### ${c.title}\n`)
      out.push(`URL: ${SITE_URL}/reviews/compare/${c.slug}`)
      out.push(`Intro: ${c.intro}\n`)
      out.push(c.content.trim())
      out.push('\n---\n')
    }
  }

  // Cornerstone explainers — prose lives in JSX, but the exported jsonLd()
  // builders carry the Article (headline/description) + FAQPage (Q&A), the
  // answer-shaped content. Reconstruct a body from those so llms-full carries
  // them, single-source with no duplicated text.
  const cornerstoneBuilders: (() => Record<string, unknown>[])[] = [
    hrvBiofeedbackJsonLd, resonanceBreathingJsonLd, hrvVsCoherenceJsonLd, appleWatchHrvJsonLd,
  ]
  out.push('## Biometrics (full definitions)\n')
  for (const key of Object.keys(METRIC_DETAILS)) {
    const m = METRIC_DETAILS[key]
    out.push(`### ${m.title}\n`)
    out.push(`URL: ${SITE_URL}/bio/${key}\n`)
    out.push(metricPlainText(m))
    out.push('\n---\n')
  }

  out.push('## Cornerstone explainers (full Q&A)\n')
  for (const build of cornerstoneBuilders) {
    const nodes = build()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const article = nodes.find((n) => n['@type'] === 'Article') as any
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const faq = nodes.find((n) => n['@type'] === 'FAQPage') as any
    if (!article) continue
    out.push(`### ${article.headline}\n`)
    out.push(`URL: ${article.url}`)
    out.push(`Description: ${article.description}\n`)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for (const q of (faq?.mainEntity ?? []) as any[]) {
      out.push(`**${q.name}**`)
      out.push(`${q.acceptedAnswer?.text ?? ''}\n`)
    }
    out.push('\n---\n')
  }

  return out.join('\n')
}

const enIndex = buildIndex('en')
const full = buildFull(enIndex)

// Most-read / most-cited articles (GSC 2026-10/11) — the short llms.txt lists only these; every other
// article stays in /llms-index.txt. Slugs that no longer exist are skipped.
const KEY_ARTICLES = [
  'normal-hrv-by-age', 'resting-heart-rate-by-age', 'how-much-alcohol-lowers-hrv', 'how-long-does-alcohol-stay-in-your-system',
  'alpha-brain-waves', 'how-to-measure-hrv-consistently', 'why-is-my-apple-watch-hrv-low', 'what-to-do-after-low-hrv-reading', 'how-to-raise-hrv-naturally',
  'apple-watch-recovery-hrv-vs-overall-hrv', 'box-breathing-how-it-works', 'physiological-sigh', '4-7-8-breathing',
  'coherent-breathing-guide', 'cardiac-coherence-365-method', 'vagus-nerve-exercises', 'how-to-lower-cortisol',
  'nicotine-vaping-hrv-heart-rate', 'eating-late-heart-rate-sleep', 'meditation-with-measurable-progress',
]

/** The short llms.txt (~25 KB): product, how it measures, Science, Psychology, Tools, key articles and
 * the review hub. AI crawlers often read only the start of a file, so the 250 KB link index moved to
 * /llms-index.txt and the full bodies stay in /llms-full.txt. */
function buildShort(index: string): string {
  const sec = (title: string) => {
    const m = index.match(new RegExp(`\\n## ${title.replace(/[()]/g, '\\$&')}[^\\n]*\\n[\\s\\S]*?(?=\\n## |$)`))
    return m ? m[0].trim() : ''
  }
  const bySlug = new Map(articles.map((a) => [a.slug, a]))
  const keyLines = KEY_ARTICLES.filter((s) => bySlug.has(s)).map((s) => {
    const a = bySlug.get(s)!
    return `- [${a.title}](${SITE_URL}/articles/${s}): ${a.description}`
  })
  return [
    HEADER.replace(
      '- For full article and glossary bodies in markdown, use /llms-full.txt.',
      `- This is the short index. Every page (all ${articles.length} articles, ${glossaryTerms.length} glossary terms, all reviews): ${SITE_URL}/llms-index.txt. Full markdown bodies: ${SITE_URL}/llms-full.txt.`,
    ),
    sec('Core pages'),
    sec('Psychology'),
    sec('Tools (free calculators)'),
    `## Key articles\n\n${keyLines.join('\n')}\n- [All articles by topic](${SITE_URL}/articles)`,
    `## Reviews\n\nIndependent, criteria-based reviews of wellness wearables, apps and biohacking devices: ${SITE_URL}/reviews (scoring methodology: ${SITE_URL}/reviews/methodology). All ${reviews.length} reviews and ${comparisons.length + headToHeads.length} comparisons are listed in ${SITE_URL}/llms-index.txt.`,
    `## More\n\n- [Full link index](${SITE_URL}/llms-index.txt)\n- [Full text (markdown)](${SITE_URL}/llms-full.txt)\n- [Glossary](${SITE_URL}/glossary)\n- [Privacy Policy](${SITE_URL}/privacy)`,
  ].filter(Boolean).join('\n\n') + '\n'
}

const shortIndex = buildShort(enIndex)
writeFileSync(join(distDir, 'llms.txt'), shortIndex)
writeFileSync(join(distDir, 'llms-index.txt'), enIndex)
writeFileSync(join(distDir, 'llms-full.txt'), full)
console.log(`[llms-txt] short llms.txt ${(shortIndex.length / 1024).toFixed(1)}KB, llms-index.txt ${(enIndex.length / 1024).toFixed(1)}KB`)

// Per-locale index files. We do NOT emit a per-locale llms-full.txt because
// glossary bodies and most articles' content fields are still EN-only —
// shipping a half-translated full dump would be misleading for AI agents.
// Once full localised bodies exist a follow-up PR can add /<lang>/llms-full.txt.
const sizesByLang: Record<string, number> = { en: enIndex.length }
for (const lang of NON_EN_LANGS) {
  const localised = buildIndex(lang)
  const localeDir = join(distDir, lang)
  mkdirSync(localeDir, { recursive: true })
  writeFileSync(join(localeDir, 'llms.txt'), localised)
  sizesByLang[lang] = localised.length
}

const sizesPretty = Object.entries(sizesByLang)
  .map(([l, n]) => `${l}=${(n / 1024).toFixed(1)}KB`)
  .join(', ')
console.log(
  `[llms-txt] Generated llms.txt (${sizesPretty}) and llms-full.txt (${(full.length / 1024).toFixed(1)} KB)`,
)
