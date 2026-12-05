import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  storageFrom: vi.fn(),
  list: vi.fn(),
  remove: vi.fn(),
  from: vi.fn(),
  businessIn: vi.fn(),
  rpc: vi.fn(),
}));

vi.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: {
    from: mocks.from,
    rpc: mocks.rpc,
    storage: { from: mocks.storageFrom },
  },
}));

import {
  removeBusinessLogoObjects,
  settleWithin,
  sweepScrubbedBusinessLogos,
  WIDGET_LOGO_BUCKET,
} from "./logoCleanup";

const BUSINESS_ID = "00000000-0000-4000-8000-000000000001";
const FAR_FUTURE = Number.POSITIVE_INFINITY;

type Entry = { name: string; id: string | null };

/** In-memory bucket that honours limit/offset like the storage API. */
function installBucket(folders: Record<string, Entry[]>) {
  const bucket = new Map(
    Object.entries(folders).map(([path, entries]) => [path, [...entries]]),
  );
  mocks.list.mockImplementation(
    async (path: string, options?: { limit?: number; offset?: number }) => {
      const entries = bucket.get(path) ?? [];
      const offset = options?.offset ?? 0;
      const limit = options?.limit ?? 100;
      return { data: entries.slice(offset, offset + limit), error: null };
    },
  );
  mocks.remove.mockImplementation(async (paths: string[]) => {
    for (const path of paths) {
      const slash = path.lastIndexOf("/");
      const folder = path.slice(0, slash);
      const name = path.slice(slash + 1);
      const remaining = (bucket.get(folder) ?? []).filter(
        (entry) => entry.name !== name,
      );
      bucket.set(folder, remaining);
      if (remaining.length === 0) {
        const parentSlash = folder.lastIndexOf("/");
        const parent = parentSlash === -1 ? "" : folder.slice(0, parentSlash);
        const folderName = folder.slice(parentSlash + 1);
        bucket.set(
          parent,
          (bucket.get(parent) ?? []).filter(
            (entry) => entry.name !== folderName,
          ),
        );
      }
    }
    return { data: [], error: null };
  });
  return bucket;
}

function tombstone(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    name: "[deleted]",
    owner_id: null,
    deleted_at: "2026-08-01T00:00:00.000Z",
    cleanup_pii_scrubbed_at: "2026-10-01T00:00:00.000Z",
    ...overrides,
  };
}

