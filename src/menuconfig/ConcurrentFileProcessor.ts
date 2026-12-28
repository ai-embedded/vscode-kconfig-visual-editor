// Copyright 2025 Kconfig VSCode Extension Contributors
//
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

import * as fs from "fs";
import { Logger } from "../logger/logger";

import { ABSENT_STAMP, stampOfStat } from "./ParsedTreeCache";

export interface ReadFileWithStampResult {
    content: string | null;
    stamp: string;
}

export class ConcurrentFileProcessor {
    private static readonly DEFAULT_CONCURRENCY_LIMIT = 100;  // 增加并发限制以提高性能
    private static readonly MAX_RETRIES = 3;

    private static readonly TRANSIENT_ERROR_CODES = new Set([
        "EMFILE", // 打开文件数达进程上限
        "ENFILE", // 系统级文件表满
        "EAGAIN", // 资源暂不可用
        "EBUSY",  // 资源忙（Windows 上文件被占用时常 translating 成这个）
        "EINTR",  // 系统调用被打断
    ]);

    private concurrencyLimit: number;

    private activeReads = 0;
    private readSlotWaiters: Array<(() => void) | undefined> = [];
    private readSlotWaitersHead = 0;

    constructor(concurrencyLimit: number = ConcurrentFileProcessor.DEFAULT_CONCURRENCY_LIMIT) {
        this.concurrencyLimit = concurrencyLimit;
    }

    public async readFileLimitedWithStamp(filePath: string): Promise<ReadFileWithStampResult> {
        await this.acquireReadSlot();
        try {
            for (let attempt = 0; ; attempt++) {
                try {
                    const handle = await fs.promises.open(filePath, "r");
                    try {
                        const stat = await handle.stat();
                        const content = await handle.readFile("utf8");

                        const stamp = stampOfStat(stat);
                        return { content, stamp };
                    } finally {
                        await handle.close();
                    }
                } catch (error) {
                    const code = (error as NodeJS.ErrnoException).code ?? "";
                    if (code === "ENOENT") {
                        return { content: null, stamp: ABSENT_STAMP };
                    }
                    if (!ConcurrentFileProcessor.TRANSIENT_ERROR_CODES.has(code)) {

                        Logger.error(
                            `[CONCURRENT_PROCESSOR] 读取文件失败（非瞬时错误 ${code}，不重试）: ${filePath}`,
                            error as Error
                        );
                        return { content: null, stamp: ABSENT_STAMP };
                    }
                    if (attempt >= ConcurrentFileProcessor.MAX_RETRIES) {
                        Logger.error(
                            `[CONCURRENT_PROCESSOR] 读取文件失败，已达最大重试次数: ${filePath}`,
                            error as Error
                        );
                        return { content: null, stamp: ABSENT_STAMP };
                    }
                    Logger.warn(
                        `[CONCURRENT_PROCESSOR] 瞬时错误(${code})，重试读取文件 ${filePath} (第 ${attempt + 1} 次)`
                    );

                    this.releaseReadSlot();
                    try {
                        await this.sleep(100 * (attempt + 1));
                    } finally {
                        await this.acquireReadSlot();
                    }
                    continue;
                }
            }
        } finally {
            this.releaseReadSlot();
        }
    }

    public async readFileLimited(filePath: string): Promise<string | null> {
        return (await this.readFileLimitedWithStamp(filePath)).content;
    }

    private acquireReadSlot(): Promise<void> {
        if (this.activeReads < this.concurrencyLimit) {
            this.activeReads++;
            return Promise.resolve();
        }
        return new Promise<void>(resolve => {
            this.readSlotWaiters.push(resolve);
        });
    }

    private releaseReadSlot(): void {
        if (this.readSlotWaitersHead < this.readSlotWaiters.length) {
            const next = this.readSlotWaiters[this.readSlotWaitersHead];
            this.readSlotWaiters[this.readSlotWaitersHead] = undefined;
            this.readSlotWaitersHead++;
            if (this.readSlotWaitersHead === this.readSlotWaiters.length) {
                this.readSlotWaiters.length = 0;
                this.readSlotWaitersHead = 0;
            } else if (
                this.readSlotWaitersHead >= 64 &&
                this.readSlotWaitersHead * 2 >= this.readSlotWaiters.length
            ) {
                this.readSlotWaiters = this.readSlotWaiters.slice(this.readSlotWaitersHead);
                this.readSlotWaitersHead = 0;
            }
            if (next) {
                next();
                return;
            }
        }
        this.activeReads--;
    }

    private sleep(ms: number): Promise<void> {
        return new Promise(resolve => setTimeout(resolve, ms));
    }
}
