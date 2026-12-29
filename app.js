"use strict";

/* Deal-IL — static front-end. Deals come from data/deals.json,
   refreshed by the GitHub Actions ingestion script every few hours. */

const CATEGORIES = [
  "הכל",
  "גאדג'טים וטכנולוגיה",
  "בית ומטבח",
  "עיצוב הבית",
  "כלי עבודה",
  "רכב ותחבורה",
  "ילדים ומשפחה",
  "אופנה ולייף-סטייל",
  "ספורט ופנאי",
  "חיות מחמד",
  "צרכנות וכללי",
];
const ISRAELI_STORES = ["KSP", "Ivory", "Bug", "חנות ישראלית"];
const PAGE_SIZE = 24;

const COUPONS = [
  { code: "ILAFFD1", title: "$3 הנחה בקנייה מעל $29", tier: "קופון גלובלי לישראל" },
  { code: "ILAFFD2", title: "$6 הנחה בקנייה מעל $59", tier: "קופון גלובלי לישראל" },
  { code: "ILAFFD3", title: "$9 הנחה בקנייה מעל $89", tier: "קופון גלובלי לישראל" },
  { code: "ILAFFD4", title: "$16 הנחה בקנייה מעל $149", tier: "קופון גלובלי לישראל" },
  { code: "ILAFFD5", title: "$23 הנחה בקנייה מעל $199", tier: "קופון גלובלי לישראל" },
  { code: "ILAFFD6", title: "$30 הנחה בקנייה מעל $269", tier: "קופון גלובלי לישראל" },
  { code: "ILAFFD7", title: "$40 הנחה בקנייה מעל $369", tier: "קופון גלובלי לישראל" },
];

const state = {
  deals: [],
  updatedAt: null,
  tab: "deals",
  category: "הכל",
  query: "",
  store: "all",
  price: "all",
  sort: "newest",
  couponOnly: false,
  shown: PAGE_SIZE,
  favorites: new Set(JSON.parse(localStorage.getItem("dealil:favorites") || "[]")),
  votes: JSON.parse(localStorage.getItem("dealil:couponVotes") || "{}"),
};

const $ = (id) => document.getElementById(id);
const els = {
  grid: $("dealsGrid"), empty: $("dealsEmpty"), loadMore: $("loadMoreBtn"),
  chips: $("categoryChips"), search: $("searchInput"), store: $("storeFilter"),
  price: $("priceFilter"), sort: $("sortSelect"), couponChip: $("couponChip"),
  couponCount: $("couponCount"), refresh: $("refreshBtn"), lastUpdated: $("lastUpdated"),
  newCount: $("newCount"), syncDot: $("syncStatus"), favGrid: $("favoritesGrid"),
  favEmpty: $("favoritesEmpty"), favBadge: $("favBadge"), couponsGrid: $("couponsGrid"),
  modalBackdrop: $("modalBackdrop"), modalContent: $("modalContent"), toast: $("toast"),
};

/* ---------- helpers ---------- */
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const fmtPrice = (n) => "₪" + Number(n).toLocaleString("he-IL", { maximumFractionDigits: 0 });

function relTime(iso) {
  if (!iso) return "";
  const diff = Date.now() - new Date(iso).getTime();
  if (Number.isNaN(diff)) return "";
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return "עכשיו";
  if (mins < 60) return `לפני ${mins} דקות`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return hours === 1 ? "לפני שעה" : `לפני ${hours} שעות`;
  const days = Math.floor(hours / 24);
  if (days === 1) return "אתמול";
  if (days < 7) return `לפני ${days} ימים`;
  return new Date(iso).toLocaleDateString("he-IL");
}

let toastTimer;
function toast(msg) {
  els.toast.textContent = msg;
  els.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { els.toast.hidden = true; }, 2600);
}

async function copyText(text, btn) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text; ta.style.position = "fixed"; ta.style.opacity = "0";
    document.body.appendChild(ta); ta.select();
    document.execCommand("copy"); ta.remove();
  }
  toast(`הקוד ${text} הועתק`);
  if (btn) {
    const old = btn.textContent;
    btn.textContent = "הועתק!";
    btn.classList.add("copied");
    setTimeout(() => { btn.textContent = old; btn.classList.remove("copied"); }, 1800);
  }
}

