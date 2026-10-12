const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const source = readFileSync(resolve(__dirname, '../static/trade-export.js'), 'utf8');
const genesis = Date.UTC(2025, 0, 17);
const windowMs = 365 * 86400000;

function createExporter(handler, method = 'fetchTrades') {
    const calls = [];
    const sleeps = [];
    const context = vm.createContext({
        URLSearchParams, Date, console,
        setTimeout: (callback, delay) => { sleeps.push(delay); callback(); },
        fetch: async (url, options) => {
            calls.push({ url, options });
            return handler(url, options);
        },
    });
    vm.runInContext(source, context);
    return {
        run: options => vm.runInContext(`LighterTradeExport.${method}`, context)({
            apiBase: 'https://mainnet.zklighter.elliot.ai',
            authToken: 'ro:test-only', accountIndex: 42, ...options,
        }),
        calls, sleeps,
    };
}

function response(data, status = 200, retryAfter = null) {
    return { ok: status === 200, status, headers: { get: () => retryAfter }, json: async () => data };
}

function processed(ids) {
    return {
        success: true, limit_reached: false,
        trades: ids.map(id => ({ trade_id: id, datetime_utc: '2026-09-01 12:00:00 UTC' })),
        raw_trades: ids.map(id => ({ 'Trade ID': String(id), Date: '2026-09-01 12:00:00' })),
    };
}

test('uses export with millisecond dates, preserves >3K fills, keeps auth out of server requests', async () => {
    const exporter = createExporter((url, options) => {
        if (url.startsWith('https://')) {
            const parsed = new URL(url);
            assert.equal(parsed.pathname, '/api/v1/export');
            assert.equal(parsed.searchParams.get('type'), 'trade');
            assert.equal(parsed.searchParams.get('aggregate'), 'false');
            assert.equal(parsed.searchParams.get('account_index'), '42');
            assert.equal(parsed.searchParams.get('start_timestamp'), String(genesis));
            assert.equal(parsed.searchParams.get('end_timestamp'), String(genesis + 1000));
            assert.equal(options.headers.Authorization, 'ro:test-only');
            assert.ok(!url.includes('ro:'));
            return response({ code: 200, data_url: 'https://storage.test/file' });
        }
        assert.equal(url, '/api/process-trades-export');
        assert.deepEqual(JSON.parse(options.body), { data_url: 'https://storage.test/file' });
        assert.ok(!JSON.stringify(options).includes('ro:test-only'));
        return response(processed(Array.from({ length: 3501 }, (_, i) => i)));
    });
    const result = await exporter.run({ fromTimestamp: genesis, toTimestamp: genesis + 1000 });
    assert.equal(result.trades.length, 3501);
    assert.equal(result.raw_trades.length, 3501);
    assert.equal(result.trades[0].trade_id, 3500);
});

function processedFunding(rows) {
    return {
        success: true, limit_reached: false,
        fundings: rows.map(([market, side, date]) => ({ market, side, datetime_utc: `${date} UTC`,
            change_usd: -0.000039, rate_percent: '0.000004', size: 0.0491 })),
        raw_fundings: rows.map(([Market, Side, Date]) => ({ Market, Side, Date,
            Payment: '-0.000039', Rate: '0.000004%', 'Position Size': '0.0491' })),
    };
}

const fmt = ms => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

