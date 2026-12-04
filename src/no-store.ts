// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import type { Response } from 'express';

/**
 * `Cache-Control` for the admin downloads (CSV exports, the printable
 * statement). They carry customer data, and CDNs cache by file extension:
 * Cloudflare stores a `.csv` or `.pdf` answer even when the request was
 * authenticated, then serves it to the next caller of the same URL.
 */
export const NO_STORE = 'private, no-store';

/** Call first in the handler, so the refusals and errors it sends carry it too. */
export function noStore(res: Pick<Response, 'setHeader'>): void {
    res.setHeader('Cache-Control', NO_STORE);
}
