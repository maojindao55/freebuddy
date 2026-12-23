type Fields = Record<string, unknown>;

function isRecord(value: unknown): value is Fields {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Controllers rebuild JSON view models from several stores, even on an unchanged onShow.
function sameValue(previous: unknown, next: unknown): boolean {
  if (previous === next) return true;
  if (Array.isArray(next)) {
    return Array.isArray(previous) && previous.length === next.length &&
      next.every((item, index) => sameValue(previous[index], item));
  }
  if (!isRecord(previous) || !isRecord(next)) return false;
  const keys = Object.keys(next);
  return keys.length === Object.keys(previous).length &&
    keys.every((key) => Object.prototype.hasOwnProperty.call(previous, key) && sameValue(previous[key], next[key]));
}

/**
 * WeChat updates page.data synchronously. Compare against it on every render, including
 * the first one after a resume. Patch form fields separately so a flag or picker change
 * doesn't write an unchanged value back into a native input. Replace changed lists as a unit.
 */
export function setChangedPageData(
  page: { data: object; setData(patch: Fields): void },
  next: object
): void {
  const patch: Fields = {};
  for (const [key, value] of Object.entries(next)) {
    const previous = (page.data as Fields)[key];
    if (previous === value) continue;
    if (isRecord(previous) && isRecord(value)) {
      const fields = Object.keys(value);
      if (fields.length === Object.keys(previous).length &&
          fields.every((field) => /^\w+$/.test(field) && Object.prototype.hasOwnProperty.call(previous, field))) {
        for (const field of fields) {
          if (!sameValue(previous[field], value[field])) patch[`${key}.${field}`] = value[field];
        }
        continue;
      }
    }
    if (!sameValue(previous, value)) {
      // Subsequent field patches must not mutate a controller-owned object.
      patch[key] = isRecord(value) ? { ...value } : value;
    }
  }
  if (Object.keys(patch).length) page.setData(patch);
}