test('funding uses one all-sides export per 90-day range on Core and RH and keeps only in-range rows', async () => {
    const fundingWindow = 90 * 86400000;
    for (const apiBase of ['https://mainnet.zklighter.elliot.ai', 'https://api.rh.lighter.xyz']) {
        const ranges = [];
        const exporter = createExporter((url, options) => {
            if (url.startsWith('https://')) {
                const parsed = new URL(url);
                assert.equal(parsed.origin, apiBase);
                assert.equal(parsed.pathname, '/api/v1/export');
                assert.equal(parsed.searchParams.get('type'), 'funding');
                assert.equal(parsed.searchParams.get('account_index'), '42');
                assert.equal(parsed.searchParams.get('side'), 'all');
                assert.equal(options.headers.Authorization, 'ro:test-only');
                ranges.push([Number(parsed.searchParams.get('start_timestamp')), Number(parsed.searchParams.get('end_timestamp'))]);
                return response({ code: 200, data_url: 'https://storage.test/file' });
            }
            assert.equal(url, '/api/process-fundings-export');
            assert.ok(!JSON.stringify(options).includes('ro:test-only'));
            // A cached file can include rows outside the requested range.
            const [start, end] = ranges.at(-1);
            return response(processedFunding([['TTWO', 'long', fmt(start)], ['TTWO', 'long', fmt(end)], ['TTWO', 'long', fmt(end + 86400000)]]));
        }, 'fetchFundings');
        const end = genesis + fundingWindow * 2 + 1;
        const result = await exporter.run({ apiBase, fromTimestamp: genesis - 1000, toTimestamp: end });
        assert.deepEqual(ranges, [[end - fundingWindow, end], [end - 2 * fundingWindow, end - fundingWindow], [genesis, end - 2 * fundingWindow]]);
        // Adjacent ranges share boundary seconds; the last range starts and ends in the genesis second.
        assert.deepEqual(Array.from(result.raw_fundings, row => row.Date), [end, end - fundingWindow, genesis].map(fmt));
        assert.equal(result.fundings.length, 3);
        assert.equal(result.fundings[0].rate_percent, '0.000004');
        assert.deepEqual(exporter.sleeps, [3500, 3500]);
    }
});

function fundingGapExporter({ exportRows, probe, pages }) {
    const queries = [];
    const exporter = createExporter((url, options) => {
        if (url === '/api/process-fundings-export') return response(processedFunding(exportRows));
        const parsed = new URL(url);
        if (parsed.pathname === '/api/v1/export') return response({ code: 200, data_url: 'https://storage.test/file' });
        if (parsed.pathname === '/api/v1/orderBookDetails') return response({ code: 200, order_book_details: [{ market_id: 7, symbol: 'TTWO' }] });
        assert.equal(parsed.pathname, '/api/v1/positionFunding');
        assert.equal(options.headers.Authorization, 'ro:test-only');
        const query = Object.fromEntries(parsed.searchParams);
        queries.push(query);
        if (query.limit === '1') return response({ code: 200, position_fundings: probe });
        return response({ code: 200, ...pages[query.cursor || 'first'] });
    }, 'fetchFundings');
    return { exporter, queries };
}

test('funding fills a stale or truncated export from paginated funding history', async () => {
    const start = genesis, end = genesis + 10 * 86400000;
    const earliest = genesis + 5 * 86400000;
    const item = (ms, marketId, change) => ({ timestamp: ms / 1000, market_id: marketId, funding_id: ms, change, rate: '0.000004',
        position_size: '0.0491', position_side: 'long' });
    const { exporter, queries } = fundingGapExporter({
        exportRows: [['TTWO', 'long', fmt(earliest)]],
        probe: [item(start, 7, '-0.000039')],
        pages: {
            first: { position_fundings: [item(earliest, 7, '-0.000039'), item(start + 3600000, 7, '-0.000039')], next_cursor: 'c2' },
            c2: { position_fundings: [item(start, 7, '-0.000039'), item(start + 7200000, 99, '0.000001')] },
        },
    });
    const result = await exporter.run({ fromTimestamp: start, toTimestamp: end });
    assert.equal(queries[0].end_timestamp, String(earliest / 1000 - 1));
    assert.equal(queries[1].start_timestamp, String(start / 1000));
    assert.equal(queries[1].end_timestamp, String(earliest / 1000));
    assert.equal(queries[2].cursor, 'c2');
    assert.equal(result.raw_fundings.length, 4);
    assert.ok(result.raw_fundings.some(row => row.Market === 'Market #99' && row.Payment === '0.000001' && row.Rate === '0.000004%'));
    assert.equal(result.fundings.filter(row => row.datetime_utc === `${fmt(earliest)} UTC`).length, 1);
});

