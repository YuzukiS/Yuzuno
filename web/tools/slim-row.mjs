// A released executor's row as Core's slim Agent list gives it (YN-221 S3,
// core/src/workspace_listing.rs `slim`), made from its full row: only
// SLIM_FIELDS, its machine by id and name, and its lifecycle without its
// temporary directory or its route's credential, marked `listing: "slim"`.
// Kept equal to Core's by hand: a field Core keeps or drops there is kept or
// dropped here too.
export const SLIM_FIELDS = Object.freeze([
  "id", "name", "kind", "harness", "status", "color", "createdAt", "updatedAt", "closedAt", "disconnectedAt",
  "projectId", "releasedAt", "releasedBy", "rev", "lastSeq", "reviewedSeq", "pendingCount", "openQuestions",
  "unreadCount", "workSummary", "cwd",
]);

/** The slim row Core lists for `full`, an archived executor's full row; any other row is listed whole, as given. */
export function slimRow(full) {
  if (full.kind !== "executor" || full.executor?.state !== "archived") return full;
  const row = Object.fromEntries(SLIM_FIELDS.filter((field) => field in full).map((field) => [field, structuredClone(full[field])]));
  const machine = full.remote?.machine;
  if (machine) row.remote = { machine: { id: machine.id, name: machine.name } };
  if (full.executor) {
    const { tempDir: _tempDir, ...executor } = structuredClone(full.executor);
    if (executor.route && typeof executor.route === "object") {
      const { credential: _credential, ...route } = executor.route;
      executor.route = route;
    }
    row.executor = executor;
  }
  return { ...row, listing: "slim" };
}
