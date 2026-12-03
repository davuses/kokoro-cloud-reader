// Modularized 3-stage guarded article extractor (ported from kokoro-reader).
// Collects readable DOM blocks with character-exact node/offset maps for CSS.highlights,
// and can serialize an article cleanly for the Distraction-Free Reader Tab.

const DEFAULT_SKIP_TAGS = new Set([
  "SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG", "MATH", "CANVAS", "VIDEO", "AUDIO", "IFRAME", "OBJECT", "EMBED",
  "SELECT", "TEXTAREA", "INPUT", "BUTTON", "OPTION", "DATALIST", "HEAD", "META", "LINK", "TITLE",
  "KOKORO-CLOUD-UI", "KOKORO-READER-UI",
]);

const STRUCTURAL_TAGS = new Set(["NAV", "FOOTER", "ASIDE", "MENU", "DIALOG", "FIGCAPTION", "TIME"]);
const STRUCTURAL_ROLES = new Set([
  "navigation", "banner", "contentinfo", "complementary", "menu", "menubar", "toolbar", "search", "dialog", "alertdialog", "tablist", "tooltip",
]);
const BLOCK_DISPLAYS = new Set([
  "block", "flex", "grid", "list-item", "table", "table-row", "table-cell", "table-caption",
  "table-row-group", "table-header-group", "table-footer-group", "flow-root", "-webkit-box",
]);

const HARD_BOILERPLATE_RE =
  /\b(mw editsection|mw jump link|navbox|reflist|references|infobox|toc|table of contents|disqus|comment list|comments section|cookie banner|cookie consent|figcaption|photo credit|image credit|media credit|media caption|image caption|photo caption|img caption|figure caption|caption text|share bar|social share|eyebrow|kicker|byline|timestamp|dateline|publish date|published date|read time|reading time|article audio|audio player|audio bar|listen button|related content|related link|article bio|author bio|article tags|tag title|time byline|article info|chiclet|chiclet style|stock ticker|ticker chip|quote chip|quote pill)\b/i;
const SOFT_BOILERPLATE_RE =
  /\b(comment|comments|related|recommended|read next|more stories|newsletter|subscribe|signup|sign up|share|social|promo|sponsor|advert|ad slot|cookie|consent|breadcrumb|author|tag list|tags|pagination|pager|sidebar|caption|credit|audio|listen|metadata|meta)\b/i;
const OK_CONTENT_RE = /\b(article body|body content|body text|article content|entry content|post content|story body|prose|markdown|column|headline|title|standfirst|dek|subhead|feature content|article layout)\b/i;
const PHOTO_CREDIT_TEXT_RE =
  /(?:^|\.\s+)(?:photographer|photo|photograph|image|credit|illustration|source|courtesy|getty\s+images|reuters|associated\s+press|bloomberg\s+photo)\s*:/i;
