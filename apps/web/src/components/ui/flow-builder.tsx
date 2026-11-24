"use client";

/*
 * affectUI Pro – licensed under https://www.affectui.com/license, not under this project's open-source license. Don't copy it out of this project.
 */
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";

/*
 * Flow Builder – an automation drawn as a top-down flow you build in place, in a single self-contained file.
 *   · a trigger on top, then steps joined by lines; a + on every line adds a step right there, from a small menu
 *   · If / else splits the flow into named paths side by side – steps that came after it move into the first path
 *   · click a step to select it (the others fade), move it with ⌥↑ / ⌥↓, remove it with ⌫ – Undo brings it back
 *   · Run test: you feed each step's status; a light runs down the line into the step that's working, a floor of
 *     light rises through its card, its line shimmers and its bar fills with the time it takes; a path that isn't
 *     taken fades, and the footer keeps the tally
 * The component draws and edits the graph; what a step does and the run itself are yours.
 * Icons: Hugeicons Free (MIT, © Hugeicons, hugeicons.com).
 */

export type FlowIcon =
  | "webhook" | "schedule" | "form" | "mail" | "message" | "slack" | "database" | "http" | "wait" | "branch" | "user" | "task" | "flash";
export type FlowStepKind = "trigger" | "action" | "agent" | "branch" | "wait";
export type FlowStepStatus = "idle" | "running" | "done" | "failed" | "skipped";
/** One path of an If / else – its steps run only when its condition holds */
export type FlowPath = { id: string; label: string; steps: FlowStep[] };
export type FlowStep = {
  id: string;
  kind: FlowStepKind;
  title: string;
  /** The app or the setting, under the title – "Gmail", "company.size > 200" */
  detail?: string;
  /** What it does, in a line – it shimmers while the step works */
  note?: string;
  icon?: FlowIcon;
  /** Branch only: its paths, side by side */
  paths?: FlowPath[];
};
/** What the + menu offers – `paths` names the paths a new If / else gets */
export type FlowTemplate = { kind: FlowStepKind; title: string; detail?: string; note?: string; icon?: FlowIcon; paths?: string[] };

export type FlowBuilderProps = {
  /** The workflow's name, in the header */
  name?: string;
  /** The flow – the first step is the trigger */
  steps?: FlowStep[];
  defaultSteps?: FlowStep[];
  onStepsChange?: (steps: FlowStep[]) => void;
  /** The steps the + menu offers */
  templates?: FlowTemplate[];
  /** The triggers offered while the flow is empty */
  triggers?: FlowTemplate[];
  /** The test run, by step id – a path id set to "skipped" fades that whole path */
  status?: Record<string, FlowStepStatus>;
  selected?: string | null;
  defaultSelected?: string | null;
  onSelect?: (id: string | null) => void;
  onRun?: () => void;
  onStop?: () => void;
  /** Height of the canvas in px – it scrolls and pans inside */
  height?: number;
  className?: string;
};