function saveFavorites() {
  localStorage.setItem("dealil:favorites", JSON.stringify([...state.favorites]));
  els.favBadge.hidden = state.favorites.size === 0;
  els.favBadge.textContent = state.favorites.size;
}

/* ---------- theme ---------- */
function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  localStorage.setItem("dealil:theme", theme);
}
applyTheme(localStorage.getItem("dealil:theme") ||
  (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"));
$("themeBtn").addEventListener("click", () =>
  applyTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark"));

/* ---------- tabs ---------- */
function switchTab(tab) {
  state.tab = tab;
  document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === tab));
  ["deals", "coupons", "favorites"].forEach((v) =>
    $("view-" + v).classList.toggle("active", v === tab));
  if (tab === "favorites") renderFavorites();
  window.scrollTo({ top: 0, behavior: "smooth" });
}
document.querySelectorAll(".tab").forEach((t) =>
  t.addEventListener("click", () => switchTab(t.dataset.tab)));
$("brandHome").addEventListener("click", (e) => { e.preventDefault(); switchTab("deals"); });

/* ---------- deal card ---------- */
function couponBoxHtml(deal) {
  if (!deal.coupon) return "";
  return `<div class="coupon-box">
    <span><span class="coupon-label">קוד קופון למבצע</span>
    <span class="coupon-code">${esc(deal.coupon)}</span></span>
    <button class="copy-btn" type="button" data-copy="${esc(deal.coupon)}">העתק קוד</button>
  </div>`;
}

function cardHtml(deal) {
  const fav = state.favorites.has(deal.id);
  const discount = deal.discount ||
    (deal.originalPrice > deal.price
      ? Math.round((1 - deal.price / deal.originalPrice) * 100) : 0);
  const shareText = encodeURIComponent(
    `Deal-IL: ${deal.title} — ${fmtPrice(deal.price)}${deal.coupon ? ` עם קוד קופון ${deal.coupon}` : ""}\n${deal.url}`);
  return `<article class="card" data-id="${esc(deal.id)}">
    <div class="card-media" data-open="${esc(deal.id)}" role="button" tabindex="0" aria-label="${esc(deal.title)}">
      ${deal.image
        ? `<img src="${esc(deal.image)}" alt="${esc(deal.title)}" loading="lazy" onerror="this.outerHTML='<div class=&quot;img-fallback&quot;>D</div>'">`
        : `<div class="img-fallback">D</div>`}
      <div class="badges">
        ${deal.store ? `<span class="badge">${esc(deal.store)}</span>` : ""}
        ${discount >= 5 ? `<span class="badge discount">-${discount}%</span>` : ""}
        ${deal.hot ? `<span class="badge hot">דיל חם 🔥</span>` : ""}
        ${deal.coupon ? `<span class="badge coupon">עם קופון להעתקה</span>` : ""}
      </div>
    </div>
    <div class="card-body">
      <h3 class="card-title" data-open="${esc(deal.id)}">${esc(deal.title)}</h3>
      ${deal.description ? `<p class="card-desc">${esc(deal.description)}</p>` : ""}
      <div class="price-row">
        <span class="price">${fmtPrice(deal.price)}</span>
        ${deal.originalPrice > deal.price ? `<span class="price-old">${fmtPrice(deal.originalPrice)}</span>` : ""}
        ${deal.shipping ? `<span class="shipping">${esc(deal.shipping)}</span>` : ""}
      </div>
      ${couponBoxHtml(deal)}
      <div class="card-actions">
        <a class="deal-btn" href="${esc(deal.url)}" target="_blank" rel="noopener noreferrer">לעמוד המבצע</a>
        <button class="mini-btn fav ${fav ? "active" : ""}" type="button" data-fav="${esc(deal.id)}" aria-label="שמירה למועדפים" title="מועדפים">
          <svg viewBox="0 0 24 24"><path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7z"/></svg>
        </button>
        <a class="mini-btn" href="https://wa.me/?text=${shareText}" target="_blank" rel="noopener noreferrer" aria-label="שיתוף בוואטסאפ" title="שיתוף בוואטסאפ">
          <svg viewBox="0 0 24 24"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><path d="m8.59 13.51 6.83 3.98M15.41 6.51l-6.82 3.98"/></svg>
        </a>
      </div>
      <div class="card-meta"><span>${esc(deal.category || "")}</span><span>${relTime(deal.publishedAt)}</span></div>
    </div>
  </article>`;
}

function bindCards(container) {
  container.querySelectorAll("[data-copy]").forEach((b) =>
    b.addEventListener("click", () => copyText(b.dataset.copy, b)));
  container.querySelectorAll("[data-fav]").forEach((b) =>
    b.addEventListener("click", () => toggleFavorite(b.dataset.fav)));
  container.querySelectorAll("[data-open]").forEach((el) => {
    el.addEventListener("click", () => openModal(el.dataset.open));
    el.addEventListener("keydown", (e) => { if (e.key === "Enter") openModal(el.dataset.open); });
  });
}

function toggleFavorite(id) {
  if (state.favorites.has(id)) { state.favorites.delete(id); toast("הוסר מהמועדפים"); }
  else { state.favorites.add(id); toast("נשמר במועדפים"); }
  saveFavorites();
  renderDeals(false);
  if (state.tab === "favorites") renderFavorites();
}

/* ---------- filtering / sorting ---------- */
function filteredDeals() {
  const q = state.query.trim().toLowerCase();
  let list = state.deals.filter((d) => {
    if (state.category !== "הכל" && d.category !== state.category) return false;
    if (state.couponOnly && !d.coupon) return false;
    if (state.store === "israeli") { if (!ISRAELI_STORES.includes(d.store)) return false; }
    else if (state.store !== "all" && d.store !== state.store) return false;
    if (state.price !== "all") {
      const [min, max] = state.price.split("-").map((v) => (v === "" ? Infinity : Number(v)));
      if (d.price < min || d.price > max) return false;
    }
    if (q) {
      const hay = `${d.title} ${d.description || ""} ${d.category || ""} ${d.store || ""}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  const disc = (d) => d.discount || (d.originalPrice > d.price ? (1 - d.price / d.originalPrice) * 100 : 0);
  switch (state.sort) {
    case "discount": list.sort((a, b) => disc(b) - disc(a)); break;
    case "price-asc": list.sort((a, b) => a.price - b.price); break;
    case "price-desc": list.sort((a, b) => b.price - a.price); break;
    case "coupon": list.sort((a, b) => (b.coupon ? 1 : 0) - (a.coupon ? 1 : 0) ||
      new Date(b.publishedAt) - new Date(a.publishedAt)); break;
    default: list.sort((a, b) => new Date(b.publishedAt) - new Date(a.publishedAt));
  }
  return list;
}

function renderDeals(resetShown = true) {
  if (resetShown) state.shown = PAGE_SIZE;
  const list = filteredDeals();
  const visible = list.slice(0, state.shown);
  els.grid.innerHTML = visible.map(cardHtml).join("");
  bindCards(els.grid);
  els.empty.hidden = list.length > 0;
  els.loadMore.hidden = list.length <= state.shown;
  const withCoupon = state.deals.filter((d) => d.coupon).length;
  els.couponCount.textContent = withCoupon ? `(${withCoupon})` : "";
}

function renderFavorites() {
  const list = state.deals.filter((d) => state.favorites.has(d.id));
  els.favGrid.innerHTML = list.map(cardHtml).join("");
  bindCards(els.favGrid);
  els.favEmpty.hidden = list.length > 0;
}

function renderCoupons() {
  els.couponsGrid.innerHTML = COUPONS.map((c) => {
    const vote = state.votes[c.code];
    return `<article class="card coupon-card">
      <span class="coupon-tier">${esc(c.tier)}</span>
      <h3>${esc(c.title)}</h3>
      <p>הדביקו את הקוד בקופה של AliExpress ובדקו שהוא מתקבל לפני התשלום.</p>
      <div class="coupon-meta">
        <span class="shipping">פעיל</span>
        <span class="badge" style="background:var(--surface-2);color:var(--muted)">תוקף מוצג: עד 31.12</span>
      </div>
      <div class="coupon-box">
        <span><span class="coupon-label">קוד קופון</span>
        <span class="coupon-code">${esc(c.code)}</span></span>
        <button class="copy-btn" type="button" data-copy="${esc(c.code)}">העתק קוד</button>
      </div>
      <div class="vote-row">הקופון עבד לכם?
        <button class="vote-btn ${vote === "up" ? "active" : ""}" type="button" data-vote="${esc(c.code)}:up">👍 עבד</button>
        <button class="vote-btn ${vote === "down" ? "active" : ""}" type="button" data-vote="${esc(c.code)}:down">👎 לא עבד</button>
      </div>
    </article>`;
  }).join("");
  els.couponsGrid.querySelectorAll("[data-copy]").forEach((b) =>
    b.addEventListener("click", () => copyText(b.dataset.copy, b)));
  els.couponsGrid.querySelectorAll("[data-vote]").forEach((b) =>
    b.addEventListener("click", () => {
      const [code, v] = b.dataset.vote.split(":");
      state.votes[code] = state.votes[code] === v ? undefined : v;
      localStorage.setItem("dealil:couponVotes", JSON.stringify(state.votes));
      renderCoupons();
    }));
}

/* ---------- modal ---------- */
function openModal(id) {
  const deal = state.deals.find((d) => d.id === id);
  if (!deal) return;
  const discount = deal.discount ||
    (deal.originalPrice > deal.price ? Math.round((1 - deal.price / deal.originalPrice) * 100) : 0);
  const shareText = encodeURIComponent(
    `Deal-IL: ${deal.title} — ${fmtPrice(deal.price)}${deal.coupon ? ` עם קוד קופון ${deal.coupon}` : ""}\n${deal.url}`);
  els.modalContent.innerHTML = `
    ${deal.image ? `<img class="hero-img" src="${esc(deal.image)}" alt="${esc(deal.title)}" onerror="this.remove()">` : ""}
    <div class="modal-body">
      <div class="badges" style="position:static">
        ${deal.store ? `<span class="badge">${esc(deal.store)}</span>` : ""}
        ${discount >= 5 ? `<span class="badge discount">-${discount}%</span>` : ""}
        ${deal.coupon ? `<span class="badge coupon">עם קופון להעתקה</span>` : ""}
      </div>
      <h2 id="modalTitle">${esc(deal.title)}</h2>
      ${deal.description ? `<p class="desc">${esc(deal.description)}</p>` : ""}
      <div class="price-row">
        <span class="price">${fmtPrice(deal.price)}</span>
        ${deal.originalPrice > deal.price ? `<span class="price-old">${fmtPrice(deal.originalPrice)}</span>` : ""}
        ${deal.shipping ? `<span class="shipping">${esc(deal.shipping)}</span>` : ""}
      </div>
      ${couponBoxHtml(deal)}
      <div class="card-actions">
        <a class="deal-btn" href="${esc(deal.url)}" target="_blank" rel="noopener noreferrer">לעמוד המבצע</a>
        <a class="mini-btn" href="https://wa.me/?text=${shareText}" target="_blank" rel="noopener noreferrer" aria-label="שיתוף בוואטסאפ">
          <svg viewBox="0 0 24 24"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><path d="m8.59 13.51 6.83 3.98M15.41 6.51l-6.82 3.98"/></svg>
        </a>
      </div>
      <div class="card-meta"><span>${esc(deal.category || "")}</span><span>${relTime(deal.publishedAt)}</span></div>
      <p class="vat-note">מחיר וקופון כדאי לוודא בעמוד המבצע לפני קנייה.</p>
    </div>`;
  els.modalContent.querySelectorAll("[data-copy]").forEach((b) =>
    b.addEventListener("click", () => copyText(b.dataset.copy, b)));
  els.modalBackdrop.hidden = false;
  document.body.style.overflow = "hidden";
}
function closeModal() {
  els.modalBackdrop.hidden = true;
  document.body.style.overflow = "";
}
$("modalClose").addEventListener("click", closeModal);
els.modalBackdrop.addEventListener("click", (e) => { if (e.target === els.modalBackdrop) closeModal(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeModal(); });

/* ---------- data loading / refresh ---------- */
function setStatus(kind, text) {
  els.syncDot.className = "sync-dot" + (kind ? " " + kind : "");
  if (text) els.lastUpdated.textContent = text;
}
function updatedLabel() {
  return state.updatedAt
    ? `עודכן לאחרונה ${relTime(state.updatedAt)} · ${state.deals.length} דילים בפיד`
    : `${state.deals.length} דילים בפיד`;
}

async function loadDeals(isRefresh = false) {
  const prevIds = new Set(state.deals.map((d) => d.id));
  if (isRefresh) {
    els.refresh.disabled = true;
    els.refresh.classList.add("syncing");
    setStatus("syncing", "מרענן דילים…");
  } else if (!state.deals.length) {
    els.grid.innerHTML = Array.from({ length: 8 }, () => `<div class="card skeleton"></div>`).join("");
  }
  try {
    const res = await fetch(`data/deals.json?t=${Date.now()}`, { cache: "no-store" });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();
    state.deals = Array.isArray(data) ? data : (data.deals || []);
    state.updatedAt = data.updatedAt || null;
    renderDeals();
    renderFavorites();
    const added = isRefresh ? state.deals.filter((d) => !prevIds.has(d.id)).length : 0;
    setStatus("", updatedLabel());
    if (isRefresh) {
      els.newCount.hidden = false;
      els.newCount.textContent = added > 0 ? `+${added} דילים חדשים` : "אין דילים חדשים כרגע";
      toast(added > 0 ? `נוספו ${added} דילים חדשים` : "הפיד מעודכן — אין דילים חדשים כרגע");
      setTimeout(() => { els.newCount.hidden = true; }, 8000);
    }
  } catch (err) {
    setStatus("error", "לא הצלחנו לטעון דילים — נסו לרענן שוב");
    if (!state.deals.length) { els.grid.innerHTML = ""; els.empty.hidden = false; }
    if (isRefresh) toast("הרענון נכשל, נסו שוב");
  } finally {
    els.refresh.disabled = false;
    els.refresh.classList.remove("syncing");
  }
}
els.refresh.addEventListener("click", () => loadDeals(true));
document.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "r" && e.shiftKey) {
    e.preventDefault(); loadDeals(true);
  }
});
setInterval(() => { if (state.updatedAt) setStatus("", updatedLabel()); }, 60000);

/* ---------- controls ---------- */
els.chips.innerHTML = CATEGORIES.map((c) =>
  `<button class="chip ${c === state.category ? "active" : ""}" type="button" data-cat="${esc(c)}">${esc(c)}</button>`).join("");
els.chips.querySelectorAll("[data-cat]").forEach((chip) =>
  chip.addEventListener("click", () => {
    state.category = chip.dataset.cat;
    els.chips.querySelectorAll(".chip").forEach((c) => c.classList.toggle("active", c === chip));
    renderDeals();
  }));
els.search.addEventListener("input", () => { state.query = els.search.value; renderDeals(); });
els.store.addEventListener("change", () => { state.store = els.store.value; renderDeals(); });
els.price.addEventListener("change", () => { state.price = els.price.value; renderDeals(); });
els.sort.addEventListener("change", () => { state.sort = els.sort.value; renderDeals(); });
els.couponChip.addEventListener("click", () => {
  state.couponOnly = !state.couponOnly;
  els.couponChip.setAttribute("aria-pressed", String(state.couponOnly));
  renderDeals();
});
els.loadMore.addEventListener("click", () => { state.shown += PAGE_SIZE; renderDeals(false); });

/* ---------- init ---------- */
saveFavorites();
renderCoupons();
loadDeals();
