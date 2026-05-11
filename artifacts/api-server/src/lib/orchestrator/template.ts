export class TemplateRenderError extends Error {
  constructor(
    message: string,
    public readonly varPath: string | null = null,
  ) {
    super(message);
    this.name = "TemplateRenderError";
  }
}

/**
 * Minimal strict `{{ var.path }}` renderer.
 *
 * Rules (mirroring §5.4 of the Symphony spec):
 * - Unknown variables MUST fail rendering.
 * - Filters are not supported; any `|` inside `{{ }}` fails rendering.
 * - Nested lookups via `.` are supported. Numeric path segments index arrays.
 * - Values that resolve to objects/arrays are JSON-stringified.
 * - Missing leaf values (undefined or null) fail rendering.
 */
export function render(
  template: string,
  variables: Record<string, unknown>,
): string {
  return template.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_match, expression) => {
    const expr = String(expression).trim();
    if (expr.includes("|")) {
      throw new TemplateRenderError(
        `template filters are not supported (in "${expr}")`,
        expr,
      );
    }
    const value = resolve(variables, expr);
    if (value === undefined || value === null) {
      throw new TemplateRenderError(
        `unknown or null template variable "${expr}"`,
        expr,
      );
    }
    if (typeof value === "string") return value;
    if (typeof value === "number" || typeof value === "boolean") return String(value);
    try {
      return JSON.stringify(value);
    } catch {
      throw new TemplateRenderError(
        `template variable "${expr}" is not serializable`,
        expr,
      );
    }
  });
}

function resolve(scope: Record<string, unknown>, expr: string): unknown {
  const parts = expr.split(".");
  let current: unknown = scope;
  for (const part of parts) {
    if (current === null || current === undefined) return undefined;
    if (Array.isArray(current)) {
      const idx = Number(part);
      if (!Number.isInteger(idx)) return undefined;
      current = current[idx];
      continue;
    }
    if (typeof current === "object") {
      const obj = current as Record<string, unknown>;
      if (!(part in obj)) return undefined;
      current = obj[part];
      continue;
    }
    return undefined;
  }
  return current;
}
