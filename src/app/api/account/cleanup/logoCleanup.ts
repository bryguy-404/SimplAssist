import { supabaseAdmin } from "@/lib/supabase/admin";

// Widget logos are public files stored as `<business id>/logo.<ext>`. Account
// cleanup deletes the widget_configs row that points at them, but the files
// themselves stayed in storage (and stayed publicly reachable) forever.
//
// Everything here is best-effort: it never throws, it never waits longer
// than its deadline, and repeating it is harmless (an already-empty folder
// is simply nothing to do). A failure is logged and picked up again by the
// next run's sweep.

export const WIDGET_LOGO_BUCKET = "widget-logos";

const LIST_PAGE_SIZE = 100;
// A business folder normally holds one or two files. These bounds only stop
// a malformed folder from holding a cleanup run hostage.
const MAX_LISTINGS_PER_BUSINESS = 20;
// How many scrubbed businesses with leftover files one sweep asks for. The
// time budget normally ends a sweep long before this many are handled; the
// rest are simply offered again on the next run.
const SWEEP_BATCH_SIZE = 200;
const SWEEP_LISTING_RPC = "list_scrubbed_business_logo_folders";
const BUSINESS_LOOKUP_CHUNK = 100;

// Business ids are stored lowercase, and so are their folder names. Anything
// else in the bucket is not a business folder and is never touched.
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type LogoRemovalResult =
  | { ok: true; removed: number }
  | { ok: false; removed: number; reason: string };

export type LogoSweepResult = {
  /** Scrubbed businesses that still had a logo folder. */
  businesses: number;
  removed: number;
  failed: number;
  /**
   * True when work is known or likely to remain: the sweep ran out of time,
   * something failed, or there were more folders than one batch holds.
   */
  incomplete: boolean;
};

type StorageEntry = { name: string; id: string | null };

/**
 * Remove every stored logo file of one business. The caller must already
 * know the business has been permanently scrubbed.
 */
export async function removeBusinessLogoObjects(
  businessId: string,
  deadlineAt: number = Number.POSITIVE_INFINITY,
): Promise<LogoRemovalResult> {
  let removed = 0;
  try {
    if (!UUID_PATTERN.test(businessId)) {
      return { ok: false, removed, reason: "invalid business id" };
    }

    const bucket = supabaseAdmin.storage.from(WIDGET_LOGO_BUCKET);
    // Folders still to list, starting with the business's own. A logo is
    // normally a direct child; nested folders are walked so nothing is left.
    const folders = [businessId];
    let listings = 0;

    while (folders.length > 0) {
      const folder = folders[folders.length - 1];
      if (Date.now() >= deadlineAt) {
        return { ok: false, removed, reason: "deadline reached" };
      }
      if (listings >= MAX_LISTINGS_PER_BUSINESS) {
        return { ok: false, removed, reason: "too many listings" };
      }
      listings++;

      const { data, error } = await bucket.list(folder, {
        limit: LIST_PAGE_SIZE,
      });
      if (error) {
        return { ok: false, removed, reason: "list failed" };
      }

      const entries = ((data ?? []) as StorageEntry[]).filter(
        (entry) => typeof entry.name === "string" && entry.name.length > 0,
      );
      const files = entries.filter((entry) => entry.id !== null);
      const subfolders = entries.filter((entry) => entry.id === null);

      if (files.length > 0) {
        const paths = files.map((file) => `${folder}/${file.name}`);
        const { error: removeError } = await bucket.remove(paths);
        if (removeError) {
          return { ok: false, removed, reason: "remove failed" };
        }
        removed += paths.length;
        // List the same folder again: there may be more than one page.
        continue;
      }

      folders.pop();
      for (const subfolder of subfolders) {
        folders.push(`${folder}/${subfolder.name}`);
      }
    }

    return { ok: true, removed };
  } catch {
    return { ok: false, removed, reason: "unexpected error" };
  }
}

