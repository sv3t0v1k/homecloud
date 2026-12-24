// Match HomeCloud's positive PostgreSQL integer users.id across the private wire.
export function isAppendOwnerId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[1-9][0-9]{0,9}$/.test(value) &&
    Number(value) <= 2147483647
  );
}
