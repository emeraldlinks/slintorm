export interface FieldMeta {
  type: string;
  meta?: Record<string, string | boolean>;
}

export function tsTypeToSqlType(field: string | FieldMeta) {
  // If a FieldMeta object, extract the type
  const tsType = typeof field === "string" ? field : field.type;
  const t = tsType.toLowerCase().trim();

  if (t.includes("string")) return "TEXT";
  if (t.includes("number") || t.includes("int") || t.includes("float")) return "INTEGER";
  if (t.includes("boolean") || t.includes("bool")) return "BOOLEAN";
  if (t.includes("date") || t.includes("time")) return "DATETIME";

  // Unknown / invalid type: warn (CLI noise) instead of silently emitting TEXT.
  console.warn(`[slintorm] unknown/invalid type "${tsType}", defaulting to TEXT`);
  return "TEXT";
}