test('funding skips the gap fill when the range before the earliest payment is empty, and always fills a capped export', async () => {
    const start = genesis, end = genesis + 10 * 86400000, earliest = genesis + 5 * 86400000;
    const complete = fundingGapExporter({ exportRows: [['TTWO', 'long', fmt(earliest)]], probe: [], pages: {} });
    assert.equal((await complete.exporter.run({ fromTimestamp: start, toTimestamp: end })).raw_fundings.length, 1);
    assert.equal(complete.queries.length, 1);
    const capped = fundingGapExporter({
        exportRows: Array.from({ length: 30000 }, (_, i) => [`M${i}`, 'long', fmt(earliest)]),
        probe: [],
        pages: { first: { position_fundings: [{ timestamp: start / 1000, market_id: 7, change: '1', rate: '0', position_size: '1', position_side: 'long' }] } },
    });
    assert.equal((await capped.exporter.run({ fromTimestamp: start, toTimestamp: end })).raw_fundings.length, 30001);
    assert.ok(capped.queries.every(query => query.limit !== '1'));
});

test('funding splits capped ranges and rejects failed later exports', async () => {
    let count = 0;
    const exporter = createExporter(url => {
        if (url.startsWith('https://')) return response({ code: 200, data_url: 'https://storage.test/file' });
        count++;
        return response(count === 1 ? { success: true, limit_reached: true } : processedFunding([[`M${count}`, 'long', fmt(genesis)]]));
    }, 'fetchFundings');
    assert.equal((await exporter.run({ fromTimestamp: genesis, toTimestamp: genesis + 1000 })).fundings.length, 2);
    assert.equal(count, 3);
    let exports = 0;
    const failed = createExporter(url => {
        if (!url.startsWith('https://')) return response(processedFunding([['TTWO', 'long', fmt(genesis + 90 * 86400000 + 1)]]));
        return ++exports === 1 ? response({ code: 200, data_url: 'https://storage.test/file' }) : response({}, 500);
    }, 'fetchFundings');
    await assert.rejects(failed.run({ fromTimestamp: genesis, toTimestamp: genesis + 90 * 86400000 + 1 }), /HTTP 500/);
    assert.equal(exports, 2);
});

test('funding handles empty exports and bounded rate-limit retries', async () => {
    let count = 0;
    const exporter = createExporter(() => ++count === 1 ? response({}, 429, '2') : response({ code: 22504 }, 400), 'fetchFundings');
    assert.equal((await exporter.run({ fromTimestamp: genesis, toTimestamp: genesis + 1000 })).fundings.length, 0);
    assert.deepEqual(exporter.sleeps, [2000]);
    const failed = createExporter(() => response({}, 405), 'fetchFundings');
    await assert.rejects(failed.run({ fromTimestamp: genesis, toTimestamp: genesis + 1000 }), /HTTP 405/);
    assert.equal(failed.calls.length, 6);
});

test('shows sanitized storage failures from our server without exposing upstream API messages', async () => {
    const detail = 'Lighter returned a trade export link, but the file is missing from storage (HTTP 404) after retries. Please fetch again.';
    const exporter = createExporter(url => response(url.startsWith('https://')
        ? { code: 200, data_url: 'https://storage.test/file' } : { detail }, url.startsWith('https://') ? 200 : 502));
    await assert.rejects(exporter.run({ fromTimestamp: genesis, toTimestamp: genesis + 1000 }), error => error.message === detail);
    const upstream = createExporter(() => response({ detail: 'private API message' }, 502));
    await assert.rejects(upstream.run({ fromTimestamp: genesis, toTimestamp: genesis + 1000 }), error => !error.message.includes('private'));
});

test('complete history spans multiple ranges and deduplicates boundary trades', async () => {
    let exports = 0;
    const ranges = [];
    const exporter = createExporter(url => {
        if (url.startsWith('https://')) {
            const params = new URL(url).searchParams;
            ranges.push([Number(params.get('start_timestamp')), Number(params.get('end_timestamp'))]);
            exports++;
            return response({ code: 200, data_url: 'https://storage.test/file' });
        }
        return response(processed([exports, 999]));
    });
    const end = genesis + windowMs + 1000;
    const result = await exporter.run({ toTimestamp: end });
    assert.deepEqual(ranges, [[end - windowMs, end], [genesis, end - windowMs]]);
    assert.equal(result.trades.length, 3);
    assert.equal(result.raw_trades.length, 3);
    assert.equal(exporter.sleeps.length, 1);
});

