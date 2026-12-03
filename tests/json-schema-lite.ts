// A checker for exactly the JSON Schema keywords schemas/release.schema.json uses, so the schema is exercised against the
// same fixtures as the runtime validator without a dependency. It refuses a keyword it does not implement: a schema that
// grows one fails here until this learns it, instead of silently validating nothing.

type Schema = { [k: string]: unknown };

const ANNOTATIONS = new Set(['$schema', '$id', 'title', 'description', '$defs', '$comment']);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

// The problems `value` has against `schema`; empty means it conforms. `root` resolves `#/$defs/...` references.
export function check(schema: Schema, value: unknown, root: Schema = schema, at = '$'): string[] {
  const problems: string[] = [];
  for (const key of Object.keys(schema)) {
    if (ANNOTATIONS.has(key)) continue;
    const want = schema[key];
    switch (key) {
      case '$ref': {
        const target = String(want)
          .replace(/^#\//, '')
          .split('/')
          .reduce<unknown>((node, part) => (isObject(node) ? node[part] : undefined), root);
        if (!isObject(target)) throw new Error(`unresolvable $ref ${String(want)}`);
        problems.push(...check(target, value, root, at));
        break;
      }
      case 'type': {
        const ok = want === 'string' ? typeof value === 'string' : want === 'integer' ? Number.isInteger(value) : want === 'array' ? Array.isArray(value) : want === 'object' ? isObject(value) : null;
        if (ok === null) throw new Error(`unsupported type ${String(want)}`);
        if (!ok) problems.push(`${at}: not a ${String(want)}`);
        break;
      }
      case 'const':
        if (value !== want) problems.push(`${at}: not ${JSON.stringify(want)}`);
        break;
      case 'pattern':
        if (typeof value === 'string' && !new RegExp(String(want)).test(value)) problems.push(`${at}: does not match ${String(want)}`);
        break;
      case 'minimum':
        if (typeof value === 'number' && value < Number(want)) problems.push(`${at}: below ${String(want)}`);
        break;
      case 'maximum':
        if (typeof value === 'number' && value > Number(want)) problems.push(`${at}: above ${String(want)}`);
        break;
      case 'minItems':
        if (Array.isArray(value) && value.length < Number(want)) problems.push(`${at}: fewer than ${String(want)} items`);
        break;
      case 'uniqueItems':
        if (want === true && Array.isArray(value) && new Set(value.map((v) => JSON.stringify(v))).size !== value.length) problems.push(`${at}: repeats an item`);
        break;
      case 'items':
        if (Array.isArray(value)) for (const [i, v] of value.entries()) problems.push(...check(want as Schema, v, root, `${at}[${i}]`));
        break;
      case 'required':
        if (isObject(value)) for (const k of want as string[]) if (!(k in value)) problems.push(`${at}.${k}: missing`);
        break;
      case 'properties':
        if (isObject(value)) for (const [k, sub] of Object.entries(want as Record<string, Schema>)) if (k in value) problems.push(...check(sub, value[k], root, `${at}.${k}`));
        break;
      case 'additionalProperties':
        if (want !== false) throw new Error('only additionalProperties: false is supported');
        if (isObject(value)) for (const k of Object.keys(value)) if (!Object.hasOwn((schema.properties ?? {}) as object, k)) problems.push(`${at}.${k}: not allowed`);
        break;
      default:
        throw new Error(`the schema checker does not implement the keyword "${key}"`);
    }
  }
  return problems;
}