/**
 * Empty the logo folders of permanently scrubbed businesses that still have
 * files. This is what retries a removal that failed during an earlier run and
 * what clears logos of accounts deleted before logos were cleaned up at all.
 *
 * The database says which scrubbed businesses still have files (it can see
 * the storage index, so no walk through every live account's folder is
 * needed, however many there are). An emptied folder is not offered again,
 * so repeated runs always move forward, and the database hands the folders
 * out in random order so one that keeps failing cannot hold up the rest.
 *
 * A folder is only ever emptied when its business row is also positively
 * read here as a scrubbed tombstone. A failed listing or a failed lookup
 * leaves every file alone.
 */
export async function sweepScrubbedBusinessLogos(
  deadlineAt: number,
): Promise<LogoSweepResult> {
  const result: LogoSweepResult = {
    businesses: 0,
    removed: 0,
    failed: 0,
    incomplete: false,
  };

  try {
    if (Date.now() >= deadlineAt) {
      result.incomplete = true;
      return result;
    }

    const { data, error } = await supabaseAdmin.rpc(SWEEP_LISTING_RPC, {
      p_limit: SWEEP_BATCH_SIZE,
    });
    if (error || !Array.isArray(data)) {
      result.failed++;
      result.incomplete = true;
      return result;
    }

    const candidateIds = Array.from(
      new Set(
        (data as Array<Record<string, unknown>>)
          .map((row) => row?.business_id)
          .filter(
            (id): id is string =>
              typeof id === "string" && UUID_PATTERN.test(id),
          ),
      ),
    );
    // A full batch means there may be more than were offered.
    if (data.length >= SWEEP_BATCH_SIZE) result.incomplete = true;

    const confirmedIds = await readScrubbedBusinessIds(candidateIds);
    // Offered by the listing but not confirmed here: the lookup failed or
    // the two disagree. Those folders are left alone and reported.
    if (confirmedIds.length < candidateIds.length) result.incomplete = true;

    for (const businessId of confirmedIds) {
      if (Date.now() >= deadlineAt) {
        result.incomplete = true;
        break;
      }
      result.businesses++;
      const removal = await removeBusinessLogoObjects(businessId, deadlineAt);
      result.removed += removal.removed;
      if (!removal.ok) {
        result.failed++;
        // Its files are still there; the next run is offered it again.
        result.incomplete = true;
        console.error(
          `[cleanup] Logo removal failed for business ${businessId}: ${removal.reason}`,
        );
      }
    }
  } catch {
    result.failed++;
    result.incomplete = true;
  }

  return result;
}

async function readScrubbedBusinessIds(
  candidateIds: string[],
): Promise<string[]> {
  const scrubbed: string[] = [];

  for (let start = 0; start < candidateIds.length; start += BUSINESS_LOOKUP_CHUNK) {
    const chunk = candidateIds.slice(start, start + BUSINESS_LOOKUP_CHUNK);
    const { data, error } = await supabaseAdmin
      .from("businesses")
      .select("id, name, owner_id, deleted_at, cleanup_pii_scrubbed_at")
      .in("id", chunk);
    // A failed lookup proves nothing: leave every folder in this chunk alone.
    if (error || !Array.isArray(data)) continue;

    const requested = new Set(chunk);
    for (const row of data as Array<Record<string, unknown>>) {
      // Same test the database uses (business_is_scrubbed_tombstone): no
      // owner, deleted, and either stamped as scrubbed or carrying the
      // scrubbed name from before that stamp existed.
      if (
        typeof row.id === "string" &&
        requested.has(row.id) &&
        row.owner_id === null &&
        isNonEmptyString(row.deleted_at) &&
        (isNonEmptyString(row.cleanup_pii_scrubbed_at) ||
          row.name === "[deleted]")
      ) {
        scrubbed.push(row.id);
      }
    }
  }

  return scrubbed;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/**
 * Wait for best-effort work, but never longer than `timeoutMs`. The work is
 * left to finish on its own if it is slow; it must not reject.
 */
export async function settleWithin<T>(
  work: Promise<T>,
  timeoutMs: number,
  onTimeout: T,
): Promise<T> {
  if (timeoutMs <= 0) return onTimeout;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work.catch(() => onTimeout),
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(onTimeout), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
