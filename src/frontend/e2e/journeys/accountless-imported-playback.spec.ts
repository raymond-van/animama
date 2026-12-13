import { randomUUID } from "node:crypto";
import type { Locator, Page } from "playwright/test";
import type {
  PyAnimaLoadout,
  PyAnimaRuntime,
  PyIdleMember,
  PyTypedContentPreview,
} from "@animama/runtime-contracts/api-types";
import { expect, test } from "../fixtures/animama";
import { attachPlaybackCheckpoint } from "../helpers/checkpoints";
import {
  commitSharingPackage,
  downloadSharingPackage,
  reviewSharingExport,
  uploadSharingPackage,
} from "../helpers/content-sharing";
import {
  playbackFamilies,
  playbackInventory,
  readPreviewClip,
  type OwnedPlaybackItem,
  type PlaybackItem,
  type PlaybackKind,
} from "../helpers/imported-playback";
import { authoredExpressionThresholds } from "../helpers/authored-expressions";
import {
  provePoseClipPlayback,
  proveVrmaPlayback,
} from "../helpers/playback-assertions";
import {
  observePlaybackWindow,
  readPlaybackObservation,
} from "../helpers/playback-observation";

const runtimeId = (item: PlaybackItem) =>
  item.kind === "gesture"
    ? item.semantic_key
    : (item.logical_key?.split(":").at(-1) ?? item.item_id);

async function openSharing(page: Page, action: "Import" | "Export") {
  await page.goto("/library");
  await page.getByRole("button", { name: action, exact: true }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
}

/** Bind the rendered preview to the receipt ID before examining clocks or pixels. */
function waitForTypedPreview(page: Page, item: PlaybackItem) {
  const family = playbackFamilies[item.kind as PlaybackKind];
  return page
    .waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname ===
          `/v1/${family}/${item.item_id}:preview`,
    )
    .then(async (response) => {
      expect(response.ok(), await response.text()).toBe(true);
      const prepared = (await response.json()) as PyTypedContentPreview;
      expect(prepared.item.item_id).toBe(item.item_id);
      expect(prepared.item.source).toBe("local");
      expect(prepared.item.revision_sha256).toBe(item.revision_sha256);
      return prepared;
    });
}

async function readyTarget(surface: Locator) {
  await expect(surface).toBeVisible();
  await expect
    .poll(
      async () => {
        const value = await readPlaybackObservation(surface);
        return (
          ["ready", "playing", "stopped"].includes(value.target.status) &&
          !value.diagnostics.some((entry) => entry.code === "avatar_not_ready")
        );
      },
      { timeout: 30_000 },
    )
    .toBe(true);
  return (await readPlaybackObservation(surface)).target;
}

