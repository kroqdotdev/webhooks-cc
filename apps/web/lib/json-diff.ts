export type DiffType = "added" | "removed" | "changed" | "unchanged";

export interface DiffEntry {
  path: string;
  type: DiffType;
  leftValue?: unknown;
  rightValue?: unknown;
}

/**
 * Computes a flat list of diff entries between two JSON values.
 * Returns entries for every leaf, annotated with their diff type.
 */
export function computeJsonDiff(left: unknown, right: unknown): DiffEntry[] {
  const entries: DiffEntry[] = [];
  walk(left, right, "", entries);
  return entries;
}

function walk(left: unknown, right: unknown, path: string, entries: DiffEntry[]): void {
  const leftType = classify(left);
  const rightType = classify(right);

  // Different structural types
  if (leftType !== rightType) {
    entries.push({ path, type: "changed", leftValue: left, rightValue: right });
    return;
  }

  // Both objects
  if (leftType === "object" && rightType === "object") {
    const leftObj = left as Record<string, unknown>;
    const rightObj = right as Record<string, unknown>;
    const allKeys = new Set([...Object.keys(leftObj), ...Object.keys(rightObj)]);

    for (const key of allKeys) {
      const childPath = path ? `${path}.${key}` : key;
      const inLeft = Object.prototype.hasOwnProperty.call(leftObj, key);
      const inRight = Object.prototype.hasOwnProperty.call(rightObj, key);

      if (inLeft && !inRight) {
        entries.push({ path: childPath, type: "removed", leftValue: leftObj[key] });
      } else if (!inLeft && inRight) {
        entries.push({ path: childPath, type: "added", rightValue: rightObj[key] });
      } else {
        walk(leftObj[key], rightObj[key], childPath, entries);
      }
    }
    return;
  }

  // Both arrays
  if (leftType === "array" && rightType === "array") {
    const leftArr = left as unknown[];
    const rightArr = right as unknown[];
    const maxLen = Math.max(leftArr.length, rightArr.length);

    for (let i = 0; i < maxLen; i++) {
      const childPath = `${path}[${i}]`;
      if (i >= leftArr.length) {
        entries.push({ path: childPath, type: "added", rightValue: rightArr[i] });
      } else if (i >= rightArr.length) {
        entries.push({ path: childPath, type: "removed", leftValue: leftArr[i] });
      } else {
        walk(leftArr[i], rightArr[i], childPath, entries);
      }
    }
    return;
  }

  // Primitives
  if (left === right) {
    entries.push({ path, type: "unchanged", leftValue: left, rightValue: right });
  } else {
    entries.push({ path, type: "changed", leftValue: left, rightValue: right });
  }
}

function classify(value: unknown): "null" | "array" | "object" | "primitive" {
  if (value === null || value === undefined) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "object") return "object";
  return "primitive";
}
