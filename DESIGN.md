# Design: Patch bay

The dashboard looks like an instrument panel for routing prompts: a grey chassis, engraved mono labels, thin rules instead of shadows, and one orange signal for what matters right now. It is a dense tool for one developer, so it favours small, exact type and meters over cards and decoration.

## References

- [Teenage Engineering](https://teenage.engineering): the grey panels, square-cornered controls, and a single orange used only as a signal.
- [Vercel's Geist](https://vercel.com/geist/introduction): hairline borders, no shadows, and tight, legible data rows.
- [Linear](https://linear.app/method): restraint, and density without clutter.

These are references for the design language only. Don't copy their logos, names, illustrations or copy.

## Where things live

- **Tokens:** the top of [`public/styles.css`](public/styles.css), as CSS custom properties on `:root`, with the dark theme in the `prefers-color-scheme: dark` block below them. Every color, size, space, radius and duration comes from there.
- **Fonts:** IBM Plex Sans (variable) and IBM Plex Mono 400 and 500, Latin only, in [`public/fonts`](public/fonts) with their SIL Open Font License files. The server serves each by name (`STATIC_FILES` in `src/server.ts`) and the content policy allows only fonts from the same origin. A new font file needs an entry there too.

## Rules for new UI

- **Color.** Use the tokens, never a raw hex. Surfaces are neutral. `--accent` marks one thing per area: the primary button, the open session, the chosen route, a running session. `--good`, `--warning`, `--critical` and `--done` are for state only. Text on an `--accent` fill is `--accent-ink`; links and focus rings use `--accent-text`.
- **Contrast.** Body text is at least 4.5:1 and control borders and meter fills at least 3:1 on every surface they sit on, in both themes. Check a new pairing before using it.
- **Type.** Sans for reading and for controls. Mono for labels, identifiers (model, prompt and folder names), numbers and code. Section labels are `h2`/`h3`: mono, 11px, capitals, tracked, `--ink-muted`. Use the six sizes in the tokens and no others; build hierarchy from size, weight and color, not boxes.
- **Space.** Use `--space-1` to `--space-7` (4px grid). Group with space and hairline rules (`--line`), not nested cards.
- **Shape.** `--radius` (2px) for controls, `--radius-panel` (4px) for dialogs, code and message blocks. No pills, no large radii.
- **Depth.** No shadows, except `--shadow-float` on things that float above the page: dialogs and menus.
- **Buttons.** A plain `<button>` is primary (orange). Add `quiet` for secondary actions and `mini` for small inline actions in the rail. Every control needs hover, focus-visible, active and disabled states; the base rules give you these.
- **Status.** Lights are 8px: filled round for live or good, hollow ring for idle or off, square for failure, so shape carries the meaning as well as color. A running session pulses in `--accent`; a finished one you haven't opened is a steady `--done` blue, so the two never read as the same orange.
- **Meters.** Show the real number beside every bar. Usage bars are segmented by a mask; the fill is still the exact value. Never show a guessed figure (see `AGENTS.md`).
- **States.** Lists and panels need an empty, loading and error state, written as a plain sentence in `--ink-muted`.
- **Responsive.** Check every screen at phone width (the layout stacks below 900px) and keep touch targets at least 36px, 44px for primary controls, as the `pointer: coarse` rules do.
- **Motion.** Only short fades (`--duration`) and the running-session pulse. Anything new must stop under `prefers-reduced-motion`.