test('splits capped ranges without accepting truncated data', async () => {
    let count = 0;
    const exporter = createExporter(url => {
        if (url.startsWith('https://')) return response({ code: 200, data_url: 'https://storage.test/file' });
        count++;
        return response(count === 1 ? { success: true, limit_reached: true } : processed([count, 100]));
    });
    const result = await exporter.run({ fromTimestamp: genesis, toTimestamp: genesis + 1000 });
    assert.equal(count, 3);
    assert.equal(result.trades.length, 3);
    const ranges = exporter.calls.filter(call => call.url.startsWith('https://')).map(call => {
        const params = new URL(call.url).searchParams;
        return [Number(params.get('start_timestamp')), Number(params.get('end_timestamp'))];
    });
    assert.deepEqual(ranges, [[genesis, genesis + 1000], [genesis, genesis + 500], [genesis + 500, genesis + 1000]]);
});

test('honors Retry-After and retries 429 and Lighter 405 rate limits', async () => {
    let count = 0;
    const exporter = createExporter(url => {
        if (!url.startsWith('https://')) return response(processed([]));
        count++;
        return count < 3 ? response({}, count === 1 ? 429 : 405, '2')
            : response({ code: 200, data_url: 'https://storage.test/file' });
    });
    await exporter.run({ fromTimestamp: genesis, toTimestamp: genesis + 1000 });
    assert.deepEqual(exporter.sleeps, [2000, 2000]);
});

test('rate-limit retries are bounded', async () => {
    const exporter = createExporter(() => response({}, 429));
    await assert.rejects(exporter.run({ fromTimestamp: genesis, toTimestamp: genesis + 1000 }), /HTTP 429/);
    assert.equal(exporter.calls.length, 6);
});

test('rejects failed later exports rather than returning partial success', async () => {
    let count = 0;
    const exporter = createExporter(url => {
        if (!url.startsWith('https://')) return response(processed([1]));
        count++;
        return count === 1 ? response({ code: 200, data_url: 'https://storage.test/file' }) : response({}, 500);
    });
    await assert.rejects(exporter.run({ fromTimestamp: genesis, toTimestamp: genesis + windowMs + 1 }), /HTTP 500/);
});

test('rejects API-level errors and incomplete processing responses', async () => {
    for (const data of [{ code: 400 }, { code: 200 }]) {
        const exporter = createExporter(() => response(data));
        await assert.rejects(exporter.run({ fromTimestamp: genesis, toTimestamp: genesis + 1000 }), /could not create/);
    }
    const exporter = createExporter(url => response(url.startsWith('https://')
        ? { code: 200, data_url: 'https://storage.test/file' }
        : { success: true, trades: [{}], raw_trades: [] }));
    await assert.rejects(exporter.run({ fromTimestamp: genesis, toTimestamp: genesis + 1000 }), /Incomplete/);
});

test('empty and pre-genesis ranges return no trades', async () => {
    const exporter = createExporter(() => { throw new Error('should not fetch'); });
    const result = await exporter.run({ toTimestamp: genesis - 1 });
    assert.equal(result.trades.length, 0);
    assert.equal(exporter.calls.length, 0);
});

test('Lighter empty-export error skips empty ranges while other HTTP 400 errors fail', async () => {
    const empty = createExporter(() => response({ code: 22504 }, 400));
    const result = await empty.run({ fromTimestamp: genesis, toTimestamp: genesis + windowMs + 1 });
    assert.equal(result.trades.length, 0);
    assert.equal(empty.calls.length, 2);
    const badRequest = createExporter(() => response({ code: 12345 }, 400));
    await assert.rejects(badRequest.run({ fromTimestamp: genesis, toTimestamp: genesis + 1000 }), /HTTP 400/);
});

test('inline application scripts compile', () => {
    const html = readFileSync(resolve(__dirname, '../static/index.html'), 'utf8');
    for (const match of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) new vm.Script(match[1]);
    assert.ok(html.includes('<script src="/static/trade-export.js"></script>'));
});

