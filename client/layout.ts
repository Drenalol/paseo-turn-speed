/**
 * Where the plugin's own surfaces sit inside the box Paseo hands them. Pure,
 * unit-testable: no react-native import, so `node --test` reads it directly.
 *
 * Paseo 0.21.0 (upstream #12088, "give plugin popovers a raw bounded canvas
 * with plugin-owned scroll and spacing") stopped dressing plugin popovers.
 * Through 0.20.3 the host wrapped a popover body in `{ padding: 12, gap: 8 }`
 * and scrolled it; from 0.21.0 the component receives the bare box — no
 * inset, no gap, no scroll wrapper (`padding: 2` left the rows sitting on the
 * panel's edge, with the right-aligned values clipped). Inset, rhythm and
 * scrolling are ours now, so they are spelled out here instead of left to a
 * container that no longer exists.
 *
 * What the host does keep: the panel itself, anchored to the pill on wide
 * layouts and a bottom sheet on compact ones, measured between `minWidth:
 * 280` and `maxWidth: 420` with `maxHeight: 440` (a sheet is capped at 80% of
 * the screen and draws its own title bar), and it clips whatever it is not
 * given a scroll view for. Hence the two numbers this file exists for: the
 * popover body scrolls (client/details.tsx), and it starts 12 points off the
 * edge.
 */

/** The bounds Paseo measures a plugin popover between (`PluginPopoverSurface`
 * in its app package), restated so a test fails when our own numbers stop
 * fitting inside them. */
export const HOST_POPOVER = {
  minWidth: 280,
  maxWidth: 420,
  maxHeight: 440,
} as const;

export interface PopoverSurface {
  readonly padding: number;
  readonly gap: number;
  readonly minWidth: number;
}

/** The turn popover. 12 points of inset on a wide panel, 16 on a sheet where
 * the finger needs the margin and the panel is the screen's width anyway; the
 * minWidth is the panel's own width, since `padding` lives inside it. The
 * desktop row rhythm of 8 is exactly the gap a ≤0.20.3 host supplied, so a
 * turn still reads as wide as it did before the canvas went raw. */
export function popoverSurface(compact: boolean): PopoverSurface {
  return compact
    ? { padding: 16, gap: 6, minWidth: 240 }
    : { padding: 12, gap: 8, minWidth: 300 };
}

/** The settings screen: the host gives it `flex: 1` and a background and has
 * never padded it, so a screen without this sits flush on the window. */
export function screenPadding(compact: boolean): number {
  return compact ? 16 : 24;
}
