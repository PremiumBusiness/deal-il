#!/usr/bin/env node
/**
 * Deal-IL ingestion script (Node >= 18, no external dependencies).
 *
 * Pulls the newest public posts from each configured source via its public
 * RSS feed / WordPress REST API (and a public channel preview page for the
 * source whose site is bot-blocked), extracts title / description / image /
 * ILS price (USD converted via frankfurter.app) / coupon code / product
 * link, strips other affiliates' tags, short links and any source names,
 * skips expired or price-less posts, de-duplicates across sources by
 * normalized product URL and title similarity, and writes data/deals.json.
 *
 * Runs in GitHub Actions every 3 hours; can also be run locally:
 *   node scripts/fetch-deals.mjs
 */
import { writeFile, readFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, "data", "deals.json");
const MAX_DEALS = 140;
const UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

/* Sources in priority order (first = primary). `name` is internal only and
   is never written to deals.json or shown in the UI. */
const SOURCES = [
  { name: "buywithus", base: "https://www.buywithus.org" },
  { name: "ali-buy", base: "https://ali-buy.com" },
  { name: "ineedit", base: "https://ineedit.co.il" },
  { name: "reutbuyitforme", base: "https://reutbuyitforme.com" },
  { name: "dlz", base: "https://dlz.co.il", path: "/dealstore/aliexpress/", search: "aliexpress" },
  { name: "zeprakti", telegram: "https://t.me/s/zeprakti1" },
];

/* Strings that must never survive into a published deal (source credits). */
const SOURCE_STRINGS = [
  "buywithus", "buy with us", "ali-buy", "alibuy", "ineedit", "i need it",
  "reutbuyitforme", "reut buy it for me", "dlz.co.il", "dealstore",
  "zeprakti", "זה פרקטי", "רעות תקני לי", "דילז", "קופונים שווים", "ערוץ הטלגרם", "מבית דילז", "קניות ברשת", "מלך הקופונים", "ביג דיל",
  "דילים לאליאקספרס", "פורסם בטלגרם", "פורסם בפייסבוק", "הועתק מ",
  "t.me/", "telegram.me/", "facebook.com/groups",
];
const SOURCE_HOSTS = [
  "buywithus.org", "ali-buy.com", "ineedit.co.il", "reutbuyitforme.com",
  "dlz.co.il", "zeprakti.com", "t.me", "telegram.me", "facebook.com",
  "instagram.com", "youtube.com", "youtu.be", "whatsapp.com", "wa.me",
];
const STORE_HOSTS = [
  [/aliexpress\./, "AliExpress"],
  [/amazon\./, "Amazon"],
  [/ebay\./, "eBay"],
  [/ksp\.co\.il/, "KSP"],
  [/ivory\.co\.il/, "Ivory"],
  [/bug\.co\.il/, "Bug"],
  [/\.co\.il$/, "חנות ישראלית"],
];
const SHORT_HOSTS = [
  "s.click.aliexpress.com", "amzn.to", "a.co", "bit.ly", "tinyurl.com",
  "cutt.ly", "rb.gy", "shorturl.at", "t.ly", "ow.ly", "is.gd", "v.gd",
];
const TRACKING_PARAMS = /^(utm_|aff_|aff$|ref$|ref_|tag$|srsltid$|gclid$|fbclid$|mc_|_ga|spm$|scm$|algo_|pdp_|gatewayAdapt$|tt$|src$|channel$)/i;

