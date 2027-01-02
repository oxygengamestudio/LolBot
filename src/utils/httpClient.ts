import http from 'http';
import https from 'https';
import zlib from 'zlib';
import { createWriteStream } from 'fs';
import { unlink } from 'fs/promises';
import type { IncomingHttpHeaders, IncomingMessage, RequestOptions } from 'http';
import { Writable } from 'stream';
import { finished, pipeline } from 'stream/promises';
import { assertHttpsUrlAllowed, sanitizeUrlForLogs } from './networkSafety.js';

export interface HttpRequestOptions {
    url: string;
    method?: 'GET' | 'POST';
    headers?: Record<string, string>;
    body?: string;
    allowedDomains: readonly string[];
    timeoutMs?: number;
    maxRedirects?: number;
    maxBytes?: number;
    responseType?: 'text' | 'buffer' | 'none';
    decompress?: boolean;
    signal?: AbortSignal;
}

export interface HttpResponse<TBody extends string | Buffer | null> {
    statusCode: number;
    headers: IncomingHttpHeaders;
    body: TBody;
    finalUrl: string;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_REDIRECTS = 5;
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;

function createDecoder(res: IncomingMessage) {
    const encoding = String(res.headers['content-encoding'] ?? '').toLowerCase();
    if (encoding.includes('br')) {
        return zlib.createBrotliDecompress();
    }
    if (encoding.includes('gzip')) {
        return zlib.createGunzip();
    }
    if (encoding.includes('deflate')) {
        return zlib.createInflate();
    }
}

export function httpRequest(options: HttpRequestOptions & { responseType: 'none' }): Promise<HttpResponse<null>>;
export function httpRequest(options: HttpRequestOptions & { responseType: 'buffer' }): Promise<HttpResponse<Buffer>>;
export function httpRequest(options: HttpRequestOptions & { responseType?: 'text' }): Promise<HttpResponse<string>>;
export async function httpRequest(
    options: HttpRequestOptions
): Promise<HttpResponse<string | Buffer | null>> {
    const {
        url,
        method = 'GET',
        headers = {},
        body,
        allowedDomains,
        timeoutMs = DEFAULT_TIMEOUT_MS,
        maxRedirects = DEFAULT_MAX_REDIRECTS,
        maxBytes = DEFAULT_MAX_BYTES,
        responseType = 'text',
        decompress = true,
        signal,
    } = options;

    return requestInternal(
        {
            url,
            method,
            headers,
            body,
            allowedDomains,
            timeoutMs,
            maxRedirects,
            maxBytes,
            responseType,
            decompress,
            signal,
        },
        0
    );
}

async function requestInternal(
    options: Required<Omit<HttpRequestOptions, 'headers' | 'body' | 'method' | 'timeoutMs' | 'maxRedirects' | 'maxBytes' | 'responseType' | 'decompress' | 'signal'>> &
        Pick<HttpRequestOptions, 'headers' | 'body' | 'method' | 'timeoutMs' | 'maxRedirects' | 'maxBytes' | 'responseType' | 'decompress' | 'signal'>,
    redirectCount: number
): Promise<HttpResponse<string | Buffer | null>> {
    const {
        url,
        method = 'GET',
        headers = {},
        body,
        allowedDomains,
        timeoutMs = DEFAULT_TIMEOUT_MS,
        maxRedirects = DEFAULT_MAX_REDIRECTS,
        maxBytes = DEFAULT_MAX_BYTES,
        responseType = 'text',
        decompress = true,
        signal,
    } = options;

    if (redirectCount > maxRedirects) {
        throw new Error(`Too many redirects for ${sanitizeUrlForLogs(url)}`);
    }

    const parsed = assertHttpsUrlAllowed(url, allowedDomains);
    const transport = parsed.protocol === 'https:' ? https : http;
    const requestOptions: RequestOptions = {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port ? Number(parsed.port) : undefined,
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers,
    };

    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            const error = new Error('HTTP request aborted');
            error.name = 'AbortError';
            reject(error);
            return;
        }

