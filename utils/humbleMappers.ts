import { isMigratedPlatformKey } from "./generic.ts";
import {
  Bundle,
  Category,
  Download as BundleDownload,
  DownloadStruct,
  Platform,
  SubProduct,
} from "../types/bundle.ts";
import { Download as TroveDownload, Trove } from "../types/trove.ts";

export interface CachedSignedMap {
  // subproductMachineName -> downloadKey -> encodedRelativePath -> signedUrl
  signedUrls: Record<string, Record<string, Record<string, string>>>;
  expiresAtMs: number;
}

export interface RawDownloadStruct {
  id?: string;
  arch?: string | null;
  fileSize?: number | null;
  md5?: string | null;
  sha1?: string | null;
  name?: string | null;
  size?: string | null;
  timestamp?: number | null;
  small?: number | null;
  uploadedAt?: string | null;
  externalLink?: string | null;
  url?: {
    web?: string | null;
    bittorrent?: string | null;
  } | null;
}

export interface RawPlatformDownload {
  id?: string;
  key?: string;
  desktopAppOnly?: boolean;
  downloadIdentifier?: string | null;
  downloadVersionNumber?: number | null;
  platform?: string;
  downloadStruct?: RawDownloadStruct[];
  updatedAt?: string | null;
  createdAt?: string | null;
}

export interface RawDownloadEntitlement {
  id?: string;
  title?: string;
  type?: string | null;
  publisher?: string | null;
  icon?: string | null;
  customCtaLabel?: string | null;
  customCtaUrl?: string | null;
  signedUrls?: unknown;
  downloads?: RawPlatformDownload[];
}

export interface RawKeyEntitlement {
  id?: string;
  title?: string;
  redeemedAt?: string | null;
  expired?: boolean;
  redemptionData?: Record<string, unknown> | null;
}

export interface RawLibraryItem {
  id: string;
  productEntitlementId?: string | null;
  title: string;
  subTitle?: string | null;
  itemType?: string | null;
  type?: string | null;
  deliveryMethods?: string[] | null;
  choiceDate?: string | null;
  releaseDate?: string | null;
  entitlements?: {
    keys?: RawKeyEntitlement[];
    downloads?: RawDownloadEntitlement[];
  };
}

export interface HumbleChoiceProduct {
  title: string;
  machineName?: string;
  publisher?: string;
  deliveryMethods?: string[];
}

export interface HumbleChoiceMonth {
  period: string;
  url: string;
  products: HumbleChoiceProduct[];
}

export function normalizeApiPlatform(raw?: string): Platform {
  const lower = raw?.toLowerCase();
  if (lower === "win") return Platform.Windows;
  if (lower === "osx") return Platform.MAC;
  return (lower ?? Platform.Other) as Platform;
}

export function slugifyMachineName(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "") || "item";
}

function inferPublisherFromBundleTitle(
  bundleTitle: string,
): string | undefined {
  const byMatch = bundleTitle.match(/\s+by\s+([^()[\]]+)$/i);
  return byMatch?.[1]?.trim() || undefined;
}

/**
 * Detects Next.js App Router soft-404 RSC Flight rows (e.g.
 * `E{"digest":"NEXT_HTTP_ERROR_FALLBACK;404"}` or `NEXT_NOT_FOUND`)
 * returned with HTTP 200 on `/home/library/<missing-or-legacy-key>`.
 */
