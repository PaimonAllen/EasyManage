import { readResponse } from "./client";

const BASE = "/api/v1/platform/branding";

export type BrandSlot = "logo" | "title";
export type BrandImages = Record<BrandSlot, string | null>;
export const MAX_BRAND_IMAGE_BYTES = 5 * 1024 * 1024;

export async function fetchBrandImages(signal: AbortSignal): Promise<BrandImages> {
  return readResponse(await fetch(BASE, { cache: "no-store", signal }));
}

export function brandImageUrl(slot: BrandSlot, version: string): string {
  return BASE + "/" + slot + "?v=" + encodeURIComponent(version);
}

export async function saveBrandImage(slot: BrandSlot, file?: File): Promise<string | null> {
  const { version } = await readResponse<{ version: string | null }>(await fetch(BASE + "/" + slot, {
    method: file ? "PUT" : "DELETE",
    headers: file ? { "Content-Type": "application/octet-stream" } : undefined,
    body: file,
    cache: "no-store",
    signal: AbortSignal.timeout(20_000),
  }));
  return version;
}
