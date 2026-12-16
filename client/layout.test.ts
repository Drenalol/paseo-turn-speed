import assert from "node:assert/strict";
import test from "node:test";
import { HOST_POPOVER, popoverSurface, screenPadding } from "./layout";

test("the popover carries the inset a raw canvas stopped giving it", () => {
  assert.deepEqual(popoverSurface(false), { padding: 12, gap: 8, minWidth: 300 });
  assert.deepEqual(popoverSurface(true), { padding: 16, gap: 6, minWidth: 240 });
  // padding: 2 is what put the labels on the panel's edge and clipped the
  // right-aligned values, so any inset under 12 reproduces the report.
  for (const compact of [false, true]) {
    assert.ok(popoverSurface(compact).padding >= 12);
  }
});

test("the desktop rhythm is the gap a pre-0.21 host supplied", () => {
  // Through 0.20.3 the host wrapped a popover body in gap 8, so keeping it
  // leaves a turn reading as wide as it always did, only inset.
  assert.equal(popoverSurface(false).gap, 8);
  assert.ok(popoverSurface(true).gap <= popoverSurface(false).gap);
});

test("every surface fits the panel Paseo measures a popover between", () => {
  for (const compact of [false, true]) {
    const { padding, minWidth } = popoverSurface(compact);
    assert.ok(minWidth <= HOST_POPOVER.maxWidth);
    // The padding lives inside minWidth, since RN measures the border box, so
    // what a row's label and its value share is what is left of it.
    assert.ok(minWidth - 2 * padding >= 200);
  }
});

test("the settings screen is inset on both shapes", () => {
  // Paseo paints a screen flex:1 and a background and has never padded it.
  assert.equal(screenPadding(false), 24);
  assert.equal(screenPadding(true), 16);
  assert.ok(screenPadding(false) >= screenPadding(true));
});