export function isNextJsSoft404(rows: Map<string, unknown>): boolean {
  for (const [, val] of rows) {
    if (typeof val === "string") {
      if (
        val.includes("NEXT_HTTP_ERROR_FALLBACK;404") ||
        val.includes("NEXT_NOT_FOUND")
      ) {
        return true;
      }
    } else if (val && typeof val === "object") {
      const digest = (val as { digest?: unknown }).digest;
      if (
        typeof digest === "string" &&
        (digest.includes("NEXT_HTTP_ERROR_FALLBACK;404") ||
          digest.includes("NEXT_NOT_FOUND"))
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Extracts a valid 3-level `signedUrls` map (`subproductMachineName -> downloadKey -> relPath -> url`)
 * embedded inline on a `userLibraryItem` download entitlement, when present.
 */
export function extractInlineSignedUrls(
  raw: unknown,
): CachedSignedMap | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const candidateMap = rec.signedUrls && typeof rec.signedUrls === "object" &&
      !Array.isArray(rec.signedUrls)
    ? (rec.signedUrls as Record<string, unknown>)
    : rec;

  const validated: Record<string, Record<string, Record<string, string>>> = {};
  let urlCount = 0;

  for (const [subKey, dlGroup] of Object.entries(candidateMap)) {
    if (!dlGroup || typeof dlGroup !== "object" || Array.isArray(dlGroup)) {
      continue;
    }
    const subOut: Record<string, Record<string, string>> = {};
    for (
      const [dlKey, files] of Object.entries(dlGroup as Record<string, unknown>)
    ) {
      if (!files || typeof files !== "object" || Array.isArray(files)) continue;
      const filesOut: Record<string, string> = {};
      for (
        const [rel, signed] of Object.entries(files as Record<string, unknown>)
      ) {
        if (typeof signed === "string" && /^https?:\/\//i.test(signed)) {
          filesOut[rel] = signed;
          urlCount++;
        }
      }
      if (Object.keys(filesOut).length > 0) {
        subOut[dlKey] = filesOut;
      }
    }
    if (Object.keys(subOut).length > 0) {
      validated[subKey] = subOut;
    }
  }

  if (urlCount === 0) return undefined;

  const now = Date.now();
  const rawExp = typeof rec.expiresAt === "string"
    ? Date.parse(rec.expiresAt)
    : NaN;
  const expiresAtMs = Number.isFinite(rawExp) ? rawExp : now + 30 * 60_000;

  return { signedUrls: validated, expiresAtMs };
}

/**
 * Maps a Next.js `userLibraryItem` from `/home/library/<id>` into the canonical `Bundle` structure.
 */
export function convertLibraryItemToBundle(
  gameKey: string,
  item: RawLibraryItem,
  onInlineSignedUrls?: (entitlementId: string, rawSignedUrls: unknown) => void,
): Bundle {
  const inferredPublisher = inferPublisherFromBundleTitle(item.title);
  const subproducts: SubProduct[] = [];
  let earliestCreatedMs = Infinity;

  for (const ent of item.entitlements?.downloads ?? []) {
    if (ent.id && ent.signedUrls) {
      onInlineSignedUrls?.(ent.id, ent.signedUrls);
    }
    const rawDownloads = ent.downloads ?? [];
    const firstKey = rawDownloads[0]?.key ?? "";
    const derivedSubProductMachine = firstKey
      ? firstKey.replace(
        /_(ebook|audio|video|windows|win|mac|osx|linux|android|asmjs|comedy|other)$/i,
        "",
      )
      : slugifyMachineName(ent.title ?? ent.id ?? "item");

    const mappedDownloads: BundleDownload[] = [];
    for (const dl of rawDownloads) {
      for (const ts of [dl.createdAt, dl.updatedAt]) {
        if (ts) {
          const ms = Date.parse(ts);
          if (!isNaN(ms) && ms < earliestCreatedMs) earliestCreatedMs = ms;
        }
      }

      const mappedStructs: DownloadStruct[] = (dl.downloadStruct ?? []).map(
        (st) => ({
          sha1: st.sha1 ?? undefined,
          md5: st.md5 ?? undefined,
          name: st.name ?? undefined,
          human_size: st.size ?? "",
          file_size: st.fileSize ?? undefined,
          small: st.small ?? undefined,
          timestamp: st.timestamp ?? undefined,
          uploaded_at: st.uploadedAt ?? undefined,
          external_link: st.externalLink ??
            (!st.url?.web && ent.customCtaUrl ? ent.customCtaUrl : undefined),
          arch: st.arch ?? undefined,
          url: st.url?.web
            ? {
              web: st.url.web,
              ...(st.url.bittorrent ? { bittorrent: st.url.bittorrent } : {}),
            }
            : undefined,
        }),
      );

      if (mappedStructs.length === 0 && ent.customCtaUrl) {
        mappedStructs.push({
          name: ent.customCtaLabel || "External Link",
          human_size: "",
          external_link: ent.customCtaUrl,
        });
      }

      mappedDownloads.push({
        desktop_app_only: Boolean(dl.desktopAppOnly),
        machine_name: dl.key ?? derivedSubProductMachine,
        download_struct: mappedStructs,
        options_dict: null,
        download_identifier: dl.downloadIdentifier ?? null,
        platform: normalizeApiPlatform(dl.platform),
        download_version_number: dl.downloadVersionNumber ?? null,
      });
    }

    if (mappedDownloads.length === 0 && ent.customCtaUrl) {
      mappedDownloads.push({
        desktop_app_only: false,
        machine_name: derivedSubProductMachine,
        download_struct: [
          {
            name: ent.customCtaLabel || "External Link",
            human_size: "",
            external_link: ent.customCtaUrl,
          },
        ],
        options_dict: null,
        download_identifier: null,
        platform: Platform.Other,
        download_version_number: null,
      });
    }

    const pubName = ent.publisher || inferredPublisher || "";
    subproducts.push({
      entitlement_id: ent.id,
      machine_name: derivedSubProductMachine,
      url: "",
      downloads: mappedDownloads,
      library_family_name: null,
      payee: {
        human_name: pubName,
        machine_name: pubName ? slugifyMachineName(pubName) : "",
      },
      human_name: ent.title ?? derivedSubProductMachine,
      custom_download_page_box_css: null,
      custom_download_page_box_html: null,
      icon: ent.icon ?? null,
    });
  }

  const unredeemedKeyItems: { human_name: string }[] = [];
  for (const k of item.entitlements?.keys ?? []) {
    const rec = k.redemptionData ?? {};
    const hasKeyVal = Boolean(
      k.redeemedAt || rec.keyValue || rec.keyFormatted || rec.redeemed_key_val,
    );
    if (!hasKeyVal && !k.expired && k.title) {
      unredeemedKeyItems.push({ human_name: k.title });
    }
  }

  const createdIso = item.choiceDate ||
    item.releaseDate ||
    (Number.isFinite(earliestCreatedMs)
      ? new Date(earliestCreatedMs).toISOString()
      : "");
  const updatedIso = (item as unknown as { updatedAt?: string }).updatedAt ||
    undefined;
  const nowIso = new Date().toISOString();

  return {
    amount_spent: 0,
    product: {
      category: item.type === "subscriptioncontent" ||
          item.itemType === "entitlement-group"
        ? Category.Subscriptioncontent
        : Category.Bundle,
      machine_name: slugifyMachineName(item.title),
      empty_tpkds: unredeemedKeyItems,
      post_purchase_text: "",
      human_name: item.title,
      partial_gift_enabled: false,
    },
    gamekey: gameKey,
    uid: item.id,
    created: createdIso,
    ...(updatedIso ? { updated_at: updatedIso } : {}),
    synced_at: nowIso,
    missed_credit: null,
    subproducts,
    total_choices: 0,
    choices_remaining: 0,
    currency: null,
    is_giftee: false,
    claimed: true,
    total: 0,
    path_ids: [],
  };
}

/**
 * Retains legacy (non-UUID) `Bundle` entries from pre-migration cache when those
 * bundles have not yet been migrated to Humble's new library.
 */
export function mergeUnmigratedLegacyBundles(
  liveBundles: Bundle[],
  legacyCandidates: Bundle[],
  allLiveTitlesLower: ReadonlySet<string>,
): Bundle[] {
  if (legacyCandidates.length === 0) return [];

  const liveSubproductNames = new Set<string>();
  for (const lb of liveBundles) {
    for (const sp of lb.subproducts) {
      if (sp.downloads.length > 0 && sp.machine_name) {
        liveSubproductNames.add(sp.machine_name.toLowerCase());
      }
    }
  }

  const retained: Bundle[] = [];
  const seenGameKeys = new Set<string>();

  for (const legacy of legacyCandidates) {
    if (!legacy?.gamekey || isMigratedPlatformKey(legacy.gamekey)) continue;
    if (seenGameKeys.has(legacy.gamekey)) continue;
    seenGameKeys.add(legacy.gamekey);

    const titleLower = legacy.product?.human_name?.trim().toLowerCase() ?? "";
    if (titleLower && allLiveTitlesLower.has(titleLower)) {
      continue;
    }

    const dlSubproducts = (legacy.subproducts ?? []).filter(
      (sp) => sp.downloads && sp.downloads.length > 0 && sp.machine_name,
    );
    if (
      dlSubproducts.length >= 2 &&
      dlSubproducts.every((sp) =>
        liveSubproductNames.has(sp.machine_name.toLowerCase())
      )
    ) {
      continue;
    }

    retained.push(legacy);
  }

  return retained;
}

/**
 * Enriches migrated Next.js `Bundle` entries with historical metadata (`icon`, `payee`, `url`,
 * and `created` date) from legacy orders when Humble's migrated endpoint omits them.
 * Checks only fields that legacy records actually provide (avoiding full-catalog scans on every sync).
 */
export function enrichMigratedBundlesFromLegacy(
  liveBundles: Bundle[],
  legacyCandidates: Bundle[],
): boolean {
  if (liveBundles.length === 0 || legacyCandidates.length === 0) return false;

  const legacySubByMachine = new Map<string, SubProduct>();
  const legacyBundleByTitle = new Map<string, Bundle>();
  let anyLegacyHasUrl = false;
  let anyLegacyHasIcon = false;
  let anyLegacyHasPayee = false;

  for (const lb of legacyCandidates) {
    const titleKey = lb.product?.human_name?.trim().toLowerCase();
    if (titleKey) {
      const prev = legacyBundleByTitle.get(titleKey);
      if (
        !prev ||
        (lb.created &&
          (!prev.created ||
            Date.parse(lb.created) > Date.parse(prev.created)))
      ) {
        legacyBundleByTitle.set(titleKey, lb);
      }
    }
    for (const sp of lb.subproducts ?? []) {
      if (sp.url) anyLegacyHasUrl = true;
      if (sp.icon) anyLegacyHasIcon = true;
      if (sp.payee?.human_name) anyLegacyHasPayee = true;
      const keys = new Set<string>();
      if (sp.machine_name) keys.add(sp.machine_name.toLowerCase());
      for (const dl of sp.downloads ?? []) {
        if (dl.machine_name) {
          keys.add(
            dl.machine_name
              .replace(
                /_(ebook|audio|video|windows|win|mac|osx|linux|android|asmjs|comedy|other)$/i,
                "",
              )
              .toLowerCase(),
          );
        }
      }
      for (const k of keys) {
        if (!legacySubByMachine.has(k)) {
          legacySubByMachine.set(k, sp);
        }
      }
    }
  }

  let mutated = false;
  for (const bundle of liveBundles) {
    const titleKey = bundle.product?.human_name?.trim().toLowerCase();
    const matchedBundle = titleKey
      ? legacyBundleByTitle.get(titleKey)
      : undefined;
    if (
      matchedBundle?.created &&
      (!bundle.created ||
        bundle.created === "1970-01-01T00:00:00.000Z" ||
        Date.parse(matchedBundle.created) < Date.parse(bundle.created))
    ) {
      bundle.created = matchedBundle.created;
      mutated = true;
    }

    if (!anyLegacyHasIcon && !anyLegacyHasUrl && !anyLegacyHasPayee) continue;
    for (const sp of bundle.subproducts) {
      const legacySp = legacySubByMachine.get(sp.machine_name.toLowerCase());
      if (!legacySp) continue;
      if (anyLegacyHasIcon && !sp.icon && legacySp.icon) {
        sp.icon = legacySp.icon;
        mutated = true;
      }
      if (anyLegacyHasUrl && !sp.url && legacySp.url) {
        sp.url = legacySp.url;
        mutated = true;
      }
      if (
        anyLegacyHasPayee &&
        !sp.payee?.human_name &&
        legacySp.payee?.human_name
      ) {
        sp.payee = legacySp.payee;
        mutated = true;
      }
    }
  }
  return mutated;
}

/**
 * Converts Next.js `vaultItems` from `/home/library` into the `Trove[]` structure.
 */
export function convertVaultItemsToTroves(
  vaultItems: RawLibraryItem[],
): Trove[] {
  const troves: Trove[] = [];

  for (const item of vaultItems) {
    const cleanTitle = item.title
      .replace(/\s*\(subscriber_vault\)\s*$/i, "")
      .trim();

    for (const ent of item.entitlements?.downloads ?? []) {
      const subProductId = ent.id ?? slugifyMachineName(cleanTitle);
      const downloadsMap: Record<string, TroveDownload> = {};
      const platformCounts = new Map<string, number>();
      let dateAddedSec = 0;

      for (const dl of ent.downloads ?? []) {
        const rawPlatform = dl.platform?.toLowerCase();
        if (!rawPlatform) continue;
        const platform = normalizeApiPlatform(rawPlatform);
        const structs = (dl.downloadStruct ?? []).filter((s) => s?.url?.web);
        for (const st of structs) {
          const tsIso = st.uploadedAt ?? dl.updatedAt ?? dl.createdAt;
          const tsSec = tsIso ? Math.floor(Date.parse(tsIso) / 1000) : 0;
          if (
            !isNaN(tsSec) && tsSec > 0 &&
            (dateAddedSec === 0 || tsSec < dateAddedSec)
          ) {
            dateAddedSec = tsSec;
          }

          const count = platformCounts.get(platform) ?? 0;
          platformCounts.set(platform, count + 1);
          const mapKey = count === 0 ? platform : `${platform}_${count}`;
          downloadsMap[mapKey] = {
            uploaded_at: !isNaN(tsSec) ? tsSec : 0,
            name: st.name ?? "ZIP",
            url: {
              web: st.url!.web!,
              bittorrent: st.url!.bittorrent ?? "",
            },
            timestamp: st.timestamp ?? (!isNaN(tsSec) ? tsSec : 0),
            machine_name: dl.key ?? `${subProductId}_${mapKey}`,
            file_size: st.fileSize ?? 0,
            small: st.small ?? 0,
            size: st.size ?? "",
            md5: st.md5 ?? "",
            sha1: st.sha1 ?? undefined,
          };
        }
      }

      if (Object.keys(downloadsMap).length > 0) {
        troves.push({
          subProductId,
          machine_name: `${subProductId}_trove`,
          "hero-marketing-blurb": null,
          "hero-background-image": null,
          image: ent.icon ?? "",
          "human-name": cleanTitle,
          logo: null,
          "all-access": false,
          "trove-showcase-css": null,
          "youtube-link": null,
          "humble-original": true,
          developers: [],
          "background-color": null,
          "marketing-blurb": "",
          publishers: ent.publisher
            ? [{ "publisher-name": ent.publisher }]
            : null,
          downloads: downloadsMap as Trove["downloads"],
          "description-text": "",
          "date-added": dateAddedSec,
          "background-image": null,
          popularity: 0,
          "hero-character-image": null,
          "hero-game-logo": null,
          "carousel-content": { thumbnail: [], screenshot: [] },
          "date-ended": 0,
          trove_category: "general",
          "is-client-hero": null,
        });
      }
    }
  }

  return troves;
}

export function mapSubscriptionProducts(
  rawList: unknown[],
): HumbleChoiceProduct[] {
  const products: HumbleChoiceProduct[] = [];
  const seen = new Set<string>();
  for (const entry of rawList) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const title = typeof rec.title === "string"
      ? rec.title.trim()
      : typeof rec.human_name === "string"
      ? rec.human_name.trim()
      : "";
    if (!title || seen.has(title)) continue;
    seen.add(title);
    const machineName = typeof rec.machineName === "string"
      ? rec.machineName
      : typeof rec.machine_name === "string"
      ? rec.machine_name
      : undefined;
    const publisher = typeof rec.publisher === "string"
      ? rec.publisher
      : undefined;
    const deliveryMethods = Array.isArray(rec.deliveryMethods)
      ? rec.deliveryMethods.filter((m): m is string => typeof m === "string")
      : undefined;
    products.push({
      title,
      ...(machineName ? { machineName } : {}),
      ...(publisher ? { publisher } : {}),
      ...(deliveryMethods?.length ? { deliveryMethods } : {}),
    });
  }
  return products;
}
