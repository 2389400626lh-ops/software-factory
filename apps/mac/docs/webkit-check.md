# The web app in WebKit (ADR-0010, condition 4)

Every screen of `apps/web`, opened in the system WKWebView (the view the Mac app's window uses) with `factory up --demo` data, in light and dark. Checked on 2026-11-25, macOS 27.2.1 (Apple M4 Pro), `apps/web` at the Wave 5 commit.

```sh
bun run --cwd apps/mac webkit-check            # snapshots and report in $TMPDIR/sf-p1-27-webkit-check
bun run --cwd apps/mac webkit-check -- --docs  # also refreshes apps/mac/docs/webkit/
```

## How

`scripts/webkit-check.ts` starts the checkout's `factory up --demo --port 0 --ready-json --parent-pid <its pid>`, then runs `scripts/webkit-check.swift` (built with `xcrun swiftc`). That loads each page in a fresh WKWebView at 1280 × 840 in an off-screen window, with the theme set the way the web app's own switch stores it (`localStorage["sf.theme"]`) and the view's appearance to match. After the load event and 2.5 s to settle, it records script errors, unhandled rejections, `console.error` and `console.warn`, some measurements, and the view's own snapshot. It needs no screen-recording permission (the Mac app's window itself can't be captured here: screen capture is refused for this session, as in P1-16).

This is the same WebKit and the same view class as the app, not the app's window. The app adds nothing that changes rendering (no custom CSS, user agent or preferences; `sandbox: true` only removes the RPC bridge).

For comparison, the screens that looked wrong were also opened in headless Chrome (Google Chrome on this Mac).

## Results

[`webkit/results.md`](webkit/results.md) has the table for all 38 pages (19 screens × light and dark), with a screenshot each in [`webkit/`](webkit/).

- **Every screen renders in WebKit, in both themes.** No script error, no unhandled rejection and no console error or warning on any page; no error screen; no page scrolls sideways; the theme applied on all 38.
- **Every CSS and DOM feature the web app uses is supported** by this WebKit: `color-mix()`, `:has()`, container queries, `text-wrap: balance`, subgrid, `backdrop-filter`, `dvh`, the Popover API, `@starting-style`, `@property`.
- **Light and dark look the same** apart from the colours. Dark mode backgrounds, borders, badges and text contrast match the light layout on every screen.

| Screen | WebKit | Notes |
| --- | --- | --- |
| Needs you (`/`) | renders | Action buttons have no visible label (problem 1) |
| Runs, board (`/runs`) | renders | The fourth column (Blocked) is cut at the window's right edge (problem 4) |
| Runs, table (`/runs?view=table`) | renders | Same as Chromium: two checkboxes per row, header cells truncated to "G…", "C…", "A…" (problem 3) |
| Run detail, every tab (Gates, Artifact, Timeline, Decision, Approvals, Sandbox, Trace; `fanout` falls back to Gates) | renders | The "Re-run" button on the Gates tab has no visible label (problem 1) |
| Run awaiting approval (`/runs/r_demo925`) | renders | The merge banner and gates render |
| Insights (`/insights`) | renders | Bar chart without bars, empty "What changed" panel (problem 2) |
| Work items, Workflows, Review queue, Runners, Connections | render | "Not available yet" placeholders, as designed |

## Problems found (for the `apps/web` owner; nothing in `apps/web` was changed)

1. **Buttons with no visible label.** The row actions in Needs you ("Re-run gate", "Open O", and the blocked items' action) and the Gates tab's re-run button render as empty boxes: the right size and border, no text. **The same in Chromium**, so not a WebKit problem. Likely the `Button` component's `sm` `secondary`/`ghost` styles (text colour or the label element). Screenshots: `webkit/light-inbox.jpg`, `webkit/dark-inbox.jpg`, `webkit/light-runs-r-demo921-tab-gates.jpg`.
2. **Insights: the bar chart has axes but no bars, and "What changed" is an empty panel.** The same in Chromium. Either the demo data gives the chart nothing to draw (cost per accepted outcome is $0.00 in the demo) or the chart doesn't render; worth a look with real data. Screenshots: `webkit/light-insights.jpg`, `webkit/dark-insights.jpg`.
3. **Runs table:** each row shows a second, empty checkbox-like square before the title, and the narrow columns' headers are truncated to one letter and an ellipsis ("G…", "C…", "A…"). The same in Chromium. Screenshot: `webkit/light-runs-view-table.jpg`.
4. **Runs board at 1280 px:** the four columns don't fit beside the sidebar, so the Blocked column's cards are cut at the right edge (their pills and times clipped). The page itself doesn't scroll sideways. Not confirmed in Chromium: headless Chrome showed the board's loading state within its 10 s budget. At the app's default window size (1280 × 840) this is what the owner sees. Screenshots: `webkit/light-runs.jpg`, `webkit/dark-runs.jpg`.

## Not checked

- Interactions: the command palette (⌘K), popovers and menus, toasts, focus rings, keyboard navigation, the Team/Mine switch, and the theme toggle itself. The check loads pages; it clicks nothing.
- Live updates over time: each page is captured 2.5 s after load, while the demo's live events are still arriving.
- Other window sizes than 1280 × 840, and Retina versus non-Retina differences (snapshots are at 2×, stored at 1×).
- The Mac app's own window (screen capture refused here); see "How" for why the result carries over.