const METADATA_NOISE_TEXT_RE =
  /^(?:(?:(?:published|updated|posted|modified)\s+(?:on\s+)?)?(?:(?:mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)[a-z]*,?\s+)?(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+\d{1,2}(?:,?\s+\d{4})?(?:\s+(?:at\s+)?\d{1,2}:\d{2}\s*(?:am|pm)?(?:\s*[A-Z]{2,5}(?:[+-]\d{1,2}(?::\d{2})?)?)?)?|(?:©|copyright)\b.*all\s+rights\s+reserved\.?)$/i;
const UI_WIDGET_TEXT_RE =
  /^(?:listen(?:\s+to\s+(?:this\s+)?article)?|\d+\s*min(?:ute)?s?\s+(?:read|listen)|\d+(?:\.\d+)?x|share|save|bookmark|print|gift(?:\s+this\s+article)?|follow|subscribe|sign\s+in|log\s+in|view\s+this\s+post\s+on\s+\w+|open\s+video\b.*media\s+player|read(?:\s+(?:more|next))?:\s+.*|further\s+reading:\s+.*|watch:\s+.*|see\s+also:\s+.*)$/i;
const INLINE_PHRASING_TAGS = new Set(["SPAN", "A", "STRONG", "EM", "B", "I", "U", "S", "SMALL", "MARK", "ABBR", "CITE", "Q", "SUB", "SUP", "CODE", "KBD", "VAR"]);
const BYLINE_TEXT_RE =
  /^by\s+[A-Z][\w'.-]+(?:\s+(?:and|&|,)\s+[A-Z][\w'.-]+|\s+[A-Z][\w'.-]+){0,8}$/;
const TRAILING_STOP_RE =
  /^(about\s+the\s+author|explore\s+more\s+topics?|related\s+(articles|posts|stories|reading|content|topics)|recommended(\s+for\s+you)?|read\s+next|more\s+(from\b.*|on\b.*|stories|like\s+this)|most\s+(popular|read)|comments?(\s*\(\d+\))?|leave\s+a\s+(comment|reply)|subscribe(\s+to\b.*)?|sign\s+up(\s+to\b.*)?|references|external\s+links|see\s+also|further\s+reading)$/i;
const PROTECTED_TAGS = new Set(["ARTICLE", "MAIN", "P", "BLOCKQUOTE", "H1", "H2", "H3", "H4", "H5", "H6"]);

function elSig(el) {
  const cls = typeof el.className === "string" ? el.className : "";
  const raw = `${cls} ${el.id || ""} ${el.getAttribute?.("data-testid") || ""} ${el.getAttribute?.("data-component") || ""}`;
  return raw
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function paragraphChars(el) {
  let n = 0;
  const ps = el.querySelectorAll ? el.querySelectorAll("p") : [];
  for (const p of ps) {
    const t = (p.textContent || "").trim();
    if (t.length >= 40) n += t.length;
  }
  return n;
}

function linkDensityOf(el) {
  const text = (el.textContent || "").trim();
  if (!text.length) return 0;
  let linkLen = 0;
  for (const a of el.querySelectorAll("a")) linkLen += (a.textContent || "").trim().length;
  return Math.min(1, linkLen / text.length);
}

function hasProseParagraph(el) {
  for (const p of el.querySelectorAll("p")) {
    const t = (p.textContent || "").trim();
    if (t.length >= 120 && /[.!?]/.test(t)) return true;
  }
  return false;
}

function makeAcc() {
  return { chars: [], nodes: [], offs: [] };
}

function accAppend(acc, node, str, from, to) {
  for (let i = from; i < to; i++) {
    const ch = str[i];
    if (ch === " " || ch === "\n" || ch === "\t" || ch === "\r" || ch === "\u00a0" || ch === "\f" || ch === "\v" || ch === "\u200b") {
      if (acc.chars.length && acc.chars[acc.chars.length - 1] !== " ") {
        acc.chars.push(" ");
        acc.nodes.push(node);
        acc.offs.push(i);
      }
    } else {
      acc.chars.push(ch);
      acc.nodes.push(node);
      acc.offs.push(i);
    }
  }
}

function accSpace(acc, node) {
  if (acc.chars.length && acc.chars[acc.chars.length - 1] !== " ") {
    acc.chars.push(" ");
    acc.nodes.push(node);
    acc.offs.push(0);
  }
}

function accFinish(acc) {
  while (acc.chars.length && acc.chars[acc.chars.length - 1] === " ") {
    acc.chars.pop();
    acc.nodes.pop();
    acc.offs.pop();
  }
  return { text: acc.chars.join(""), nodes: acc.nodes, offs: acc.offs };
}

export function rangeForNodes(b) {
  const r = new Range();
  r.setStart(b.nodes[0], b.offs[0]);
  r.setEnd(b.nodes[b.nodes.length - 1], b.offs[b.nodes.length - 1] + 1);
  return r;
}

export function rangeForSlice(b, start, end) {
  if (!b || !b.nodes?.length) return null;
  const s = Math.max(0, Math.min(b.nodes.length - 1, start));
  const e = Math.max(s + 1, Math.min(b.nodes.length, end));
  try {
    const r = new Range();
    r.setStart(b.nodes[s], b.offs[s]);
    r.setEnd(b.nodes[e - 1], b.offs[e - 1] + 1);
    return r;
  } catch {
    return null;
  }
}

export function createExtractor(doc = document, { hostTag = "kokoro-cloud-ui", readCode = false, skipCitations = true } = {}) {
  const win = doc.defaultView || window;
  const styleCache = new WeakMap();
  const skipTags = new Set([...DEFAULT_SKIP_TAGS, hostTag.toUpperCase()]);

  function cs(el) {
    let s = styleCache.get(el);
    if (!s) {
      s = win.getComputedStyle(el);
      styleCache.set(el, s);
    }
    return s;
  }

  function isHiddenEl(el) {
    if (el.hidden || el.getAttribute("aria-hidden") === "true") return true;
    const s = cs(el);
    return s.display === "none" || s.visibility === "hidden" || s.visibility === "collapse";
  }

  function isBlockLevel(el) {
    const d = cs(el).display;
    return BLOCK_DISPLAYS.has(d) || el.tagName === "BR";
  }

  function hasBlockDescendant(el) {
    const all = el.getElementsByTagName("*");
    const n = Math.min(all.length, 300);
    for (let i = 0; i < n; i++) if (isBlockLevel(all[i])) return true;
    return false;
  }

  function isClippedAway(el, rr) {
    let n = el;
    let depth = 0;
    let insideVerticalScroller = false;
    while (n && n !== doc.body && n !== doc.documentElement && depth++ < 12) {
      const s = cs(n);
      const clipsY = s.overflowY === "hidden" || s.overflowY === "clip";
      const clipsX = s.overflowX === "hidden" || s.overflowX === "clip";
      const scrollableY = s.overflowY === "auto" || s.overflowY === "scroll";
      if (clipsX || clipsY || scrollableY || s.clipPath !== "none" || (s.clip && s.clip !== "auto")) {
        const ar = n.getBoundingClientRect();
        if (scrollableY) {
          if (ar.height === 0) return true;
          insideVerticalScroller = true;
        }
        // Once content lives inside a real vertical scroll container (e.g. FT PWA column),
        // an outer viewport shell with overflow:hidden does NOT hide below-the-fold paragraphs.
        const hiddenY = !insideVerticalScroller && clipsY && (ar.height === 0 || rr.bottom <= ar.top || rr.top >= ar.bottom);
        const hiddenX = clipsX && (ar.width === 0 || rr.right <= ar.left || rr.left >= ar.right);
        if (hiddenY || hiddenX) return true;
      }
      n = n.parentElement;
    }
    return false;
  }

  function isOffscreenHorizontalPane(el) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return true;
    const vw = win.innerWidth || 0;
    const sw = doc.documentElement?.scrollWidth || vw;
    // Detect horizontal swipe carousels (e.g. app.ft.com) where sibling panes sit at x = -vw or x = +vw while page doesn't horizontally scroll
    if (vw > 0 && sw <= vw + 4 && (r.right <= 2 || r.left >= vw - 2)) return true;
    return false;
  }

  function renderedChildren(el) {
    if (el.shadowRoot) return [...el.shadowRoot.childNodes];
    if (el.tagName === "SLOT") {
      const assigned = el.assignedNodes({ flatten: true });
      if (assigned.length) return assigned;
    }
    return [...el.childNodes];
  }

  function collectBlocks(root, { mode = "smart", range = null } = {}) {
    const blocks = [];
    const seenTexts = new Set();
    const isSmart = mode === "smart" && !range;
    const rootPChars = isSmart ? Math.max(1, paragraphChars(root)) : 1;
    const host = doc.querySelector(hostTag);
    let proseBlocks = 0;
    let proseChars = 0;
    let stoppedTrailing = false;

    function isBoilerplateContainer(el) {
      if (!isSmart) return false;
      const sig = elSig(el);
      if (HARD_BOILERPLATE_RE.test(sig)) {
        // Even a <P> carrying explicit byline/timestamp/related-link classes should be skipped,
        // unless it holds a huge fraction of the article's prose.
        if (el.tagName === "H1" || el.tagName === "ARTICLE" || el.tagName === "MAIN") return false;
        if (paragraphChars(el) >= rootPChars * 0.35) return false;
        if (el.tagName === "P" && (el.textContent || "").trim().length >= 260) return false;
        return true;
      }
      if (PROTECTED_TAGS.has(el.tagName)) return false;
      if (SOFT_BOILERPLATE_RE.test(sig) && !OK_CONTENT_RE.test(sig)) {
        if (paragraphChars(el) < rootPChars * 0.25) return true;
      }
      if (/^(DIV|SECTION|UL|OL)$/.test(el.tagName)) {
        const links = el.querySelectorAll("a");
        if (links.length >= 3 && linkDensityOf(el) > 0.55 && !hasProseParagraph(el) && paragraphChars(el) < rootPChars * 0.25) {
          return true;
        }
      }
      return false;
    }

    function isSiteBannerHeader(el) {
      if (el.tagName !== "HEADER") return false;
      if (el.getAttribute("role") === "banner") return true;
      // An <article><header><h1>...</h1></header> is the article's title header — keep it!
      if (el.querySelector("h1")) return false;
      if (el.closest("article")) {
        // Inside an article without an H1: skip only if it looks like a nav bar
        return Boolean(el.querySelector("nav")) || linkDensityOf(el) > 0.55;
      }
      // Top-level site <header> outside <article> without H1 is site chrome
      return true;
    }

    function skipEl(el) {
      if (el === host || skipTags.has(el.tagName)) return true;
      if (isHiddenEl(el)) return true;
      if (range && !range.intersectsNode(el)) return true;
      const role = el.getAttribute("role");
      if (isSmart && (STRUCTURAL_TAGS.has(el.tagName) || (role && STRUCTURAL_ROLES.has(role)))) return true;
      if (isSmart && isSiteBannerHeader(el)) return true;
      if (isSmart && isOffscreenHorizontalPane(el)) return true;
      if (isBoilerplateContainer(el)) return true;
      if (!readCode && el.tagName === "PRE") return true;
      return false;
    }

    function addTextNode(acc, node) {
      const str = node.nodeValue;
      let from = 0;
      let to = str.length;
      if (range) {
        if (!range.intersectsNode(node)) return;
        if (node === range.startContainer) from = range.startOffset;
        if (node === range.endContainer) to = range.endOffset;
      }
      accAppend(acc, node, str, from, to);
    }

    function isInlineNoise(el) {
      const text = (el.textContent || "").trim();
      if (skipCitations) {
        const tag = el.tagName;
        const cls = typeof el.className === "string" ? el.className : "";
        const role = el.getAttribute("role") || "";
        const href = tag === "A" ? el.getAttribute("href") || "" : "";
        if (role === "doc-noteref" || /\b(reference|footnote-ref|footnote-link|cite-ref|mw-editsection)\b/i.test(cls)) {
          return true;
        }
        if (tag === "A" && /^#(fn|footnote|cite|note|ref|endnote)/i.test(href) && text.length <= 12) {
          return true;
        }
        if (tag === "SUP") {
          if (/^\[[^\]]{1,40}\]$/.test(text)) return true;
          if (/^[*†‡§¶]+$/.test(text)) return true;
          if (/^\d{1,3}(?:[,–-]\d{1,3})*$/.test(text) && (el.querySelector("a") || el.closest("a") || /\b(fn|cite|ref|note)\b/i.test(`${cls} ${el.id || ""}`))) {
            return true;
          }
        }
      }
      if (text.length <= 28 && /^[A-Z]{1,6}(?:\.[A-Z])?\s*[+-▲▼]?\s*\d+(?:\.\d+)?%$/.test(text)) {
        return true;
      }
      if (/\b(sr only|visually hidden|hidden label|screen reader)\b/i.test(elSig(el))) {
        return true;
      }
      const r = el.getBoundingClientRect();
      if (r.width <= 1 && r.height <= 1 && cs(el).display !== "contents") {
        return true;
      }
      if (text.length <= 40) {
        const s = cs(el);
        if (s.userSelect === "none" || s.webkitUserSelect === "none") return true;
      }
      return false;
    }

    function isSpacedInline(el) {
      const s = cs(el);
      if (s.display === "inline-block" || s.display === "inline-flex" || s.display === "inline-grid") return true;
      return parseFloat(s.marginLeft) >= 3 || parseFloat(s.paddingLeft) >= 3 || parseFloat(s.marginRight) >= 3 || parseFloat(s.paddingRight) >= 3;
    }

    function addInline(acc, el) {
      if (skipEl(el)) return;
      if (el.tagName === "BR") {
        accSpace(acc, el);
        return;
      }
      if (isInlineNoise(el)) return;
      const spaced = isSpacedInline(el);
      if (spaced) accSpace(acc, el);
      for (const child of renderedChildren(el)) {
        if (child.nodeType === Node.TEXT_NODE) addTextNode(acc, child);
        else if (child.nodeType === Node.ELEMENT_NODE) addInline(acc, child);
      }
      if (spaced) accSpace(acc, el);
    }

    function pushBlock(container, run) {
      const acc = makeAcc();
      for (const node of run) {
        if (node.nodeType === Node.TEXT_NODE) addTextNode(acc, node);
        else addInline(acc, node);
      }
      const b = accFinish(acc);
      if (!/[\p{L}\p{N}]/u.test(b.text)) return;

      const r = container.getBoundingClientRect();
      const isContents = cs(container).display === "contents";
      if (!isContents && r.width <= 1 && r.height <= 1) return;
      let rr = null;
      try {
        rr = rangeForNodes(b).getBoundingClientRect();
      } catch {}
      if (rr) {
        if (rr.width === 0 && rr.height === 0) return;
        if (rr.right + win.scrollX <= 0 || rr.bottom + win.scrollY <= 0) return;
        if (isClippedAway(container, rr)) return;
      }
      if (b.text.length >= 30) {
        if (seenTexts.has(b.text)) return;
        seenTexts.add(b.text);
      }
      const trimmedText = b.text.trim();
      const isHeadingTag = /^H[1-6]$/.test(container.tagName);
      if (isSmart) {
        // Skip photo captions / credits inside <figure> or ending with "Photographer: ..."
        if (container.closest?.("figure, figcaption") && b.text.length < 260) return;
        if (b.text.length <= 240 && PHOTO_CREDIT_TEXT_RE.test(trimmedText)) return;
        // Skip standalone timestamps, audio/read-time UI labels, and inline "Read: ..." promo links
        if (!isHeadingTag && trimmedText.length <= 320) {
          if (trimmedText.length <= 160 && METADATA_NOISE_TEXT_RE.test(trimmedText)) return;
          if (UI_WIDGET_TEXT_RE.test(trimmedText)) return;
          if (proseBlocks === 0 && trimmedText.length <= 120 && BYLINE_TEXT_RE.test(trimmedText)) return;
          if (proseBlocks === 0 && trimmedText.length <= 5 && /^(and|or|by|&|\||·|•)$/i.test(trimmedText)) return;
        }
      }
      if (isSmart && proseBlocks >= 2 && proseChars >= 200) {
        const isSectionHeading = isHeadingTag || (trimmedText.length <= 60 && /\b(heading|title|section)\b/i.test(elSig(container)));
        if (isSectionHeading && TRAILING_STOP_RE.test(trimmedText)) {
          stoppedTrailing = true;
          return;
        }
      }
      if (!isHeadingTag && b.text.length >= 40) {
        proseBlocks++;
        proseChars += b.text.length;
      }
      const tag = container.tagName || "P";
      const kind = /^H[1-6]$/.test(tag) ? "heading" : tag === "P" ? "paragraph" : tag === "BLOCKQUOTE" ? "quote" : "other";
      blocks.push({ el: container, tag, kind, ...b });
    }

    function visit(el, isRoot = false) {
      if (stoppedTrailing) return;
      if (!isRoot && skipEl(el)) return;
      let run = [];
      const flush = () => {
        if (!stoppedTrailing && run.length) pushBlock(el, run);
        run = [];
      };
      for (const child of renderedChildren(el)) {
        if (stoppedTrailing) break;
        if (child.nodeType === Node.TEXT_NODE) {
          run.push(child);
          continue;
        }
        if (child.nodeType !== Node.ELEMENT_NODE) continue;
        if (child.tagName === "BR") {
          run.push(child);
          continue;
        }
        if (skipTags.has(child.tagName)) {
          flush();
          continue;
        }
        const keepInlineInParagraph = el.tagName === "P" && INLINE_PHRASING_TAGS.has(child.tagName) && !isBlockLevel(child);
        if (!keepInlineInParagraph && (isBlockLevel(child) || cs(child).display === "contents" || hasBlockDescendant(child))) {
          flush();
          if (!stoppedTrailing) visit(child);
        } else {
          run.push(child);
        }
      }
      flush();
    }

    visit(root, true);

    // Trim tiny pre-H1 eyebrow/section kickers (e.g. "Weekend + Pursuits", "OPINION") in smart mode
    if (isSmart && blocks.length >= 2) {
      const h1Idx = blocks.findIndex((b, idx) => idx <= 3 && b.tag === "H1");
      if (h1Idx > 0) {
        let trimCount = 0;
        while (trimCount < h1Idx) {
          const b = blocks[trimCount];
          if (b.kind !== "heading" && b.text.length < 75 && !/[.!?]$/.test(b.text.trim())) {
            trimCount++;
          } else {
            break;
          }
        }
        if (trimCount > 0) blocks.splice(0, trimCount);
      }
    }

    return blocks;
  }

  function findMainRoot() {
    const body = doc.body;
    const candidateSet = new Set(
      doc.querySelectorAll(
        "article, main, [role=main], [itemprop=articleBody], .post-content, .entry-content, .article-body, #content, #main, section.centerColumn, [class*='centerColumn']",
      ),
    );
    for (const p of doc.querySelectorAll("p")) {
      if ((p.textContent || "").trim().length >= 80 && p.parentElement && p.parentElement !== body) {
        candidateSet.add(p.parentElement);
      }
    }

    let best = null;
    let bestScore = 0;
    let bestPChars = 0;
    for (const c of candidateSet) {
      if (c === body || c === doc.documentElement || isHiddenEl(c) || isOffscreenHorizontalPane(c)) continue;
      const sig = elSig(c);
      if (HARD_BOILERPLATE_RE.test(sig) && !PROTECTED_TAGS.has(c.tagName)) continue;
      if (STRUCTURAL_TAGS.has(c.tagName)) continue;

      const pChars = paragraphChars(c);
      const rawLen = (c.innerText || "").trim().length;
      if (pChars < 160 && rawLen < 400) continue;

      const ld = linkDensityOf(c);
      let bonus = 1.0;
      if (c.tagName === "ARTICLE" || c.matches?.("[itemprop=articleBody], .post-content, .entry-content, .article-body")) {
        bonus = 1.35;
      } else if (c.tagName === "MAIN" || c.getAttribute("role") === "main") {
        bonus = 1.15;
      }
      // Prefer a tighter visible pane over a multi-article gallery wrapper containing off-screen panes
      if (c.querySelectorAll("h1").length >= 2) {
        bonus *= 0.65;
      }
      const baseText = pChars >= 160 ? pChars : rawLen * 0.5;
      const score = baseText * (1 - Math.min(0.85, ld)) * bonus;
      if (score > bestScore) {
        best = c;
        bestScore = score;
        bestPChars = pChars;
      }
    }
    if (best && (bestPChars >= 160 || bestScore >= 250)) return best;
    return body;
  }

  function findArticleTitleBlock(root) {
    const scope = root.closest?.("article, main, section") || doc.body;
    const candidates = [...scope.querySelectorAll("h1"), ...(scope !== doc.body ? [...doc.querySelectorAll("h1")] : [])];
    const seen = new Set();
    let bestEl = null;
    let bestScore = -1;
    const titleLower = (doc.title || "").toLowerCase();

    for (const h1 of candidates) {
      if (seen.has(h1)) continue;
      seen.add(h1);
      if (isHiddenEl(h1) || isOffscreenHorizontalPane(h1)) continue;
      const text = (h1.innerText || h1.textContent || "").replace(/\s+/g, " ").trim();
      if (text.length < 8 || text.length > 260) continue;
      const r = h1.getBoundingClientRect();
      if (r.width <= 1 || r.height <= 1) continue;
      let score = r.height;
      if (scope.contains(h1)) score += 60;
      // Boost H1 that shares words with document.title
      const words = text.toLowerCase().split(/\W+/).filter((w) => w.length >= 4);
      const overlap = words.filter((w) => titleLower.includes(w)).length;
      score += overlap * 25;
      if (score > bestScore) {
        bestScore = score;
        bestEl = h1;
      }
    }
    if (!bestEl) return null;
    const bs = collectBlocks(bestEl, { mode: "all" });
    if (!bs.length) return null;
    return { ...bs[0], el: bestEl, tag: "H1", kind: "heading" };
  }

  function extractPage(mode = "smart") {
    if (!doc.body) return [];
    let blocks = [];
    if (mode === "smart") {
      const root = findMainRoot();
      blocks = collectBlocks(root, { mode: "smart" });
      const totalChars = (bs) => bs.reduce((n, b) => n + b.text.length, 0);
      if (root !== doc.body && totalChars(blocks) < 120) blocks = collectBlocks(doc.body, { mode: "smart" });
      if (totalChars(blocks) < 120) blocks = collectBlocks(doc.body, { mode: "all" });
      // If smart extraction picked a body container below the page's real H1 title, prepend the H1 cleanly
      if (blocks.length > 0 && !blocks.some((b, idx) => idx <= 3 && b.tag === "H1")) {
        const titleBlock = findArticleTitleBlock(root);
        if (titleBlock && !blocks.some((b) => b.text === titleBlock.text)) {
          blocks.unshift(titleBlock);
        }
      }
    } else {
      blocks = collectBlocks(doc.body, { mode: "all" });
    }
    return blocks;
  }

  function extractSelection() {
    const sel = win.getSelection();
    if (!sel || sel.isCollapsed || !sel.toString().trim()) return null;
    const blocks = [];
    for (let i = 0; i < sel.rangeCount; i++) {
      const range = sel.getRangeAt(i);
      let root = range.commonAncestorContainer;
      if (root.nodeType !== Node.ELEMENT_NODE) root = root.parentElement;
      blocks.push(...collectBlocks(root, { mode: "all", range }));
    }
    return blocks;
  }

  function serializeForReader(blocks, { title = doc.title, url = win.location?.href || "", startBatchIdx = 0 } = {}) {
    let host = "";
    try {
      host = new URL(url).hostname.replace(/^www\./i, "");
    } catch {}
    return {
      title: String(title || "Untitled Article").trim(),
      url,
      siteName: host || "Web Article",
      extractedAt: Date.now(),
      startBatchIdx,
      blocks: blocks.map((b) => ({
        tag: b.tag || "P",
        kind: b.kind || "paragraph",
        text: b.text,
      })),
    };
  }

  return { collectBlocks, findMainRoot, extractPage, extractSelection, serializeForReader };
}
