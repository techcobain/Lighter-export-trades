// Lighter exports have a per-request cap, so complete history is fetched in ranges.
const LighterTradeExport = (() => {
    const GENESIS_MS = Date.UTC(2025, 0, 17);
    const MAX_WINDOW_MS = 365 * 24 * 60 * 60 * 1000;
    const FUNDING_WINDOW_MS = 90 * 24 * 60 * 60 * 1000;
    const WALLET_DELAY_MS = 1000;
    const REQUEST_DELAY_MS = 3500;
    const MAX_RETRIES = 5;

    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

    const FUNDING_EXPORT_CAP = 30000;
    const dateSeconds = text => Math.floor(Date.parse(`${text.replace(' UTC', '').replace(' ', 'T')}Z`) / 1000);

    const fundingKey = row => JSON.stringify([row.market, row.side, row.datetime_utc]);
    const rawFundingKey = row => JSON.stringify([row.Market, row.Side, row.Date]);

    function fetchTrades(options) {
        return fetchData(options, {
            type: 'trade', label: 'trade', plural: 'trades', raw: 'raw_trades',
            maxWindow: MAX_WINDOW_MS,
            key: row => String(row.trade_id), rawKey: row => String(row['Trade ID']),
        });
    }

    function fetchFundings(options) {
        return fetchData(options, {
            type: 'funding', label: 'funding', plural: 'fundings', raw: 'raw_fundings',
            maxWindow: FUNDING_WINDOW_MS,
            sides: ['all'],
            key: fundingKey, rawKey: rawFundingKey,
        });
    }

    async function fetchData({ apiBase, authToken, accountIndex,
        fromTimestamp = null, toTimestamp = null, onProgress = () => {} }, config) {
        const start = Math.max(fromTimestamp ?? GENESIS_MS, GENESIS_MS);
        const end = Math.min(toTimestamp ?? Date.now(), Date.now());
        if (!Number.isFinite(start) || !Number.isFinite(end)) {
            throw new Error(`Invalid ${config.label} export date range`);
        }
        if (start > end) return { [config.plural]: [], [config.raw]: [] };

        const recordsByKey = new Map();
        const rawByKey = new Map();
        let requestCount = 0;
        let perpSymbols = null;

        async function requestJSON(url, options, allowEmptyExport = false) {
            for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
                const response = await fetch(url, options);
                if ((response.status === 429 || response.status === 405) && attempt < MAX_RETRIES) {
                    const retryAfter = Number(response.headers.get('Retry-After'));
                    const delay = retryAfter > 0 ? retryAfter * 1000 : 15000;
                    onProgress(`Account #${accountIndex}: Rate limited, waiting ${Math.ceil(delay / 1000)}s...`);
                    await wait(delay);
                    continue;
                }
                if (!response.ok) {
                    // Lighter uses this specific error for a valid range with no records.
                    if (allowEmptyExport && response.status === 400) {
                        const data = await response.json();
                        if (data.code === 22504) return data;
                    }
                    if (url === `/api/process-${config.plural}-export`) {
                        // These messages are sanitized by our server; upstream messages remain hidden.
                        const data = await response.json().catch(() => null);
                        if (typeof data?.detail === 'string' && data.detail.length <= 200) {
                            throw new Error(data.detail);
                        }
                    }
                    // Never expose API messages that could include credentials or signed URLs.
                    throw new Error(`${config.label} export failed (HTTP ${response.status}). Please try again.`);
                }
                return response.json();
            }
        }

        async function fetchRange(rangeStart, rangeEnd, side) {
            if (requestCount > 0) await wait(REQUEST_DELAY_MS);
            requestCount++;
            const dates = [rangeStart, rangeEnd].map(ms => new Date(ms).toISOString().slice(0, 10));
            onProgress(`Account #${accountIndex}: Exporting ${dates[0]} to ${dates[1]} (${recordsByKey.size} ${config.plural} fetched)...`);
            const params = new URLSearchParams({
                account_index: accountIndex,
                type: config.type,
                aggregate: 'false',
                start_timestamp: rangeStart,
                end_timestamp: rangeEnd,
            });
            if (side) params.set('side', side);
            const exported = await requestJSON(`${apiBase}/api/v1/export?${params}`, {
                headers: { Authorization: authToken },
            }, true);
            if (exported.code === 22504) return;  // No records in this range.
            if (exported.code !== 200 || !exported.data_url) {
                throw new Error(`Lighter could not create the ${config.label} export. Please try again.`);
            }

            onProgress(`Account #${accountIndex}: Downloading and processing export...`);
            const processed = await requestJSON(`/api/process-${config.plural}-export`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ data_url: exported.data_url }),
            });
            if (!processed.success) throw new Error(`${config.label} export processing failed.`);
            if (processed.limit_reached) {
                // Overlap boundaries and deduplicate keys to preserve boundary records.
                const middle = Math.floor((rangeStart + rangeEnd) / 2);
                if (middle <= rangeStart || middle >= rangeEnd) {
                    throw new Error(`Too many ${config.plural} in a single millisecond to export completely.`);
                }
                await fetchRange(rangeStart, middle, side);
                await fetchRange(middle, rangeEnd, side);
                return;
            }
            if (!Array.isArray(processed[config.plural]) || !Array.isArray(processed[config.raw])
                || processed[config.plural].length !== processed[config.raw].length) {
                throw new Error(`Incomplete ${config.label} export response.`);
            }
            if (config.type === 'funding') {
                // Lighter can serve a cached funding file built for a different start, so keep only this range.
                const [first, last] = [Math.floor(rangeStart / 1000), Math.floor(rangeEnd / 1000)];
                const inRange = seconds => seconds >= first && seconds <= last;
                const rows = processed[config.raw].filter(row => inRange(dateSeconds(row.Date)));
                processed[config.plural].filter(record => inRange(dateSeconds(record.datetime_utc))).forEach(record => recordsByKey.set(config.key(record), record));
                rows.forEach(row => rawByKey.set(config.rawKey(row), row));
                await fillFundingGap(first, last, rows, processed[config.raw].length >= FUNDING_EXPORT_CAP);
                return;
            }
            for (const record of processed[config.plural]) recordsByKey.set(config.key(record), record);
            for (const row of processed[config.raw]) rawByKey.set(config.rawKey(row), row);
        }

        async function positionFundings(params) {
            const query = new URLSearchParams({ account_index: accountIndex, limit: 100, side: 'all', ...params });
            await wait(WALLET_DELAY_MS);
            const data = await requestJSON(`${apiBase}/api/v1/positionFunding?${query}`, { headers: { Authorization: authToken } });
            if (data.code !== 200 || !Array.isArray(data.position_fundings)) {
                throw new Error('Lighter could not return funding history. Please try again.');
            }
            return data;
        }

        // The funding export silently stops at 30,000 rows (newest first) and can be a cached file
        // for a later start. Check the range before the earliest exported payment and fill it from
        // the paginated funding history only when it holds payments.
        async function fillFundingGap(first, last, rows, capped) {
            const earliest = rows.reduce((min, row) => Math.min(min, dateSeconds(row.Date)), last + 1);
            if (earliest <= first && !capped) return;
            const end = Math.min(Math.max(earliest, first + 1), last + 1);
            if (!capped && earliest - 1 > first) {
                const probe = await positionFundings({ start_timestamp: first, end_timestamp: earliest - 1, limit: 1 });
                if (!probe.position_fundings.length) return;
            }
            if (!perpSymbols) {
                const details = await requestJSON(`${apiBase}/api/v1/orderBookDetails`, {});
                perpSymbols = new Map((details.order_book_details || []).map(market => [Number(market.market_id), market.symbol]));
            }
            const boundary = rows.filter(row => dateSeconds(row.Date) === earliest);
            const seenCursors = new Set();
            let cursor = null;
            while (true) {
                onProgress(`Account #${accountIndex}: Completing funding history (${recordsByKey.size} payments)...`);
                const page = await positionFundings({ start_timestamp: first, end_timestamp: end, ...(cursor ? { cursor } : {}) });
                for (const item of page.position_fundings) {
                    const timestamp = Number(item.timestamp);
                    if (timestamp < first || timestamp > last) continue;
                    const date = new Date(timestamp * 1000).toISOString().slice(0, 19).replace('T', ' ');
                    const raw = { Market: perpSymbols.get(Number(item.market_id)) ?? `Market #${item.market_id}`, Side: item.position_side,
                        Date: date, 'Position Size': item.position_size, Payment: item.change, Rate: `${item.rate}%` };
                    // Rows in the earliest exported second may already be present; delisted markets have no symbol.
                    if (rawByKey.has(config.rawKey(raw)) || boundary.some(row => row.Date === raw.Date && row.Side === raw.Side
                        && row.Payment === raw.Payment && row['Position Size'] === raw['Position Size'] && row.Rate === raw.Rate)) continue;
                    rawByKey.set(config.rawKey(raw), raw);
                    const record = { market: raw.Market, side: raw.Side, datetime_utc: `${date} UTC`, change_usd: Number(item.change),
                        rate_percent: String(item.rate), size: Number(item.position_size) };
                    recordsByKey.set(config.key(record), record);
                }
                cursor = page.next_cursor;
                if (!cursor) break;
                if (seenCursors.has(cursor)) throw new Error('Funding history pagination did not advance. Please try again.');
                seenCursors.add(cursor);
            }
        }

        let rangeEnd = end;
        while (true) {
            const rangeStart = Math.max(start, rangeEnd - config.maxWindow);
            for (const side of config.sides || [null]) await fetchRange(rangeStart, rangeEnd, side);
            if (rangeStart === start) break;
            rangeEnd = rangeStart;
        }

        const records = Array.from(recordsByKey.values()).sort((a, b) =>
            b.datetime_utc.localeCompare(a.datetime_utc) || config.key(b).localeCompare(config.key(a), undefined, { numeric: true }));
        const rawRecords = Array.from(rawByKey.values()).sort((a, b) =>
            b.Date.localeCompare(a.Date) || config.rawKey(b).localeCompare(config.rawKey(a), undefined, { numeric: true }));
        return { [config.plural]: records, [config.raw]: rawRecords };
    }

    return { fetchTrades, fetchFundings };
})();