test('trade table formatting and CSV/JSON downloads retain their output structure', async () => {
    const html = readFileSync(resolve(__dirname, '../static/index.html'), 'utf8');
    const appSource = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].at(-1)[1];
    const blobs = [];
    const downloads = [];
    const hrefs = [];
    const context = vm.createContext({
        console, Date, Blob,
        URL: { createObjectURL: blob => { blobs.push(blob); return 'blob:test'; }, revokeObjectURL: () => {} },
        setTimeout: callback => callback(),
        alert: message => { throw new Error(message); },
        document: {
            body: { appendChild: () => {} },
            createElement: () => ({ style: {}, click() { downloads.push(this.download); hrefs.push(this.href); }, remove() {} }),
        },
    });
    vm.runInContext(readFileSync(resolve(__dirname, '../static/pool-history.js'), 'utf8'), context);
    vm.runInContext(appSource.slice(0, appSource.indexOf('// Initialize on page load')), context);
    vm.runInContext(`
        fetchedData = {42: {trades: [{trade_id: 7, market: 'LIT', market_type: 'Spot', side: 'Buy',
            datetime_utc: '2026-09-19 15:30:50 UTC', fee_usd: 0.0001, pnl_usd: null}]}};
        rawTradesData = {42: [{'Trade ID': '7', Market: 'LIT/USDC', Side: 'Buy'}]};
        selectedColumns = {market: true, side: true, fee_usd: true};
        exportCSV(42);
        exportJSON(42);
    `, context);
    assert.equal(await blobs[0].text(), 'Market,Side,Fee ($)\n"LIT","Buy",0.0001');
    const json = JSON.parse(await blobs[1].text());
    assert.deepEqual(Object.keys(json), ['exported_at', 'account_index', 'total_trades', 'trades']);
    assert.equal(json.account_index, 42);
    assert.equal(json.total_trades, 1);
    assert.deepEqual(json.trades, [{ 'Trade ID': '7', Market: 'LIT/USDC', Side: 'Buy' }]);
    assert.match(downloads[0], /^lighter_trades_account_42_.*\.csv$/);
    assert.match(downloads[1], /^lighter_trades_account_42_.*\.json$/);
    assert.match(vm.runInContext("formatCell({side: 'Buy'}, 'side')", context), /trade-side long/);
    assert.match(vm.runInContext("formatCell({tx_hash: ''}, 'tx_hash')", context), /N\/A/);
    assert.match(vm.runInContext("formatCell({pnl_usd: null}, 'pnl_usd')", context), /^-$/);

    const funding = processedFunding([['TTWO', 'long', '2026-10-01 16:00:00']]);
    context.fundingResult = funding;
    vm.runInContext(`
        fundingData = {42: {fundings: fundingResult.fundings}};
        rawFundingData = {42: fundingResult.raw_fundings};
        exportFundingCSV(42);
        exportFundingJSON(42);
    `, context);
    assert.equal(decodeURIComponent(hrefs[2].split(',')[1]), '\ufeffMarket,Date/Time,Change ($),Rate (%),Size,Side\n"TTWO","2026-10-01 16:00:00 UTC",-0.000039,0.000004,0.0491,"long"');
    const fundingJson = JSON.parse(await blobs[2].text());
    assert.deepEqual(Object.keys(fundingJson), ['exported_at', 'account_index', 'total_fundings', 'position_fundings']);
    assert.deepEqual(fundingJson.position_fundings, funding.raw_fundings);
    assert.equal(fundingJson.total_fundings, 1);
    assert.match(downloads[2], /^lighter_funding_account_42_.*\.csv$/);
    assert.match(downloads[3], /^lighter_funding_account_42_.*\.json$/);
    const table = vm.runInContext('buildFundingTable(fundingResult.fundings)', context);
    assert.match(table, /0\.000004%/);
    assert.match(table, /\$-0\.000039/);

    context.LighterTradeExport = { fetchFundings: options => {
        assert.equal(options.apiBase, 'https://api.rh.lighter.xyz');
        assert.equal(options.fromTimestamp, genesis);
        assert.equal(options.toTimestamp, genesis + 1000);
        assert.equal(options.authToken, 'ro:test-only');
        assert.equal(options.accountIndex, 42);
        return funding;
    } };
    vm.runInContext("LIGHTER_API = 'https://api.rh.lighter.xyz'", context);
    assert.equal(await vm.runInContext(`fetchFundingFromLighter('ro:test-only', 42, ${genesis}, ${genesis + 1000})`, context), funding);
});
