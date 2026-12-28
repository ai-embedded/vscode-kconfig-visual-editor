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

export type RangeBound = string;

const DEC_BOUND_RE = /^[+-]?\d+$/;

const HEX_BOUND_RE = /^[+-]?0[xX][0-9a-fA-F]+$/;

const DEC_DIGIT_RUN_RE = /^[0-9]+(_[0-9]+)*$/;
const HEX_DIGIT_RUN_RE = /^[0-9a-fA-F]+(_[0-9a-fA-F]+)*$/;

export function parseRangeBound(bound: unknown): bigint | null {
    if (typeof bound === "bigint") {
        return bound;
    }
    if (typeof bound === "number") {
        return Number.isFinite(bound) && Number.isInteger(bound) ? BigInt(bound) : null;
    }
    if (typeof bound !== "string") {
        return null;
    }
    const text = bound.trim();
    if (HEX_BOUND_RE.test(text)) {
        return parseSignedIntegerLiteral(text, 16);
    }
    if (DEC_BOUND_RE.test(text)) {
        return parseSignedIntegerLiteral(text, 10);
    }
    return null;
}

export function parseSignedIntegerLiteral(text: string, radix: 10 | 16): bigint | null {
    const trimmed = text.trim();
    const negative = trimmed.startsWith("-");
    const unsigned = negative || trimmed.startsWith("+") ? trimmed.slice(1) : trimmed;
    if (unsigned === "") {
        return null;
    }
    let literal: string;
    if (radix === 16) {
        const prefixed = unsigned.startsWith("0x") || unsigned.startsWith("0X");
        const digitsWithSep = prefixed ? unsigned.slice(2) : unsigned;

        const digits = prefixed && digitsWithSep.startsWith("_") ? digitsWithSep.slice(1) : digitsWithSep;
        if (!HEX_DIGIT_RUN_RE.test(digits)) {
            return null;
        }
        literal = `0x${digits.replace(/_/g, "")}`;
    } else {
        if (!DEC_DIGIT_RUN_RE.test(unsigned)) {
            return null;
        }
        literal = unsigned.replace(/_/g, "");
    }
    const magnitude = BigInt(literal);
    return negative ? -magnitude : magnitude;
}

export function parseSymbolValueLiteral(value: unknown, radix: 10 | 16): bigint | null {
    if (typeof value === "bigint") {
        return value;
    }
    if (typeof value === "number") {
        if (!Number.isFinite(value) || !Number.isInteger(value)) {
            return null;
        }
        return parseSignedIntegerLiteral(value.toString(), radix);
    }
    if (typeof value !== "string") {
        return null;
    }
    return parseSignedIntegerLiteral(value, radix);
}

export function formatRangeBound(value: bigint, radix: 10 | 16, digitCase: "lower" | "upper" = "lower"): RangeBound {
    const negative = value < 0n;
    const magnitude = negative ? -value : value;
    const digits = magnitude.toString(radix);
    const body = radix === 16 ? `0x${digitCase === "upper" ? digits.toUpperCase() : digits}` : digits;
    return negative ? `-${body}` : body;
}

export function rangeBoundToNumber(bound: unknown): number | undefined {
    const parsed = parseRangeBound(bound);
    return parsed === null ? undefined : Number(parsed);
}

export function clampToRangeBounds(value: bigint, range?: readonly RangeBound[] | null): bigint {
    if (!range || range.length === 0) {
        return value;
    }
    const min = parseRangeBound(range[0]);
    if (min !== null && value < min) {
        return min;
    }
    const max = range.length > 1 ? parseRangeBound(range[1]) : null;
    if (max !== null && value > max) {
        return max;
    }
    return value;
}