function businessId(index: number) {
  return `10000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
}

/** What the database offers to the sweep: scrubbed businesses with files. */
function offerFolders(ids: unknown[]) {
  mocks.rpc.mockResolvedValue({
    data: ids.map((business_id) => ({ business_id })),
    error: null,
  });
}

/** Business lookup that answers for exactly the ids it is asked about. */
function answerLookupWith(rowFor: (id: string) => Record<string, unknown> | null) {
  mocks.businessIn.mockImplementation(async (_column: string, asked: string[]) => ({
    data: asked.map(rowFor).filter((row) => row !== null),
    error: null,
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  mocks.storageFrom.mockReturnValue({ list: mocks.list, remove: mocks.remove });
  mocks.from.mockReturnValue({
    select: vi.fn().mockReturnValue({ in: mocks.businessIn }),
  });
  mocks.businessIn.mockResolvedValue({ data: [], error: null });
  offerFolders([]);
  installBucket({});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("removeBusinessLogoObjects", () => {
  it("removes every file in the business folder of the logo bucket", async () => {
    const bucket = installBucket({
      [BUSINESS_ID]: [
        { name: "logo.png", id: "a" },
        { name: "logo.webp", id: "b" },
      ],
    });

    await expect(removeBusinessLogoObjects(BUSINESS_ID)).resolves.toEqual({
      ok: true,
      removed: 2,
    });
    expect(mocks.storageFrom).toHaveBeenCalledWith(WIDGET_LOGO_BUCKET);
    expect(WIDGET_LOGO_BUCKET).toBe("widget-logos");
    expect(mocks.remove).toHaveBeenCalledWith([
      `${BUSINESS_ID}/logo.png`,
      `${BUSINESS_ID}/logo.webp`,
    ]);
    expect(bucket.get(BUSINESS_ID)).toEqual([]);
  });

  it("is a harmless no-op when there is nothing to remove, however often it runs", async () => {
    await expect(removeBusinessLogoObjects(BUSINESS_ID)).resolves.toEqual({
      ok: true,
      removed: 0,
    });
    await expect(removeBusinessLogoObjects(BUSINESS_ID)).resolves.toEqual({
      ok: true,
      removed: 0,
    });
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it("keeps going until a folder with more than one page of files is empty", async () => {
    const files = Array.from({ length: 150 }, (_unused, index) => ({
      name: `logo-${index}.png`,
      id: `file-${index}`,
    }));
    const bucket = installBucket({ [BUSINESS_ID]: files });

    await expect(removeBusinessLogoObjects(BUSINESS_ID)).resolves.toEqual({
      ok: true,
      removed: 150,
    });
    expect(bucket.get(BUSINESS_ID)).toEqual([]);
  });

  it("also clears files stored in a nested folder", async () => {
    const bucket = installBucket({
      [BUSINESS_ID]: [
        { name: "logo.png", id: "a" },
        { name: "logo.a", id: null },
      ],
      [`${BUSINESS_ID}/logo.a`]: [{ name: "b", id: "c" }],
    });

    await expect(removeBusinessLogoObjects(BUSINESS_ID)).resolves.toEqual({
      ok: true,
      removed: 2,
    });
    expect(mocks.remove).toHaveBeenCalledWith([`${BUSINESS_ID}/logo.a/b`]);
    expect(bucket.get(`${BUSINESS_ID}/logo.a`)).toEqual([]);
  });

  it.each(["", "not-a-uuid", "../other", `${BUSINESS_ID}/..`, BUSINESS_ID.toUpperCase().replace("0", "A")])(
    "refuses an id that is not a stored business id (%s)",
    async (id) => {
      await expect(removeBusinessLogoObjects(id)).resolves.toMatchObject({
        ok: false,
        removed: 0,
        reason: "invalid business id",
      });
      expect(mocks.list).not.toHaveBeenCalled();
      expect(mocks.remove).not.toHaveBeenCalled();
    },
  );

  it("reports a listing failure without throwing", async () => {
    mocks.list.mockResolvedValue({ data: null, error: { message: "offline" } });

    await expect(removeBusinessLogoObjects(BUSINESS_ID)).resolves.toEqual({
      ok: false,
      removed: 0,
      reason: "list failed",
    });
  });

  it("reports a removal failure without throwing", async () => {
    installBucket({ [BUSINESS_ID]: [{ name: "logo.png", id: "a" }] });
    mocks.remove.mockResolvedValue({ data: null, error: { message: "denied" } });

    await expect(removeBusinessLogoObjects(BUSINESS_ID)).resolves.toEqual({
      ok: false,
      removed: 0,
      reason: "remove failed",
    });
  });

  it("reports a thrown storage error without throwing", async () => {
    mocks.list.mockRejectedValue(new Error("socket hang up"));

    await expect(removeBusinessLogoObjects(BUSINESS_ID)).resolves.toEqual({
      ok: false,
      removed: 0,
      reason: "unexpected error",
    });
  });

  it("stops at its deadline", async () => {
    installBucket({ [BUSINESS_ID]: [{ name: "logo.png", id: "a" }] });

    await expect(
      removeBusinessLogoObjects(BUSINESS_ID, Date.now() - 1),
    ).resolves.toEqual({ ok: false, removed: 0, reason: "deadline reached" });
    expect(mocks.list).not.toHaveBeenCalled();
  });

  it("gives up on a folder that never empties instead of looping forever", async () => {
    mocks.list.mockResolvedValue({
      data: [{ name: "logo.png", id: "a" }],
      error: null,
    });
    mocks.remove.mockResolvedValue({ data: [], error: null });

    const result = await removeBusinessLogoObjects(BUSINESS_ID);

    expect(result).toMatchObject({ ok: false, reason: "too many listings" });
    expect(mocks.list).toHaveBeenCalledTimes(20);
  });
});

describe("sweepScrubbedBusinessLogos", () => {
  it("asks the database which scrubbed businesses still have files and empties those folders", async () => {
    const scrubbed = businessId(1);
    const legacyScrubbed = businessId(2);
    const live = businessId(3);
    const bucket = installBucket({
      [scrubbed]: [{ name: "logo.png", id: "a" }],
      [legacyScrubbed]: [
        { name: "logo.png", id: "b" },
        { name: "logo.webp", id: "c" },
      ],
      [live]: [{ name: "logo.png", id: "d" }],
    });
    offerFolders([scrubbed, legacyScrubbed]);
    answerLookupWith((id) =>
      id === legacyScrubbed
        ? // Scrubbed before the scrubbed-at stamp existed.
          tombstone(id, { cleanup_pii_scrubbed_at: null })
        : tombstone(id),
    );

    await expect(sweepScrubbedBusinessLogos(FAR_FUTURE)).resolves.toEqual({
      businesses: 2,
      removed: 3,
      failed: 0,
      incomplete: false,
    });
    expect(mocks.rpc).toHaveBeenCalledTimes(1);
    expect(mocks.rpc).toHaveBeenCalledWith(
      "list_scrubbed_business_logo_folders",
      { p_limit: 200 },
    );
    expect(mocks.storageFrom).toHaveBeenCalledWith(WIDGET_LOGO_BUCKET);
    expect(bucket.get(scrubbed)).toEqual([]);
    expect(bucket.get(legacyScrubbed)).toEqual([]);
    expect(bucket.get(live)).toHaveLength(1);
  });

  it("never walks the bucket itself, so the number of live accounts cannot hide a folder", async () => {
    const scrubbed = businessId(5000);
    installBucket({ [scrubbed]: [{ name: "logo.png", id: "a" }] });
    offerFolders([scrubbed]);
    answerLookupWith((id) => tombstone(id));

    await sweepScrubbedBusinessLogos(FAR_FUTURE);

    // Only the offered business folder is ever listed, never the bucket root.
    expect(mocks.list.mock.calls.map(([path]) => path)).toEqual([
      scrubbed,
      scrubbed,
    ]);
  });

  it("does nothing, and reports a finished sweep, when no scrubbed business has files left", async () => {
    await expect(sweepScrubbedBusinessLogos(FAR_FUTURE)).resolves.toEqual({
      businesses: 0,
      removed: 0,
      failed: 0,
      incomplete: false,
    });
    expect(mocks.from).not.toHaveBeenCalled();
    expect(mocks.storageFrom).not.toHaveBeenCalled();
  });

  it("empties a folder only when its business also reads here as a scrubbed tombstone", async () => {
    const scrubbed = businessId(1);
    const live = businessId(3);
    const grace = businessId(4);
    const unknown = businessId(5);
    const unproven = businessId(6);
    const all = [scrubbed, live, grace, unknown, unproven];
    const bucket = installBucket(
      Object.fromEntries(all.map((id) => [id, [{ name: "logo.png", id }]])),
    );
    // A listing that offered far too much must still remove only the proven one.
    offerFolders(all);
    answerLookupWith((id) => {
      if (id === scrubbed) return tombstone(id);
      if (id === live) {
        return tombstone(id, {
          name: "Live",
          owner_id: "owner",
          deleted_at: null,
          cleanup_pii_scrubbed_at: null,
        });
      }
      if (id === grace) {
        return tombstone(id, {
          name: "Grace",
          owner_id: "owner",
          cleanup_pii_scrubbed_at: null,
        });
      }
      // Deleted with no owner but no proof of a scrub: left alone.
      if (id === unproven) {
        return tombstone(id, { name: "Unproven", cleanup_pii_scrubbed_at: null });
      }
      return null;
    });

    await expect(sweepScrubbedBusinessLogos(FAR_FUTURE)).resolves.toEqual({
      businesses: 1,
      removed: 1,
      failed: 0,
      incomplete: true,
    });
    expect(bucket.get(scrubbed)).toEqual([]);
    for (const kept of [live, grace, unknown, unproven]) {
      expect(bucket.get(kept)).toHaveLength(1);
    }
  });

  it("ignores rows the lookup returns for ids that were not asked about", async () => {
    const asked = businessId(1);
    const notAsked = businessId(2);
    const bucket = installBucket({
      [asked]: [{ name: "logo.png", id: "a" }],
      [notAsked]: [{ name: "logo.png", id: "b" }],
    });
    offerFolders([asked]);
    mocks.businessIn.mockResolvedValue({
      data: [tombstone(notAsked)],
      error: null,
    });

    await expect(sweepScrubbedBusinessLogos(FAR_FUTURE)).resolves.toMatchObject({
      businesses: 0,
      removed: 0,
      incomplete: true,
    });
    expect(bucket.get(notAsked)).toHaveLength(1);
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it("drops anything in the listing that is not a business id, and repeats", async () => {
    const scrubbed = businessId(1);
    const bucket = installBucket({
      [scrubbed]: [{ name: "logo.png", id: "a" }],
      shared: [{ name: "logo.png", id: "b" }],
    });
    offerFolders([scrubbed, scrubbed, "shared", "", null, 7, `${scrubbed}/..`]);
    answerLookupWith((id) => tombstone(id));

    await expect(sweepScrubbedBusinessLogos(FAR_FUTURE)).resolves.toEqual({
      businesses: 1,
      removed: 1,
      failed: 0,
      incomplete: false,
    });
    expect(mocks.businessIn).toHaveBeenCalledWith("id", [scrubbed]);
    expect(bucket.get("shared")).toHaveLength(1);
  });

  it("looks up a large batch in chunks and flags that more may remain", async () => {
    const ids = Array.from({ length: 200 }, (_unused, index) =>
      businessId(index + 1),
    );
    const bucket = installBucket(
      Object.fromEntries(ids.map((id) => [id, [{ name: "logo.png", id }]])),
    );
    offerFolders(ids);
    answerLookupWith((id) => tombstone(id));

    await expect(sweepScrubbedBusinessLogos(FAR_FUTURE)).resolves.toEqual({
      businesses: 200,
      removed: 200,
      failed: 0,
      // A full batch: the next run asks again for whatever is left.
      incomplete: true,
    });
    expect(mocks.businessIn).toHaveBeenCalledTimes(2);
    for (const id of ids) expect(bucket.get(id)).toEqual([]);
  });

  it("leaves every folder alone when the business lookup fails", async () => {
    const id = businessId(1);
    installBucket({ [id]: [{ name: "logo.png", id: "a" }] });
    offerFolders([id]);
    mocks.businessIn.mockResolvedValue({ data: null, error: { message: "down" } });

    await expect(sweepScrubbedBusinessLogos(FAR_FUTURE)).resolves.toEqual({
      businesses: 0,
      removed: 0,
      failed: 0,
      incomplete: true,
    });
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it("counts a failed removal and carries on with the next business", async () => {
    const first = businessId(1);
    const second = businessId(2);
    const bucket = installBucket({
      [first]: [{ name: "logo.png", id: "a" }],
      [second]: [{ name: "logo.png", id: "b" }],
    });
    const removeFromBucket = mocks.remove.getMockImplementation()!;
    mocks.remove.mockImplementation(async (paths: string[]) =>
      paths[0].startsWith(first)
        ? { data: null, error: { message: "denied" } }
        : removeFromBucket(paths),
    );
    offerFolders([first, second]);
    answerLookupWith((id) => tombstone(id));

    await expect(sweepScrubbedBusinessLogos(FAR_FUTURE)).resolves.toEqual({
      businesses: 2,
      removed: 1,
      failed: 1,
      incomplete: true,
    });
    expect(bucket.get(first)).toHaveLength(1);
    expect(bucket.get(second)).toEqual([]);
    expect(console.error).toHaveBeenCalledWith(
      `[cleanup] Logo removal failed for business ${first}: remove failed`,
    );
  });

  it("moves on over repeated runs: an emptied folder is not offered again", async () => {
    const ids = [businessId(1), businessId(2), businessId(3)];
    const bucket = installBucket(
      Object.fromEntries(ids.map((id) => [id, [{ name: "logo.png", id }]])),
    );
    // The database only offers businesses that still have files.
    mocks.rpc.mockImplementation(async () => ({
      data: ids
        .filter((id) => (bucket.get(id) ?? []).length > 0)
        .map((business_id) => ({ business_id })),
      error: null,
    }));
    answerLookupWith((id) => tombstone(id));
    // Each run only has time for one business, and its deadline passes
    // before that folder can be re-checked as empty.
    let clock = 0;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    const removeFromBucket = mocks.remove.getMockImplementation()!;
    mocks.remove.mockImplementation(async (paths: string[]) => {
      clock += 10;
      return removeFromBucket(paths);
    });

    const runs = [];
    for (let run = 0; run < 4; run++) {
      runs.push(await sweepScrubbedBusinessLogos(clock + 5));
    }

    expect(runs.map((run) => [run.removed, run.incomplete])).toEqual([
      [1, true],
      [1, true],
      [1, true],
      [0, false],
    ]);
    for (const id of ids) expect(bucket.get(id)).toEqual([]);
  });

  it("reports an unfinished sweep, and removes nothing, when the listing fails", async () => {
    installBucket({ [businessId(1)]: [{ name: "logo.png", id: "a" }] });
    mocks.rpc.mockResolvedValue({ data: null, error: { message: "offline" } });

    await expect(sweepScrubbedBusinessLogos(FAR_FUTURE)).resolves.toEqual({
      businesses: 0,
      removed: 0,
      failed: 1,
      incomplete: true,
    });
    expect(mocks.from).not.toHaveBeenCalled();
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it("treats a malformed listing as a failure", async () => {
    mocks.rpc.mockResolvedValue({ data: { business_id: businessId(1) }, error: null });

    await expect(sweepScrubbedBusinessLogos(FAR_FUTURE)).resolves.toEqual({
      businesses: 0,
      removed: 0,
      failed: 1,
      incomplete: true,
    });
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it("reports an unfinished sweep when its deadline has already passed", async () => {
    await expect(
      sweepScrubbedBusinessLogos(Date.now() - 1),
    ).resolves.toEqual({ businesses: 0, removed: 0, failed: 0, incomplete: true });
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(mocks.list).not.toHaveBeenCalled();
  });

  it("never throws", async () => {
    mocks.rpc.mockImplementation(() => {
      throw new Error("no database client");
    });

    await expect(sweepScrubbedBusinessLogos(FAR_FUTURE)).resolves.toEqual({
      businesses: 0,
      removed: 0,
      failed: 1,
      incomplete: true,
    });
  });
});

describe("settleWithin", () => {
  it("returns the work's result when it finishes in time", async () => {
    await expect(settleWithin(Promise.resolve("done"), 1_000, "late")).resolves.toBe(
      "done",
    );
  });

  it("returns the fallback when the work is too slow", async () => {
    vi.useFakeTimers();
    try {
      const result = settleWithin(new Promise<string>(() => undefined), 1_000, "late");
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(result).resolves.toBe("late");
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns the fallback instead of rejecting", async () => {
    await expect(
      settleWithin(Promise.reject(new Error("boom")), 1_000, "late"),
    ).resolves.toBe("late");
  });

  it("returns the fallback at once when there is no time left", async () => {
    await expect(settleWithin(Promise.resolve("done"), 0, "late")).resolves.toBe(
      "late",
    );
  });
});
