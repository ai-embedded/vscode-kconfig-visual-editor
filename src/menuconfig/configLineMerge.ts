
export interface UnknownBlock {

    texts: string[];

    anchor: number;

    precedingKnown: string[];
}

export interface ParsedSymbolLine {

    name: string;

    text: string;

    line: number;
}

const ASSIGN_RE = /^([A-Za-z0-9_-]+)\s*=/;
const NOT_SET_RE = /^#\s*([A-Za-z0-9_-]+)\s+is\s+not\s+set\s*$/;

export type LineEndingStyle = "lf" | "crlf" | "mixed";

export interface LineEndingProfile {
    style: LineEndingStyle;

    eol: "\n" | "\r\n";
}

export function detectLineEndings(content: string): LineEndingProfile {
    let crlf = 0;
    let lf = 0;
    for (let i = 0; i < content.length; i++) {
        if (content.charCodeAt(i) !== 10 /* \n */) { continue; }
        if (i > 0 && content.charCodeAt(i - 1) === 13 /* \r */) {
            crlf++;
        } else {
            lf++;
        }
    }
    if (crlf === 0 && lf === 0) {

        return { style: "lf", eol: "\n" };
    }
    if (crlf === 0) { return { style: "lf", eol: "\n" }; }
    if (lf === 0) { return { style: "crlf", eol: "\r\n" }; }
    if (crlf === lf) {

        return { style: "mixed", eol: "\n" };
    }
    return { style: "mixed", eol: crlf > lf ? "\r\n" : "\n" };
}

const BOM = "﻿";

function stripLeadingBom(content: string): string {
    return content.startsWith(BOM) ? content.slice(1) : content;
}

export function parseSymbolLines(content: string): ParsedSymbolLine[] {
    const out: ParsedSymbolLine[] = [];
    const lines = stripLeadingBom(content).split("\n");
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const assign = ASSIGN_RE.exec(line);
        if (assign) {
            out.push({ name: stripConfigPrefix(assign[1]), text: line, line: i + 1 });
            continue;
        }
        const notSet = NOT_SET_RE.exec(line);
        if (notSet) {
            out.push({ name: stripConfigPrefix(notSet[1]), text: line, line: i + 1 });
        }
    }
    return out;
}

function stripConfigPrefix(name: string): string {
    return name.startsWith("CONFIG_") ? name.slice("CONFIG_".length) : name;
}

function symbolNameOf(line: string): string | null {
    const assign = ASSIGN_RE.exec(line);
    if (assign) { return stripConfigPrefix(assign[1]); }
    const notSet = NOT_SET_RE.exec(line);
    if (notSet) { return stripConfigPrefix(notSet[1]); }
    return null;
}

export function collectUnknownBlocks(
    content: string,
    knownNames: Pick<ReadonlySet<string>, "has">
): UnknownBlock[] {

    const lines = stripLeadingBom(content).split("\n");
    const symbolNameAt = new Map<number, string>();
    for (let i = 0; i < lines.length; i++) {
        const name = symbolNameOf(lines[i]);
        if (name !== null) {
            symbolNameAt.set(i + 1, name);
        }
    }

    const isUnknownSymbol = (n: number): boolean => {
        const name = symbolNameAt.get(n);
        return name !== undefined && !knownNames.has(name);
    };
    const isKnownSymbol = (n: number): boolean => {
        const name = symbolNameAt.get(n);
        return name !== undefined && knownNames.has(name);
    };
    const isFiller = (n: number): boolean => {
        if (n < 1 || n > lines.length) { return false; }
        const text = lines[n - 1].trim();
        return text === "" || text.startsWith("#");
    };

    const blocks: UnknownBlock[] = [];
    const taken = new Set<number>();
    const knownSoFar: string[] = [];
    let scannedUntil = 0;

    for (let start = 1; start <= lines.length; start++) {
        if (taken.has(start) || !isUnknownSymbol(start)) { continue; }

        let head = start;
        while (head > 1 && isFiller(head - 1) && !taken.has(head - 1)) { head--; }

        let tail = start;
        while (tail < lines.length) {
            const next = tail + 1;
            if (isUnknownSymbol(next) || (isFiller(next) && !isKnownSymbol(next))) {
                tail = next;
            } else {
                break;
            }
        }

        while (tail > start && !isUnknownSymbol(tail)) { tail--; }

        while (scannedUntil + 1 < head) {
            scannedUntil++;
            const name = symbolNameAt.get(scannedUntil);
            if (name !== undefined && knownNames.has(name)) {
                knownSoFar.push(name);
            }
        }
        const precedingKnown = knownSoFar.slice();

        const texts: string[] = [];
        for (let n = head; n <= tail; n++) {
            taken.add(n);
            texts.push(lines[n - 1]);
        }
        blocks.push({ texts, anchor: head, precedingKnown });
    }
    return blocks;
}

export function insertUnknownBlocks(
    generated: string,
    blocks: readonly UnknownBlock[],
    eol: "\n" | "\r\n" = "\n"
): string {
    if (blocks.length === 0) { return generated; }

    const generatedLines = generated.length === 0 ? [] : generated.split("\n");
    const trailingBlank = generatedLines.length > 0 && generatedLines[generatedLines.length - 1] === "";
    const contentLines = trailingBlank ? generatedLines.slice(0, -1) : generatedLines.slice();

    const writtenAt = new Map<string, number>();
    contentLines.forEach((line, idx) => {
        const name = symbolNameOf(line);
        if (name !== null && !writtenAt.has(name)) { writtenAt.set(name, idx); }
    });

    const buckets = new Map<number, UnknownBlock[]>();
    const trailing: UnknownBlock[] = [];
    for (const block of blocks) {
        const after = anchorIndexAfter(block, writtenAt);
        const insertAt = after === -1 ? 0 : after + 1;
        if (insertAt >= 0 && insertAt <= contentLines.length) {
            const list = buckets.get(insertAt);
            if (list) {
                list.push(block);
            } else {
                buckets.set(insertAt, [block]);
            }
        } else {
            trailing.push(block);
        }
    }

    const result: { text: string; term: string }[] = [];
    const pushUnknown = (texts: readonly string[]): void => {
        for (const text of texts) {

            result.push({ text, term: "\n" });
        }
    };
    for (let i = 0; i <= contentLines.length; i++) {
        const bucket = buckets.get(i);
        if (bucket) {
            for (const block of bucket) {
                pushUnknown(block.texts);
            }
        }
        if (i === contentLines.length) { break; }
        result.push({ text: contentLines[i], term: eol });
    }

    for (const block of trailing) {
        pushUnknown(block.texts);
    }

    let out = "";
    for (const unit of result) { out += unit.text + unit.term; }

    if (!trailingBlank && result.length > 0) {
        out = out.slice(0, out.length - 1);
    }
    return out;
}

function anchorIndexAfter(block: UnknownBlock, writtenAt: ReadonlyMap<string, number>): number {
    for (let k = block.precedingKnown.length - 1; k >= 0; k--) {
        const idx = writtenAt.get(block.precedingKnown[k]);
        if (idx !== undefined) { return idx; }
    }
    return -1;
}
