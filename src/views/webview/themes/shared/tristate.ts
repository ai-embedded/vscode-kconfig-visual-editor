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

export type TriValue = "y" | "m" | "n";

export function normalizeTriValue(value: any): TriValue {
  if (typeof value === "string") {
    const lower = value.toLowerCase();
    if (lower === "y" || lower === "m" || lower === "n") {
      return lower as TriValue;
    }
    if (lower === "true" || lower === "2") {
      return "y";
    }
    if (lower === "1") {
      return "m";
    }
    return "n";
  }
  if (typeof value === "number") {
    if (value >= 2) {
      return "y";
    }
    if (value === 1) {
      return "m";
    }
    return "n";
  }
  if (typeof value === "boolean") {
    return value ? "y" : "n";
  }
  return "n";
}

export function computeAllowedOptions(allowed?: Array<"n" | "m" | "y"> | null): TriValue[] {
  if (allowed && allowed.length > 0) {
    return allowed.map((item) => normalizeTriValue(item));
  }
  return ["n", "m", "y"];
}

export function ensureAllowed(value: TriValue, options: TriValue[]): TriValue {
  if (options.includes(value)) {
    return value;
  }
  return options[0] ?? "n";
}

export function nextValue(value: TriValue, options: TriValue[]): TriValue {
  if (options.length === 0) {
    return value;
  }
  const currentIndex = options.indexOf(value);
  if (currentIndex === -1) {
    return options[0];
  }
  const nextIndex = (currentIndex + 1) % options.length;
  return options[nextIndex];
}
