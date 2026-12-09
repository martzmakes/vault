// Content-type lookup for imported/exported vault files, by extension.
// Not exhaustive -- anything unrecognized falls back to application/octet-stream.
const CONTENT_TYPES: Record<string, string> = {
  md: "text/markdown; charset=utf-8",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  pdf: "application/pdf",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  wav: "audio/wav",
  mp4: "video/mp4",
  mov: "video/quicktime",
  json: "application/json",
  csv: "text/csv",
  txt: "text/plain; charset=utf-8",
  canvas: "application/json",
};

export function contentTypeFor(path: string): string {
  const match = /\.([A-Za-z0-9]+)$/.exec(path);
  const ext = match ? match[1]!.toLowerCase() : "";
  return CONTENT_TYPES[ext] ?? "application/octet-stream";
}
