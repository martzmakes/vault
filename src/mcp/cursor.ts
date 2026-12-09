// Stateless pagination cursors: base64url(JSON) of the offset plus the exact
// filters the page was issued for, so a cursor can never be replayed against
// a different query (that would silently return the wrong page).
export function encodeCursor(payload: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

export function decodeCursor(cursor: string, expected: Record<string, unknown>): { offset: number } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const obj = parsed as Record<string, unknown>;
  const offset = obj.offset;
  if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0) return null;
  for (const [key, value] of Object.entries(expected)) {
    if (JSON.stringify(obj[key] ?? null) !== JSON.stringify(value ?? null)) return null;
  }
  return { offset };
}
