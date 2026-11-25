/**
 * A page rendered while it is hidden (a background tab, a window that is off screen or minimised,
 * a WKWebView snapshot) draws no frames: CSS animations stay on their first keyframe and
 * requestAnimationFrame never fires. affectUI's entrance motion starts from nothing (a button's
 * label fades in from opacity 0, chart bars grow from zero height, a stat's number rolls up from
 * 0), so such a page shows empty buttons, a chart without bars and "$0.00" until it is shown.
 *
 * So until the page is first visible, motion counts as reduced: `<html data-still>` ends every CSS
 * animation and transition at once (app.css), and `matchMedia` answers the reduced-motion query
 * with a match, which every affectUI item already honours for its script-driven motion. Both are
 * undone the first time the page becomes visible.
 */

export const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";

type StillDocument = {
  visibilityState: DocumentVisibilityState;
  documentElement: { dataset: DOMStringMap };
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
};
type StillWindow = { matchMedia(query: string): MediaQueryList };

/** A MediaQueryList that always matches and never changes. */
function matching(media: string): MediaQueryList {
  return {
    matches: true,
    media,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => false,
  };
}

/** Holds motion still while the page is hidden; returns a function that releases it. */
export function holdStillWhileHidden(doc: StillDocument, win: StillWindow): () => void {
  if (doc.visibilityState !== "hidden") return () => {};
  const original = win.matchMedia;
  doc.documentElement.dataset.still = "";
  win.matchMedia = (query: string) =>
    query.replace(/\s+/g, " ").trim() === REDUCED_MOTION
      ? matching(query)
      : original.call(win, query);
  const release = () => {
    doc.removeEventListener("visibilitychange", onChange);
    delete doc.documentElement.dataset.still;
    win.matchMedia = original;
  };
  const onChange = () => {
    if (doc.visibilityState === "visible") release();
  };
  doc.addEventListener("visibilitychange", onChange);
  return release;
}
