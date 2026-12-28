/*
 Licensed under the Apache License, Version 2.0 (the "License");
 you may not use this file except in compliance with the License.
 You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

 Unless required by applicable law or agreed to in writing, software
 distributed under the License is distributed on an "AS IS" BASIS,
 WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 See the License for the specific language governing permissions and
 limitations under the License.
*/

import { clampToRangeBounds, RangeBound } from "../../../../menuconfig/rangeBounds";

export const HEX_VALUE_PATTERN = /^0x[0-9a-fA-F]+$/;

export const HEX_INPUT_PATTERN = /^(?:0[xX])?[0-9a-fA-F]+$/;

export const DEFAULT_HEX_VALUE = "0x0";

export function parseHexToBigInt(raw: string | number | null | undefined): bigint | null {
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? BigInt(Math.trunc(raw)) : null;
  }
  const text = String(raw ?? "").trim();
  if (text === "") {
    return null;
  }
  const negative = text.startsWith("-");
  const body = negative ? text.slice(1) : text;
  const literal = body.startsWith("0x") || body.startsWith("0X") ? body : `0x${body}`;
  if (!HEX_INPUT_PATTERN.test(literal)) {
    return null;
  }
  try {
    const magnitude = BigInt(literal);
    return negative ? -magnitude : magnitude;
  } catch {
    return null;
  }
}

export interface HexNormalizeResult {

  value: string;

  valid: boolean;
}

export function normalizeHexInput(
  raw: string,
  previousValue: string | null | undefined
): HexNormalizeResult {
  let value = raw;

  if (!value.startsWith("0x") && !value.startsWith("0X")) {
    value = "0x" + value;
  }

  if (HEX_INPUT_PATTERN.test(value)) {

    return { value: `0x${value.slice(2)}`, valid: true };
  }

  return { value: previousValue ?? DEFAULT_HEX_VALUE, valid: false };
}

export interface HexClampResult {

  value: string;

  clamped: boolean;
}

export function isSameHexValue(a: string, b: string): boolean {
  const parsedA = parseHexToBigInt(a);
  const parsedB = parseHexToBigInt(b);
  if (parsedA !== null && parsedB !== null) {
    return parsedA === parsedB;
  }
  return a.toLowerCase() === b.toLowerCase();
}

export function clampHexValue(raw: string, _range?: readonly RangeBound[]): HexClampResult {
  const parsed = parseHexToBigInt(raw);
  if (parsed === null) {
    return { value: raw, clamped: false };
  }

  return { value: raw, clamped: false };
}

export interface HexStepResult {
  value: string;
  changed: boolean;
}

export function stepHexValue(raw: string, delta: number, range?: readonly RangeBound[]): HexStepResult {
  const current = parseHexToBigInt(raw);
  if (current === null) {
    return { value: raw, changed: false };
  }

  let next = clampToRangeBounds(current + BigInt(Math.trunc(delta)), range);
  if (next < 0n) {
    next = 0n;
  }

  if (next === current) {
    return { value: raw, changed: false };
  }
  return { value: `0x${next.toString(16)}`, changed: true };
}
