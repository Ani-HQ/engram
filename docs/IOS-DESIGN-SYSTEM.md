# Edith iOS Design System

This document defines the visual tokens, component primitives, motion grammar, and accessibility contract for the native Edith iOS app (`apps/edith-ios`). The implementation lives in [Theme.swift](../apps/edith-ios/Sources/Views/Theme.swift) and stays faithful to the canonical web palette in [DESIGN-SYSTEM.md](DESIGN-SYSTEM.md) and `web/design-system.css`.

## Design Direction & Inspiration

- **Edith web parity:** Reuses the exact Light and Dark semantic palette (`paper`, `surface`, `sunken`, `ink`, `muted`, `line`, emerald/mint accent `#0f7a53` / `#77d9ad`), Lucide icon pack, and truthful evidence labels (`Observed` eye vs. `Live` terminal).
- **Standing default rule (`https://www.beautifului.dev/`):** By default across **iOS mobile (`apps/edith-ios/`)**, **macOS Menu Bar (`apps/engram-menubar/`)**, and **Web (`web/`)**, take components **exact as-is** from `https://www.beautifului.dev/` (layout, proportions, spacing, radii, shadows, states, and motion) and **only update the colors to Edith's `Theme.*` emerald/mint Light & Dark palette**.
- **`beautifului.dev` patterns adapted to native SwiftUI:**
  - Dual-typeface hierarchy: SF Pro via Dynamic Type for UI/narrative, monospaced strictly for commands, diffs, pairing/OTP codes, digests, and IDs.
  - Hairline-framed flat cards with subtle surface stepping (`paper` → `surface` → `sunken`) and concentric continuous corner radii — no heavy drop shadows on cards.
  - Human-in-the-loop approval anatomy: distinct payload block above a clear primary/destructive action pair, with quiet resolved/expired state pills.
  - Tactile state-aware controls: immediate pressed tint + `0.985` spring scale with zero opacity flash.
  - Functional motion only: live dot pulse solely for genuinely active/connected states; everything halts immediately under Reduce Motion.
