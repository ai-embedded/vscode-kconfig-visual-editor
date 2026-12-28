// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import { clampToRangeBounds, parseRangeBound, RangeBound } from "../../../../../menuconfig/rangeBounds";

export type CommittedInt = number | string;

export interface ClampResult {

  value: CommittedInt;

  clamped: boolean;
}

export interface StepResult {

  value: CommittedInt;

  changed: boolean;
}

function getBound(range: readonly RangeBound[] | undefined, index: 0 | 1): bigint | null {
  if (!range || range.length <= index) {
    return null;
  }
  return parseRangeBound(range[index]);
}

function boundAsNumber(bound: bigint | null, fallback: number): number {
  return bound === null ? fallback : Number(bound);
}

export function formatCommittedInt(bound: bigint): CommittedInt {
  const asNumber = Number(bound);
  if (!Number.isFinite(asNumber) || BigInt(asNumber) !== bound) {
    return bound.toString(10);
  }

  if (BigInt(asNumber.toString()) !== bound) {
    return bound.toString(10);
  }
  return asNumber;
}

export function parseCommittedInt(value: unknown): bigint | null {
  if (typeof value === "bigint") {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) && Number.isInteger(value) ? BigInt(value) : null;
  }
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (!/^[+-]?\d+$/.test(trimmed)) {
    return null;
  }
  try {
    return BigInt(trimmed);
  } catch {
    return null;
  }
}

export function toCommittedInt(raw: unknown, fallback: CommittedInt = 0): CommittedInt {
  if (typeof raw === "number") {

    return raw;
  }

  if (raw === "") {
    return "";
  }
  const exact = parseCommittedInt(raw);
  if (exact !== null) {
    return formatCommittedInt(exact);
  }

  const parsed = parseInt(String(raw ?? ""), 10);
  return Number.isNaN(parsed) ? fallback : parsed;
}

export function isSameCommittedInt(a: CommittedInt, b: CommittedInt): boolean {
  const exactA = parseCommittedInt(a);
  const exactB = parseCommittedInt(b);
  if (exactA !== null && exactB !== null) {
    return exactA === exactB;
  }
  return String(a) === String(b);
}

export function clampNumber(
  raw: string | number | null | undefined,
  range?: readonly RangeBound[]
): ClampResult | null {
  if (typeof raw === 'string' && raw.trim() === '') {
    return null;
  }
  const text = (raw?.toString()) || '0';
  const numValue = parseInt(text, 10);
  if (isNaN(numValue)) {
    return null;
  }

  const min = getBound(range, 0);
  const max = getBound(range, 1);

  const exact = parseCommittedInt(text);
  if (exact !== null) {

    if (min !== null && exact < min) {
      return { value: formatCommittedInt(exact), clamped: false };
    }
    if (max !== null && exact > max) {
      return { value: formatCommittedInt(exact), clamped: false };
    }

    return { value: formatCommittedInt(exact), clamped: false };
  }

  const minNumber = boundAsNumber(min, -Infinity);
  const maxNumber = boundAsNumber(max, Infinity);
  if (numValue < minNumber && min !== null) {
    return { value: formatCommittedInt(min), clamped: true };
  }
  if (numValue > maxNumber && max !== null) {
    return { value: formatCommittedInt(max), clamped: true };
  }
  return { value: numValue, clamped: false };
}

export function stepValue(current: CommittedInt, delta: number, range?: readonly RangeBound[]): StepResult {
  const exact = parseCommittedInt(current);
  if (exact !== null) {
    const next = clampToRangeBounds(exact + BigInt(Math.trunc(delta)), range);
    if (next === exact) {
      return { value: formatCommittedInt(exact), changed: false };
    }
    return { value: formatCommittedInt(next), changed: true };
  }

  const min = boundAsNumber(getBound(range, 0), -Infinity);
  const max = boundAsNumber(getBound(range, 1), Infinity);

  if (delta > 0 && (current as number) < max) {
    return { value: +current + delta, changed: true };
  }
  if (delta < 0 && (current as number) > min) {
    return { value: +current + delta, changed: true };
  }
  return { value: current, changed: false };
}
