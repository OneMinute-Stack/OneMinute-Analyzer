import {canonical} from './store.js';
/** Provider wire schema; the executor still validates the original, stronger schema. */
export function openAIStrictSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const walk = (value: any): any => {
    if (Array.isArray(value)) return value.map(walk);
    if (!value || typeof value !== 'object') return value;
    const result: any = {};
    for (const [key, child] of Object.entries(value)) {
      if (key === 'const') {
        result.type = typeof child;
        result.enum = [child];
      } else result[key === 'oneOf' ? 'anyOf' : key] = walk(child);
    }
    if (result.type === 'object') {
      result.properties ??= {};
      result.required = Object.keys(result.properties);
      result.additionalProperties = false;
    }
    return result;
  };
  // Storage canonicalizes object keys. Normalize before deriving required arrays too.
  return JSON.parse(canonical(walk(JSON.parse(canonical(schema)))));
}
