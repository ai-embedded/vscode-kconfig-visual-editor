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

export const COMPRESSED_PAYLOAD_ENCODING = "gzip+base64";

export function base64ToBytes(base64: string): Uint8Array {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
}

export async function gunzipToText(bytes: Uint8Array): Promise<string> {
    const ds = new DecompressionStream("gzip");
    const writer = ds.writable.getWriter();

    const writeDone = writer.write(bytes).then(() => writer.close());
    const text = await new Response(ds.readable as unknown as BodyInit).text();
    await writeDone;
    return text;
}

export async function decodePayloadChunks(encoding: unknown, data: unknown): Promise<unknown[] | null> {
    if (encoding !== COMPRESSED_PAYLOAD_ENCODING || typeof data !== "string" || data.length === 0) {
        return null;
    }
    try {
        const text = await gunzipToText(base64ToBytes(data));
        const parsed: unknown = JSON.parse(text);
        return Array.isArray(parsed) ? parsed : null;
    } catch {
        return null;
    }
}
