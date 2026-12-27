# Frontend design contract

For changes to any app view, public page, interaction, graphic or loading state:

- **Default component source (`https://www.beautifului.dev/`):** By default across
  **Web (`web/`)**, **iOS (`apps/edith-ios/`)**, and **macOS Menu Bar
  (`apps/engram-menubar/`)**, take components **exact as-is** from
  `https://www.beautifului.dev/` (preserving their exact layout, proportions,
  spacing, radii, shadows, states, and motion) and **only update the colors to
  Edith's emerald/mint Light & Dark semantic palette**. Do not invent custom
  visual redesigns when a matching `beautifului.dev` atom or primitive exists.
- Read `docs/DESIGN-SYSTEM.md` and inspect `/design-system` locally first.
- Use `web/design-system.css` semantic tokens and existing primitives. Reuse
  `web/design-system.js` for shared visual elements.
- If a needed pattern is missing, contribute it to the design system and its
  gallery before using it in a product page. Do not add an independent visual
  language or duplicate a component in a feature stylesheet.
- Keep layout rules in the owning surface stylesheet; put reusable color, type,
  spacing, radius, state, motion and component decisions in the design system.
- Include loading, empty, error, success, focus, disabled and narrow-screen states
  where applicable. Respect reduced motion and keep keyboard actions immediate.
- Use local runtime assets. Preserve CSP, authentication, workspace pinning and
  truthful distinctions between observed activity and agent reports.
- Check the local result in a browser at desktop and mobile widths. Update the
  design-system documentation/gallery when the shared pattern changes.
- **iOS (`apps/edith-ios/`) pass gate:** Before shipping, boot the iOS Simulator,
  build/install/launch `Edith`, walk signed-out and populated/signed-in flows
  interactively with `axe` + `xcrun simctl` in Light and Dark modes (never
  mutating real user items or bypassing auth/OTP), and visually inspect every
  captured PNG for collisions, truncation, real-data scanability, and retry/error UX.
- **macOS Menu Bar (`apps/engram-menubar/`) pass gate:** Before shipping, run
  `swift build` (0 warnings) and `ENGRAM_SNAPSHOT_DIR=... swift test` to render
  2× Light and Dark `ImageRenderer` snapshots of every affected popover/HUD state
  (adding a regression fixture for newly reported live UI bugs), inspect PNGs
  visually for single-line button heights, alignment, clipping, and contrast,
  then rebuild/sign/install/restart `/Applications/Edith.app` and verify
  `engramd.sock` `/status`.

Public copy uses `.agents/product-marketing-context.md`. Do not invent product
capabilities, customer proof, pricing, privacy guarantees or security claims.