- **Mobbin iOS references (synthesized for Wave 2):**
  - [Muse](https://mobbin.com/screens/4230fad0-4381-4225-b9f4-1dc43313829c?utm_source=antigravity&utm_medium=ai-assistant&utm_source_platform=mcp) — clean `Connected` indicator (icon + label), leading visual tiles, airy vertical task/session rows with title + muted subtitle (`FleetView`, `ConnectionPill`).
  - [Revolut Business](https://mobbin.com/screens/9a34e3c2-65fa-49e0-9a6f-5833c749d333?utm_source=antigravity&utm_medium=ai-assistant&utm_source_platform=mcp) — dark-mode approval review: bold header + timestamp, balanced pill `Approve`/`Reject`, vertical status timeline rail, `KeyValueRow` details card (`GateReview`, `NativeReview`).
  - [Remote](https://mobbin.com/screens/27e7a839-fea8-4c52-94a1-563816ff1bc0?utm_source=antigravity&utm_medium=ai-assistant&utm_source_platform=mcp) — light-mode review: icon-tile metadata rows, vertical status timeline (`Pending` amber dot → `Requested` muted dot), balanced full-width pill `Decline` (tinted red) + `Approve` (solid primary) at bottom (`GateReview`, `SessionDetailView`).
  - [GitHub Review](https://mobbin.com/screens/bcfa36b5-3861-4b71-a421-43c5646d0244?utm_source=antigravity&utm_medium=ai-assistant&utm_source_platform=mcp) — selectable option cards (bold title + 2-line muted description + trailing checkmark) + recessed input + strong emerald primary CTA (`NativeReview` multi-option agent permissions).
  - [Skyscanner OTP](https://mobbin.com/screens/774793ab-6c00-4d2e-8d01-ee88df51ed9d?utm_source=antigravity&utm_medium=ai-assistant&utm_source_platform=mcp) — 4-digit OTP cells: generous rounded square boxes, bold 2-line headline, clear email subtitle, quiet resend action, pinned primary CTA (`SignInView`, `FourDigitCodeField`).
  - [GitHub Code Options](https://mobbin.com/screens/0ebeaa54-1434-437d-b12b-d04c3f244d48?utm_source=antigravity&utm_medium=ai-assistant&utm_source_platform=mcp) — code preview card (header path strip above dark monospace block) + grouped Settings card with inset hairline dividers (`CodeBlock`, `GroupedListCard`, `SettingsView`).
  - [Obsidian Settings](https://mobbin.com/screens/6260ec15-913d-47a8-93f8-c4bfdffb6907?utm_source=antigravity&utm_medium=ai-assistant&utm_source_platform=mcp) — airy white grouped card on subtle canvas, full-width quiet pill secondary/destructive action buttons (`SettingsView`).
  - [Trust Wallet QR Scanner](https://mobbin.com/screens/bc11916b-5b4f-4faf-a06a-b921cd7a1707?utm_source=antigravity&utm_medium=ai-assistant&utm_source_platform=mcp) — dark cutout overlay with 4 thick rounded white corner brackets + circular translucent top controls (`QRScannerView`).

## Rules

1. **Canonical accent only.** Never hardcode raw hex greens (`#059669`, `#10b981`) or system colors for semantic UI. Use `Theme.*`.
2. **Continuous concentric radii.** Always use `RoundedRectangle(cornerRadius: ..., style: .continuous)`. Outer panels use `DS.rPanel` (16pt); nested code blocks/controls inside panels use `DS.rControl` (10pt) with `inset: true` so strokes never double up heavily.
3. **One icon pack.** Prefer `Glyph` for the 20 bundled Lucide icons exported by `prepare-assets.sh`: `arrow-down`, `arrow-up`, `bell`, `check`, `chevron-down`, `chevron-right`, `circle-alert`, `circle-check`, `circle-x`, `eye`, `inbox`, `link`, `lock`, `mic`, `plus`, `settings-2`, `square`, `terminal`, `triangle-alert`, `x`. Keep `qrcode.viewfinder` as SF Symbol until a Lucide equivalent is bundled.
4. **Truthful state.** Color alone never carries meaning — pair a dot or icon with visible words (`StatusPill`, `ConnectionPill`). Pulse only when genuinely active/connected.
5. **No italics, no serif, no negative tracking.** Reserve positive tracking (`0.6`) strictly for optional uppercase mono section kickers.
6. **Minimum 44pt targets.** Every interactive control (buttons, icon buttons, rows, segmented toggles, copy controls) provides a `>= 44pt` touch target.
7. **On filled accent buttons/icons, always use `Theme.accentInk`.** Never place `Theme.surface` on `Theme.accent`.

## Semantic Color Tokens & Contrast

All `ds-*` asset tokens come from `apps/edith-ios/prepare-assets.sh`. Extended tokens resolve adaptively in `Theme.swift` and follow in-app Light/Dark/System appearance.

| Token | Source | Light | Dark | Role |
| --- | --- | --- | --- | --- |
| `Theme.paper` | `ds-paper` | `#fafbfa` | `#111313` | App canvas |
| `Theme.surface` | `ds-surface` | `#ffffff` | `#181b1a` | Cards, grouped lists, composer pill |
| `Theme.surfaceRaised` | adaptive | `#f3f5f4` | `#151918` | `BrandMark` tile plate, subtle raised groups |
| `Theme.surfaceInset` | adaptive | `#f4f6f5` | `#131615` | Disabled button fill, inset containers |
| `Theme.surfaceField` | adaptive | `#f1f4f2` | `#1e2220` | Disabled primary CTA, recessed inputs |
| `Theme.surfaceHover` | adaptive | `#e6ebe8` | `#242927` | Hover/secondary fill |
| `Theme.sunken` | `ds-surface-sunken` | `#eef1ef` | `#0c0e0d` | Terminal, code blocks, neutral pills |
| `Theme.ink` | `ds-ink` | `#111615` | `#ededed` | Primary text |
| `Theme.muted` | `ds-muted` | `#525e5a` | `#a1aaa6` | Secondary text, labels |
| `Theme.ink3` | adaptive | `#5b6762` | `#89948f` | Tertiary captions |
| `Theme.line` | `ds-line` | `#e3e8e5` | `#2c3230` | Standard hairline border |
| `Theme.lineSoft` | adaptive | `#edf1ef` | `#222725` | `InsetDivider` between list rows |
| `Theme.hairlineStrong` | adaptive | `#cdd5d1` | `#343c39` | Pressed/emphasized borders |
| `Theme.inputBorder` | adaptive | `#899690` | `#65716b` | Outlined control boundary |
| `Theme.accent` | adaptive | `#0f7a53` | `#77d9ad` | Primary brand accent (fixed from legacy `#059669`/`#10b981`) |
| `Theme.accentInk` | `ds-accent-ink` | `#ffffff` | `#10261b` | Text/icons on `Theme.accent` |
| `Theme.accentHover` | adaptive | `#0b6343` | `#8fe3bd` | Hover accent |
| `Theme.accentPress` | adaptive | `#085036` | `#6bc89e` | Pressed `PrimaryAction` fill |
| `Theme.accentMuted` | adaptive | `#e3f5ed` | `#1b3529` | Soft accent surface |
| `Theme.success` | `ds-success` | `#0f7a53` | `#83dcb0` | Connected / approved text |
| `Theme.warning` | `ds-warning` | `#9a5b06` | `#edc686` | Needs review / caution text |
| `Theme.danger` | `ds-danger` | `#b92b27` | `#f0aaa5` | Destructive / denied text |
| `Theme.accentTint` | adaptive α | `6%` | `14%` | Accent pill / notice fill |
| `Theme.successTint` | adaptive α | `6%` | `14%` | Success pill / notice fill |
| `Theme.warningTint` | adaptive α | `6%` | `14%` | Warning pill / notice fill |
| `Theme.dangerTint` | adaptive α | `9%` | `14%` | Destructive button / notice fill |
| `Theme.hoverBg` | adaptive α | `ink 4.5%` | `ink 6%` | Quiet button hover |
| `Theme.pressBg` | adaptive α | `ink 8.5%` | `ink 10%` | Tactile row/secondary/quiet press |
| `Theme.selectedBg` | adaptive α | `accent 9%` | `ink 8%` | Selected row/option |
| `Theme.overlayScrim` | adaptive α | `ink 36%` | `#000 62%` | Modal scrim |
| `Theme.shadowColor` | adaptive α | `ink 8%` | `#000 36%` | Floating chrome only |
| `Theme.cameraScrim` | fixed α | `#000 62%` | `#000 62%` | Appearance-independent QR viewfinder scrim (`cameraChromeFill`, `cameraPromptFill`, `cameraChromeStroke`, `cameraChromePress`, `cameraInk`, `cameraBracket`, `cameraBackdrop`) |

### Verified WCAG AA Contrast Ratios

| Pair | Light | Dark |
| --- | --- | --- |
| `ink` on `paper` | **17.61:1** | **15.92:1** |
| `ink` on `surface` | **18.27:1** | **14.82:1** |
| `muted` on `paper` | **6.51:1** | **7.83:1** |
| `muted` on `surface` | **6.76:1** | **7.28:1** |
| `muted` on `sunken` | **5.94:1** | **8.13:1** |
| `accentInk` on `accent` | **5.34:1** | **9.36:1** |
| `accent` on `paper` | **5.15:1** | **10.93:1** |
| `accent` on `surface` | **5.34:1** | **10.17:1** |
| `accent` on `accentTint` (`surface`) | **4.92:1** | **7.51:1** |
| `accent` on `accentTint` (`paper`) | **4.75:1** | **8.08:1** |
| `success` on `successTint` (`surface`) | **4.92:1** | **7.75:1** |
| `warning` on `warningTint` (`surface`) | **5.00:1** | **7.83:1** |
| `danger` on `dangerTint` (`surface`) | **5.31:1** | **6.87:1** |

Every semantic pair passes WCAG AA (`>= 4.5:1`) in both Light and Dark mode.

### Terminal ANSI Palette (`TerminalPalette.swift`)

`TerminalView` renders the host's SGR-free text with color runs from `TerminalExt::Style` (wire: `0` default, `1…16` ANSI index + 1, `0x01000000 | idx` xterm-256, `0x02000000 | rrggbb` truecolor; attrs `1` bold, `2` dim, `4` underline, `8` inverse, `16` strikethrough). The canvas is `Theme.sunken`; default text is `Theme.ink`. The 16 ANSI tokens are tuned per appearance; every value below is ≥ 4.5:1 on `Theme.sunken` (verified in `TerminalPaletteTests`).

| Index | Name | Light | Dark |
| ---: | --- | --- | --- |
| 0 | Black | `#111615` | `#808b86` |
| 1 | Red | `#99211d` | `#ea8580` |
| 2 | Green | `#146143` | `#62bf94` |
| 3 | Yellow | `#805000` | `#d6ad5e` |
| 4 | Blue | `#214e9c` | `#729deb` |
| 5 | Magenta | `#74378c` | `#c791dd` |
| 6 | Cyan | `#00636a` | `#57b6be` |
| 7 | White | `#505c58` | `#c6ceca` |
| 8 | Bright black | `#3b4642` | `#a1aaa6` |
| 9 | Bright red | `#b92b27` | `#f0aaa5` |
| 10 | Bright green | `#0f7a53` | `#77d9ad` |
| 11 | Bright yellow | `#8a5900` | `#edc686` |
| 12 | Bright blue | `#295dbc` | `#9dbafa` |
| 13 | Bright magenta | `#923799` | `#e7b0fb` |
| 14 | Bright cyan | `#006f77` | `#85dce2` |
| 15 | Bright white | `#606b66` | `#ededed` |

Rules:

- **Contrast clamping.** 16–231 use the xterm 6×6×6 cube, 232–255 the gray ramp, truecolor is literal. Then inverse swaps foreground/background, dim blends the foreground 25% toward its background (never `.opacity()`), and the final pair is clamped to 4.5:1 by the smallest blend toward black or white.
- **Italic is never rendered** (rule 5). Bold uses `Theme.mono.weight(.semibold)`.
- **Sanitized text only.** C0/C1 controls and BiDi overrides (`U+202A–202E`, `U+2066–2069`, `U+061C`, `U+200E/200F`) become `U+FFFD` so cell offsets stay aligned; raw `PtyChunk` output is plain text in `CodeBlock`, never Markdown.
- **Cursor.** Writable: `Theme.accent` block with `Theme.accentInk` glyph. Read-only: preserves resolved contrast-clamped foreground/background pair with a solid underline. Hidden while recovering, reconnecting or exited. Static (no blink).
- **Scrollback.** Up to 500 lines / 1 MiB. The view follows the live bottom until the user scrolls up, then shows the floating `JumpToLivePill` (`Theme.surface` capsule, `Theme.accent` text, `.cardElevation(.floating)`, 44pt).
- **Size lock.** When a terminal on the Mac controls the size, show `StatusPill("Size controlled on Mac", icon: "lock")` inside the fixed 44pt terminal header (replacing the `Terminal` label and dimensions so canvas height never changes) and scroll horizontally at the host's columns.

## Typography Scale (Dynamic Type Friendly)

All text uses semantic SwiftUI styles so it scales cleanly with Dynamic Type.

| Token | Definition | Usage |
| --- | --- | --- |
| `Theme.display` | `.largeTitle.weight(.semibold)` | Onboarding hero heading only |
| `Theme.screenTitle` | `.title2.weight(.semibold)` | Top-level screen headings |
| `Theme.sectionTitle` | `.title3.weight(.semibold)` | Major section titles |
| `Theme.cardTitle` | `.headline` | Card/group headings, `SectionHeader` |
| `Theme.body` | `.body` | Narrative prose (`RichInlineText`, +3pt leading) |
| `Theme.rowTitle` | `.callout.weight(.semibold)` | List row primary label |
| `Theme.secondary` | `.subheadline` | Supporting subtitles, loader text |
| `Theme.meta` | `.caption.weight(.medium)` | `StatusPill`, `ConnectionPill`, timestamps |
| `Theme.micro` | `.caption2.weight(.medium)` | Compact pills, count chips, `KeyValueRow` labels |
| `Theme.mono` | `.system(.footnote, design: .monospaced)` | Commands, diffs, terminal, digests |
| `Theme.monoSmall` | `.system(.caption, design: .monospaced)` | Uppercase kickers, `CodeBlock` header |
| `Theme.codeDisplay` | `.system(.title2, design: .monospaced).weight(.semibold)` | 4-digit OTP and pairing codes (`.monospacedDigit()`) |

## Layout, Radius & Motion Constants (`DS`)

- **Spacing (4pt grid):** `s0_5` (2), `s1` (4), `s2` (8), `s3` (12), `s4` (16), `s5` (20), `s6` (24), `s8` (32), `s10` (40), `s12` (48).
- **Radii (`.continuous`):** `rChip` (6), `rControl` (10), `rButton` (12), `rCard` (14), `rPanel` (16), `rCTA` (14), `rBar` (24), `rPill` (999).
- **Strokes:** `dividerWidth` (0.5), `hairline` (0.75), `borderWidth` (1.0), `focusWidth` (1.5).
- **Targets & Sizes:** `minTap` (44), `ctaHeight` (52), `maxContentWidth` (720), `markXS` (20), `markSM` (28), `markMD` (34), `markLG` (40), `markXL` (56), `iconSM` (14), `iconMD` (18), `iconLG` (20).
- **Motion:**
  - `DS.springPress`: `.spring(response: 0.24, dampingFraction: 0.78)` — tactile button/row press with `DS.pressScale = 0.985`.
  - `DS.springToggle`: `.spring(response: 0.28, dampingFraction: 0.82)` — `EdithToggleStyle` thumb travel (44×26pt capsule, 3pt inset, 20pt thumb stretching to 23pt on press).
  - `DS.springContent`: `.spring(response: 0.32, dampingFraction: 0.86)` — content transitions, copy feedback, disclosures, segmented control thumb.
  - `DS.fast` (120ms easeOut) & `DS.base` (180ms easeOut) — color/border state transitions.
  - `DS.pulse`: 1.35s repeatForever easeInOut — strictly for live `StatusDot` indicators when `pulsing == true`.
  - **Reduced Motion:** `TactilePressModifier`, `TactilePressStyle`, `EdithToggleStyle`, `EdithPixelLoader`, `EdithSegmented`, `StatusDot`, `CopyChip`, and all four `ButtonStyle`s check `@Environment(\.accessibilityReduceMotion)` and disable scaling, pulsing, and spring motion when enabled.

## Accessibility Checklist

- **Touch targets:** Minimum 44×44pt on every interactive control (`QuietAction`, icon buttons, `CodeBlock` copy button, row `NavigationLink`s). Primary/Secondary/Destructive CTAs use 52pt height.
- **Dynamic Type:** Never lock fixed frame heights on text containers; use `minHeight` and `fixedSize(horizontal: false, vertical: true)` for wrapping copy. On compact widths/large text sizes, stack side-by-side `Deny` / `Approve once` buttons vertically using `ViewThatFits` or `@Environment(\.dynamicTypeSize)`.
- **VoiceOver:** Combine compound pills/loaders/key-value rows with `.accessibilityElement(children: .combine)`, mark decorative `BrandMark`/`Glyph`/`StatusDot`/`InsetDivider` as `.accessibilityHidden(true)`, and add `.accessibilityAddTraits(.isHeader)` on section titles.
- **Keyboard & Focus:** Keep actions immediate; highlight active inputs with `Theme.accent` `DS.focusWidth` (1.5pt) border. Use `.tint(.clear)` (not deprecated `.accentColor`) on hidden OTP inputs.
- **Light & Dark contrast:** Tested mathematically across all semantic pairs (all >= 4.5:1 AA).

## Component API Reference

All core symbols (`Theme`, `BrandCatalog`, `BrandMark`, `IconTile`, `Glyph`, `EdithToggleStyle`, `EdithPixelLoader`, `LoadingLabel`, `EdithSegmented`, `PrimaryAction`, `SecondaryAction`, `DestructiveAction`, `QuietAction`, `RichInlineText`, `CopyChip`, `CodeBlock`, `KeyValueRow`, `StatusPill`, `ConnectionPill`, `InlineLoader`, `Notice`, `EmptyStateCard`, `RecessedTextInput`, `FourDigitCodeField`) live in `Theme.swift`.

### Containers & Dividers

```swift
// Flat hairline card (default) or subtle raised/floating elevation
SurfaceCard(
    background: Theme.surface,
    borderColor: Theme.line,
    borderWidth: DS.hairline,
    cornerRadius: DS.rPanel,
    padding: DS.s4,
    elevation: .flat
) {
    // Card content
}

// Clipped grouped list card with flush rows
GroupedListCard {
    ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
        if index > 0 { InsetDivider(inset: 66) }
        NavigationLink(value: item.destination) { row(item) }
            .buttonStyle(TactilePressStyle())
    }
}

// Section header with optional count pill and trailing action
SectionHeader("Needs attention", count: 3) {
    NavigationLink("View all", value: Destination.inbox(.actionable))
        .font(Theme.secondary.weight(.semibold))
        .foregroundStyle(Theme.accent)
}

// Uppercase mono kicker header
SectionHeader("Activity", uppercase: true)

// Centered max-width layout wrapper
VStack(alignment: .leading, spacing: DS.s6) { ... }
    .padding(.horizontal, DS.s5)
    .edithContentWidth()
```

### Status & Identity

```swift
BrandMark(name: session.displayTitle, size: DS.markLG, fallbackGlyph: "terminal")
Glyph("chevron-right", size: DS.iconSM).foregroundStyle(Theme.muted)

StatusDot(color: Theme.accent, size: 7, pulsing: isRunning)

StatusPill(label: "Needs review", tone: .warning, compact: true)
StatusPill(label: "Running", tone: .success, pulsing: true)
StatusPill(label: "Read-only", tone: .neutral, icon: "eye", compact: true)
StatusPill(label: "Revoked", tone: .danger, dot: true, compact: true)

ConnectionPill(state: relay.state, paired: model.activeHost != nil)
```

### Buttons, Toggles, Loaders & Tactile Press

```swift
Button { ... } label: {
    LoadingLabel(title: "Approve once", loadingTitle: "Sending…", isLoading: sending)
}
.buttonStyle(PrimaryAction(isLoading: sending))

Button("Enter code manually") { ... }
    .buttonStyle(SecondaryAction())

Button("Deny") { ... }
    .buttonStyle(DestructiveAction())

Button("Or sign in with email") { ... }
    .buttonStyle(QuietAction())

Toggle("Auto-wrap terminals", isOn: $enabled)
    .toggleStyle(EdithToggleStyle())

EdithPixelLoader(variant: .dots, size: .md, tint: Theme.accent)
EdithPixelLoader(variant: .orbit, size: .lg, tint: Theme.accent)

EdithSegmented(selection: $filter, options: [
    EdithSegmentedOption(value: .actionable, label: "Actionable"),
    EdithSegmentedOption(value: .all, label: "All")
])

// For clickable rows / cards
.buttonStyle(TactilePressStyle(cornerRadius: DS.rPanel))
```

### Code, Metadata & Feedback States

```swift
// Nested inside a card (concentric radius, softer border, optional copy button)
CodeBlock(
    text: command,
    label: "shell",
    copyable: true,
    maxHeight: 220,
    inset: true
)

KeyValueRow(label: "Operation digest", value: digestHex, monospaced: true)

InlineLoader("Checking for requests…")

Notice(
    text: error,
    icon: "circle-alert",
    tone: .danger,
    actionTitle: "Retry"
) { Task { await model.refresh() } }

EmptyStateCard(
    glyph: "inbox",
    title: "All caught up",
    message: "No live approvals or questions need a response right now.",
    centered: true
)
```

### Inputs, Terminal & Spawn

```swift
// Recessed input (shared; was private to DecisionViews). Monospaced for paths/commands.
RecessedTextInput(placeholder: "Optional first instruction…", text: $prompt, focused: $focused)
RecessedTextInput(placeholder: "/Users/you/repos/project", text: $path, focused: $pathFocused,
                  lineLimit: 1...3, monospaced: true, invalid: issue != nil)

// Styled terminal + scrollback; reports its text viewport for auto-resize.
TerminalView(screen: session.screen, recovering: false, cursor: .writable, sizeLocked: false,
             onViewport: { size in resize.update(...) }, onReachTop: pageOlder)
JumpToLivePill { proxy.scrollTo(bottomID) }

// 11 terminal keys (Esc, Tab, ⇧Tab, Ctrl-C, arrows, Enter, raw y/n), 2 rows or 3 on compact widths.
QuickKeyPad(enabled: true) { key in send(key.bytes) }
KeycapButtonStyle(writable: true)

// Without Terminal keyboard (PTY_WRITE): a compact lock strip, never a dead key wall.
TerminalLockStrip { Task { await model.refreshCapabilities() } }
TerminalStatusStrip(text: "Reconnecting to your Mac…", loading: true)

// + New session: agent rows (BrandMark), recent repos + Custom path, optional first instruction.
SpawnSessionForm(catalog: catalog, catalogTimedOut: false, allowed: true, canTypePrompt: true, phase: .idle,
                 agentID: $agent, directory: $directory, customPath: $path, prompt: $prompt)
```

## Wave 2 Adoption Checklist

- **`FleetView.swift`:** Replace negative bleed (`-16pt`) on `Quick steer`, unify cards on `GroupedListCard` + `InsetDivider(inset: 64)`, use `CodeBlock(inset: true)` inside `Example session` card (remove double 16pt border & duplicate CTA), replace raw `Disconnect` height (`36pt`) with `>= 44pt` target, use `StatusPill` and `EmptyStateCard`.
- **`SessionDetailView.swift`:** Add `StatusPill` (pulsing only while genuinely running) + `Observed + hook` / `Live terminal` (+ `Read-only` when PTY write is not permitted) pill, use `CodeBlock(copyable: true, inset: true)` inside `Activity` and `TerminalView`/`DiffView`, replace plain `No output yet` text with `EmptyStateCard`, use `TactilePressStyle` on `QuickKeys`, add top `InsetDivider` above floating `safeAreaInset`, keep a fixed 44pt terminal header and compact 28pt strip for `Live terminal`.
- **`DecisionViews.swift`:** Standardize `AttentionRow` dot/brand alignment, frame pending `GateReview`/`NativeReview` with `StatusTone.warning.border`, use `CodeBlock(copyable: true, inset: true)` for commands, use `KeyValueRow` for verification details, allow `Deny` / `Approve once` to adapt cleanly under large Dynamic Type, use `EmptyStateCard` for inbox empty/no-search states.
- **`SteerBar.swift`:** Fix send and dictating mic foregrounds from `Theme.surface` to `Theme.accentInk`, use `.continuous` `DS.rBar` with `.cardElevation(.floating)`, color `voice.errorMessage` with `Theme.danger`, add `tactilePress` feedback on mic.
- **`SignInView.swift` / `PairDeviceView.swift` / `QRScannerView.swift`:** Remove `.accentColor(.clear)` (keep `.tint(.clear)`), style `FourDigitCodeField` with `Theme.codeDisplay.monospacedDigit()`, keep horizontal inset on `Notice` inside `Form`, unify pairing confirmation states with `SurfaceCard` / `InlineLoader`, add darkened `Theme.overlayScrim` viewfinder cutout in `QRScannerView`.
- **`SettingsView.swift`:** Use `StatusPill` for active Mac / revoked devices / notification permission status, color errors with `Theme.danger`, replace `Glyph`+SF Symbol mix cleanly, tint active check `Glyph` with `Theme.accent`.

## Rich Chat Markdown (`RichMarkdownView`, `MarkdownBlockParser`)

Shared block-level Markdown renderer in `apps/edith-ios/Sources/Views/RichMarkdownView.swift`, wired into `TranscriptView.swift` (`UserTranscriptCard`, `AssistantTranscriptCard`, `ThinkingTranscriptCard`) and `SurfaceView.swift` (`.markdown`):

- **Supported blocks:** Headings (`#`–`####`), paragraphs, nested bullet lists, ordered lists with tabular digits, task checklists (`- [x]` / `- [ ]`), auto-detected key-value summary cards (`GroupedListCard` with semantic status dots for explicit leading `passed`/`failed`/`pending` tokens), copyable fenced code blocks (`CodeBlock`), unified diff blocks (`DiffView`), horizontally scrollable bordered tables with column alignments, blockquotes, GitHub-style callouts (`Notice`), horizontal dividers, and optional Jev `MessagePresentation` header bars.
- **Inline rules:** Styled inline code / commit SHA highlights, safe `http:`/`https:` links only (other schemes stripped), bold, strikethrough, and Rule #5 compliance (no italics — emphasis renders as `.weight(.medium)`).
