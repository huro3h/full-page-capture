(() => {
  if (window.__fpcInstalled) return;
  window.__fpcInstalled = true;

  const STYLE_ID = "__fpc-style";
  const FAR = "-1000000000px";
  const NEAR = "1000000000px";

  const MIN_SCROLLABLE = 200;
  const MIN_AREA_RATIO = 0.25;

  let savedStyles = [];
  let fixedElements = [];
  let stickyElements = [];
  let target = null;
  let origScroll = { x: 0, y: 0 };
  let prepared = false;

  const documentScroller = (doc) => doc.scrollingElement || doc.documentElement;

  function setStyle(el, prop, value) {
    savedStyles.push({
      el,
      prop,
      value: el.style.getPropertyValue(prop),
      priority: el.style.getPropertyPriority(prop),
    });
    el.style.setProperty(prop, value, "important");
  }

  function restoreStyles() {
    for (let i = savedStyles.length - 1; i >= 0; i--) {
      const s = savedStyles[i];
      if (s.value) s.el.style.setProperty(s.prop, s.value, s.priority);
      else s.el.style.removeProperty(s.prop);
    }
    savedStyles = [];
  }

  function findScrollTarget() {
    const topScroller = documentScroller(document);
    if (topScroller.scrollHeight - topScroller.clientHeight > MIN_SCROLLABLE) {
      return { scroller: topScroller, doc: document, host: null, kind: "document" };
    }

    const minArea = window.innerWidth * window.innerHeight * MIN_AREA_RATIO;
    let best = null;
    const consider = (candidate) => {
      if (candidate.amount <= MIN_SCROLLABLE) return;
      if (!best || candidate.amount > best.amount) best = candidate;
    };

    const walker = document.createTreeWalker(document.documentElement, NodeFilter.SHOW_ELEMENT);
    for (let el = document.documentElement; el; el = walker.nextNode()) {
      if (el.clientWidth * el.clientHeight < minArea) continue;
      const overflowY = getComputedStyle(el).overflowY;
      if (!/auto|scroll|overlay/.test(overflowY)) continue;
      consider({
        scroller: el,
        doc: document,
        host: el,
        kind: "element",
        amount: el.scrollHeight - el.clientHeight,
      });
    }

    for (const frame of document.querySelectorAll("iframe, frame")) {
      if (frame.clientWidth * frame.clientHeight < minArea) continue;
      let inner = null;
      try {
        inner = frame.contentDocument;
      } catch {
        continue;
      }
      if (!inner || !inner.documentElement) continue;
      const scroller = documentScroller(inner);
      consider({
        scroller,
        doc: inner,
        host: frame,
        kind: "iframe",
        amount: scroller.scrollHeight - scroller.clientHeight,
      });
    }

    return best || { scroller: topScroller, doc: document, host: null, kind: "document" };
  }

  function computeClip() {
    const viewW = document.documentElement.clientWidth;
    const viewH = document.documentElement.clientHeight;

    let box;
    if (!target.host) {
      box = { left: 0, top: 0, width: viewW, height: viewH };
    } else {
      const rect = target.host.getBoundingClientRect();
      const cs = getComputedStyle(target.host);
      box = {
        left: rect.left + (parseFloat(cs.borderLeftWidth) || 0),
        top: rect.top + (parseFloat(cs.borderTopWidth) || 0),
        width: target.host.clientWidth,
        height: target.host.clientHeight,
      };
    }

    const x = Math.max(0, box.left);
    const y = Math.max(0, box.top);
    const right = Math.min(viewW, box.left + box.width);
    const bottom = Math.min(viewH, box.top + box.height);
    return {
      x: Math.round(x),
      y: Math.round(y),
      w: Math.max(0, Math.round(right - x)),
      h: Math.max(0, Math.round(bottom - y)),
    };
  }

  function contentSize(clip) {
    const s = target.scroller;
    return {
      pageW: s.scrollWidth - s.clientWidth + clip.w,
      pageH: s.scrollHeight - s.clientHeight + clip.h,
    };
  }

  const overlaps = (rect, clip) =>
    rect.right > clip.x &&
    rect.left < clip.x + clip.w &&
    rect.bottom > clip.y &&
    rect.top < clip.y + clip.h;

  function injectStyle(doc) {
    const style = doc.createElement("style");
    style.id = STYLE_ID;
    style.textContent = `
      /* スクロールバーを消す。overflow:hidden と違いスクロール自体は生きたまま。 */
      ::-webkit-scrollbar { width: 0 !important; height: 0 !important; display: none !important; }
      html { scrollbar-width: none !important; }
      /* scroll-behavior:smooth のページだと scrollTo がアニメーションになり、
         撮影とスクロールがずれる。 */
      html, body, * { scroll-behavior: auto !important; }
      /* アニメーション中のコマが混ざるのを防ぐ。 */
      *, *::before, *::after {
        animation-play-state: paused !important;
        transition-duration: 0s !important;
        caret-color: transparent !important;
      }
    `;
    doc.documentElement.appendChild(style);
  }

  function collectStuckElements(doc, clip) {
    const vw = clip.w;
    const vh = clip.h;
    const walker = doc.createTreeWalker(doc.documentElement, NodeFilter.SHOW_ELEMENT);
    const sticky = [];
    const fixed = [];

    for (let el = doc.documentElement; el; el = walker.nextNode()) {
      if (el.id === STYLE_ID) continue;
      const cs = getComputedStyle(el);

      if (cs.backgroundAttachment === "fixed") setStyle(el, "background-attachment", "scroll");

      const pos = cs.position;
      if (pos !== "fixed" && pos !== "sticky") continue;
      if (cs.display === "none" || cs.visibility === "hidden") continue;

      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      if (rect.width >= vw * 0.9 && rect.height >= vh * 0.9) continue;
      if (doc === document && target.host && !overlaps(rect, clip)) continue;

      if (pos === "sticky") sticky.push(el);
      else fixed.push({ el, anchorTop: rect.top <= 8 && rect.width >= vw * 0.6 });
    }

    stickyElements = sticky;
    for (const el of sticky) {
      const cs = getComputedStyle(el);
      if (cs.top !== "auto") setStyle(el, "top", FAR);
      if (cs.bottom !== "auto") setStyle(el, "bottom", NEAR);
      if (cs.left !== "auto") setStyle(el, "left", "auto");
      if (cs.right !== "auto") setStyle(el, "right", "auto");
    }
    return fixed;
  }

  function prepare(mode) {
    if (prepared) restore();
    prepared = true;

    target =
      mode === "visible"
        ? { scroller: documentScroller(document), doc: document, host: null, kind: "document" }
        : findScrollTarget();

    origScroll = { x: target.scroller.scrollLeft, y: target.scroller.scrollTop };

    if (mode !== "visible") {
      if (target.host) target.host.scrollIntoView({ block: "nearest", inline: "nearest" });
      injectStyle(target.doc);
    }

    const clip = computeClip();
    if (mode !== "visible") fixedElements = collectStuckElements(target.doc, clip);

    const { pageW, pageH } = contentSize(clip);
    return {
      viewW: clip.w,
      viewH: clip.h,
      pageW,
      pageH,
      clip,
      scrollerKind: target.kind,
      windowW: document.documentElement.clientWidth,
      windowH: document.documentElement.clientHeight,
      title: document.title,
      url: location.href,
    };
  }

  function restore() {
    if (!prepared) return { ok: true };
    for (const { el } of fixedElements) el.style.removeProperty("visibility");
    fixedElements = [];
    stickyElements = [];
    restoreStyles();
    if (target) {
      target.doc.getElementById(STYLE_ID)?.remove();
      target.scroller.scrollLeft = origScroll.x;
      target.scroller.scrollTop = origScroll.y;
    }
    prepared = false;
    return { ok: true };
  }

  function flatten() {
    for (const { el, anchorTop } of fixedElements) {
      if (anchorTop) setStyle(el, "position", "absolute");
      else el.style.setProperty("visibility", "hidden", "important");
    }
    for (const el of stickyElements) setStyle(el, "position", "static");

    const s = target.scroller;
    s.scrollLeft = 0;
    s.scrollTop = 0;
    return { ok: true };
  }

  const afterPaint = () =>
    new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

  async function scrollTo(x, y, isFirstTile) {
    for (const { el, anchorTop } of fixedElements) {
      if (isFirstTile && anchorTop) el.style.removeProperty("visibility");
      else el.style.setProperty("visibility", "hidden", "important");
    }

    const s = target.scroller;
    s.scrollLeft = x;
    s.scrollTop = y;
    await afterPaint();

    const clip = computeClip();
    const { pageW, pageH } = contentSize(clip);
    return { x: s.scrollLeft, y: s.scrollTop, pageW, pageH };
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || message.__fpc !== true) return;
    if (message.type === "prepare") {
      sendResponse(prepare(message.mode));
      return;
    }
    if (message.type === "flatten") {
      sendResponse(flatten());
      return;
    }
    if (message.type === "restore") {
      sendResponse(restore());
      return;
    }
    if (message.type === "scrollTo") {
      scrollTo(message.x, message.y, message.isFirstTile).then(sendResponse);
      return true;
    }
  });

  window.addEventListener("pagehide", restore);
})();