/* ---------------- generic helpers ---------------- */
async function fetchText(url, timeoutMs = 20000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": UA, Accept: "application/json,text/html,application/rss+xml,*/*" },
      redirect: "follow",
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return { text: await res.text(), finalUrl: res.url };
  } finally {
    clearTimeout(timer);
  }
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", hellip: "…", ndash: "–", mdash: "—", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”" };
function decodeEntities(s) {
  return String(s ?? "")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&([a-z]+);/gi, (m, name) => ENTITIES[name.toLowerCase()] ?? m);
}
function stripHtml(html) {
  return decodeEntities(
    String(html ?? "")
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|li|h\d)>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
  ).replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();
}
function cleanText(s, maxLen) {
  let out = stripHtml(s);
  for (const bad of SOURCE_STRINGS) {
    out = out.replace(new RegExp(bad.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), " ");
  }
  out = out
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/#[\p{L}\p{N}_]+/gu, " ")
    .replace(/[!！]{2,}/g, "!")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[-–—|•·:]+/, "")
    .trim();
  if (maxLen && out.length > maxLen) out = out.slice(0, maxLen - 1).trim() + "…";
  return out;
}
const hostOf = (url) => { try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return ""; } };

/* ---------------- price / coupon extraction ---------------- */
let usdToIls = null;
async function getUsdRate() {
  if (usdToIls) return usdToIls;
  try {
    const { text } = await fetchText("https://api.frankfurter.app/latest?from=USD&to=ILS", 8000);
    const rate = JSON.parse(text)?.rates?.ILS;
    usdToIls = rate > 0 ? rate : 3.7;
  } catch {
    usdToIls = 3.7; // fallback; still better than dropping USD-priced deals
  }
  return usdToIls;
}
const toNumber = (s) => Number(String(s).replace(/,/g, ""));

function extractPrices(text, rate) {
  const candidates = [];
  const patterns = [
    { re: /(?:₪|ש["״']?ח|ILS)\s*([\d,]+(?:\.\d+)?)|([\d,]+(?:\.\d+)?)\s*(?:₪|ש["״']?ח|ILS)/gi, mult: 1 },
    { re: /\$\s*([\d,]+(?:\.\d+)?)|([\d,]+(?:\.\d+)?)\s*(?:\$|USD|דולר)/gi, mult: rate },
    { re: /€\s*([\d,]+(?:\.\d+)?)|([\d,]+(?:\.\d+)?)\s*(?:€|EUR|יורו)/gi, mult: rate * 1.16 },
    { re: /£\s*([\d,]+(?:\.\d+)?)|([\d,]+(?:\.\d+)?)\s*(?:£|GBP|פאונד)/gi, mult: rate * 1.34 },
  ];
  for (const { re, mult } of patterns) {
    for (const m of text.matchAll(re)) {
      const v = toNumber(m[1] || m[2]) * mult;
      if (v < 5 || v > 20000) continue;
      const ctx = text.slice(Math.max(0, m.index - 45), m.index + m[0].length + 25);
      let score = 0;
      if (/מחיר\s*(מבצע|סופי|אחרי|עם)|במחיר|רק\s*$|עולה|לשלם|מחיר:/.test(ctx)) score += 6;
      if (/במקום|מחיר\s*(רגיל|מקורי|קודם)|לפני\s*הנחה/.test(ctx)) score -= 8;
      if (/מעל|מינימום|הנחה\s*של|חיסכון|חוסכים|משלוח|קופון|עד\s*$/.test(ctx)) score -= 6;
      if (v < 20) score -= 3;
      candidates.push({ v: Math.round(v), score, index: m.index, ctx });
    }
  }
  if (!candidates.length) return { price: null, originalPrice: null };
  candidates.sort((a, b) => b.score - a.score || a.index - b.index);
  const best = candidates[0];
  if (best.score < -4) return { price: null, originalPrice: null };
  const original = candidates
    .filter((c) => c.v > best.v * 1.1 && /במקום|מחיר\s*(רגיל|מקורי|קודם)|לפני\s*הנחה/.test(c.ctx))
    .sort((a, b) => b.v - a.v)[0];
  return { price: best.v, originalPrice: original ? original.v : null };
}

function extractCoupon(text) {
  const patterns = [
    /(?:קוד\s*קופון|קופון|coupon(?:\s*code)?|promo\s*code|קוד\s*הנחה)\s*[:\-–]?\s*([A-Za-z0-9][A-Za-z0-9\-_]{2,24})/i,
    /\bקוד\s*[:\-–]\s*([A-Za-z0-9][A-Za-z0-9\-_]{2,24})/,
  ];
  for (const re of patterns) {
    const m = text.match(re);
    if (m) {
      const code = m[1].trim();
      // Must look like a code, not a Hebrew/English word.
      if (/[A-Za-z]/.test(code) && !/^(הנחה|קופון|coupon|code|the|and)$/i.test(code)) return code;
    }
  }
  return null;
}

/* ---------------- links ---------------- */
function cleanUrl(raw) {
  try {
    const u = new URL(raw);
    for (const key of [...u.searchParams.keys()]) {
      if (TRACKING_PARAMS.test(key)) u.searchParams.delete(key);
    }
    u.hash = "";
    return u.toString();
  } catch {
    return raw;
  }
}
async function resolveShortLink(url) {
  if (!SHORT_HOSTS.includes(hostOf(url))) return url;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 12000);
    const res = await fetch(url, { headers: { "User-Agent": UA }, redirect: "follow", signal: ctrl.signal });
    clearTimeout(timer);
    return res.url || url;
  } catch {
    return url;
  }
}
function extractLinks(html) {
  const links = [];
  for (const m of String(html ?? "").matchAll(/href\s*=\s*["']([^"']+)["']/gi)) {
    const href = decodeEntities(m[1]).trim();
    if (/^https?:\/\//i.test(href)) links.push(href);
  }
  for (const m of stripHtml(html).matchAll(/https?:\/\/[^\s<>"')]+/gi)) links.push(m[0]);
  return [...new Set(links)];
}
async function pickProductLink(html) {
  const candidates = extractLinks(html).filter((l) => {
    const h = hostOf(l);
    return h && !SOURCE_HOSTS.some((s) => h === s || h.endsWith("." + s));
  });
  // Prefer known stores, then short links (usually store redirects), then anything else.
  const scored = candidates.map((l) => {
    const h = hostOf(l);
    let score = 0;
    if (STORE_HOSTS.some(([re]) => re.test(h))) score += 3;
    if (SHORT_HOSTS.includes(h)) score += 2;
    if (/\/item\/|\/dp\/|\/product|\/p\//i.test(l)) score += 1;
    return { l, score };
  }).sort((a, b) => b.score - a.score);
  if (!scored.length) return null;
  return cleanUrl(await resolveShortLink(scored[0].l));
}
function detectStore(url) {
  const h = hostOf(url);
  for (const [re, name] of STORE_HOSTS) if (re.test(h)) return name;
  return "חנות אונליין";
}

/* ---------------- classification ---------------- */
const CATEGORY_RULES = [
  ["כלי עבודה", /מקדחה|מברגה|כלי עבודה|מסור|פטיש|drill|tool|wrench|screwdriver/i],
  ["רכב ותחבורה", /רכב|אופנוע|אופניים|קורקינט|צמיג|car|bike|scooter|dash ?cam/i],
  ["ילדים ומשפחה", /ילדים|תינוק|צעצוע|לגו|lego|kids|baby|toy/i],
  ["חיות מחמד", /כלב|חתול|חיות מחמד|pet|dog|cat/i],
  ["ספורט ופנאי", /ספורט|כושר|ריצה|יוגה|מחנאות|קמפינג|fitness|sport|camping/i],
  ["אופנה ולייף-סטייל", /נעל|בגד|חולצה|שמלה|תיק|שעון יד|משקפי שמש|fashion|shoes|watch(?!.*smart)/i],
  ["עיצוב הבית", /מנורה|תאורה|שטיח|וילון|כרית|רהיט|עיצוב|lamp|lighting|decor/i],
  ["בית ומטבח", /מטבח|סיר|מחבת|שואב|רובוט|מקרר|תנור|בלנדר|קפה|kitchen|vacuum|robot|coffee|air fryer/i],
  ["גאדג'טים וטכנולוגיה", /אוזניות|טלפון|סמארטפון|מחשב|טאבלט|מצלמה|רחפן|שעון חכם|רמקול|מטען|earbuds|phone|laptop|camera|drone|smart ?watch|speaker|charger|usb|bluetooth/i],
];
function classify(text) {
  for (const [cat, re] of CATEGORY_RULES) if (re.test(text)) return cat;
  return "צרכנות וכללי";
}

/* ---------------- source fetchers ---------------- */
function wpCandidates(source) {
  const q = source.search ? `&search=${encodeURIComponent(source.search)}` : "";
  return [
    `${source.base}/wp-json/wp/v2/posts?per_page=30&_embed=1${q}`,
    `${source.base}/?rest_route=/wp/v2/posts&per_page=30&_embed=1${q}`,
    `${source.base}${source.path || "/"}feed/`,
    `${source.base}/feed/`,
  ];
}
function imageFromWpPost(post) {
  const media = post?._embedded?.["wp:featuredmedia"]?.[0];
  return media?.source_url || media?.media_details?.sizes?.medium_large?.source_url || null;
}
function parseRss(xml) {
  const items = [];
  for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)) {
    const block = m[1];
    const pick = (tag) => {
      const mm = block.match(new RegExp(`<${tag}[^>]*>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?</${tag}>`, "i"));
      return mm ? mm[1].trim() : "";
    };
    const media = block.match(/<media:content[^>]+url=["']([^"']+)["']/i) ||
      block.match(/<enclosure[^>]+url=["']([^"']+)["']/i);
    items.push({
      title: pick("title"),
      content: pick("content:encoded") || pick("description"),
      excerpt: pick("description"),
      date: pick("pubDate"),
      image: media ? media[1] : null,
    });
  }
  return items;
}
async function fetchWordPressSource(source) {
  let lastErr;
  for (const url of wpCandidates(source)) {
    try {
      const { text } = await fetchText(url);
      if (text.trimStart().startsWith("[") || text.trimStart().startsWith("{")) {
        const posts = JSON.parse(text);
        if (Array.isArray(posts) && posts.length) {
          return posts.map((p) => ({
            title: p.title?.rendered || "",
            content: p.content?.rendered || "",
            excerpt: p.excerpt?.rendered || "",
            date: p.date_gmt ? p.date_gmt + "Z" : p.date,
            image: imageFromWpPost(p),
          }));
        }
      } else if (/<item>/i.test(text)) {
        const items = parseRss(text);
        if (items.length) return items;
      }
      lastErr = new Error("empty response");
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error("no endpoint worked");
}

/* Public channel preview (t.me/s/<channel>) — used when the site itself
   is behind a bot wall. Parses message blocks from the preview HTML. */
async function fetchTelegramPreview(url) {
  const { text: html } = await fetchText(url);
  const posts = [];
  const blocks = html.split(/tgme_widget_message_wrap/).slice(1);
  for (const block of blocks) {
    const textMatch = block.match(/tgme_widget_message_text[^>]*>([\s\S]*?)<\/div>/i);
    if (!textMatch) continue;
    const photo = block.match(/tgme_widget_message_photo_wrap[^>]+style="[^"]*url\(['"]?([^'")]+)['"]?\)/i);
    const date = block.match(/<time[^>]+datetime="([^"]+)"/i);
    const rawText = stripHtml(textMatch[1]);
    const firstLine = rawText.split("\n").map((l) => l.trim()).find(Boolean) || "";
    posts.push({
      title: firstLine,
      content: textMatch[1],
      excerpt: rawText,
      date: date ? date[1] : null,
      image: photo ? photo[1] : null,
    });
  }
  if (!posts.length) throw new Error("no messages in channel preview");
  return posts.reverse(); // preview lists oldest first
}

/* ---------------- normalization ---------------- */
const EXPIRED_RE = /פג\s*תוקף|הסתיים|המבצע\s*נגמר|אזל\s*מהמלאי|expired|sold\s*out/i;
/* Content/announcement posts are not deals: weekly channel updates,
   coupon guides and "coupons page" posts carry a stray price and slip
   in as fake product cards (and can leak source/channel wording). */
const NON_DEAL_TITLE_RE = /טלגרם|telegram|עדכון\s*שבועי|מדריך\s*(ה)?קופונים|קופונים\s*לאתר|רשימת\s*קופונים|איך\s*להשתמש\s*בקופון/i;

async function normalizePost(post, rate) {
  const rawText = stripHtml(`${post.title}\n${post.content || ""}\n${post.excerpt || ""}`);
  if (EXPIRED_RE.test(rawText)) return null;

  const { price, originalPrice } = extractPrices(rawText, rate);
  if (!price) return null;

  const url = await pickProductLink(post.content || post.excerpt || "");
  if (!url) return null;

  const title = cleanText(post.title, 110);
  if (title.length < 6) return null;
  if (NON_DEAL_TITLE_RE.test(title)) return null;

  let image = post.image || null;
  if (!image) {
    const img = String(post.content || "").match(/<img[^>]+src=["']([^"']+)["']/i);
    if (img) image = decodeEntities(img[1]);
  }
  if (image && SOURCE_HOSTS.some((h) => hostOf(image).endsWith(h))) {
    // Keep product photos even when hosted by a source CDN, but drop logos.
    if (/logo|favicon|avatar/i.test(image)) image = null;
  }

  const description = cleanText(post.excerpt || post.content || "", 220)
    .replace(title, "").trim();
  const coupon = extractCoupon(rawText);
  const discount = originalPrice ? Math.round((1 - price / originalPrice) * 100) : 0;
  const publishedAt = post.date && !Number.isNaN(Date.parse(post.date))
    ? new Date(post.date).toISOString()
    : new Date().toISOString();

  return {
    id: createHash("sha1").update(normalizedUrlKey(url) + "|" + title).digest("hex").slice(0, 16),
    title,
    description: description.length >= 12 ? description : "",
    image,
    price,
    originalPrice,
    discount,
    coupon,
    url,
    store: detectStore(url),
    category: classify(`${title} ${description}`),
    shipping: /משלוח\s*חינם|free\s*shipping/i.test(rawText)
      ? "משלוח חינם"
      : /choice/i.test(rawText) ? "Choice" : /כולל\s*משלוח/.test(rawText) ? "כולל משלוח" : "",
    hot: discount >= 45,
    publishedAt,
  };
}

function normalizedUrlKey(url) {
  try {
    const u = new URL(url);
    const item = u.pathname.match(/\/item\/(\d+)\.html/) || u.searchParams.get("itemId");
    if (item) return `item:${Array.isArray(item) ? item[1] : item}`;
    return (u.hostname.replace(/^www\./, "") + u.pathname.replace(/\/$/, "")).toLowerCase();
  } catch {
    return url.toLowerCase();
  }
}
function titleTokens(title) {
  return new Set(title.toLowerCase().replace(/[^\p{L}\p{N} ]/gu, " ").split(/\s+/).filter((w) => w.length > 2));
}
function titleSimilarity(a, b) {
  const ta = titleTokens(a), tb = titleTokens(b);
  if (!ta.size || !tb.size) return 0;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  return inter / Math.min(ta.size, tb.size);
}

function dedupe(deals) {
  const kept = [];
  const byKey = new Map();
  for (const deal of deals) { // already in source-priority order
    const key = normalizedUrlKey(deal.url);
    let existing = byKey.get(key);
    if (!existing) {
      existing = kept.find((k) => titleSimilarity(k.title, deal.title) >= 0.82);
    }
    if (!existing) {
      kept.push(deal);
      byKey.set(key, deal);
      continue;
    }
    // Merge duplicate into the higher-priority card: best price, any coupon.
    if (deal.price < existing.price) {
      existing.originalPrice = Math.max(existing.originalPrice || 0, existing.price) || null;
      existing.price = deal.price;
    }
    if (!existing.coupon && deal.coupon) existing.coupon = deal.coupon;
    if (!existing.image && deal.image) existing.image = deal.image;
    if (!existing.description && deal.description) existing.description = deal.description;
    if (deal.originalPrice && (!existing.originalPrice || deal.originalPrice > existing.originalPrice)) {
      existing.originalPrice = deal.originalPrice;
    }
    existing.discount = existing.originalPrice > existing.price
      ? Math.round((1 - existing.price / existing.originalPrice) * 100) : 0;
    existing.hot = existing.discount >= 45;
    if (new Date(deal.publishedAt) > new Date(existing.publishedAt)) {
      existing.publishedAt = deal.publishedAt;
    }
  }
  return kept;
}

/* ---------------- main ---------------- */
async function main() {
  const rate = await getUsdRate();
  const collected = [];
  for (const source of SOURCES) {
    try {
      const posts = source.telegram
        ? await fetchTelegramPreview(source.telegram)
        : await fetchWordPressSource(source);
      let added = 0;
      for (const post of posts) {
        const deal = await normalizePost(post, rate);
        if (deal) { collected.push(deal); added++; }
      }
      console.log(`[deal-il] ${source.name}: ${posts.length} posts, ${added} deals`);
    } catch (err) {
      console.warn(`[deal-il] ${source.name} failed: ${err.message}`);
    }
  }

  const deals = dedupe(collected)
    .sort((a, b) => new Date(b.publishedAt) - new Date(a.publishedAt))
    .slice(0, MAX_DEALS);

  if (!deals.length) {
    // Keep the previous file rather than publishing an empty feed.
    try {
      const prev = JSON.parse(await readFile(OUT, "utf8"));
      if (prev?.deals?.length) {
        console.warn("[deal-il] no new deals fetched; keeping previous deals.json");
        return;
      }
    } catch { /* fall through and write the empty-but-valid file */ }
  }

  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify({ updatedAt: new Date().toISOString(), deals }, null, 2) + "\n", "utf8");
  console.log(`[deal-il] wrote ${deals.length} deals (${deals.filter((d) => d.coupon).length} with coupons) to data/deals.json`);
}

main().catch((err) => {
  console.error("[deal-il] fatal:", err);
  process.exit(1);
});
