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

export function normalizeSearchKeyword(raw: string | null | undefined): string {
    const normalized = (raw ?? "").trim().toLowerCase();
    if (normalized.startsWith("config_") && normalized.length > "config_".length) {
        return normalized.slice("config_".length);
    }
    return normalized;
}

export function isSearchActive(raw: string | null | undefined): boolean {
    return normalizeSearchKeyword(raw).length > 0;
}

interface LowerSearchEntry {
    rawName: string | undefined;
    rawTitle: string | undefined;
    name: string;
    title: string;
}

const lowerSearchCache = new WeakMap<object, LowerSearchEntry>();

export function getMenuLowerSearchText(menu: { name?: string; title?: string }): {
    name: string;
    title: string;
} {
    const cached = lowerSearchCache.get(menu);
    if (cached && cached.rawName === menu.name && cached.rawTitle === menu.title) {
        return cached;
    }
    const entry: LowerSearchEntry = {
        rawName: menu.name,
        rawTitle: menu.title,
        name: menu.name ? menu.name.toLowerCase() : "",
        title: menu.title ? menu.title.toLowerCase() : "",
    };
    lowerSearchCache.set(menu, entry);
    return entry;
}