        let settled = false;
        let bodyStream: IncomingMessage | Writable | undefined;
        const finishResolve = (value: HttpResponse<string | Buffer | null>) => {
            if (settled) return;
            settled = true;
            signal?.removeEventListener('abort', onAbort);
            resolve(value);
        };
        const finishReject = (error: unknown) => {
            if (settled) return;
            settled = true;
            signal?.removeEventListener('abort', onAbort);
            reject(error);
        };
        const req = transport.request(requestOptions, (res) => {
            if (settled) {
                res.destroy();
                return;
            }
            const statusCode = res.statusCode ?? 0;

            if (statusCode >= 300 && statusCode < 400 && res.headers.location) {
                const redirectUrl = URL.parse(res.headers.location, parsed)?.href;
                if (!redirectUrl) {
                    finishReject(new Error('Invalid HTTP redirect URL'));
                    res.destroy();
                    return;
                }
                res.resume();

                const shouldSwitchToGet =
                    statusCode === 303 || ((statusCode === 301 || statusCode === 302) && method === 'POST');
                const nextMethod = shouldSwitchToGet ? 'GET' : method;
                const nextHeaders = { ...headers };
                const nextBody = shouldSwitchToGet ? undefined : body;

                if (shouldSwitchToGet) {
                    delete nextHeaders['Content-Length'];
                    delete nextHeaders['Content-Type'];
                }

                requestInternal(
                    {
                        url: redirectUrl,
                        method: nextMethod,
                        headers: nextHeaders,
                        body: nextBody,
                        allowedDomains,
                        timeoutMs,
                        maxRedirects,
                        maxBytes,
                        responseType,
                        decompress,
                        signal,
                    },
                    redirectCount + 1
                )
                    .then(finishResolve)
                    .catch(finishReject);
                return;
            }

            if (statusCode < 200 || statusCode >= 300) {
                res.resume();
                finishReject(new Error(`HTTP ${statusCode} from ${sanitizeUrlForLogs(url)}`));
                return;
            }

            if (responseType === 'none') {
                res.destroy();
                finishResolve({
                    statusCode,
                    headers: res.headers,
                    body: null,
                    finalUrl: parsed.toString(),
                });
                return;
            }

            const decoder = decompress ? createDecoder(res) : undefined;
            const chunks: Buffer[] = [];
            let totalBytes = 0;

            const append = (chunk: Buffer) => {
                totalBytes += chunk.length;
                if (totalBytes > maxBytes) {
                    return new Error(`Response too large for ${sanitizeUrlForLogs(url)}`);
                }
                chunks.push(chunk);
            };

            let reading: Promise<void>;
            if (decoder) {
                bodyStream = new Writable({
                    write(chunk: Buffer, _encoding, done) {
                        done(append(chunk));
                    },
                });
                reading = pipeline(res, decoder, bodyStream);
            } else {
                bodyStream = res;
                const onData = (chunk: Buffer | string) => {
                    const error = append(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
                    if (error) cancel(error);
                };
                res.on('data', onData);
                reading = finished(res, { cleanup: true }).finally(() => res.off('data', onData));
            }

            reading.then(() => {
                if (settled) return;
                const buffer = Buffer.concat(chunks);
                finishResolve({
                    statusCode,
                    headers: res.headers,
                    body: responseType === 'buffer' ? buffer : buffer.toString('utf8'),
                    finalUrl: parsed.toString(),
                });
            }).catch(finishReject);
        });

        const cancel = (error: Error) => {
            if (settled) return;
            finishReject(error);
            // The HTTP request can already be complete while zlib is still producing output.
            if (bodyStream) bodyStream.destroy(error);
            else req.destroy();
        };
        const onAbort = () => {
            const error = new Error('HTTP request aborted');
            error.name = 'AbortError';
            cancel(error);
        };
        signal?.addEventListener('abort', onAbort, { once: true });

        req.setTimeout(timeoutMs, () => {
            // A discarded redirect or error body may still be draining after settlement.
            if (settled) {
                req.destroy();
                return;
            }
            cancel(new Error(`Request timeout after ${timeoutMs}ms for ${sanitizeUrlForLogs(url)}`));
        });
        req.on('error', cancel);

        if (body) {
            req.write(body);
        }

        req.end();
    });
}

export async function downloadFile(
    url: string,
    destination: string,
    allowedDomains: readonly string[],
    timeoutMs: number = DEFAULT_TIMEOUT_MS,
    maxRedirects: number = DEFAULT_MAX_REDIRECTS
): Promise<void> {
    await downloadFileInternal(url, destination, allowedDomains, timeoutMs, maxRedirects, 0);
}

async function downloadFileInternal(
    url: string,
    destination: string,
    allowedDomains: readonly string[],
    timeoutMs: number,
    maxRedirects: number,
    redirectCount: number
): Promise<void> {
    if (redirectCount > maxRedirects) {
        throw new Error(`Too many redirects for ${sanitizeUrlForLogs(url)}`);
    }

    const parsed = assertHttpsUrlAllowed(url, allowedDomains);
    const requestOptions: RequestOptions = {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port ? Number(parsed.port) : undefined,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'GET',
        headers: {
            'User-Agent': 'LolBot/1.0',
        },
    };

    await new Promise<void>((resolve, reject) => {
        const req = https.request(requestOptions, async (res) => {
            try {
                const statusCode = res.statusCode ?? 0;
                if (statusCode >= 300 && statusCode < 400 && res.headers.location) {
                    const redirectUrl = new URL(res.headers.location, parsed).toString();
                    res.resume();
                    await downloadFileInternal(
                        redirectUrl,
                        destination,
                        allowedDomains,
                        timeoutMs,
                        maxRedirects,
                        redirectCount + 1
                    );
                    resolve();
                    return;
                }

                if (statusCode !== 200) {
                    res.resume();
                    reject(new Error(`HTTP ${statusCode} from ${sanitizeUrlForLogs(url)}`));
                    return;
                }

                const fileStream = createWriteStream(destination);
                await pipeline(res, fileStream);
                resolve();
            } catch (error) {
                await unlink(destination).catch(() => undefined);
                reject(error);
            }
        });

        req.setTimeout(timeoutMs, () => {
            req.destroy(new Error(`Request timeout after ${timeoutMs}ms for ${sanitizeUrlForLogs(url)}`));
        });
        req.on('error', reject);
        req.end();
    });
}
