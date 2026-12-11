
(() => {
  "use strict";
  function mount({root = document, selector = "[data-card-light]", field, color, radius = 215} = {}) {
    const controller = new AbortController();
    const options = {passive: true, signal: controller.signal};
    const preference = matchMedia("(prefers-reduced-motion: reduce)");
    let allowed = field ? field.mode === "webgl" || field.mode === "fallback" : !preference.matches;
    let card;
    let frame = 0;
    let event;
    let timer = 0;

    function clearStyle() {
      if (card) for (const key of ["--shine","--card-x","--card-y","--card-light-color","--card-light-radius"]) {
        card.style.removeProperty(key);
      }
      card = null;
    }
    function clear() {
      clearTimeout(timer);
      cancelAnimationFrame(frame);
      frame = 0;
      event = null;
      clearStyle();
    }
    function paint() {
      frame = 0;
      if (!event || !allowed) return;
      const target = event.target instanceof Element ? event.target.closest(selector) : null;
      const inside = target && (root === document || root.contains(target));
      if (!inside) { clear(); return; }
      if (card && card !== target) clearStyle();
      card = target;
      const box = card.getBoundingClientRect();
      card.style.setProperty("--card-x", event.clientX - box.left + "px");
      card.style.setProperty("--card-y", event.clientY - box.top + "px");
      if (color) card.style.setProperty("--card-light-color", color);
      card.style.setProperty("--card-light-radius", radius + "px");
      card.style.setProperty("--shine", "1");
      clearTimeout(timer);
      timer = setTimeout(() => card?.style.removeProperty("--shine"), 480);
    }
    function handle(e) {
      if (!allowed || document.hidden || e.pointerType === "touch") return;
      event = e;
      if (!frame) frame = requestAnimationFrame(paint);
    }
    function change(e) {
      allowed = field ? ["webgl","fallback"].includes(e.detail.mode) : !preference.matches;
      if (!allowed) clear();
    }

    root.addEventListener("pointermove", handle, options);
    (root === document ? document.documentElement : root).addEventListener("pointerleave", clear, options);
    document.addEventListener("visibilitychange", clear, options);
    if (field) field.layer.addEventListener("opticalfieldchange", change, options);
    else preference.addEventListener("change", change, options);
    return { destroy() { clear(); controller.abort(); } };
  }
  window.CardLight = Object.freeze({mount});
})();