/* ---------- Icons: Hugeicons Free, 24 × 24 strokes ---------- */
const GLYPHS = {
  webhook: <><path d="M5.062 13C3.83229 13.6824 3 14.994 3 16.5C3 18.7091 4.79086 20.5 7 20.5C9.20914 20.5 11 18.7091 11 16.5H17" /><path d="M12 7.5L15.0571 13.0027C15.6323 12.6825 16.2949 12.5 17 12.5C19.2091 12.5 21 14.2909 21 16.5C21 18.7091 19.2091 20.5 17 20.5C16.0541 20.5 15.1848 20.1716 14.5 19.6227" /><path d="M12 8.5C12.5523 8.5 13 8.05228 13 7.5C13 6.94772 12.5523 6.5 12 6.5M12 8.5C11.4477 8.5 11 8.05228 11 7.5C11 6.94772 11.4477 6.5 12 6.5M12 8.5V6.5" /><path d="M7 17.5C7.55228 17.5 8 17.0523 8 16.5C8 15.9477 7.55228 15.5 7 15.5M7 17.5C6.44772 17.5 6 17.0523 6 16.5C6 15.9477 6.44772 15.5 7 15.5M7 17.5V15.5" /><path d="M17 17.5C17.5523 17.5 18 17.0523 18 16.5C18 15.9477 17.5523 15.5 17 15.5M17 17.5C16.4477 17.5 16 17.0523 16 16.5C16 15.9477 16.4477 15.5 17 15.5M17 17.5V15.5" /><path d="M16 7.5C16 5.29086 14.2091 3.5 12 3.5C9.79086 3.5 8 5.29086 8 7.5C8 9.004 8.83007 10.3141 10.0571 10.9973L7 16.5" /></>,
  schedule: <><path d="M16 2V6M8 2V6" /><path d="M13 4H11C7.22876 4 5.34315 4 4.17157 5.17157C3 6.34315 3 8.22876 3 12V14C3 17.7712 3 19.6569 4.17157 20.8284C5.34315 22 7.22876 22 11 22H13C16.7712 22 18.6569 22 19.8284 20.8284C21 19.6569 21 17.7712 21 14V12C21 8.22876 21 6.34315 19.8284 5.17157C18.6569 4 16.7712 4 13 4Z" /><path d="M3 10H21" /><path d="M12.1258 14H12.0008M12.1258 18H12.0008M7.625 14H7.5M7.625 18H7.5M16.625 14H16.5M12.2508 14C12.2508 14.1381 12.1389 14.25 12.0008 14.25C11.8628 14.25 11.7508 14.1381 11.7508 14C11.7508 13.8619 11.8628 13.75 12.0008 13.75C12.1389 13.75 12.2508 13.8619 12.2508 14ZM12.2508 18C12.2508 18.1381 12.1389 18.25 12.0008 18.25C11.8628 18.25 11.7508 18.1381 11.7508 18C11.7508 17.8619 11.8628 17.75 12.0008 17.75C12.1389 17.75 12.2508 17.8619 12.2508 18ZM7.75 14C7.75 14.1381 7.63807 14.25 7.5 14.25C7.36193 14.25 7.25 14.1381 7.25 14C7.25 13.8619 7.36193 13.75 7.5 13.75C7.63807 13.75 7.75 13.8619 7.75 14ZM7.75 18C7.75 18.1381 7.63807 18.25 7.5 18.25C7.36193 18.25 7.25 18.1381 7.25 18C7.25 17.8619 7.36193 17.75 7.5 17.75C7.63807 17.75 7.75 17.8619 7.75 18ZM16.75 14C16.75 14.1381 16.6381 14.25 16.5 14.25C16.3619 14.25 16.25 14.1381 16.25 14C16.25 13.8619 16.3619 13.75 16.5 13.75C16.6381 13.75 16.75 13.8619 16.75 14Z" /></>,
  form: <><path d="M16.5 2V5M7.5 2V5M12 2V5" /><path d="M13 3.5H11C7.70017 3.5 6.05025 3.5 5.02513 4.52513C4 5.55025 4 7.20017 4 10.5V15C4 18.2998 4 19.9497 5.02513 20.9749C6.05025 22 7.70017 22 11 22H13C16.2998 22 17.9497 22 18.9749 20.9749C20 19.9497 20 18.2998 20 15V10.5C20 7.20017 20 5.55025 18.9749 4.52512C17.9497 3.5 16.2998 3.5 13 3.5Z" /><path d="M8 15H12M8 11H16" /></>,
  mail: <><path d="M2 6L8.91302 9.91697C11.4616 11.361 12.5384 11.361 15.087 9.91697L22 6" /><path d="M2.01577 13.4756C2.08114 16.5412 2.11383 18.0739 3.24496 19.2094C4.37608 20.3448 5.95033 20.3843 9.09883 20.4634C11.0393 20.5122 12.9607 20.5122 14.9012 20.4634C18.0497 20.3843 19.6239 20.3448 20.7551 19.2094C21.8862 18.0739 21.9189 16.5412 21.9842 13.4756C22.0053 12.4899 22.0053 11.5101 21.9842 10.5244C21.9189 7.45886 21.8862 5.92609 20.7551 4.79066C19.6239 3.65523 18.0497 3.61568 14.9012 3.53657C12.9607 3.48781 11.0393 3.48781 9.09882 3.53656C5.95033 3.61566 4.37608 3.65521 3.24495 4.79065C2.11382 5.92608 2.08114 7.45885 2.01576 10.5244C1.99474 11.5101 1.99475 12.4899 2.01577 13.4756Z" /></>,
  message: <><path d="M8.5 14.5H15.5M8.5 9.5H12" /><path d="M14.1706 20.8905C18.3536 20.6125 21.6856 17.2332 21.9598 12.9909C22.0134 12.1607 22.0134 11.3009 21.9598 10.4707C21.6856 6.22838 18.3536 2.84913 14.1706 2.57107C12.7435 2.47621 11.2536 2.47641 9.8294 2.57107C5.64639 2.84913 2.31441 6.22838 2.04024 10.4707C1.98659 11.3009 1.98659 12.1607 2.04024 12.9909C2.1401 14.536 2.82343 15.9666 3.62791 17.1746C4.09501 18.0203 3.78674 19.0758 3.30021 19.9978C2.94941 20.6626 2.77401 20.995 2.91484 21.2351C3.05568 21.4752 3.37026 21.4829 3.99943 21.4982C5.24367 21.5285 6.08268 21.1757 6.74868 20.6846C7.1264 20.4061 7.31527 20.2668 7.44544 20.2508C7.5756 20.2348 7.83177 20.3403 8.34401 20.5513C8.8044 20.7409 9.33896 20.8579 9.8294 20.8905C11.2536 20.9852 12.7435 20.9854 14.1706 20.8905Z" /></>,
  slack: <><path d="M13 9.25V3.75C13 2.7835 13.7835 2 14.75 2C15.7165 2 16.5 2.7835 16.5 3.75V9.25C16.5 10.2165 15.7165 11 14.75 11C13.7835 11 13 10.2165 13 9.25Z" /><path d="M7.5 20.25V14.75C7.5 13.7835 8.2835 13 9.25 13C10.2165 13 11 13.7835 11 14.75V20.25C11 21.2165 10.2165 22 9.25 22C8.2835 22 7.5 21.2165 7.5 20.25Z" /><path d="M14.75 13L20.25 13C21.2165 13 22 13.7835 22 14.75C22 15.7165 21.2165 16.5 20.25 16.5L14.75 16.5C13.7835 16.5 13 15.7165 13 14.75C13 13.7835 13.7835 13 14.75 13Z" /><path d="M3.75 7.5L9.25 7.5C10.2165 7.5 11 8.2835 11 9.25C11 10.2165 10.2165 11 9.25 11L3.75 11C2.7835 11 2 10.2165 2 9.25C2 8.2835 2.7835 7.5 3.75 7.5Z" /><path d="M7 3.75C7 4.7165 7.7835 5.5 8.75 5.5H10.5V3.75C10.5 2.7835 9.7165 2 8.75 2C7.7835 2 7 2.7835 7 3.75Z" /><path d="M17 20.25C17 19.2835 16.2165 18.5 15.25 18.5H13.5V20.25C13.5 21.2165 14.2835 22 15.25 22C16.2165 22 17 21.2165 17 20.25Z" /><path d="M20.25 7C19.2835 7 18.5 7.7835 18.5 8.75L18.5 10.5H20.25C21.2165 10.5 22 9.7165 22 8.75C22 7.7835 21.2165 7 20.25 7Z" /><path d="M3.75 17C4.7165 17 5.5 16.2165 5.5 15.25V13.5L3.75 13.5C2.7835 13.5 2 14.2835 2 15.25C2 16.2165 2.7835 17 3.75 17Z" /></>,
  database: <><ellipse cx="12" cy="5" rx="8" ry="3" /><path d="M7 10.842C7.60158 11.0229 8.27434 11.1718 9 11.282" /><path d="M20 12C20 13.6569 16.4183 15 12 15C7.58172 15 4 13.6569 4 12" /><path d="M7 17.842C7.60158 18.0229 8.27434 18.1718 9 18.282" /><path d="M20 5V19C20 20.6569 16.4183 22 12 22C7.58172 22 4 20.6569 4 19V5" /></>,
  http: <><circle cx="12" cy="12" r="10" /><path d="M8 12C8 18 12 22 12 22C12 22 16 18 16 12C16 6 12 2 12 2C12 2 8 6 8 12Z" /><path d="M21 15H3" /><path d="M21 9H3" /></>,
  wait: <><circle cx="12" cy="12" r="10" /><path d="M12 8V12L14 14" /></>,
  branch: <><path d="M7 19H13C15.8284 19 17.2426 19 18.1213 18.1213C19 17.2426 19 15.8284 19 13V10M19 10C19.7002 10 21.0085 11.9943 21.5 12.5M19 10C18.2998 10 16.9915 11.9943 16.5 12.5" /><path d="M5 7L5 17" /><circle cx="5" cy="5" r="2" /><circle cx="19" cy="5" r="2" /><circle cx="5" cy="19" r="2" /></>,
  user: <><path d="M20 21.0001C19.713 17.269 16.7289 14.3151 12.995 14.0662L12 13.9999C11.6446 14.0096 11.3134 14.0225 11.0008 14.0378C7.3 14.2192 4.28417 17.3057 4 21.0001" /><circle cx="12" cy="6.99988" r="4" /></>,
  task: <><path d="M13.498 2H8.49805C7.66962 2 6.99805 2.67157 6.99805 3.5C6.99805 4.32843 7.66962 5 8.49805 5H13.498C14.3265 5 14.998 4.32843 14.998 3.5C14.998 2.67157 14.3265 2 13.498 2Z" /><path d="M6.99805 15H10.4266M6.99805 11H14.998" /><path d="M18.9981 13.5V9.48263C18.9981 6.65424 18.9981 5.24004 18.1194 4.36137C17.4781 3.72007 16.5515 3.54681 14.9981 3.5M11.998 21.9995L8.99805 21.9995C6.16963 21.9995 4.75541 21.9995 3.87674 21.1208C2.99806 20.2421 2.99805 18.8279 2.99805 15.9995L2.99806 9.48269C2.99805 6.65425 2.99805 5.24004 3.87673 4.36136C4.51802 3.72007 5.44456 3.54681 6.99795 3.5" /><path d="M13.998 20C13.998 20 14.998 20 15.998 22C15.998 22 18.1745 17 20.998 16" /></>,
  flash: <><path d="M5.22576 11.3294L12.224 2.34651C12.7713 1.64397 13.7972 2.08124 13.7972 3.01707V9.96994C13.7972 10.5305 14.1995 10.985 14.6958 10.985H18.0996C18.8729 10.985 19.2851 12.0149 18.7742 12.6706L11.776 21.6535C11.2287 22.356 10.2028 21.9188 10.2028 20.9829V14.0301C10.2028 13.4695 9.80048 13.015 9.3042 13.015H5.90035C5.12711 13.015 4.71494 11.9851 5.22576 11.3294Z" /></>,
  plus: <><path d="M12 4V20M20 12H4" /></>,
  trash: <><path d="M19.5 5.5L18.8803 15.5251C18.7219 18.0864 18.6428 19.3671 18.0008 20.2879C17.6833 20.7431 17.2747 21.1273 16.8007 21.416C15.8421 22 14.559 22 11.9927 22C9.42312 22 8.1383 22 7.17905 21.4149C6.7048 21.1257 6.296 20.7408 5.97868 20.2848C5.33688 19.3626 5.25945 18.0801 5.10461 15.5152L4.5 5.5" /><path d="M3 5.5H21M16.0557 5.5L15.3731 4.09173C14.9196 3.15626 14.6928 2.68852 14.3017 2.39681C14.215 2.3321 14.1231 2.27454 14.027 2.2247C13.5939 2 13.0741 2 12.0345 2C10.9688 2 10.436 2 9.99568 2.23412C9.8981 2.28601 9.80498 2.3459 9.71729 2.41317C9.32164 2.7167 9.10063 3.20155 8.65861 4.17126L8.05292 5.5" /><path d="M9.5 16.5L9.5 10.5" /><path d="M14.5 16.5L14.5 10.5" /></>,
  play: <><path d="M18.8906 12.846C18.5371 14.189 16.8667 15.138 13.5257 17.0361C10.296 18.8709 8.6812 19.7884 7.37983 19.4196C6.8418 19.2671 6.35159 18.9776 5.95624 18.5787C5 17.6139 5 15.7426 5 12C5 8.2574 5 6.3861 5.95624 5.42132C6.35159 5.02245 6.8418 4.73288 7.37983 4.58042C8.6812 4.21165 10.296 5.12907 13.5257 6.96393C16.8667 8.86197 18.5371 9.811 18.8906 11.154C19.0365 11.7084 19.0365 12.2916 18.8906 12.846Z" /></>,
  check: <><path d="M5 14L8.5 17.5L19 6.5" /></>,
  close: <><path d="M18 6L6.00081 17.9992M17.9992 18L6 6.00085" /></>,
  undo: <><path d="M12 21C16.9706 21 21 16.9706 21 12C21 7.02944 16.9706 3 12 3C8.66873 3 5.76018 4.80989 4.20404 7.5" /><path d="M3 3V4.27816C3 6.47004 3 7.56599 3.70725 8.16512C4.4145 8.76425 5.49553 8.58408 7.6576 8.22373L9 8" /></>,
};
type Glyph = keyof typeof GLYPHS;
const Icon = ({ name, size = 16 }: { name: Glyph; size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {GLYPHS[name]}
  </svg>
);
const IconStop = () => (
  <svg width="12" height="12" viewBox="0 0 24 24" aria-hidden="true">
    <rect x="5" y="5" width="14" height="14" rx="3" fill="currentColor" />
  </svg>
);
const glyphOf = (s: { kind: FlowStepKind; icon?: FlowIcon }): Glyph =>
  s.icon ?? (s.kind === "branch" ? "branch" : s.kind === "wait" ? "wait" : s.kind === "trigger" ? "flash" : "task");

/* ---------- Agent mark: affectUI's default agent icon, as in Collaboration Stream ---------- */
const WAVE = [0, 120, 240, 120, 240, 360, 240, 360, 480];
/** An agent's own 3×3 pattern, mirrored left to right, from its id – never fewer than five squares */
const pattern = (id: string) => {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  for (let k = 0; k < 64; k++) {
    const bits = (h >> (k % 26)) & 63;
    const cells = [0, 1, 2].flatMap((r) => {
      const a = (bits >> (r * 2)) & 1;
      const b = (bits >> (r * 2 + 1)) & 1;
      return [a, b, a];
    });
    if (cells.filter(Boolean).length >= 5) return cells;
    h = (h * 1103515245 + 12345) >>> 0;
  }
  return [1, 0, 1, 0, 1, 0, 1, 0, 1];
};
function AgentMark({ id, busy }: { id: string; busy?: boolean }) {
  return (
    <span className="ui-flb__mark" data-busy={busy ? "" : undefined} aria-hidden="true">
      {pattern(id).map((on, i) => (
        <i key={i} data-on={on ? "" : undefined} style={{ animationDelay: `${WAVE[i]}ms` }} />
      ))}
    </span>
  );
}

/*
 * Gradient Floor from affectUI's motion library, as in Agent Crew: when a step starts, a blurred two-layer floor of
 * blue light glows up from the edge the line comes in by, its peaks rising and falling while it spreads and fades
 */
const FLOOR = 950;
/** The floor is laid out this wide along the top edge – a step's width */
const EDGE = 256;
type Shape = {
  k: number;
  v1: [number, number]; c: [number, number]; l: [number, number]; bottom: number; r: [number, number];
  v4: [number, number]; v3: [number, number]; m2: [number, number]; m1: [number, number]; v2: [number, number];
};
const GF_COLOR: Shape = {
  k: 1, v1: [926.8, 565.8], c: [302.1, 297.3], l: [291.3, 291.3], bottom: 1222.8, r: [3155.8, 361.3],
  v4: [2493.8, 565.8], v3: [2189.3, 565.8], m2: [1898.8, 428.8], m1: [1510.8, 428.8], v2: [1230.8, 565.8],
};
const GF_LIGHT: Shape = {
  k: 0.8427, v1: [781.039, 476.815], c: [254.588, 250.543], l: [245.486, 245.486], bottom: 1030.49, r: [2659.48, 304.477],
  v4: [2101.59, 476.815], v3: [1844.98, 476.815], m2: [1600.17, 361.361], m1: [1273.19, 361.361], v2: [1037.23, 476.815],
};
const shapePath = (p: Shape, t: number) => {
  const d = { l: 110 * Math.sin(t), m: -110 * Math.sin(t + 0.5), r: 110 * Math.sin(t + 1), vL: 80 * Math.sin(t + Math.PI / 2 + 0.25), vR: 80 * Math.sin(t - Math.PI / 2 + 0.75) };
  const y = (pt: [number, number], dy: number) => (pt[1] + dy * p.k).toFixed(1);
  return (
    `M${p.v1[0]} ${y(p.v1, d.vL)}C${p.v1[0]} ${y(p.v1, d.vL)} ${p.c[0]} ${y(p.c, d.l)} ${p.l[0]} ${y(p.l, d.l)}` +
    `V${p.bottom}H${p.r[0]}V${y(p.r, d.r)}L${p.v4[0]} ${y(p.v4, d.vR)}H${p.v3[0]}V${y(p.v3, d.vR)}` +
    `L${p.m2[0]} ${y(p.m2, d.m)}H${p.m1[0]}V${y(p.m1, d.m)}L${p.v2[0]} ${y(p.v2, d.vL)}H${p.v1[0]}V${y(p.v1, d.vL)}Z`
  );
};
let floorIds = 0;
function Floor() {
  const id = useRef(`ui-flb-gf${++floorIds}`).current;
  const color = useRef<SVGPathElement>(null);
  const light = useRef<SVGPathElement>(null);
  // The shapes morph only while it shows – under a second
  useEffect(() => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    let frame = 0;
    const start = performance.now();
    const tick = (now: number) => {
      const t = ((now - start) / 1100) * Math.PI * 2;
      color.current?.setAttribute("d", shapePath(GF_COLOR, t));
      light.current?.setAttribute("d", shapePath(GF_LIGHT, t));
      if (now - start < FLOOR) frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, []);
  return (
    <span className="ui-flb__got" aria-hidden="true">
      <span className="ui-flb__floor">
        <span className="ui-flb__floor-turn">
          <span className="ui-flb__floor-rise">
            <span className="ui-flb__gf ui-flb__gf--color">
              <span className="ui-flb__gf-bleed">
                <svg viewBox="0 0 3447.1 1514.1" preserveAspectRatio="none">
                  <defs>
                    <linearGradient id={`${id}-fill`} x1="1723.8" y1="423.3" x2="1723.8" y2="894.3" gradientUnits="userSpaceOnUse">
                      <stop style={{ stopColor: "var(--ui-flb-floor-1)" }} />
                      <stop offset="0.302885" style={{ stopColor: "var(--ui-flb-floor-2)" }} />
                      <stop offset="0.673077" style={{ stopColor: "var(--ui-flb-floor-3)" }} />
                    </linearGradient>
                  </defs>
                  <path ref={color} d={shapePath(GF_COLOR, 0)} fill={`url(#${id}-fill)`} />
                </svg>
              </span>
            </span>
            <span className="ui-flb__gf ui-flb__gf--light">
              <span className="ui-flb__gf-bleed">
                <svg viewBox="0 0 2904.96 1275.97" preserveAspectRatio="none">
                  <path ref={light} d={shapePath(GF_LIGHT, 0)} fill="#fff" fillOpacity="0.8" />
                </svg>
              </span>
            </span>
          </span>
        </span>
      </span>
    </span>
  );
}
/** A length in the Gradient Floor's 2200 wide design frame, scaled to the step's edge */
const u = (n: number) => `calc(${n} * 100cqw / 2200)`;

/** What a step does when it has no note of its own */
const fallbackNote = (s: FlowStep, isTrigger: boolean) =>
  isTrigger
    ? "Starts the flow"
    : s.kind === "branch"
      ? s.paths?.length ? `Goes on as ${s.paths.map((p, i) => p.label || `Path ${i + 1}`).join(" or ")}` : "Splits the flow"
      : s.kind === "wait"
        ? "Holds, then carries on"
        : s.kind === "agent"
          ? "Reads, decides, writes"
          : "Runs one action";
const KIND: Record<FlowStepKind, string> = { trigger: "Trigger", action: "Action", agent: "Agent", branch: "If / else", wait: "Wait" };
/** 0.6s, 12s, 1m 04s */
const took = (ms: number) => {
  const s = ms / 1000;
  if (s < 10) return `${s.toFixed(1)}s`;
  if (s < 60) return `${Math.round(s)}s`;
  return `${Math.floor(s / 60)}m ${String(Math.round(s % 60)).padStart(2, "0")}s`;
};

const TEMPLATES: FlowTemplate[] = [
  { kind: "agent", title: "Ask an agent", detail: "Reads, sorts, writes", note: "Tell it what to do in a sentence" },
  { kind: "action", icon: "mail", title: "Send email", detail: "Gmail", note: "Sends one email" },
  { kind: "action", icon: "slack", title: "Post message", detail: "Slack", note: "Posts to a channel" },
  { kind: "action", icon: "database", title: "Update record", detail: "Database", note: "Changes one row" },
  { kind: "action", icon: "http", title: "HTTP request", detail: "Any API", note: "Calls a URL and keeps the answer" },
  { kind: "branch", title: "If / else", detail: "Split into two paths", paths: ["Yes", "No"] },
  { kind: "wait", title: "Wait", detail: "1 hour" },
];
const TRIGGERS: FlowTemplate[] = [
  { kind: "trigger", icon: "webhook", title: "Webhook", detail: "When a request comes in" },
  { kind: "trigger", icon: "schedule", title: "Schedule", detail: "Every day at 9:00" },
  { kind: "trigger", icon: "form", title: "Form submitted", detail: "When someone fills in a form" },
];

/* ---------- The graph: a lane is the root list or one path's list ---------- */
const ROOT = "root";
/** Every step in reading order – a branch, then each of its paths */
const flatten = (steps: FlowStep[]): FlowStep[] =>
  steps.flatMap((s) => [s, ...(s.paths ?? []).flatMap((p) => flatten(p.steps))]);
const editLane = (steps: FlowStep[], lane: string, fn: (list: FlowStep[]) => FlowStep[]): FlowStep[] =>
  lane === ROOT
    ? fn(steps)
    : steps.map((s) =>
        s.paths ? { ...s, paths: s.paths.map((p) => (p.id === lane ? { ...p, steps: fn(p.steps) } : { ...p, steps: editLane(p.steps, lane, fn) })) } : s,
      );
const laneOf = (steps: FlowStep[], id: string, lane = ROOT): { lane: string; index: number } | null => {
  const index = steps.findIndex((s) => s.id === id);
  if (index >= 0) return { lane, index };
  for (const s of steps) for (const p of s.paths ?? []) {
    const hit = laneOf(p.steps, id, p.id);
    if (hit) return hit;
  }
  return null;
};
const count = (n: number, one: string) => `${n.toLocaleString()} ${one}${n === 1 ? "" : "s"}`;

export function FlowBuilder({
  name = "Untitled workflow",
  steps: stepsProp,
  defaultSteps,
  onStepsChange,
  templates = TEMPLATES,
  triggers = TRIGGERS,
  status = {},
  selected: selectedProp,
  defaultSelected = null,
  onSelect,
  onRun,
  onStop,
  height = 420,
  className,
}: FlowBuilderProps) {
  const [inner, setInner] = useState<FlowStep[]>(() => defaultSteps ?? stepsProp ?? []);
  const steps = stepsProp ?? inner;
  const [innerSel, setInnerSel] = useState<string | null>(defaultSelected);
  const selected = selectedProp !== undefined ? selectedProp : innerSel;
  const select = (id: string | null) => {
    setInnerSel(id);
    onSelect?.(id);
  };

  const root = useRef<HTMLElement>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const history = useRef<FlowStep[][]>([]);
  const focusNext = useRef<string | null>(null);
  const seq = useRef(0);
  const [removed, setRemoved] = useState<string | null>(null);

  const commit = (next: FlowStep[]) => {
    history.current = [...history.current.slice(-19), steps];
    setInner(next);
    onStepsChange?.(next);
  };
  const undo = () => {
    const prev = history.current.pop();
    if (!prev) return;
    setInner(prev);
    onStepsChange?.(prev);
    setRemoved(null);
  };

  const all = flatten(steps);
  const running = all.some((s) => status[s.id] === "running");
  const busy = all.find((s) => status[s.id] === "running");
  const failed = all.find((s) => status[s.id] === "failed");
  const ran = all.filter((s) => status[s.id] === "done").length;
  const finished = !running && all.length > 0 && all.every((s) => status[s.id] && status[s.id] !== "idle");

  // Each step's time, measured from the status you feed: from running to done or failed
  const times = useRef<Record<string, { start: number; end?: number }>>({});
  for (const s of all) {
    const st = status[s.id];
    const t = times.current[s.id];
    if (st === "running" && (!t || t.end !== undefined)) times.current[s.id] = { start: performance.now() };
    else if ((st === "done" || st === "failed") && t && t.end === undefined) t.end = performance.now();
    else if (!st || st === "idle" || st === "skipped") delete times.current[s.id];
  }
  // While a step works its clock ticks
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!running) return;
    const id = window.setInterval(() => setTick((n) => n + 1), 100);
    return () => window.clearInterval(id);
  }, [running]);
  const order = new Map(all.map((s, i) => [s.id, i]));

  /* ---------- Editing ---------- */
  const add = (lane: string, index: number, t: FlowTemplate) => {
    const id = `${t.kind}-${Date.now().toString(36)}${(seq.current++).toString(36)}`;
    const step: FlowStep = { id, kind: t.kind, title: t.title, detail: t.detail, note: t.note, icon: t.icon };
    focusNext.current = id;
    setRemoved(null);
    if (t.kind === "branch") {
      // A branch ends its lane: whatever came after it moves into its first path
      const names = t.paths?.length ? t.paths : ["Yes", "No"];
      commit(
        editLane(steps, lane, (list) => [
          ...list.slice(0, index),
          { ...step, paths: names.map((label, i) => ({ id: `${id}-p${i}`, label, steps: i === 0 ? list.slice(index) : [] })) },
        ]),
      );
    } else commit(editLane(steps, lane, (list) => [...list.slice(0, index), step, ...list.slice(index)]));
    select(id);
  };
  const remove = (id: string) => {
    const at = laneOf(steps, id);
    if (!at || (at.lane === ROOT && at.index === 0 && steps.length > 1)) return; // the trigger stays while steps follow
    const order = flatten(steps);
    const prev = order[Math.max(0, order.findIndex((s) => s.id === id) - 1)];
    const gone = order.find((s) => s.id === id);
    // An If / else goes the way it came: its first path's steps move back up, the other paths go with it
    commit(editLane(steps, at.lane, (list) => list.flatMap((s) => (s.id === id ? (s.paths?.[0]?.steps ?? []) : [s]))));
    setRemoved(gone?.title ?? "Step");
    if (selected === id) select(null);
    focusNext.current = prev && prev.id !== id ? prev.id : null;
  };
  const move = (id: string, by: -1 | 1) => {
    const at = laneOf(steps, id);
    if (!at) return;
    commit(
      editLane(steps, at.lane, (list) => {
        const to = at.index + by;
        // The trigger stays first, and a branch stays last in its lane
        if (to < 0 || to >= list.length || (at.lane === ROOT && (to === 0 || at.index === 0))) return list;
        if (list[at.index].kind === "branch" || list[to].kind === "branch") return list;
        const next = [...list];
        [next[at.index], next[to]] = [next[to], next[at.index]];
        return next;
      }),
    );
    focusNext.current = id;
  };

  // A step that just arrived, moved or lost its neighbour gets the focus
  useLayoutEffect(() => {
    const id = focusNext.current;
    if (!id) return;
    focusNext.current = null;
    root.current?.querySelector<HTMLElement>(`[data-step="${CSS.escape(id)}"] .ui-flb__card`)?.focus();
  });

  // The removed note stays for a few seconds, with Undo
  useEffect(() => {
    if (!removed) return;
    const t = window.setTimeout(() => setRemoved(null), 6000);
    return () => window.clearTimeout(t);
  }, [removed]);

  // While the test runs, the canvas follows the step that's working – unless you're dragging it
  const busyId = busy?.id;
  useEffect(() => {
    const c = canvas.current;
    const el = busyId ? c?.querySelector(`[data-step="${CSS.escape(busyId)}"]`) : null;
    if (!c || !el || pan.current) return;
    const cr = c.getBoundingClientRect();
    const er = el.getBoundingClientRect();
    const pad = 24;
    let top = c.scrollTop;
    let left = c.scrollLeft;
    if (er.bottom > cr.bottom - pad) top += er.bottom - cr.bottom + pad + 32;
    else if (er.top < cr.top + pad) top -= cr.top + pad - er.top;
    if (er.right > cr.right - pad) left += er.right - cr.right + pad;
    else if (er.left < cr.left + pad) left -= cr.left + pad - er.left;
    c.scrollTo({ top, left, behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  }, [busyId]);

  // The canvas opens centred on the flow
  useLayoutEffect(() => {
    const c = canvas.current;
    // Right to left, scrollLeft runs from 0 into the negatives
    if (c) c.scrollLeft = ((c.scrollWidth - c.clientWidth) / 2) * (getComputedStyle(c).direction === "rtl" ? -1 : 1);
  }, []);

  /* ---------- The + menu ---------- */
  const [menu, setMenu] = useState<{ lane: string; index: number; x: number; y: number; up: boolean; max: number; label: string; trigger?: boolean } | null>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const openMenu = (e: { currentTarget: HTMLButtonElement }, lane: string, index: number, label: string, trigger = false) => {
    const r = root.current?.getBoundingClientRect();
    const b = e.currentTarget.getBoundingClientRect();
    if (!r) return;
    opener.current = e.currentTarget;
    const w = Math.min(248, r.width - 16);
    const x = Math.min(Math.max(8, b.left + b.width / 2 - r.left - w / 2), r.width - w - 8);
    // Below the +, unless there's more room above – and never taller than the room it has
    const items = (trigger ? triggers : templates).length;
    const want = Math.min(300, items * 44 + 8);
    const below = r.bottom - b.bottom - 14;
    const above = b.top - r.top - 14;
    const up = below < want && above > below;
    setMenu({ lane, index, x, y: up ? b.top - r.top - 6 : b.bottom - r.top + 6, up, max: Math.max(120, Math.min(want, up ? above : below)), label, trigger });
  };
  const closeMenu = (refocus = true) => {
    setMenu(null);
    if (refocus) opener.current?.focus();
  };
  useEffect(() => {
    if (!menu) return;
    menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    const away = (e: Event) => {
      if (!menuRef.current?.contains(e.target as Node) && e.target !== opener.current) closeMenu(false);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [menu]); // eslint-disable-line react-hooks/exhaustive-deps
  const onMenuKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const items = [...(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
    const i = items.indexOf(document.activeElement as HTMLElement);
    const go = (n: number) => {
      e.preventDefault();
      items[(n + items.length) % items.length]?.focus();
    };
    if (e.key === "ArrowDown") go(i + 1);
    else if (e.key === "ArrowUp") go(i - 1);
    else if (e.key === "Home") go(0);
    else if (e.key === "End") go(items.length - 1);
    else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeMenu();
    } else if (e.key === "Tab") closeMenu(false);
  };

  /* ---------- Keys on a step ---------- */
  const onCardKey = (e: KeyboardEvent<HTMLButtonElement>, id: string) => {
    const cards = [...(root.current?.querySelectorAll<HTMLElement>(".ui-flb__card") ?? [])];
    const i = cards.indexOf(e.currentTarget);
    const go = (n: number) => {
      e.preventDefault();
      cards[Math.min(cards.length - 1, Math.max(0, n))]?.focus();
    };
    if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      e.preventDefault();
      if (!running) move(id, e.key === "ArrowUp" ? -1 : 1);
    } else if (e.key === "ArrowDown") go(i + 1);
    else if (e.key === "ArrowUp") go(i - 1);
    else if (e.key === "Home") go(0);
    else if (e.key === "End") go(cards.length - 1);
    else if ((e.key === "Delete" || e.key === "Backspace") && !running) {
      e.preventDefault();
      remove(id);
    }
  };
  const onRootKey = (e: KeyboardEvent<HTMLElement>) => {
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === "z" && history.current.length && !running) {
      e.preventDefault();
      undo();
    } else if (e.key === "Escape" && selected && !menu) select(null);
  };

  /* ---------- Panning: drag the empty canvas ---------- */
  const pan = useRef<{ x: number; y: number; l: number; t: number } | null>(null);
  const onPanDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || e.pointerType === "touch" || (e.target as HTMLElement).closest("button")) return;
    const c = canvas.current!;
    pan.current = { x: e.clientX, y: e.clientY, l: c.scrollLeft, t: c.scrollTop };
    c.setPointerCapture(e.pointerId);
    c.dataset.panning = "";
  };
  const onPanMove = (e: PointerEvent<HTMLDivElement>) => {
    const p = pan.current;
    if (!p) return;
    canvas.current!.scrollLeft = p.l - (e.clientX - p.x);
    canvas.current!.scrollTop = p.t - (e.clientY - p.y);
  };
  const onPanUp = (e: PointerEvent<HTMLDivElement>) => {
    if (!pan.current) return;
    const moved = Math.abs(e.clientX - pan.current.x) + Math.abs(e.clientY - pan.current.y) > 4;
    pan.current = null;
    delete canvas.current!.dataset.panning;
    // A plain click on the empty canvas clears the selection
    if (!moved) select(null);
  };

  /* ---------- Drawing ---------- */
  const flowOf = (id: string) => (status[id] && status[id] !== "idle" ? status[id] : undefined);
  // Plain functions, not components – so a step keeps its focus and doesn't replay its entrance on every change
  const link = (lane: string, index: number, label: string, into?: string, end?: boolean) => (
    <div
      key={`l-${lane}-${index}`}
      className="ui-flb__link"
      data-flow={into ? flowOf(into) : undefined}
      data-end={end ? "" : undefined}
      style={{ "--ui-flb-i": into ? (order.get(into) ?? 0) : all.length } as CSSProperties}
    >
      {/* Where the line leaves the card above: a hollow dot */}
      {(lane === ROOT || index > 0) && <i className="ui-flb__dot" />}
      <button
        type="button"
        className="ui-flb__plus"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={menu?.lane === lane && menu.index === index}
        disabled={running}
        onClick={(e) => openMenu(e, lane, index, label)}
      >
        <Icon name="plus" size={12} />
      </button>
    </div>
  );

  const stepView = (step: FlowStep, lane: string, index: number) => {
    const st = flowOf(step.id);
    const isTrigger = lane === ROOT && index === 0;
    const sel = selected === step.id;
    const t = times.current[step.id];
    const ms = t ? (t.end ?? performance.now()) - t.start : null;
    const tag = st === "running" ? "Running" : st === "done" ? "Passed" : st === "failed" ? "Failed" : st === "skipped" ? "Skipped" : KIND[isTrigger ? "trigger" : step.kind];
    return (
      <div
        className="ui-flb__step"
        data-step={step.id}
        data-kind={isTrigger ? "trigger" : step.kind}
        data-status={st}
        data-selected={sel ? "" : undefined}
        style={{ "--ui-flb-i": order.get(step.id) ?? 0 } as CSSProperties}
      >
        <button
          type="button"
          className="ui-flb__card"
          aria-pressed={sel}
          aria-describedby={`${step.id}-st`}
          title={step.detail ? `${step.title} – ${step.detail}` : step.title}
          onClick={() => select(sel ? null : step.id)}
          onKeyDown={(e) => onCardKey(e, step.id)}
        >
          <span className="ui-flb__face">
            {st === "running" && <Floor key={`run-${t?.start ?? 0}`} />}
            <span className="ui-flb__top">
              <span className="ui-flb__tile">{step.kind === "agent" ? <AgentMark id={step.id} busy={st === "running"} /> : <Icon name={glyphOf(step)} size={14} />}</span>
              <span className="ui-flb__text">
                <span className="ui-flb__title" dir="auto">{step.title}</span>
                <span className="ui-flb__detail" dir="auto">{step.detail || KIND[isTrigger ? "trigger" : step.kind]}</span>
              </span>
              <span className="ui-flb__tag" data-tone={st} id={`${step.id}-st`} key={tag}>
                {st === "running" ? <span className="ui-flb__spin" /> : st === "done" ? <Icon name="check" size={11} /> : st === "failed" ? <Icon name="close" size={11} /> : null}
                {tag}
              </span>
            </span>
            <span className="ui-flb__act" data-live={st === "running" ? "" : undefined} dir="auto">
              {step.note || fallbackNote(step, isTrigger)}
            </span>
            <span className="ui-flb__meter-row" aria-hidden="true">
              <span className="ui-flb__meter" data-tone={st}>
                <i />
              </span>
              <span className="ui-flb__num">{ms !== null ? took(ms) : st === "skipped" ? "–" : st ? "" : "–"}</span>
            </span>
          </span>
        </button>
        {sel && !running && !(isTrigger && steps.length > 1) && (
          <button type="button" className="ui-flb__remove" aria-label={`Remove ${step.title}`} onClick={() => remove(step.id)}>
            <Icon name="trash" size={12} />
          </button>
        )}
      </div>
    );
  };

  const laneView = (list: FlowStep[], lane: string, path?: string): ReactNode => {
    const last = list[list.length - 1];
    return (
      <>
        {list.map((s, i) => (
          <div className="ui-flb__item" key={s.id}>
            {(i > 0 || lane !== ROOT) && link(lane, i, i ? `Add a step after ${list[i - 1].title}` : `Add a step at the start of ${path}`, s.id)}
            {stepView(s, lane, i)}
            {s.paths && (
              <div className="ui-flb__fork" data-flow={flowOf(s.id)} style={{ "--ui-flb-i": order.get(s.id) ?? 0 } as CSSProperties}>
                <i className="ui-flb__dot" />
                <div className="ui-flb__lanes">
                  {s.paths.map((p, k) => (
                    <div className="ui-flb__lane" key={p.id} data-skipped={status[p.id] === "skipped" ? "" : undefined}>
                      <span className="ui-flb__path" title={p.label || `Path ${k + 1}`} dir="auto">
                        {p.label || `Path ${k + 1}`}
                      </span>
                      {laneView(p.steps, p.id, p.label || `Path ${k + 1}`)}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        ))}
        {/* The open end of a lane – a branch closes it, its paths carry on */}
        {(!last || !last.paths) && (lane !== ROOT || last) && (
          link(lane, list.length, last ? `Add a step after ${last.title}` : `Add a step to ${path}`, undefined, true)
        )}
      </>
    );
  };

  const note = running
    ? { tone: "info", badge: "Running", text: busy ? busy.title : "" }
    : failed
      ? { tone: "alert", badge: "Failed", text: `at ${failed.title}` }
      : finished
        ? { tone: "ok", badge: "Passed", text: `${count(ran, "step")} ran` }
        : null;

  return (
    <section
      ref={root}
      className={["ui-flb", className].filter(Boolean).join(" ")}
      aria-label={name}
      data-selecting={selected && !running ? "" : undefined}
      data-running={running ? "" : undefined}
      onKeyDown={onRootKey}
    >
      <style href="ui-flow-builder" precedence="default">
        {css}
      </style>

      <header className="ui-flb__head">
        <div className="ui-flb__name">
          <h3 title={name} dir="auto">{name}</h3>
          <span dir="auto">{count(all.length, "step")}</span>
        </div>
        {running && onStop ? (
          <button type="button" className="ui-flb__run" onClick={onStop}>
            <IconStop />
            Stop
          </button>
        ) : (
          <button type="button" className="ui-flb__run" data-solid="" disabled={running || all.length < 2 || !onRun} onClick={onRun}>
            <Icon name="play" size={13} />
            {running ? "Running…" : "Run test"}
          </button>
        )}
      </header>

      <div
        ref={canvas}
        className="ui-flb__canvas"
        style={{ height }}
        role="group"
        aria-label="Workflow steps"
        onPointerDown={onPanDown}
        onPointerMove={onPanMove}
        onPointerUp={onPanUp}
        onPointerCancel={onPanUp}
        onScroll={() => menu && closeMenu(false)}
      >
        <div className="ui-flb__flow">
          {steps.length ? (
            laneView(steps, ROOT)
          ) : (
            <button type="button" className="ui-flb__start" aria-haspopup="menu" aria-expanded={!!menu} onClick={(e) => openMenu(e, ROOT, 0, "Add a trigger", true)}>
              <span className="ui-flb__tile"><Icon name="plus" size={14} /></span>
              <span className="ui-flb__text">
                <span className="ui-flb__title">Add a trigger</span>
                <span className="ui-flb__detail">What starts this workflow</span>
              </span>
            </button>
          )}
        </div>
      </div>

      <footer className="ui-flb__foot" role="status" aria-live="polite">
        {removed && !running ? (
          <>
            <span className="ui-flb__note">
              Removed <b>{removed}</b>
            </span>
            <button type="button" className="ui-flb__undo" onClick={undo}>
              <Icon name="undo" size={13} />
              Undo
            </button>
          </>
        ) : note ? (
          <span className="ui-flb__note" key={note.badge}>
            <span className="ui-flb__pill" data-tone={note.tone}>{note.badge}</span>
            <span className="ui-flb__note-text">{note.text}</span>
          </span>
        ) : (
          <span className="ui-flb__note" data-keys={selected ? "" : undefined}>
            {selected ? (
              <>
                <kbd>⌥</kbd>
                <kbd>↑↓</kbd> moves · <kbd>⌫</kbd> removes · <kbd>Esc</kbd> deselects
              </>
            ) : steps.length ? (
              "Add steps with the + on each line"
            ) : (
              "Start with what sets it off"
            )}
          </span>
        )}
      </footer>

      {menu && (
        <div
          ref={menuRef}
          className="ui-flb__menu"
          role="menu"
          aria-label={menu.trigger ? "Add a trigger" : menu.label}
          data-up={menu.up ? "" : undefined}
          style={{ left: menu.x, maxHeight: menu.max, [menu.up ? "bottom" : "top"]: menu.up ? `calc(100% - ${menu.y}px)` : menu.y }}
          onKeyDown={onMenuKey}
        >
          {(menu.trigger ? triggers : templates).map((t) => (
            <button
              type="button"
              role="menuitem"
              key={`${t.kind}-${t.title}`}
              className="ui-flb__item-btn"
              onClick={() => {
                closeMenu(false);
                add(menu.lane, menu.index, t);
              }}
            >
              <span className="ui-flb__menu-icon">{t.kind === "agent" ? <AgentMark id={t.title} /> : <Icon name={glyphOf(t)} />}</span>
              <span className="ui-flb__menu-text">
                <span>{t.title}</span>
                {t.detail && <span>{t.detail}</span>}
              </span>
            </button>
          ))}
        </div>
      )}
    </section>
  );
}

const css = /* css */ `
.ui-flb {
  /* Every color is a design system token (--aui-*, see the Design System page); the fallbacks are the clean values */
  --ui-flb-card: var(--aui-surface, #ffffff);
  --ui-flb-pop: var(--aui-overlay, #ffffff);
  --ui-flb-strong: var(--aui-ink, #000000);
  --ui-flb-ink: var(--aui-ink, rgba(0, 0, 0, 0.88));
  --ui-flb-text: var(--aui-muted, rgba(0, 0, 0, 0.61));
  --ui-flb-muted: var(--aui-muted, rgba(0, 0, 0, 0.45));
  --ui-flb-faint: var(--aui-placeholder, rgba(0, 0, 0, 0.3));
  --ui-flb-line: var(--aui-border, rgba(0, 0, 0, 0.06));
  --ui-flb-hair: var(--aui-border-strong, rgba(0, 0, 0, 0.13));
  --ui-flb-fill: var(--aui-subtle, rgba(0, 0, 0, 0.06));
  --ui-flb-solid: var(--aui-primary, rgba(0, 0, 0, 0.88));
  --ui-flb-on-solid: var(--aui-on-primary, #ffffff);
  /* The lines: Agent Crew's soft blue with hollow dots; the running light a deeper blue */
  --ui-flb-light: var(--aui-blue, #0190fe);
  --ui-flb-link: color-mix(in srgb, var(--ui-flb-light) 50%, var(--ui-flb-card));
  --ui-flb-brand-bg: #008ff519;
  --ui-flb-brand-fg: #006dcbf2;
  --ui-flb-ok: var(--aui-success, #12a150);
  --ui-flb-ok-bg: #00a43319;
  --ui-flb-ok-fg: #007d2ee0;
  --ui-flb-danger: var(--aui-red, #f04438);
  --ui-flb-danger-bg: #f52b0018;
  --ui-flb-danger-fg: #d72400da;
  /* The agent mark keeps the one agent blue the library uses for it everywhere */
  --ui-flb-mark: rgba(0, 96, 226, 0.78);
  --ui-flb-focus: var(--aui-focus, rgba(0, 96, 226, 0.7));
  --ui-flb-floor-veil: rgba(255, 255, 255, 0.4);
  --ui-flb-shadow: var(--aui-shadow-card, 0 0 0 0.5px rgba(0, 0, 0, 0.06), 0 1px 1px -1px rgba(0, 0, 0, 0.1), 0 1px 2px 0 rgba(0, 0, 0, 0.05));
  --ui-flb-shadow-pop: var(--aui-shadow-popover, 0 0 0 0.5px rgba(0, 0, 0, 0.08), 0 8px 24px -6px rgba(0, 0, 0, 0.14), 0 2px 6px -2px rgba(0, 0, 0, 0.06));
  --ui-flb-ease: cubic-bezier(0.32, 0.72, 0.24, 1);
  --ui-flb-wash: color-mix(in srgb, var(--ui-flb-ink) 5%, transparent);
  --ui-flb-w: 256px;
  position: relative;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  width: 100%;
  min-width: 0;
  container: ui-flb / inline-size;
  font-family: var(--aui-font, "Inter", "InterVariable", ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif);
  font-size: 13px;
  line-height: 20px;
  color: var(--ui-flb-text);
  -webkit-font-smoothing: antialiased;
}
:where(.dark, [data-theme="dark"]) .ui-flb {
  --ui-flb-card: var(--aui-surface, #1c1c1e);
  --ui-flb-pop: var(--aui-overlay, #1f1f22);
  --ui-flb-strong: var(--aui-ink, #ffffff);
  --ui-flb-ink: var(--aui-ink, rgba(255, 255, 255, 0.9));
  --ui-flb-text: var(--aui-muted, rgba(255, 255, 255, 0.62));
  --ui-flb-muted: var(--aui-muted, rgba(255, 255, 255, 0.46));
  --ui-flb-faint: var(--aui-placeholder, rgba(255, 255, 255, 0.3));
  --ui-flb-line: var(--aui-border, rgba(255, 255, 255, 0.08));
  --ui-flb-hair: var(--aui-border-strong, rgba(255, 255, 255, 0.2));
  --ui-flb-fill: var(--aui-subtle, rgba(255, 255, 255, 0.07));
  --ui-flb-solid: var(--aui-primary, rgba(255, 255, 255, 0.9));
  --ui-flb-on-solid: var(--aui-on-primary, #161618);
  --ui-flb-light: #4fb0fe;
  --ui-flb-link: rgba(79, 176, 254, 0.55);
  --ui-flb-brand-bg: rgba(79, 176, 254, 0.14);
  --ui-flb-brand-fg: #6cbcff;
  --ui-flb-ok: #4ccf8a;
  --ui-flb-ok-bg: rgba(70, 200, 120, 0.14);
  --ui-flb-ok-fg: #6fd398;
  --ui-flb-danger: #ff6b61;
  --ui-flb-danger-bg: rgba(255, 90, 70, 0.15);
  --ui-flb-danger-fg: #ff7a6b;
  --ui-flb-mark: rgba(77, 141, 255, 0.85);
  --ui-flb-focus: var(--aui-focus, rgba(77, 141, 255, 0.8));
  --ui-flb-floor-veil: transparent;
  --ui-flb-shadow: var(--aui-shadow-card, 0 0 0 0.5px rgba(255, 255, 255, 0.08), 0 1px 2px rgba(0, 0, 0, 0.4));
  --ui-flb-shadow-pop: var(--aui-shadow-popover, 0 0 0 0.5px rgba(255, 255, 255, 0.12), 0 12px 32px -8px rgba(0, 0, 0, 0.6));
}
.ui-flb *, .ui-flb *::before, .ui-flb *::after { box-sizing: border-box; }
:where(.ui-flb) :where(h3, p) { margin: 0; }
:where(.ui-flb) button { margin: 0; padding: 0; border: 0; background: none; font: inherit; color: inherit; cursor: pointer; }
.ui-flb svg { display: block; flex: none; }
.ui-flb button:focus-visible { outline: 2px solid var(--ui-flb-focus); outline-offset: 2px; }

/* ----- Header: the name, how many steps, Run test – no card around it ----- */
.ui-flb__head { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-height: 32px; margin-bottom: 4px; }
.ui-flb__name { display: flex; align-items: baseline; gap: 8px; min-width: 0; }
.ui-flb__name h3 { min-width: 0; overflow: hidden; font-size: 13px; font-weight: 500; color: var(--ui-flb-strong); white-space: nowrap; text-overflow: ellipsis; }
.ui-flb__name span { flex: none; font-size: 12px; color: var(--ui-flb-muted); font-variant-numeric: tabular-nums; }
.ui-flb__run { display: inline-flex; flex: none; align-items: center; gap: 6px; height: 28px; padding: 0 10px 0 8px; border-radius: calc(var(--aui-radius, 7px) - 1px); background: var(--ui-flb-card); box-shadow: var(--ui-flb-shadow); font-size: 12.5px; font-weight: 500; color: var(--ui-flb-ink); transition: background-color 160ms ease, opacity 160ms ease, transform 160ms var(--ui-flb-ease); }
.ui-flb__run:hover:not(:disabled) { background: var(--ui-flb-fill); }
.ui-flb__run:active:not(:disabled) { transform: scale(0.97); }
.ui-flb__run[data-solid] { background: var(--ui-flb-solid); color: var(--ui-flb-on-solid); box-shadow: none; }
.ui-flb__run[data-solid]:hover:not(:disabled) { background: var(--ui-flb-solid); opacity: 0.88; }
.ui-flb__run:disabled { opacity: 0.4; cursor: default; }

/* ----- Canvas: no ground of its own – it scrolls both ways, pans by dragging and fades at its edges ----- */
.ui-flb__canvas { position: relative; overflow: auto; overscroll-behavior: contain; scrollbar-width: none; cursor: grab; -webkit-mask: linear-gradient(transparent, #000 20px, #000 calc(100% - 20px), transparent), linear-gradient(90deg, transparent, #000 16px, #000 calc(100% - 16px), transparent); -webkit-mask-composite: source-in; mask: linear-gradient(transparent, #000 20px, #000 calc(100% - 20px), transparent), linear-gradient(90deg, transparent, #000 16px, #000 calc(100% - 16px), transparent); mask-composite: intersect; }
.ui-flb__canvas::-webkit-scrollbar { display: none; }
.ui-flb__canvas[data-panning] { cursor: grabbing; user-select: none; }
.ui-flb__flow { display: flex; flex-direction: column; align-items: center; width: max-content; min-width: 100%; padding: 24px 16px 28px; }
.ui-flb__item { display: flex; flex-direction: column; align-items: center; }

/* ----- A step: Agent Crew's small white card – one size, so nothing jumps while it runs ----- */
.ui-flb__step { position: relative; width: var(--ui-flb-w); animation: ui-flb-in 420ms var(--ui-flb-ease) calc(var(--ui-flb-i, 0) * 45ms) both; transition: opacity 240ms ease; }
.ui-flb__card { display: block; width: 100%; padding: 0; border-radius: calc(var(--aui-radius-lg, 10px) - 2px); text-align: start; cursor: pointer; transition: transform 200ms var(--ui-flb-ease); }
.ui-flb__card:active { transform: scale(0.985); }
.ui-flb__face { position: relative; display: grid; gap: 6px; height: 92px; padding: 10px 10px 9px; overflow: hidden; border-radius: inherit; background: var(--ui-flb-card); box-shadow: var(--ui-flb-shadow); transition: box-shadow 200ms ease; }
.ui-flb__card:hover .ui-flb__face, .ui-flb__step[data-selected] .ui-flb__face { box-shadow: 0 0 0 0.5px var(--ui-flb-hair), 0 2px 6px -2px rgba(0, 0, 0, 0.12); }
.ui-flb__step[data-selected] .ui-flb__face { box-shadow: 0 0 0 1px var(--ui-flb-hair), 0 8px 20px -8px rgba(0, 0, 0, 0.2); }
/* Selected: the others step back – no ring */
.ui-flb[data-selecting] .ui-flb__step:not([data-selected]) { opacity: 0.5; }
.ui-flb__face > :not(.ui-flb__got) { position: relative; z-index: 1; }
.ui-flb__top { display: flex; align-items: center; gap: 8px; min-width: 0; height: 30px; }
.ui-flb__tile { display: grid; flex: none; place-items: center; width: 24px; height: 24px; border-radius: 7px; background: var(--ui-flb-card); box-shadow: var(--ui-flb-shadow); color: var(--ui-flb-ink); }
.ui-flb__step[data-kind="trigger"] .ui-flb__tile { background: var(--ui-flb-solid); box-shadow: none; color: var(--ui-flb-on-solid); }
.ui-flb__text { display: grid; flex: 1; min-width: 0; }
.ui-flb__title { overflow: hidden; font-weight: 500; line-height: 16px; color: var(--ui-flb-strong); white-space: nowrap; text-overflow: ellipsis; }
.ui-flb__detail { overflow: hidden; font-size: 11px; line-height: 14px; color: var(--ui-flb-muted); white-space: nowrap; text-overflow: ellipsis; }
/* The tag: what kind of step it is – then, in a run, how it went */
.ui-flb__tag { display: inline-flex; flex: none; align-self: start; align-items: center; gap: 4px; height: 18px; padding: 0 6px; border-radius: calc(var(--aui-radius-sm, 5px) - 1px); background: var(--ui-flb-fill); font-size: 11px; font-weight: 500; line-height: 16px; color: var(--ui-flb-text); white-space: nowrap; animation: ui-flb-tag 320ms var(--ui-flb-ease) both; }
.ui-flb__tag:has(svg, .ui-flb__spin) { padding-inline-start: 4px; }
.ui-flb__tag[data-tone="running"] { background: var(--ui-flb-brand-bg); color: var(--ui-flb-brand-fg); }
.ui-flb__tag[data-tone="done"] { background: var(--ui-flb-ok-bg); color: var(--ui-flb-ok-fg); }
.ui-flb__tag[data-tone="failed"] { background: var(--ui-flb-danger-bg); color: var(--ui-flb-danger-fg); }
.ui-flb__spin { width: 10px; height: 10px; border-radius: 50%; border: 1.5px solid color-mix(in srgb, currentColor 25%, transparent); border-top-color: currentColor; animation: ui-flb-turn 700ms linear infinite; }
/* What it does: one line; while it works it shimmers */
.ui-flb__act { overflow: hidden; font-size: 12px; line-height: 16px; color: var(--ui-flb-text); white-space: nowrap; text-overflow: ellipsis; }
.ui-flb__step[data-status="failed"] .ui-flb__act { color: var(--ui-flb-danger-fg); }
.ui-flb__act[data-live] { background: linear-gradient(90deg, var(--ui-flb-text) 0 35%, var(--ui-flb-strong) 50%, var(--ui-flb-text) 65% 100%) 100% 0 / 260% 100%; -webkit-background-clip: text; background-clip: text; -webkit-text-fill-color: transparent; animation: ui-flb-shine 2s linear infinite; }
/* Its time: a thin bar that runs while it works and fills when it's done, the seconds beside it */
.ui-flb__meter-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 8px; height: 14px; }
.ui-flb__meter { position: relative; overflow: hidden; height: 3px; border-radius: 2px; background: var(--ui-flb-fill); }
.ui-flb__meter i { position: absolute; inset: 0; border-radius: inherit; background: var(--ui-flb-light); transform: scaleX(0); transform-origin: left; transition: transform 600ms var(--ui-flb-ease), background-color 300ms ease; }
.ui-flb__meter[data-tone="running"] i { transform: none; background: linear-gradient(90deg, transparent, var(--ui-flb-light) 50%, transparent) 0 0 / 50% 100% no-repeat; animation: ui-flb-sweep 1.1s ease-in-out infinite; }
.ui-flb__meter[data-tone="done"] i { transform: none; background: var(--ui-flb-link); }
.ui-flb__meter[data-tone="failed"] i { transform: none; background: var(--ui-flb-danger); }
.ui-flb__num { min-width: 22px; font-size: 11px; line-height: 14px; color: var(--ui-flb-muted); text-align: end; font-variant-numeric: tabular-nums; }
.ui-flb__step[data-status="skipped"] .ui-flb__face { background: transparent; box-shadow: inset 0 0 0 1px var(--ui-flb-line); }
.ui-flb__step[data-status="skipped"] .ui-flb__tile { box-shadow: inset 0 0 0 1px var(--ui-flb-line); background: transparent; }

/* A step starts: a soft blue floor of light rises from the top edge, where the line comes in, and fades */
.ui-flb__got {
  --ui-flb-floor-1: color-mix(in srgb, color-mix(in srgb, var(--ui-flb-light) 55%, #fff) 55%, transparent);
  --ui-flb-floor-2: color-mix(in srgb, var(--ui-flb-light) 50%, transparent);
  --ui-flb-floor-3: color-mix(in srgb, color-mix(in srgb, var(--ui-flb-light) 85%, #000) 45%, transparent);
  position: absolute; inset: 0; z-index: 0; overflow: hidden; border-radius: inherit; pointer-events: none; container-type: size; isolation: isolate;
}
.ui-flb__floor { position: absolute; top: 0; left: 0; width: 100cqw; height: 100cqh; container-type: inline-size; animation: ui-flb-got ${FLOOR}ms cubic-bezier(0.22, 1, 0.36, 1) both; }
.ui-flb__floor-turn { position: absolute; inset: 0; container-type: inline-size; transform: rotate(180deg); }
.ui-flb__floor-rise { position: absolute; top: 0; bottom: 0; left: 50%; width: ${EDGE}px; margin-left: -${EDGE / 2}px; container-type: inline-size; }
.ui-flb__floor::after { content: ""; position: absolute; inset: 0; background: var(--ui-flb-floor-veil); }
.ui-flb__gf { position: absolute; pointer-events: none; }
.ui-flb__gf--color { left: ${u(-290)}; bottom: ${u(-484.5)}; width: ${u(2864.5)}; height: ${u(931.5)}; }
.ui-flb__gf--light { left: ${u(-65)}; bottom: ${u(-507)}; width: ${u(2414)}; height: ${u(785)}; mix-blend-mode: plus-lighter; }
.ui-flb__gf-bleed { position: absolute; inset: -31.27% -10.17%; transform-origin: 50% 70%; }
.ui-flb__gf-bleed svg { position: absolute; inset: 0; display: block; width: 100%; height: 100%; overflow: visible; }
.ui-flb__gf--color svg { filter: blur(${u(145.65)}); }
.ui-flb__gf--light svg { filter: blur(${u(122.74)}); }
.ui-flb__gf--color .ui-flb__gf-bleed { animation: ui-flb-gf-color ${FLOOR}ms ease-in-out both; }
.ui-flb__gf--light .ui-flb__gf-bleed { animation: ui-flb-gf-light ${FLOOR}ms ease-in-out both; }

.ui-flb__remove { position: absolute; top: -8px; inset-inline-end: -8px; z-index: 2; display: grid; place-items: center; width: 22px; height: 22px; border-radius: 50%; background: var(--ui-flb-pop); box-shadow: var(--ui-flb-shadow-pop); color: var(--ui-flb-muted); animation: ui-flb-pop 220ms var(--ui-flb-ease) both; transition: color 160ms ease; }
.ui-flb__remove:hover { color: var(--ui-flb-danger-fg); }
.ui-flb__start { display: flex; align-items: center; gap: 10px; width: var(--ui-flb-w); height: 64px; padding: 0 12px 0 10px; border-radius: calc(var(--aui-radius-lg, 10px) - 2px); border: 1px dashed var(--ui-flb-hair); text-align: start; color: var(--ui-flb-muted); transition: background-color 160ms ease, border-color 160ms ease; }
.ui-flb__start:hover { background: var(--ui-flb-card); border-color: var(--ui-flb-link); }
.ui-flb__start .ui-flb__title { color: var(--ui-flb-strong); }

/* ----- The lines: soft blue, a hollow dot where they leave a card, a + on each; they draw themselves in ----- */
.ui-flb__link { position: relative; display: grid; place-items: center; width: 24px; height: 48px; }
.ui-flb__link::before { content: ""; position: absolute; top: 0; bottom: 0; left: 50%; width: 1.5px; margin-left: -0.75px; border-radius: 1px; background: var(--ui-flb-link); transform-origin: top; animation: ui-flb-draw 420ms var(--ui-flb-ease) calc(var(--ui-flb-i, 0) * 45ms + 120ms) both; }
.ui-flb__link[data-end] { height: 40px; align-items: end; }
.ui-flb__link[data-end]::before { bottom: 12px; }
.ui-flb__link[data-flow="skipped"]::before { background: repeating-linear-gradient(var(--ui-flb-link) 0 3px, transparent 3px 6px); }
.ui-flb__dot { position: absolute; top: -3.5px; left: 50%; z-index: 2; width: 7px; height: 7px; margin-left: -3.5px; border-radius: 50%; background: var(--ui-flb-card); box-shadow: inset 0 0 0 1.5px var(--ui-flb-link); animation: ui-flb-pop 300ms var(--ui-flb-ease) calc(var(--ui-flb-i, 0) * 45ms + 80ms) both; }
/* Running: a short, deeper blue light with a soft glow runs down the line into the step that's working */
.ui-flb__link[data-flow="running"]::after { content: ""; position: absolute; top: 0; left: 50%; width: 1.5px; height: 18px; margin-left: -0.75px; border-radius: 1px; background: linear-gradient(transparent, var(--ui-flb-light)); filter: drop-shadow(0 0 3px var(--ui-flb-light)); animation: ui-flb-run 1s cubic-bezier(0.45, 0, 0.55, 1) infinite; }
.ui-flb__link[data-flow="done"]::before, .ui-flb__link[data-flow="failed"]::before, .ui-flb__link[data-flow="running"]::before { background: color-mix(in srgb, var(--ui-flb-light) 72%, var(--ui-flb-card)); }
.ui-flb__plus { position: relative; z-index: 1; display: grid; place-items: center; width: 20px; height: 20px; border-radius: 50%; background: var(--ui-flb-card); box-shadow: var(--ui-flb-shadow); color: var(--ui-flb-muted); transition: transform 200ms var(--ui-flb-ease), color 160ms ease, opacity 200ms ease, box-shadow 160ms ease; animation: ui-flb-pop 300ms var(--ui-flb-ease) calc(var(--ui-flb-i, 0) * 45ms + 200ms) both; }
.ui-flb__plus:hover:not(:disabled), .ui-flb__plus[aria-expanded="true"] { transform: scale(1.15) rotate(90deg); color: var(--ui-flb-brand-fg); box-shadow: 0 0 0 1px var(--ui-flb-link), 0 2px 6px -2px rgba(0, 96, 226, 0.3); }
.ui-flb__plus:disabled { opacity: 0; cursor: default; }
.ui-flb[data-running] .ui-flb__link[data-end] { height: 16px; }

/* ----- If / else: the line forks into paths side by side, with rounded corners ----- */
.ui-flb__fork { position: relative; padding-top: 18px; }
.ui-flb__fork::before { content: ""; position: absolute; top: 0; left: 50%; width: 1.5px; height: 18px; margin-left: -0.75px; background: var(--ui-flb-link); transform-origin: top; animation: ui-flb-draw 300ms var(--ui-flb-ease) calc(var(--ui-flb-i, 0) * 45ms + 120ms) both; }
.ui-flb__fork > .ui-flb__dot { top: -3.5px; }
.ui-flb__lanes { display: flex; align-items: flex-start; }
.ui-flb__lane { position: relative; display: flex; flex-direction: column; align-items: center; padding: 18px 14px 0; transition: opacity 300ms ease; }
/* Each lane draws its share of the crossbar – the outer ones turn down with a rounded corner */
.ui-flb__lane::before, .ui-flb__lane::after { content: ""; position: absolute; top: 0; height: 18px; border: 0 solid var(--ui-flb-link); }
/* Logical sides, so the corners turn the right way right to left too */
.ui-flb__lane::before { inset-inline-start: 0; inset-inline-end: 50%; border-top-width: 1.5px; }
.ui-flb__lane::after { inset-inline-start: calc(50% - 0.75px); inset-inline-end: 0; border-top-width: 1.5px; border-inline-start-width: 1.5px; }
.ui-flb__lane:first-child::before { display: none; }
.ui-flb__lane:first-child::after { border-start-start-radius: 10px; }
.ui-flb__lane:last-child::after { border-top-width: 0; }
.ui-flb__lane:last-child:not(:first-child)::before { inset-inline-end: calc(50% - 0.75px); border-inline-end-width: 1.5px; border-start-end-radius: 10px; }
.ui-flb__lane:last-child:not(:first-child)::after { display: none; }
.ui-flb__lane[data-skipped] { opacity: 0.5; }
.ui-flb__lane[data-skipped] .ui-flb__path { text-decoration: line-through; }
.ui-flb__path { position: relative; z-index: 1; max-width: calc(var(--ui-flb-w) - 48px); overflow: hidden; padding: 0 7px; border-radius: 999px; background: var(--ui-flb-brand-bg); font-size: 11px; line-height: 18px; font-weight: 500; color: var(--ui-flb-brand-fg); white-space: nowrap; text-overflow: ellipsis; animation: ui-flb-pop 300ms var(--ui-flb-ease) 200ms both; }
.ui-flb__lane > .ui-flb__item:first-of-type > .ui-flb__link, .ui-flb__lane > .ui-flb__path + .ui-flb__link { height: 36px; }

/* ----- Footer: what happened, Undo, the keys ----- */
.ui-flb__foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; height: 32px; margin-top: 4px; font-size: 12px; color: var(--ui-flb-muted); }
.ui-flb__note { display: flex; align-items: center; gap: 8px; min-width: 0; overflow: hidden; white-space: nowrap; animation: ui-flb-fade 240ms ease both; }
.ui-flb__note b { overflow: hidden; font-weight: 500; color: var(--ui-flb-ink); text-overflow: ellipsis; }
.ui-flb__note-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.ui-flb__note kbd { display: inline-block; min-width: 18px; margin-inline-end: 2px; padding: 0 4px; border-radius: 4px; background: var(--ui-flb-card); box-shadow: var(--ui-flb-shadow); font: inherit; font-size: 11px; line-height: 16px; text-align: center; }
.ui-flb__pill { flex: none; padding: 0 6px; border-radius: calc(var(--aui-radius-sm, 5px) - 1px); font-size: 11px; line-height: 18px; font-weight: 500; }
.ui-flb__pill[data-tone="info"] { background: var(--ui-flb-brand-bg); color: var(--ui-flb-brand-fg); }
.ui-flb__pill[data-tone="ok"] { background: var(--ui-flb-ok-bg); color: var(--ui-flb-ok-fg); }
.ui-flb__pill[data-tone="alert"] { background: var(--ui-flb-danger-bg); color: var(--ui-flb-danger-fg); }
.ui-flb__undo { display: inline-flex; flex: none; align-items: center; gap: 5px; height: 26px; padding: 0 9px 0 7px; border-radius: calc(var(--aui-radius, 7px) - 1px); background: var(--ui-flb-card); box-shadow: var(--ui-flb-shadow); font-size: 12px; font-weight: 500; color: var(--ui-flb-ink); transition: background-color 160ms ease; }
.ui-flb__undo:hover { background: var(--ui-flb-fill); }

/* ----- The + menu ----- */
.ui-flb__menu { position: absolute; z-index: 10; display: grid; width: min(248px, calc(100% - 16px)); max-height: 300px; overflow-y: auto; padding: 4px; border-radius: var(--aui-radius-lg, 10px); background: var(--ui-flb-pop); box-shadow: var(--ui-flb-shadow-pop); transform-origin: top center; animation: ui-flb-menu 180ms var(--ui-flb-ease) both; scrollbar-width: thin; }
.ui-flb__menu[data-up] { transform-origin: bottom center; }
.ui-flb__item-btn { display: flex; align-items: center; gap: 10px; min-height: 40px; padding: 4px 8px; border-radius: calc(var(--aui-radius, 7px) - 1px); text-align: start; transition: background-color 120ms ease; animation: ui-flb-fade 200ms ease both; }
.ui-flb__item-btn:hover, .ui-flb__item-btn:focus-visible { background: var(--ui-flb-wash); }
.ui-flb .ui-flb__item-btn:focus-visible { outline-offset: -2px; }
.ui-flb__menu-icon { display: grid; flex: none; place-items: center; width: 24px; height: 24px; border-radius: 7px; background: var(--ui-flb-card); box-shadow: var(--ui-flb-shadow); color: var(--ui-flb-ink); }
.ui-flb__menu-text { display: grid; min-width: 0; }
.ui-flb__menu-text > span { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.ui-flb__menu-text > span:first-child { font-size: 13px; line-height: 18px; color: var(--ui-flb-strong); }
.ui-flb__menu-text > span:last-child:not(:first-child) { font-size: 11px; line-height: 14px; color: var(--ui-flb-muted); }

/* ----- Agent mark: its own 3×3 pattern in blue; a wave twinkles across it while it works ----- */
.ui-flb__mark { display: grid; flex: none; grid-template-columns: repeat(3, 3px); grid-auto-rows: 3px; gap: 1.5px; place-content: center; width: 16px; height: 16px; }
.ui-flb__mark > i { border-radius: 0.75px; background: var(--ui-flb-mark); opacity: 0; transition: opacity 240ms ease; }
.ui-flb__mark > i[data-on] { opacity: 1; }
.ui-flb__mark[data-busy] > i { animation: ui-flb-pixel 1.2s ease-in-out infinite both; }
.ui-flb__mark[data-busy] > i:not([data-on]) { opacity: 0.16; }

@keyframes ui-flb-pixel { 0%, 100% { opacity: 1; } 50% { opacity: 0.2; } }
@keyframes ui-flb-run { from { transform: translateY(-18px); opacity: 0; } 20% { opacity: 1; } 80% { opacity: 1; } to { transform: translateY(48px); opacity: 0; } }
@keyframes ui-flb-sweep { from { background-position: -100% 0; } to { background-position: 200% 0; } }
@keyframes ui-flb-shine { from { background-position: 100% 0; } to { background-position: 0 0; } }
@keyframes ui-flb-turn { to { transform: rotate(360deg); } }
@keyframes ui-flb-in { from { opacity: 0; transform: translateY(8px) scale(0.97); filter: blur(2px); } }
@keyframes ui-flb-draw { from { transform: scaleY(0); } }
@keyframes ui-flb-tag { from { opacity: 0; transform: scale(0.85); filter: blur(1px); } }
@keyframes ui-flb-pop { from { opacity: 0; transform: scale(0.5); } }
@keyframes ui-flb-fade { from { opacity: 0; } }
@keyframes ui-flb-menu { from { opacity: 0; transform: translateY(-4px) scale(0.97); } }
/* Arrives at full strength at the edge, rises across the card while it fades */
@keyframes ui-flb-got { 0%, 30% { opacity: 1; } 100% { opacity: 0; } }
@keyframes ui-flb-gf-color { 0% { transform: translate(0, 0) scale(1, 1); } 100% { transform: translate(${u(-120)}, ${u(-860)}) scale(1.08, 2); } }
@keyframes ui-flb-gf-light { 0% { transform: translate(0, 0) scale(1, 1); } 100% { transform: translate(${u(-100)}, ${u(-760)}) scale(1.04, 1.8); } }

/* Narrow: smaller steps, so two paths still fit side by side – set on the flow, since a container query can't style
   the container itself */
@container ui-flb (max-width: 480px) {
  .ui-flb .ui-flb__flow { --ui-flb-w: 216px; }
  .ui-flb__flow { padding: 20px 8px 24px; }
  .ui-flb__lane { padding-inline: 8px; }
}

/* Touch screens: no keys to hint at, and the plus buttons get a bigger target */
@media (hover: none) and (pointer: coarse) {
  .ui-flb__note[data-keys] { display: none; }
  .ui-flb .ui-flb__run, .ui-flb .ui-flb__undo { height: 36px; }
  .ui-flb .ui-flb__remove::after { content: ""; position: absolute; inset: -6px; }
  .ui-flb .ui-flb__item-btn { min-height: 44px; }
  .ui-flb__plus::after { content: ""; position: absolute; inset: -10px; }
}

@media (prefers-reduced-motion: reduce) {
  .ui-flb *, .ui-flb *::before, .ui-flb *::after { animation: none !important; transition: none !important; }
  .ui-flb__got { display: none; }
}

/* ----- Classic: the warmer grays, 14px type, pill buttons, and each step a white card on a gray tray ----- */
.ui-flb {
  --ui-flb-tray: var(--aui-subtle, #f0f0f0);
  --ui-flb-card: var(--aui-surface, #ffffff);
  --ui-flb-pop: var(--aui-overlay, #ffffff);
  --ui-flb-strong: var(--aui-ink, #171717);
  --ui-flb-ink: var(--aui-ink, #171717);
  --ui-flb-text: var(--aui-muted, #6b6b6b);
  --ui-flb-muted: var(--aui-muted, #8a8a8a);
  --ui-flb-faint: var(--aui-placeholder, #b5b5b5);
  --ui-flb-line: var(--aui-border, #ececec);
  --ui-flb-hair: var(--aui-border-strong, #d4d4d8);
  --ui-flb-fill: var(--aui-subtle, #f5f5f5);
  --ui-flb-solid: var(--aui-primary, #171717);
  --ui-flb-shadow: var(--aui-shadow-card, 0 0 0 1px #ececec, 0 1px 2px rgba(0, 0, 0, 0.04));
  --ui-flb-shadow-pop: var(--aui-shadow-popover, 0 0 0 1px rgba(0, 0, 0, 0.06), 0 18px 40px -12px rgba(0, 0, 0, 0.18), 0 4px 12px -4px rgba(0, 0, 0, 0.06));
  --ui-flb-w: 264px;
  font-size: 14px;
  letter-spacing: -0.006em;
}
:where(.dark, [data-theme="dark"]) .ui-flb {
  --ui-flb-tray: var(--aui-subtle, #111113);
  --ui-flb-card: var(--aui-surface, #19191b);
  --ui-flb-pop: var(--aui-overlay, #19191b);
  --ui-flb-strong: var(--aui-ink, #ededed);
  --ui-flb-ink: var(--aui-ink, #ededed);
  --ui-flb-text: var(--aui-muted, #a1a1a8);
  --ui-flb-muted: var(--aui-muted, #8b8b92);
  --ui-flb-faint: var(--aui-placeholder, #5c5c63);
  --ui-flb-line: var(--aui-border, #2a2a2e);
  --ui-flb-hair: var(--aui-border-strong, #3a3a40);
  --ui-flb-fill: var(--aui-subtle, #232326);
  --ui-flb-solid: var(--aui-primary, #ededed);
  --ui-flb-shadow: var(--aui-shadow-card, 0 0 0 1px #2a2a2e, 0 1px 2px rgba(0, 0, 0, 0.2));
  --ui-flb-shadow-pop: var(--aui-shadow-popover, 0 0 0 1px rgba(255, 255, 255, 0.06), 0 18px 40px -12px rgba(0, 0, 0, 0.6));
}
.ui-flb__name h3 { font-size: 14px; }
.ui-flb__name span { font-size: 13px; }
.ui-flb__run, .ui-flb__undo { height: 32px; padding: 0 14px 0 11px; border-radius: 999px; font-size: 13px; }
.ui-flb__undo { height: 28px; padding: 0 12px 0 9px; }
.ui-flb__card { padding: 4px; border-radius: var(--aui-radius-lg, 16px); background: var(--ui-flb-tray); }
.ui-flb__face { height: 96px; padding: 9px 10px 10px; border-radius: calc(var(--aui-radius-lg, 16px) - 4px); }
.ui-flb__card:hover .ui-flb__face { box-shadow: 0 0 0 1px var(--ui-flb-hair), 0 4px 12px -4px rgba(0, 0, 0, 0.1); }
.ui-flb__step[data-selected] .ui-flb__face { box-shadow: 0 0 0 1px var(--ui-flb-hair), 0 8px 20px -8px rgba(0, 0, 0, 0.2); }
.ui-flb__step[data-status="skipped"] .ui-flb__card { background: transparent; box-shadow: inset 0 0 0 1px var(--ui-flb-line); }
.ui-flb__tile { width: 26px; height: 26px; border-radius: 8px; box-shadow: 0 0 0 1px var(--ui-flb-line), 0 1px 2px rgba(0, 0, 0, 0.06); }
.ui-flb__title { font-size: 14px; line-height: 17px; }
.ui-flb__detail { font-size: 12px; line-height: 15px; }
.ui-flb__act { font-size: 12.5px; line-height: 17px; }
.ui-flb__tag, .ui-flb__pill { border-radius: 999px; padding: 0 7px; }
.ui-flb__tag:has(svg, .ui-flb__spin) { padding-inline-start: 5px; }
.ui-flb__start { height: 72px; border-radius: var(--aui-radius-lg, 16px); }
.ui-flb__path { font-size: 12px; padding: 1px 9px; }
.ui-flb__menu { border-radius: 14px; }
.ui-flb__menu-text > span:first-child { font-size: 14px; }
.ui-flb__note kbd { box-shadow: 0 0 0 1px var(--ui-flb-line); }
.ui-flb__plus { width: 22px; height: 22px; }
`;
