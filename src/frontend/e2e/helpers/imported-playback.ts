import { expect, type Page } from "playwright/test";
import type { PyTypedContentPreview } from "@animama/runtime-contracts/api-types";
import type { CreatorContentPlan } from "../fixtures/animama";

export type PlaybackItem = PyTypedContentPreview["item"];
export type OwnedPlaybackItem = {
  plan: CreatorContentPlan;
  itemId: string;
  revisionSha256: string;
};

export const playbackFamilies = {
  avatar: "avatar-content",
  gesture: "gestures",
  reaction: "reactions",
  pose: "poses",
  particle_effect: "particle-effects",
  avatar_effect: "avatar-effects",
  scene_effect: "scene-effects",
  sound_effect: "sound-effects",
} as const;

export type PlaybackKind = keyof typeof playbackFamilies;

/** Read the complete typed inventory; never infer imported identities from suffixes. */
export async function playbackInventory(page: Page, kind: PlaybackKind) {
  const response = await page.request.get(`/v1/${playbackFamilies[kind]}`);
  expect(response.ok(), await response.text()).toBe(true);
  const body = (await response.json()) as { items: PlaybackItem[] };
  expect(body.items.every((item) => item.kind === kind)).toBe(true);
  return body.items;
}

/**
 * Read the selected clip document the preview prepared for playback. Preview
 * files also list dependencies first, so match the item's own file reference.
 */
export async function readPreviewClip(
  page: Page,
  preview: PyTypedContentPreview,
) {
  const role =
    "implementation" in preview.item
      ? preview.item.implementation.file_role
      : null;
  const fileRef = preview.item.files?.find(
    (entry) => entry.role === role,
  )?.file_ref;
  const file = preview.files.find((entry) => entry.file_ref === fileRef);
  expect(
    file,
    `preview of ${preview.item.item_id} must carry its clip`,
  ).toBeDefined();
  const response = await page.request.get(file!.url);
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()) as unknown;
}
