// The file-safe slug of a track-chain preset's display name. Mirrors the engine's
// slugForName (src/moshops/TrackPreset.h) so the mock saves "My Vox!" and "my vox" to the
// same file, as the engine does: ASCII letters lowercased, every run of anything outside
// a-z and 0-9 becomes one "-", none at either end, at most 59 characters. A name with
// nothing to keep ("!!!") gets "preset-" and eight hex digits of FNV-1a 32 over its UTF-8
// bytes. Empty only for a name that is empty after trim.
export function trackPresetSlug(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "";
  let slug = "";
  let pendingDash = false;
  for (const ch of trimmed) {
    const c = ch >= "A" && ch <= "Z" ? ch.toLowerCase() : ch;
    if ((c >= "a" && c <= "z") || (c >= "0" && c <= "9")) {
      if (pendingDash && slug) slug += "-";
      pendingDash = false;
      slug += c;
    } else {
      pendingDash = true;
    }
  }
  slug = slug.slice(0, 59).replace(/-+$/, "");
  if (slug) return slug;

  let hash = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(trimmed)) {
    hash ^= byte;
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return "preset-" + hash.toString(16).padStart(8, "0");
}
