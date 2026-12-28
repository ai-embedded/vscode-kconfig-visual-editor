/*
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *    http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { gzip, gzipSync } from "zlib";

import { COMPRESSED_PAYLOAD_ENCODING } from "./initialPayloadDecode";

export const COMPRESSION_MIN_BYTES = 8 * 1024;

export interface EncodedPayload {

    encoding: string | undefined;

    data: string;
    rawBytes: number;
    encodedBytes: number;
}

export function shouldCompressPayload(value: unknown): boolean {
    try {
        return JSON.stringify(value).length >= COMPRESSION_MIN_BYTES;
    } catch {
        return false;
    }
}

export function encodePayload(value: unknown): EncodedPayload {
    let json: string;
    try {
        json = JSON.stringify(value);
    } catch {
        return { encoding: undefined, data: "", rawBytes: 0, encodedBytes: 0 };
    }
    if (typeof json !== "string") {
        return { encoding: undefined, data: "", rawBytes: 0, encodedBytes: 0 };
    }
    const rawBytes = Buffer.byteLength(json, "utf8");
    if (rawBytes < COMPRESSION_MIN_BYTES) {
        return { encoding: undefined, data: "", rawBytes, encodedBytes: rawBytes };
    }
    const data = gzipSync(json).toString("base64");
    return {
        encoding: COMPRESSED_PAYLOAD_ENCODING,
        data,
        rawBytes,
        encodedBytes: data.length,
    };
}

export function encodePayloadAsync(value: unknown): Promise<EncodedPayload> {
    let json: string;
    try {
        json = JSON.stringify(value);
    } catch {
        return Promise.resolve({ encoding: undefined, data: "", rawBytes: 0, encodedBytes: 0 });
    }
    if (typeof json !== "string") {
        return Promise.resolve({ encoding: undefined, data: "", rawBytes: 0, encodedBytes: 0 });
    }
    const rawBuffer = Buffer.from(json, "utf8");
    const rawBytes = rawBuffer.length;
    if (rawBytes < COMPRESSION_MIN_BYTES) {
        return Promise.resolve({ encoding: undefined, data: "", rawBytes, encodedBytes: rawBytes });
    }
    return new Promise<EncodedPayload>((resolve) => {
        gzip(rawBuffer, { level: 1 }, (err, compressed) => {
            if (err || !compressed) {
                resolve({ encoding: undefined, data: "", rawBytes, encodedBytes: rawBytes });
                return;
            }
            const data = compressed.toString("base64");
            resolve({
                encoding: COMPRESSED_PAYLOAD_ENCODING,
                data,
                rawBytes,
                encodedBytes: data.length,
            });
        });
    });
}