test("imported playback complete Anima retains imported Avatar, appearance and playable loadout @complete-anima", async ({
  page,
  creatorContent,
  animamaEvidence,
}, testInfo) => {
  // The expanded starter closure has hundreds of entries; allow playback
  // verification and serial exact receipt cleanup within the same bound.
  test.setTimeout(2_400_000);
  const before = await creatorContent.snapshotLocalCatalog();
  await openSharing(page, "Export");
  await page.getByRole("tab", { name: "Anima", exact: true }).click();
  await page
    .getByRole("combobox", { name: "Choose an Anima", exact: true })
    .selectOption({ label: "Annie" });
  const exported = await reviewSharingExport(page);
  expect(exported.manifest.kind).toBe("anima");
  const archive = await downloadSharingPackage(
    page,
    testInfo,
    page.getByRole("button", { name: "Export Anima", exact: true }),
  );
  await openSharing(page, "Import");
  const reviewed = await uploadSharingPackage(page, archive);
  const owned = await commitSharingPackage({
    page,
    content: creatorContent,
    review: reviewed,
    journeyKey: `imported-anima-playback-${randomUUID().slice(0, 8)}`,
  });
  const anima = owned.find((entry) => entry.plan.kind === "anima")!;
  expect(anima).toBeDefined();
  expect(reviewed.anima?.identity_markdown).toBe(
    exported.manifest.anima?.identity_markdown,
  );
  await page.getByRole("button", { name: "Open Anima", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/${anima.itemId}(?:[/?#]|$)`));
  const frozenLoadout = await creatorContent.snapshotAnimaLoadout(anima.itemId);
  const runtimeResponse = await page.request.get(
    `/v1/animas/${anima.itemId}/runtime`,
  );
  expect(runtimeResponse.ok(), await runtimeResponse.text()).toBe(true);
  const runtime = (await runtimeResponse.json()) as PyAnimaRuntime;
  expect(runtime.avatar?.source.source).toBe("local");
  expect(
    owned.some(
      (entry) =>
        entry.plan.kind === "avatar" &&
        entry.itemId === runtime.avatar?.source.item_id,
    ),
  ).toBe(true);
  for (const appearance of runtime.appearances ?? []) {
    expect(appearance.source.source).toBe("local");
    expect(
      owned.some(
        (entry) =>
          entry.plan.kind === "appearance" &&
          entry.itemId === appearance.source.item_id,
      ),
    ).toBe(true);
  }
  expect(owned.some((entry) => entry.plan.kind === "appearance")).toBe(true);
  await animamaEvidence.attachJson("imported-anima-runtime-provenance", {
    animaId: anima.itemId,
    avatar: runtime.avatar?.source,
    appearances: runtime.appearances?.map((entry) => ({
      use: entry.use,
      source: entry.source,
    })),
  });
  const managementRuntime = page.waitForResponse(
    (response) =>
      response.request().method() === "GET" &&
      new URL(response.url()).pathname ===
        `/v1/animas/${anima.itemId}/runtime` &&
      response.ok(),
  );
  await page.goto(`/animas/${anima.itemId}`);
  await managementRuntime;
  await expect(page.getByTestId("anima-management-canvas")).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByText("Loading anima", { exact: true })).toBeHidden({
    timeout: 30_000,
  });
  await page.getByRole("tab", { name: "Behavior", exact: true }).click();

  const importedFor = (entryId: string): OwnedPlaybackItem => {
    const proposal = reviewed.items.find(
      (entry) => entry.entry_id === entryId,
    )!;
    expect(
      proposal,
      `complete starter Anima must include selected entry ${entryId}`,
    ).toBeDefined();
    const receipt = owned.find(
      (entry) =>
        entry.plan.kind === proposal.kind &&
        entry.plan.entryName === proposal.name,
    )!;
    expect(receipt).toBeDefined();
    return receipt;
  };
  const gestureEntry = reviewed.anima!.gestures[0]?.entry_id;
  // Packages carry each cell's pool; this journey plays the first member of
  // Admiration · Intense, whose Reactions all play a Scene Effect.
  const reactionEntry = reviewed.anima!.reactions.admiration?.["4"]?.[0];
  expect(gestureEntry).toBeTruthy();
  expect(reactionEntry).toBeTruthy();
  for (const [kind, entryId] of [
    ["gesture", gestureEntry!],
    ["reaction", reactionEntry!],
  ] as const) {
    const receipt = importedFor(entryId);
    const item = (await playbackInventory(page, kind)).find(
      (entry) => entry.item_id === receipt.itemId,
    )!;
    expect(item).toBeDefined();
    const label = kind === "gesture" ? "Gestures" : "Reactions";
    const section = page.getByRole("region", { name: label, exact: true });
    const disclosure = section.getByRole("button", {
      name: label,
      exact: true,
    });
    if ((await disclosure.getAttribute("aria-expanded")) !== "true")
      await disclosure.click();
    if (kind === "gesture")
      await section
        .getByRole("searchbox", { name: "Search gestures", exact: true })
        .fill(item.name);
    else {
      // The emotion row's name also carries its Reaction count.
      const emotion = section.locator(
        'button[aria-controls="reaction-admiration-levels"]',
      );
      if ((await emotion.getAttribute("aria-expanded")) !== "true")
        await emotion.click();
    }
    const prepared = waitForTypedPreview(page, item);
    await section
      .getByRole("button", { name: `Preview ${item.name}`, exact: true })
      .click();
    const preview = await prepared;
    // Starter Reactions key VRoid face parts rather than whole-face presets,
    // so the proof follows whichever expressions the imported clip authors.
    // One sample must show them all with the effects, as at the clip's settle.
    const reactionThresholds =
      kind === "reaction"
        ? authoredExpressionThresholds(await readPreviewClip(page, preview))
        : {};
    const surface = page.locator(
      '[data-playback-surface="anima-loadout-stage"]',
    );
    await expect
      .poll(
        async () => (await readPlaybackObservation(surface)).target.runtimeId,
      )
      .toBe(runtimeId(item));
    const target = await readyTarget(surface);
    expect(target.runtimeId).toBe(runtimeId(item));
    const samples =
      kind === "gesture"
        ? await (
            item.kind === "gesture" && item.implementation.kind === "vrma"
              ? proveVrmaPlayback
              : provePoseClipPlayback
          )({
            surface,
            expectedTarget: target,
            evidence: animamaEvidence,
            evidenceName: "imported-anima-gesture",
            // Annie's shipped model maps 54 of the 55 authored humanoid bones;
            // jaw is absent, as in the existing Included Gesture proof.
            maxMissingBones: 1,
          })
        : await observePlaybackWindow({
            surface,
            expectedTarget: target,
            evidence: animamaEvidence,
            evidenceName: "imported-anima-reaction",
            until: (values) => {
              const clips = values.flatMap(
                (value) => value.motion.reactionClip ?? [],
              );
              return (
                clips.some(
                  (clip) => clip.active && clip.firedEventIds.length > 0,
                ) &&
                Math.max(...clips.map((clip) => clip.playheadSec)) -
                  Math.min(...clips.map((clip) => clip.playheadSec)) >
                  0.1 &&
                values.some(
                  (value) =>
                    Object.entries(reactionThresholds).every(
                      ([name, threshold]) =>
                        (value.expressions[name] ?? 0) >= threshold,
                    ) &&
                    value.effects.avatar.length > 0 &&
                    value.effects.particle.length > 0 &&
                    value.effects.scene.some((effect) => effect.active),
                )
              );
            },
          });
    await attachPlaybackCheckpoint({
      evidence: animamaEvidence,
      locator: surface,
      name: `imported-anima-${kind}`,
      samples,
    });
  }
  // Annie's built-in Idle pool travels as Gesture entry ids. Portable members
  // become their imported Gestures; non-portable members are left out of the
  // file and may be rebound to this app's own copy, so compare imported ones.
  const exportedIdle = exported.manifest.anima!.idle;
  expect(reviewed.anima!.idle).toEqual(exportedIdle);
  const exportedIdleCell = (emotion: string, intensity: number) =>
    exportedIdle.cells[emotion]?.[String(intensity)] ?? [];
  const idleEntryIds = [
    ...new Set([
      ...exportedIdle.default,
      ...Object.values(exportedIdle.cells).flatMap((cells) =>
        Object.values(cells).flat(),
      ),
    ]),
  ];
  const importedIdleIds = (entryIds: string[]) =>
    entryIds.map((entryId) => importedFor(entryId).itemId).sort();
  const ownedIds = new Set(owned.map((entry) => entry.itemId));
  const importedMembers = (members: PyIdleMember[] | undefined) =>
    (members ?? [])
      .map((member) => member.item_id)
      .filter((itemId) => ownedIds.has(itemId))
      .sort();
  const loadoutResponse = await page.request.get(
    `/v1/animas/${anima.itemId}/loadout`,
  );
  expect(loadoutResponse.ok(), await loadoutResponse.text()).toBe(true);
  const importedLoadout = (await loadoutResponse.json()) as PyAnimaLoadout;
  expect(importedMembers(importedLoadout.idle.default_pool)).toEqual(
    importedIdleIds(exportedIdle.default),
  );
  for (const cell of importedLoadout.idle.cells ?? [])
    expect(
      importedMembers(cell.gestures),
      `imported Idle cell ${cell.emotion}.${cell.intensity}`,
    ).toEqual(importedIdleIds(exportedIdleCell(cell.emotion, cell.intensity)));
  const runtimeIdleIds = new Set([
    ...(runtime.idle?.default_pool ?? []),
    ...Object.values(runtime.idle?.cells ?? {}).flatMap((cells) =>
      Object.values(cells).flat(),
    ),
  ]);
  const runtimeIdleGestures = new Set(
    (runtime.idle?.gestures ?? []).map((gesture) => gesture.source.item_id),
  );
  for (const itemId of importedIdleIds(idleEntryIds)) {
    expect(runtimeIdleIds.has(itemId), `runtime Idle pool has ${itemId}`).toBe(
      true,
    );
    expect(
      runtimeIdleGestures.has(itemId),
      `runtime admits idle Gesture ${itemId}`,
    ).toBe(true);
  }
  await animamaEvidence.attachJson("imported-anima-idle-pool", {
    exportedIdle,
    importedDefault: importedMembers(importedLoadout.idle.default_pool),
    runtimeIdleGestures: [...runtimeIdleGestures],
  });
  if (!idleEntryIds.length) {
    await animamaEvidence.attachJson("imported-anima-idle-coverage", {
      playback: "not exercised: the exported Idle pool has no portable Gesture",
    });
  } else {
    // Preview a Default member when there is one; otherwise open the first
    // explicit cell's emotion row.
    const [emotion, intensities] = Object.entries(exportedIdle.cells)[0] ?? [];
    const idleEntry =
      exportedIdle.default[0] ?? Object.values(intensities ?? {})[0]![0]!;
    const idleReceipt = importedFor(idleEntry);
    const idleGesture = (await playbackInventory(page, "gesture")).find(
      (entry) => entry.item_id === idleReceipt.itemId,
    )!;
    expect(idleGesture).toBeDefined();
    const idleSection = page.getByRole("region", { name: "Idle", exact: true });
    const idleDisclosure = idleSection.getByRole("button", {
      name: "Idle",
      exact: true,
    });
    if ((await idleDisclosure.getAttribute("aria-expanded")) !== "true")
      await idleDisclosure.click();
    if (!exportedIdle.default.length && emotion) {
      const row = idleSection.getByRole("button", {
        name: new RegExp(`^${emotion}`, "i"),
      });
      if ((await row.getAttribute("aria-expanded")) !== "true")
        await row.click();
    }
    const idlePrepared = waitForTypedPreview(page, idleGesture);
    await idleSection
      .getByRole("button", { name: `Preview ${idleGesture.name}`, exact: true })
      .first()
      .click();
    await idlePrepared;
    const idleSurface = page.locator(
      '[data-playback-surface="anima-loadout-stage"]',
    );
    const idleTarget = {
      kind:
        idleGesture.kind === "gesture" &&
        idleGesture.implementation.kind === "vrma"
          ? ("animation" as const)
          : ("anima_pose_clip" as const),
      runtimeId: runtimeId(idleGesture),
    };
    await expect
      .poll(
        async () =>
          (await readPlaybackObservation(idleSurface)).target.runtimeId,
      )
      .toBe(idleTarget.runtimeId);
    const idleSamples =
      idleTarget.kind === "animation"
        ? await proveVrmaPlayback({
            surface: idleSurface,
            expectedTarget: idleTarget,
            evidence: animamaEvidence,
            evidenceName: "imported-anima-idle",
          })
        : await provePoseClipPlayback({
            surface: idleSurface,
            expectedTarget: idleTarget,
            evidence: animamaEvidence,
            evidenceName: "imported-anima-idle",
            maxMissingBones: 1,
          });
    await attachPlaybackCheckpoint({
      evidence: animamaEvidence,
      locator: idleSurface,
      name: "imported-anima-idle",
      samples: idleSamples,
    });
  }
  // The imported frozen definition remains unchanged, which also preserves safe ledger cleanup.
  await creatorContent.assertAnimaLoadoutUnchanged(
    frozenLoadout,
    animamaEvidence,
  );
  await page.goto("/library");
  await creatorContent.cleanupOwnedContent();
  await creatorContent.assertLocalCatalogUnchanged(
    before,
    animamaEvidence,
    "imported-anima-playback-cleanup",
  );
});
