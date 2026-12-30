# Design

The dashboard is a calm, neutral workspace for routing prompts: white and cool grey surfaces, near-black actions, sentence-case labels, and one orange signal for what is live. It is a dense tool, so it favours small, exact type, hairline rules and meters over cards and decoration.

## References

- [Vercel's Geist](https://vercel.com/geist/introduction): neutral surfaces, hairline borders, and tight, legible data rows.
- [Linear](https://linear.app/method): restraint, and density without clutter.

These are references for the design language only. Don't copy their logos, names, illustrations or copy.

## Where things live

- **Tokens:** the top of [`public/styles.css`](public/styles.css), as CSS custom properties on `:root`, with the dark theme in the `prefers-color-scheme: dark` block below them. Every color, size, space, radius and duration comes from there.
- **Fonts:** IBM Plex Sans (variable) and IBM Plex Mono 400 and 500, Latin only, in [`public/fonts`](public/fonts) with their SIL Open Font License files. The server serves each by name (`STATIC_FILES` in `src/server.ts`) and the content policy allows only fonts from the same origin. A new font file needs an entry there too.

## Rules for new UI

- **Color.** Use the tokens, never a raw hex. Surfaces and actions are neutral: `--primary` fills the one main button in an area, with `--primary-ink` text. `--accent` is a signal, never a button: the mark, the open tab, the chosen route, a running session. `--good`, `--warning`, `--critical` and `--done` are for state only. Links are `--ink` with an underline; focus rings use `--accent-text`.
- **Contrast.** Body text is at least 4.5:1, and text field borders (`--line-strong`), state colors and meter fills at least 3:1, on every surface they sit on, in both themes. `--line-control` is lighter, for buttons and cards whose label already identifies them. Check a new pairing before using it.
- **Type.** Sans for everything you read or press, in sentence case, with tabular figures for numbers. Mono only for code, commands, file paths and variable names. Section titles are `h2`/`h3`: 13px, semibold, `--ink`. Use the six sizes in the tokens and no others; build hierarchy from size, weight and color, not boxes or capitals.
- **Space.** Use `--space-1` to `--space-7` (4px grid). Group with space and hairline rules (`--line`), not nested cards.
- **Shape.** `--radius-small` (4px) for tags and inline code, `--radius` (6px) for controls, `--radius-panel` (10px) for the message box, dialogs, code and message blocks. No pills.
- **Depth.** `--shadow-control`, barely visible, on buttons and the message box. `--shadow-float` only on things that float above the page: dialogs and menus.
- **Buttons.** A plain `<button>` is primary, so use one per area. Add `quiet` for secondary actions and `mini` for small inline actions. Every control needs hover, focus-visible, active and disabled states; the base rules give you these.
- **Status.** Lights are 8px: filled round for live or good, hollow ring for idle or off, square for failure, so shape carries the meaning as well as color. A running session pulses in `--accent`; a finished one you haven't opened is a steady `--done` blue, so the two never read as the same orange. Work under way, such as an autopilot build or an MCP server still connecting, pulses the same way and says so in words.
- **Meters.** Show the real number beside every bar, and make the fill the exact value. Never show a guessed figure (see `AGENTS.md`).
- **Placement.** A setting sits with what it changes: routing controls are under the message they route. The rail has four tabs (Routing, Automation, Usage, System); put a new panel in one of those rather than adding a tab. Anything in a hidden tab that needs the user must mark its tab with `flag` from [`public/tabs.js`](public/tabs.js).
- **States.** Lists and panels need an empty, loading and error state, written as a plain sentence in `--ink-muted`.
- **Screen readers.** Never put text that streams or ticks inside a live region (`aria-live`, `role="status"`), and don't count on `aria-busy` to hush one. Say what happened once, when it's done, in a small `role="status"` that is on the page from the start, as `#reply-status` does for a finished reply.
- **Responsive.** Check every screen at phone width (the layout stacks below 900px) and keep touch targets at least 36px, 44px for primary controls, as the `pointer: coarse` rules do.
- **Motion.** Only short fades (`--duration`) and the running-session pulse. Anything new must stop under `prefers-reduced-motion`.
