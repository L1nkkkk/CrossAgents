// The current hub connection's stable identity, used to keep device-local metadata (such as
// which saved model IDs were confirmed against a catalog) apart between connections. The
// desktop bridge drives the value from hub.ts; a plain browser has the single "local" scope.
// Kept free of React and storage so pure modules and node tests can import it.

let scope = "local";

export function currentConnectionScope(): string {
  return scope;
}

export function setConnectionScope(next: string | undefined): void {
  const value = next?.trim();
  scope = value || "local";
}

/** Test seam: restores the default single-browser connection scope. */
export function resetConnectionScopeForTest(): void {
  scope = "local";
}
